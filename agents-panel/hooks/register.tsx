import { atom, read, update } from 'claude-code'
import type { AgentStatus, EngineInterface, Register, ToolCallInput, ToolCallResult } from 'claude-code'

import type { Activity, AgentCard, ChecklistStep, MainRow, PlanStep, ShellRow } from '../types'

const PANE = 'agents-panel'
// The main session's own task list, its own tab right after Agents.
const CHECKLIST_PANE = 'agents-panel-checklist'
const agents = atom({ plugin: 'agents-panel', key: 'agents' } as const, {})
const isCollapsed = atom({ plugin: 'agents-panel', key: 'isCollapsed' } as const, true)
const now = atom({ plugin: 'agents-panel', key: 'now' } as const, 0)
// The ids of every helper known when the band was hidden; a new id shows it again.
const hiddenIds = atom({ plugin: 'agents-panel', key: 'hiddenIds' } as const, [] as string[])
const IDLE: Activity = { doing: '', doingAt: 0, active: 0, idleSince: 0, said: '', saidAt: 0, recent: [] }
const main = atom({ plugin: 'agents-panel', key: 'main' } as const, { ...IDLE, lastPrompt: '', lastPromptAt: 0, turnAt: 0 } as MainRow)
const shells = atom({ plugin: 'agents-panel', key: 'shells' } as const, {} as Record<string, ShellRow>)
const isShellsCollapsed = atom({ plugin: 'agents-panel', key: 'isShellsCollapsed' } as const, true)
const openPrompts = atom({ plugin: 'agents-panel', key: 'openPrompts' } as const, [] as string[])
// The conversation the cards belong to; '' until the first event reads it.
const sessionId = atom({ plugin: 'agents-panel', key: 'sessionId' } as const, '')
// Whether the owner has typed a prompt in this conversation yet: the first one
// opens the pane.
const hasPrompted = atom({ plugin: 'agents-panel', key: 'hasPrompted' } as const, false)
const checklist = atom({ plugin: 'agents-panel', key: 'checklist' } as const, [] as ChecklistStep[])

// How many actions a card lists, how much of a prompt it shows folded, and
// how many finished shells the pane keeps.
const RECENT = 5
const PROMPT_PREVIEW = 200
const FINISHED_SHELLS = 10

// The band stays this long after the last helper of a batch ends, showing 100%.
const GRACE_MS = 10_000
// Expected duration when no helper of this session has finished yet.
const DEFAULT_MS = 5 * 60_000
// A running helper never counts as more than this share done.
const CAP = 0.95
const BAND_ORANGE = '#d9734e'
const PILL_PURPLE = '#7c5cd6'
const TRACK_DARK = '#3a3a40'

// Dollars per million tokens: input, output, cache read, cache write.
// From the Claude API reference.
// Cache writes are priced at 2x input, the 1-hour cache Claude Code asks for.
// An unknown model is priced as Opus 5.5, so the figure is always marked approximate.
const OPUS_5_5: [number, number, number, number] = [4, 20, 0.2, 8]
const PRICES: Array<[string, [number, number, number, number]]> = [
  ['fable', [10, 50, 0.25, 20]],
  ['mythos', [10, 50, 0.25, 20]],
  ['opus-5-5', OPUS_5_5],
  ['opus', [5, 25, 0.5, 10]],
  ['sonnet-5', [2, 10, 0.2, 4]],
  ['sonnet', [3, 15, 0.3, 6]],
  ['haiku-5-5', [0.1, 0.5, 0.01, 0.2]],
  ['haiku', [1, 5, 0.1, 2]],
]

const COLORS = ['#d9734e', '#4caf7d', '#4a90e2', '#d4a03a', '#b06ad9', '#3fb8c4']

function priceOf(model: string): [number, number, number, number] {
  for (const [key, price] of PRICES) {
    if (model.includes(key)) return price
  }
  return OPUS_5_5
}

function colorOf(text: string): string {
  let hash = 0
  for (const ch of text) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0
  return COLORS[hash % COLORS.length] ?? '#888888'
}

function modelName(model: string): string {
  const m = model.match(/(opus|sonnet|haiku|fable|mythos)-(\d+)(?:-(\d+))?/)
  const [, name = '', major = '', minor] = m ?? []
  if (!name) return model || 'model ?'
  const family = name.charAt(0).toUpperCase() + name.slice(1)
  return minor ? `${family} ${major}.${minor}` : `${family} ${major}`
}

function statusOf(status: AgentStatus): AgentCard['status'] {
  if (status === 'completed' || status === 'idle') return 'done'
  if (status === 'failed') return 'failed'
  if (status === 'killed') return 'stopped'
  return 'running'
}

function short(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (n >= 1000) return `${Math.round(n / 1000)}k`
  return String(n)
}

function clock(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const sec = String(s % 60).padStart(2, '0')
  return h ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`
}

function money(usd: number): string {
  return usd < 10 ? `≈$${usd.toFixed(2)}` : `≈$${Math.round(usd)}`
}

function blank(id: string, at: number): AgentCard {
  return {
    ...IDLE,
    id, description: 'helper', type: 'agent', model: '', effort: '', status: 'running',
    startedAt: at, endedAt: 0, steps: 0, tools: 0, lastTool: '', tokens: 0, outTokens: 0,
    context: 0, cost: 0, prompt: '', plan: [],
  }
}

// A cut that keeps a line on one row: the text, or its head and an ellipsis.
function fit(text: string, cols: number): string {
  return text.length <= cols ? text : `${text.slice(0, Math.max(1, cols - 1))}…`
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

function firstLine(text: string): string {
  return text.split('\n').map(l => l.trim()).find(l => l !== '') ?? ''
}

// A span as the status line writes it: 40s, 5m14s, 2h3m.
function span(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m${String(s % 60).padStart(2, '0')}s`
  return `${Math.floor(m / 60)}h${m % 60}m`
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function baseName(path: string): string {
  return path.split('/').filter(Boolean).pop() ?? path
}

function hostOf(url: string): string {
  try {
    return new URL(url).host
  } catch {
    return ''
  }
}

// What a tool call is doing, in a few words. A shell call is named by its own
// description and never by its command, which can hold a secret.
function labelOf(e: ToolCallInput): string {
  const a = e as unknown as Record<string, unknown>
  const tool: string = e.tool
  const named = (what: string) => fit(what ? `${tool}: ${oneLine(what)}` : tool, 200)
  switch (tool) {
    case 'Bash': return named(str(a.description) || 'shell command')
    case 'Monitor': return named(str(a.description) || 'watch')
    case 'Read': case 'Edit': case 'Write': return named(baseName(str(a.file_path)))
    case 'NotebookEdit': return named(baseName(str(a.notebook_path)))
    case 'Grep': case 'Glob': return named(str(a.pattern))
    case 'WebFetch': return named(hostOf(str(a.url)))
    case 'WebSearch': return named(str(a.query))
    case 'Agent': return named(str(a.description))
    case 'Skill': return named(str(a.skill))
    default: return tool
  }
}

function startCall<A extends Activity>(a: A, label: string, at: number): A {
  return {
    ...a, doing: label, doingAt: at, active: a.active + 1, idleSince: 0,
    recent: [{ label, at }, ...a.recent].slice(0, RECENT),
  }
}

function endCall<A extends Activity>(a: A, at: number): A {
  const active = Math.max(0, a.active - 1)
  return { ...a, active, idleSince: active === 0 ? at : a.idleSince }
}

function say<A extends Activity>(a: A, answer: string, at: number): A {
  const line = firstLine(answer)
  return line ? { ...a, said: fit(line, 300), saidAt: at } : a
}

// The most specific thing known: the call in flight; else the last call, then
// the last words, each with how long ago.
// Returned as [what, how long ago], so a cut to the width keeps the age.
function doingNow(a: Activity, t: number): [string, string] {
  if (a.doing && a.active > 0) return [a.doing, '']
  if (a.doing) return [a.doing, ` · ${span(t - (a.idleSince || a.doingAt))} ago`]
  if (a.said) return [a.said, ` · ${span(t - a.saidAt)} ago`]
  return ['', '']
}

// The main loop's state in a few words: a tool call in flight, its turn running,
// or waiting, on helpers and shells (whose end wakes it) or on the owner.
function mainStateOf(m: MainRow, helpers: number, shells: number): string {
  if (m.active > 0 && m.doing) return `Running ${m.doing}`
  if (m.turnAt) return 'Thinking'
  const on = [helpers ? plural(helpers, 'agent') : '', shells ? plural(shells, 'shell') : ''].filter(Boolean)
  return on.length ? `Waiting on ${on.join(' · ')}` : 'Waiting for you'
}

// A line cut to `cols` from its head, so its tail (an age, a state) stays whole.
function withTail(head: string, tail: string, cols: number): string {
  return fit(head, Math.max(4, cols - tail.length)) + tail
}

// A helper's own task list, from its TodoWrite, TaskCreate and TaskUpdate calls.
function planAfter(plan: PlanStep[], e: ToolCallInput, result: ToolCallResult | undefined): PlanStep[] {
  const a = e as unknown as Record<string, unknown>
  const status = (s: unknown): PlanStep['status'] =>
    s === 'completed' || s === 'in_progress' ? s : 'pending'
  if (e.tool === 'TodoWrite' && Array.isArray(a.todos)) {
    return a.todos.map((raw, i) => {
      const t = (raw ?? {}) as Record<string, unknown>
      return { id: String(i), title: oneLine(str(t.content)), active: oneLine(str(t.activeForm)), status: status(t.status) }
    })
  }
  const r = (result && !result.deny && !result.isError ? result.result : undefined) as Record<string, unknown> | undefined
  if (e.tool === 'TaskCreate') {
    const task = (r?.task ?? {}) as Record<string, unknown>
    const id = str(task.id) || `new-${plan.length}`
    return [...plan, { id, title: oneLine(str(a.subject)), active: oneLine(str(a.activeForm)), status: 'pending' }]
  }
  if (e.tool === 'TaskUpdate') {
    const id = str(a.taskId)
    if (a.status === 'deleted') return plan.filter(s => s.id !== id)
    return plan.map(s => s.id !== id ? s : {
      ...s,
      title: a.subject === undefined ? s.title : oneLine(str(a.subject)),
      active: a.activeForm === undefined ? s.active : oneLine(str(a.activeForm)),
      status: a.status === undefined ? s.status : status(a.status),
    })
  }
  return plan
}

const PLAN_TOOLS = ['TodoWrite', 'TaskCreate', 'TaskUpdate']

// The group and owner a task-list call carries in its `metadata`: "group" names
// the heading, and any "owner" value marks a step only you can do. A key set to
// null (TaskUpdate's way to delete a key) clears it; a key not sent is undefined.
function metaOf(raw: unknown): { group?: string, isOwners?: boolean } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const m = raw as Record<string, unknown>
  const out: { group?: string, isOwners?: boolean } = {}
  if ('group' in m) out.group = m.group === null ? '' : oneLine(str(m.group))
  if ('owner' in m) out.isOwners = typeof m.owner === 'string' && m.owner.trim() !== ''
  return out
}

// Whether a task-list call did what it asked: not refused, not an error, and
// for TaskCreate a real id back (a TaskUpdate on that id is the only way to
// finish the step), for TaskUpdate `success: true`. A failed call must leave
// the checklist as it was, or it shows a step that does not exist.
function taskCallSucceeded(e: ToolCallInput, result: ToolCallResult | undefined): boolean {
  if (!result || result.deny || result.isError) return false
  const r = result.result as Record<string, unknown> | undefined
  if (e.tool === 'TaskCreate') return !!str((r?.task as Record<string, unknown> | undefined)?.id)
  if (e.tool === 'TaskUpdate') return r?.success === true
  return true
}

// The main session's checklist after one task-list call: the helpers' parser,
// plus the group and owner read from the call's metadata.
function checklistAfter(list: ChecklistStep[], e: ToolCallInput, result: ToolCallResult | undefined): ChecklistStep[] {
  const a = e as unknown as Record<string, unknown>
  const steps = planAfter(list, e, result)
  const meta = metaOf(a.metadata)
  const byId = new Map(list.map(s => [s.id, s]))
  if (e.tool === 'TaskCreate') {
    return steps.map((s, i) => i < list.length ? s as ChecklistStep
      : { ...s, group: meta.group ?? '', isOwners: meta.isOwners ?? false })
  }
  if (e.tool === 'TaskUpdate') {
    const id = str(a.taskId)
    return steps.map(s => {
      const was = byId.get(s.id) ?? { group: '', isOwners: false }
      const step = { ...s, group: was.group, isOwners: was.isOwners } as ChecklistStep
      if (s.id !== id) return step
      return { ...step, group: meta.group ?? step.group, isOwners: meta.isOwners ?? step.isOwners }
    })
  }
  // TodoWrite replaces the whole list and has no metadata.
  return steps.map(s => ({ ...s, group: '', isOwners: false }))
}

// The session's task list as Claude Code saves it, one `<id>.json` per task
// under `<config dir>/tasks/<session id>/` (each file holds id, subject,
// activeForm, status and metadata). Read when this conversation is first seen,
// so a resumed session shows its list again. Anything that does not parse as a
// task is skipped; a missing folder gives [].
async function savedChecklist($: EngineInterface, sessionId: string): Promise<ChecklistStep[]> {
  let configDir = ''
  try {
    configDir = (await $.env.get('CLAUDE_CONFIG_DIR')) || `${(await $.env.get('HOME')) ?? ''}/.claude`
  } catch {
    return []
  }
  if (!sessionId || configDir === '/.claude') return []
  const dir = `${configDir}/tasks/${sessionId}`
  let names: string[] = []
  try {
    names = (await $.fs.list(dir)).filter(f => f.kind === 'file' && /^\d+\.json$/.test(f.name)).map(f => f.name)
  } catch {
    return []
  }
  const steps: ChecklistStep[] = []
  for (const name of names) {
    try {
      const raw = JSON.parse(await $.fs.read(`${dir}/${name}`) as string) as unknown
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
      const t = raw as Record<string, unknown>
      if (typeof t.id !== 'string' || typeof t.subject !== 'string') continue
      const status = t.status === 'completed' || t.status === 'in_progress' || t.status === 'pending' ? t.status : undefined
      if (!status) continue
      const meta = metaOf(t.metadata)
      steps.push({
        id: t.id, title: oneLine(t.subject), active: oneLine(str(t.activeForm)), status,
        group: meta.group ?? '', isOwners: meta.isOwners ?? false,
      })
    } catch {}
  }
  return steps.sort((a, b) => Number(a.id) - Number(b.id))
}

// The checklist's footer: Done, Now and You lines worked out from the rows.
function checklistFooter(list: ChecklistStep[]): { done: string, now: string, you: string } {
  const done = list.filter(s => s.status === 'completed').length
  const running = list.filter(s => s.status === 'in_progress').map(s => s.active || s.title)
  const yours = list.filter(s => s.isOwners && s.status !== 'completed').map(s => s.title)
  return {
    done: `Done: ${done} of ${plural(list.length, 'task')}.`,
    now: `Now: ${running.length ? running.join('; ') : 'nothing running'}.`,
    you: `You: ${yours.length ? yours.join('; ') : 'nothing yet'}.`,
  }
}

// The checklist's headings in the order they first appear, each with its steps.
// Steps with no group sit under "Other" when other groups exist, else under no heading.
function checklistGroups(list: ChecklistStep[]): { heading: string, steps: ChecklistStep[] }[] {
  // A Map, so a group named "constructor" or "__proto__" is just a name.
  const by = new Map<string, ChecklistStep[]>()
  for (const s of list) {
    const steps = by.get(s.group)
    if (steps) steps.push(s)
    else by.set(s.group, [s])
  }
  const isGrouped = [...by.keys()].some(g => g !== '')
  return [...by].map(([g, steps]) => ({ heading: g || (isGrouped ? 'Other' : ''), steps }))
}

// A background task's notification, read from its tags. The summary is never
// kept: only the ids, the status word and an exit code.
type Note = { taskId: string; toolUseId: string; status: ShellRow['status']; exitCode: number }

function parseNote(body: string): Note | undefined {
  if (!body.includes('<task-notification')) return undefined
  const tag = (name: string) => body.match(new RegExp(`<${name}>([^<]*)</${name}>`))?.[1]?.trim() ?? ''
  const word = tag('status')
  const code = tag('summary').match(/exit code (-?\d+)/i)?.[1]
  const exitCode = code === undefined ? -1 : Number(code)
  const status: ShellRow['status'] = word === 'killed' ? 'stopped'
    : word === 'failed' || exitCode > 0 ? 'failed'
      : 'ok'
  return { taskId: tag('task-id'), toolUseId: tag('tool-use-id'), status, exitCode }
}

// Running shells, then the newest finished ones, at most FINISHED_SHELLS.
function pruned(all: Record<string, ShellRow>): Record<string, ShellRow> {
  const rows = Object.values(all)
  const done = rows.filter(r => r.status !== 'running').sort((a, b) => b.endedAt - a.endedAt)
  const keep = new Set([...rows.filter(r => r.status === 'running'), ...done.slice(0, FINISHED_SHELLS)].map(r => r.id))
  return Object.fromEntries(rows.filter(r => keep.has(r.id)).map(r => [r.id, r]))
}

// How far along a helper is: its own task list when it keeps one (measured),
// else the band's estimate from finished helpers' run times (marked ≈).
function progressOf(c: AgentCard, all: AgentCard[], t: number): { share: number; label: string } {
  const took = clock((c.endedAt || t) - c.startedAt)
  if (c.status === 'done') return { share: 1, label: `100% · took ${took}` }
  if (c.status !== 'running') return { share: 0, label: `${c.status} after ${took}` }
  if (c.plan.length > 0) {
    const done = c.plan.filter(s => s.status === 'completed').length
    const now = c.plan.find(s => s.status === 'in_progress')
    const name = now ? (now.active || now.title) : ''
    return { share: done / c.plan.length, label: `Steps ${done}/${c.plan.length}${name ? ` · ${name}` : ''}` }
  }
  const s = shareOf(c, all, t)
  const pct = Math.round(100 * s.share)
  return { share: s.share, label: `≈${pct}% · ${s.isLong ? 'running long' : `≈${left(s.leftMs)} left`} (estimate)` }
}

// ---- The crab avatars ----------------------------------------------------
// One shared crab body, 12 x 12 pixels, with a hat (and a prop in a claw)
// drawn over it per helper type. Letters are palette entries, '.' is empty.
const CRAB_COLS = 12
const CRAB_ROWS = 6 // two pixels to a cell on the terminal
const CRAB_BODY = [
  '............',
  '............',
  '............',
  '............',
  '............',
  '..BBBBBBBB..',
  '.BBEBBBBEBB.',
  'BBBBBBBBBBBB',
  'B.BBBBBBBB.B',
  '..BBBBBBBB..',
  '..B.B..B.B..',
  '..B.B..B.B..',
]

// Each hat lists only its own rows from the top; '.' leaves the crab showing.
const HATS: Record<string, string[]> = {
  builder: [ // a hard hat, and a wrench by the right claw
    '............',
    '....HHHH....',
    '...HHHHHH...',
    '..HHHHHHHHGG',
    '.AAAAAAAAA.G',
    '...........G',
  ],
  explorer: [ // a cap with a white stripe, and a checkered flag on a pole
    'KWKW........',
    'WKWK........',
    'G...HHHH....',
    'G..HWWWHH...',
    'G..AAAAAAAA.',
    'G...........',
    'G...........',
  ],
  planner: [ // a white captain's hat, its band in the type colour, a dark visor
    '............',
    '...WWWWWW...',
    '..WWWWWWWW..',
    '..HHHHHHHH..',
    '...KKKKKK...',
  ],
  inspector: [ // a mining helmet with a lamp, and a magnifying glass over the right eye
    '............',
    '....HHHH....',
    '...HHYYHH...',
    '..HHHYYHHH..',
    '.AAAAAAAAAA.',
    '.......GGG..',
    '......GL..G.',
    '......G...G.',
    '......G...G.',
    '.......GGG..',
    '..........N.',
    '...........N',
  ],
  reviewer: [ // a graduation cap with a gold tassel, its band in the type colour, and the magnifying glass
    '....DDDD....',
    '.DDDDDDDDDD.',
    'DDDDDDDDDDDD',
    '.Y.DDDDDD...',
    '.Y.HHHHHH...',
    '.Y.....GGG..',
    'YY....GL..G.',
    '......G...G.',
    '......G...G.',
    '.......GGG..',
    '..........N.',
    '...........N',
  ],
  helper: [ // a puffy white nurse's cap, its band in the type colour
    '...WW..WW...',
    '..WWWWWWWW..',
    '.WWWWWWWWWW.',
    '.WWWWWWWWWW.',
    '..HHHHHHHH..',
  ],
  developer: [ // headphones (band and cups in the type colour), and an open laptop held up in front, screen lit
    '............',
    '...HHHHHH...',
    '..H......H..',
    '.H........H.',
    'HH........HH',
    'HH........HH',
    '............',
    '...GGGGGG...',
    '...GLLLLG...',
    '...GLLLLG...',
    '..WWWWWWWW..',
  ],
  designer: [ // a beret tilted to one side, and a paintbrush in the right claw
    '......A.....',
    '...HHHHHH...',
    '..HHHHHHHHH.',
    '.HHHHHHHHHHH',
    '...AAAAAA..P',
    '...........N',
    '...........N',
  ],
  bare: [],
}

// The fixed colours; H is the type's own colour and A a darker shade of it.
const PALETTE: Record<string, string> = {
  B: '#d97757', E: '#1a1a1a', K: '#1a1a1a', W: '#f4f4f4', G: '#9aa0a6', D: '#4a4f55',
  Y: '#ffd84d', L: '#9ecbff', N: '#8d6e63', P: '#29b6f6',
}

const BLUE = '#2f6fd6'
const BERRY = '#c2185b'

type Hat = { role: string; color: string }
type HatRule = { match: (type: string, description: string) => boolean } & Hat

const isType = (...names: string[]) => (type: string) => names.includes(type)
const startsWith = (re: RegExp) => (type: string, description: string) =>
  type === 'general-purpose' && re.test(description.trim())

// The one table: which crab a helper gets and its colour, first match wins.
// A new type is one line; an unknown type gets the bare crab in a hashed colour.
const HAT_RULES: HatRule[] = [
  { match: type => /developer/i.test(type), role: 'developer', color: BLUE },
  { match: type => /designer/i.test(type), role: 'designer', color: BERRY },
  { match: startsWith(/^(build|implement|develop|code|fix)\b/i), role: 'developer', color: BLUE },
  { match: startsWith(/^(design|draw|style)\b/i), role: 'designer', color: BERRY },
  { match: isType('general-purpose', 'claude', 'fork'), role: 'builder', color: '#d4a03a' },
  { match: isType('Explore'), role: 'explorer', color: '#4caf7d' },
  { match: isType('Plan', 'plan-auditor'), role: 'planner', color: '#4a90e2' },
  { match: isType('code-reviewer'), role: 'reviewer', color: '#a0522d' },
  { match: isType('ai-signal-reviewer'), role: 'reviewer', color: '#8d6e63' },
  { match: type => /reviewer/i.test(type), role: 'reviewer', color: '#a0522d' },
  { match: isType('deploy-guard', 'pr-validator'), role: 'inspector', color: '#a0522d' },
  { match: isType('claude-code-guide'), role: 'helper', color: '#3fb8c4' },
  { match: isType('statusline-setup', 'hookify:conversation-analyzer'), role: 'helper', color: '#5c9e6e' },
]

function hatOf(type: string, description: string): Hat {
  const rule = HAT_RULES.find(r => r.match(type, description))
  return rule ? { role: rule.role, color: rule.color } : { role: 'bare', color: colorOf(type) }
}

function shade(hex: string, f: number): string {
  const n = parseInt(hex.slice(1), 16)
  const ch = (s: number) => Math.round(((n >> s) & 255) * f).toString(16).padStart(2, '0')
  return `#${ch(16)}${ch(8)}${ch(0)}`
}

// The crab's pixels, row by row: a colour, or '' where nothing is drawn.
function spriteOf(hat: Hat): string[][] {
  const over = HATS[hat.role] ?? []
  const colors: Record<string, string> = { ...PALETTE, H: hat.color, A: shade(hat.color, 0.65) }
  return CRAB_BODY.map((row, y) => [...row].map((base, x) => {
    const top = over[y]?.[x] ?? '.'
    const letter = top !== '.' ? top : base
    return letter === '.' ? '' : colors[letter] ?? ''
  }))
}

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

function base64(bytes: Uint8Array): string {
  let out = ''
  for (let i = 0; i < bytes.length; i += 3) {
    const [a = 0, b = 0, c = 0] = [bytes[i], bytes[i + 1], bytes[i + 2]]
    const n = (a << 16) | (b << 8) | c
    out += B64[(n >> 18) & 63]! + B64[(n >> 12) & 63]!
    out += i + 1 < bytes.length ? B64[(n >> 6) & 63]! : '='
    out += i + 2 < bytes.length ? B64[n & 63]! : '='
  }
  return out
}

// The terminal's drawing: one upper-half block per cell, its colour the upper
// pixel and its background the lower one; the terminal's own colour where empty.
function rasterCells(px: string[][]): string {
  const DEFAULT = 0x01000000
  const color = (c: string | undefined) => c ? parseInt(c.slice(1), 16) : DEFAULT
  const words: number[] = []
  for (let y = 0; y < CRAB_ROWS; y++) {
    for (let x = 0; x < CRAB_COLS; x++) {
      const top = px[2 * y]?.[x]
      const bottom = px[2 * y + 1]?.[x]
      words.push(top || bottom ? 0x2580 : 0x20, color(top), color(bottom))
    }
  }
  const bytes = new Uint8Array(words.length * 4)
  const view = new DataView(bytes.buffer)
  words.forEach((w, i) => view.setUint32(i * 4, w, true))
  return base64(bytes)
}

// The other surfaces' drawing: one square per pixel.
function svgOf(px: string[][]): string {
  const rects = px.flatMap((row, y) => row.map((c, x) =>
    c ? `<rect x="${x}" y="${y}" width="1" height="1" fill="${c}"/>` : ''))
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${CRAB_COLS} ${CRAB_COLS}" shape-rendering="crispEdges">${rects.join('')}</svg>`
}

// The band's numbers are estimates, so every one of them is drawn with "≈".
type Estimate = {
  done: number
  total: number
  running: number
  percent: number
  leftMs: number
  isLong: boolean
}

function median(xs: number[]): number | undefined {
  if (xs.length === 0) return undefined
  const s = [...xs].sort((a, b) => a - b)
  const mid = Math.floor(s.length / 2)
  return s.length % 2 ? s[mid] : ((s[mid - 1] ?? 0) + (s[mid] ?? 0)) / 2
}

// Expected run time of a helper: the median of finished helpers of its type,
// else of every finished helper this session, else five minutes.
function expectedMs(card: AgentCard, all: AgentCard[]): number {
  const finished = all.filter(c => c.status === 'done' && c.endedAt > 0)
  const took = (cs: AgentCard[]) => cs.map(c => c.endedAt - c.startedAt)
  return median(took(finished.filter(c => c.type === card.type)))
    ?? median(took(finished))
    ?? DEFAULT_MS
}

// The helpers of the current batch: from the first one that started after
// every earlier helper had ended (plus the grace), up to now.
function batchOf(all: AgentCard[]): AgentCard[] {
  const sorted = [...all].sort((a, b) => a.startedAt - b.startedAt)
  let start = 0
  let busyUntil = -Infinity
  sorted.forEach((c, i) => {
    if (c.startedAt > busyUntil + GRACE_MS) start = i
    const end = c.status === 'running' ? Infinity : (c.endedAt || c.startedAt)
    busyUntil = Math.max(busyUntil, end)
  })
  return sorted.slice(start)
}

// One running helper's estimated share done (capped), time left and whether it
// is past its expected time. The band and the cards both read this.
function shareOf(c: AgentCard, all: AgentCard[], t: number): { share: number; leftMs: number; isLong: boolean } {
  const expected = expectedMs(c, all)
  const elapsed = Math.max(0, t - c.startedAt)
  return { share: Math.min(CAP, elapsed / expected), leftMs: Math.max(0, expected - elapsed), isLong: elapsed > expected }
}

function estimate(batch: AgentCard[], all: AgentCard[], t: number): Estimate {
  const running = batch.filter(c => c.status === 'running')
  const done = batch.length - running.length
  let progress = 0
  let leftMs = 0
  let isLong = false
  for (const c of running) {
    const s = shareOf(c, all, t)
    progress += s.share
    if (s.isLong) isLong = true
    leftMs = Math.max(leftMs, s.leftMs)
  }
  const total = batch.length
  const percent = total ? Math.round((100 * (done + progress)) / total) : 0
  return { done, total, running: running.length, percent, leftMs: Math.max(0, leftMs), isLong }
}

// Whether the band shows: a helper runs, or the last one ended within the grace.
function isBandShown(batch: AgentCard[], t: number): boolean {
  if (batch.length === 0) return false
  if (batch.some(c => c.status === 'running')) return true
  return t - Math.max(...batch.map(c => c.endedAt || c.startedAt)) <= GRACE_MS
}

function left(ms: number): string {
  const s = Math.max(1, Math.round(ms / 1000))
  if (s < 60) return `${s}s`
  const m = Math.round(s / 60)
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h ${m % 60}m`
}

// The progress bar's words, the same in the band above the prompt and in the pane.
function barOf(batch: AgentCard[], all: AgentCard[], t: number) {
  const est = estimate(batch, all, t)
  const isRunning = est.running > 0
  return {
    est,
    isRunning,
    title: '● Helpers',
    pct: `≈${est.percent}%`,
    eta: !isRunning ? 'done' : est.isLong ? 'running long' : `≈${left(est.leftMs)} left`,
    count: `×${est.running}`,
    label: ` Tasks ${est.done}/${est.total} `,
  }
}

// How much of a bar `track` cells long is filled; never less than its label.
function filledOf(track: number, percent: number, label: string): number {
  return Math.min(track, Math.max(label.length, Math.round((track * percent) / 100)))
}

async function hideBand($: EngineInterface) {
  const ids = Object.keys(await read($, agents))
  await update($, hiddenIds, () => ids)
}

let window = 1_000_000
// Bumped by forget(): a task call that started before a /clear or a resume
// finishes into a list that is no longer its conversation's, and is dropped.
let epoch = 0
let ticker: { cancel: () => void } | undefined

// Only agent.spawn and the list read at session.start make a card. A helper of
// an earlier conversation can still be mid-call after a /clear, and its events
// must not bring its card back.
async function edit($: EngineInterface, id: string, fn: (card: AgentCard) => AgentCard) {
  await update($, agents, all => {
    const card = all[id]
    return card ? { ...all, [id]: fn(card) } : all
  })
}

async function isKnown($: EngineInterface, agentId: string | undefined): Promise<boolean> {
  return !agentId || !!(await read($, agents))[agentId]
}

// A tool call starts on its loop: a helper's card, or the main row.
async function beginCall($: EngineInterface, e: ToolCallInput, at: number) {
  const label = labelOf(e)
  if (e.agentId) {
    await edit($, e.agentId, c => ({ ...startCall(c, label, at), tools: c.tools + 1, lastTool: e.tool }))
  } else {
    await update($, main, m => startCall(m, label, at))
  }
}

// A tool call ends; a helper's task-list call also updates its plan.
async function endCallOn($: EngineInterface, e: ToolCallInput, result: ToolCallResult | undefined, at: number, callEpoch: number) {
  const isPlan = PLAN_TOOLS.includes(e.tool)
  if (e.agentId) {
    await edit($, e.agentId, c => ({ ...endCall(c, at), plan: isPlan ? planAfter(c.plan, e, result) : c.plan }))
  } else {
    await update($, main, m => endCall(m, at))
  }
  // The session's task list is one list that helpers write too, so a helper's
  // TaskUpdate on a step the checklist holds moves it; a helper's own new
  // steps and its TodoWrite stay on its card.
  const isChecklistCall = isPlan && (!e.agentId || e.tool === 'TaskUpdate')
  if (isChecklistCall && epoch === callEpoch && taskCallSucceeded(e, result)) {
    await update($, checklist, l => checklistAfter(l, e, result))
  }
}

function newShell(id: string, e: ToolCallInput, at: number): ShellRow {
  const a = e as unknown as Record<string, unknown>
  const isMonitor = e.tool === 'Monitor'
  return {
    id, taskId: '',
    description: fit(oneLine(str(a.description)), 200) || (isMonitor ? 'watch' : 'shell command'),
    owner: e.agentId ?? 'main',
    kind: isMonitor ? 'monitor' : 'bash',
    isBackground: isMonitor || a.run_in_background === true,
    status: 'running', exitCode: -1, startedAt: at, endedAt: 0, endsWithOwner: false,
  }
}

// What a shell call's result says: started in the background (it keeps
// running until its notification), or finished, with its exit code when the
// error text leads with one.
function settled(row: ShellRow, result: ToolCallResult | undefined, at: number): ShellRow {
  if (!result || result.deny !== undefined) return { ...row, status: 'stopped', endedAt: at }
  const r = typeof result.result === 'object' && result.result ? result.result as Record<string, unknown> : {}
  const taskId = str(r.backgroundTaskId) || str(r.taskId)
  if (!result.isError && taskId) {
    return { ...row, taskId, isBackground: true, endsWithOwner: r.backgroundEndsWithFinalResponse === true }
  }
  const code = str(result.text).match(/^Exit code (-?\d+)/)?.[1]
  const exitCode = code === undefined ? (result.isError ? -1 : 0) : Number(code)
  const status = r.interrupted === true ? 'stopped' : result.isError ? 'failed' : 'ok'
  return { ...row, status, exitCode, endedAt: at }
}

// A shell that keeps running opens the pane the way a helper does: a background
// command or a monitor. A quick foreground command does not, or the pane would
// open on every ls.

function opensPane(e: ToolCallInput): boolean {
  const a = e as unknown as Record<string, unknown>
  return e.tool === 'Monitor' || a.run_in_background === true
}

async function startShell($: EngineInterface, id: string, e: ToolCallInput, at: number) {
  await update($, shells, all => pruned({ ...all, [id]: newShell(id, e, at) }))
}

async function settleShell($: EngineInterface, id: string, result: ToolCallResult | undefined, at: number) {
  await update($, shells, all => {
    const row = all[id]
    return row ? pruned({ ...all, [id]: settled(row, result, at) }) : all
  })
}

// A background task's notification ends the shell it names, by task id or call id.
async function noteShells($: EngineInterface, body: string, at: number) {
  const note = parseNote(body)
  if (!note) return
  await update($, shells, all => pruned(Object.fromEntries(Object.values(all).map(row => {
    const isIt = row.status === 'running'
      && ((note.taskId !== '' && row.taskId === note.taskId) || (note.toolUseId !== '' && row.id === note.toolUseId))
    return [row.id, isIt ? { ...row, status: note.status, exitCode: note.exitCode, endedAt: at } : row]
  }))))
}

// A helper's final answer ends the background commands that die with it.
async function endOwnedShells($: EngineInterface, owner: string, at: number) {
  await update($, shells, all => pruned(Object.fromEntries(Object.values(all).map(row => [
    row.id,
    row.owner === owner && row.status === 'running' && row.endsWithOwner ? { ...row, status: 'stopped', endedAt: at } : row,
  ]))))
}

// One redraw a second while anything runs, and through the band's grace after,
// so the timers move and the band goes away; none when idle.
async function tick($: EngineInterface) {
  // The same clock the start and end times come from, so tests can move it.
  const t = await $.clock.now()
  await update($, now, () => t)
  const all = Object.values(await read($, agents))
  const isShellRunning = Object.values(await read($, shells)).some(r => r.status === 'running')
  if (!isBandShown(batchOf(all), t) && !isShellRunning && ticker) {
    ticker.cancel()
    ticker = undefined
  }
}

async function togglePrompt($: EngineInterface, id: string) {
  await update($, openPrompts, ids => ids.includes(id) ? ids.filter(i => i !== id) : [...ids, id])
}

function wake($: EngineInterface) {
  if (!ticker) ticker = $.clock.every(1000, () => tick($))
}

async function openPane($: EngineInterface) {
  await $.ui.open({ id: PANE, title: 'Agents' })
}

async function openChecklist($: EngineInterface) {
  await $.ui.open({ id: CHECKLIST_PANE, title: 'Checklist' })
}

// Opening an open pane does not raise it, so a pane already up before the
// conversation's first prompt (/agents-panel typed first, a helper that started
// first) is closed and opened again, which makes it the newest.
async function openInFront($: EngineInterface) {
  let isUp = false
  try {
    isUp = (await $.ui.panes()).some(pane => pane.id === PANE)
  } catch {}
  if (isUp) {
    try {
      await $.ui.close({ id: PANE })
    } catch {}
  }
  await openPane($)
}

// Drops every card, shell and the main row: what an earlier conversation left.
async function forget($: EngineInterface) {
  epoch++
  await update($, agents, () => ({}))
  await update($, shells, () => ({}))
  await update($, main, () => ({ ...IDLE, lastPrompt: '', lastPromptAt: 0, turnAt: 0 }))
  await update($, hiddenIds, () => [])
  await update($, openPrompts, () => [])
  await update($, hasPrompted, () => false)
  await update($, checklist, () => [])
}

// A /clear or a resume keeps the process, and so this state, but starts another
// conversation under a new id, and no session.start fires for it. session.end
// resets at once; this is the fallback for a switch it did not see (a hot
// reload in between). Only the main loop's events ask: a helper's hook may read
// its own id. The decision is made inside one update, so of two events that
// race only one sees the old id and drops.
async function fresh($: EngineInterface, agentId?: string) {
  if (agentId) return
  // Taken before the id is read: a /clear anywhere from here to the end of
  // the load below makes the loaded list another conversation's.
  let at = epoch
  let id = ''
  try {
    id = await $.session.id()
  } catch {
    return
  }
  let moved = false
  let adopted = false
  await update($, sessionId, was => {
    moved = was !== '' && was !== id
    adopted = was !== id
    return id
  })
  if (moved) {
    await forget($)
    at = epoch
  }
  // A conversation seen for the first time (a start, a resume, a /clear) shows
  // the task list Claude Code saved for it, if any.
  if (adopted) {
    const saved = await savedChecklist($, id)
    if (saved.length && at === epoch) await update($, checklist, () => saved)
  }
}

export const register: Register = (on, options) => {
  // The two switches in plugin.json's userConfig. The pane is on unless switched
  // off; the band above the prompt is off unless switched on, since the same
  // bar is at the top of the pane.
  const showPane = options.showPane !== false
  const showBand = options.showBand === true
  // Both off: nothing draws this mod's data, so no hook watches, reads or times
  // anything. A switch change reloads the mod, which cancels the old timer.
  const isTracking = showPane || showBand

  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'agents-panel',
      description: 'Show the Agents pane: what each helper is doing, its tokens, cost and time',
    })
    const result = await next(e)
    if (!isTracking) return result
    await fresh($)
    try {
      window = (await $.session.usage()).context.window || window
    } catch {}
    // Agents already running when the mod loaded have no token history; show them anyway.
    try {
      const at = await $.clock.now()
      for (const info of await $.agent.list()) {
        await update($, agents, all => all[info.id] ? all : {
          ...all,
          [info.id]: {
            ...blank(info.id, at),
            description: info.description || 'helper',
            type: info.type,
            status: statusOf(info.status),
          },
        })
      }
      wake($)
    } catch {}
    return result
  })

  on('command.run', { command: 'agents-panel' }, async $ => {
    if (!showPane) {
      return { text: 'The Agents pane is switched off. Turn "Show the Agents and Checklist panes" back on in /config.' }
    }
    // Checklist first, then Agents made the newest, so Agents is in front even
    // when it was already open (opening an open pane does not raise it).
    await openChecklist($)
    await openInFront($)
    return { text: 'Agents pane opened.' }
  })

  // A /clear or a resume ends this conversation while the process goes on: drop
  // its work now, so the pane and band never show it in the next one.
  on('session.end', async ($, e, next) => {
    if (e.reason === 'clear' || e.reason === 'resume') {
      try {
        await forget($)
        // '' is "not known yet": the next event adopts the new id without dropping.
        await update($, sessionId, () => '')
      } catch {}
    }
    return next(e)
  })

  on('agent.spawn', async ($, e, next) => {
    if (!isTracking) return next(e)
    await fresh($, e.parentAgentId)
    const result = await next(e)
    if (result.agentId) {
      const id = result.agentId
      const at = await $.clock.now()
      await update($, agents, all => ({
        ...all,
        [id]: {
          ...blank(id, at),
          description: e.description || 'helper',
          type: e.subagentType,
          model: result.model,
          prompt: e.prompt,
        },
      }))
      wake($)
      if (showPane) void openPane($)
    }
    return result
  })

  // turn.step streams: forward every chunk untouched, then read the finished response.
  on('turn.step', async function* ($, e, next) {
    if (!isTracking) return yield* next(e)
    await fresh($, e.agentId)
    const result = yield* next(e)
    const at = await $.clock.now()
    if (e.agentId) {
      await edit($, e.agentId, card => say(card, result.answer, at))
    } else {
      await update($, main, m => say(m, result.answer, at))
    }
    if (e.agentId && result.usage) {
      const u = result.usage
      const [pin, pout, pread, pwrite] = priceOf(u.model || e.model)
      const context = u.input_tokens + u.cache_read_input_tokens + u.cache_creation_input_tokens
      const cost = (u.input_tokens * pin + u.output_tokens * pout
        + u.cache_read_input_tokens * pread + u.cache_creation_input_tokens * pwrite) / 1_000_000
      await edit($, e.agentId, card => ({
        ...card,
        model: u.model || e.model || card.model,
        effort: e.effort === undefined ? card.effort : String(e.effort),
        steps: card.steps + 1,
        tokens: card.tokens + context + u.output_tokens,
        outTokens: card.outTokens + u.output_tokens,
        context,
        cost: card.cost + cost,
      }))
    }
    return result
  })

  // Every tool call of the session, main loop and helpers alike: what each loop
  // is doing, and every shell command (Bash, Monitor) from start to end.
  on('tool.call', async ($, e, next) => {
    if (!isTracking) return next(e)
    await fresh($, e.agentId)
    const callEpoch = epoch
    const at = await $.clock.now()
    // A helper the pane does not know (one of an earlier conversation) gets no row.
    const known = await isKnown($, e.agentId)
    const fields = e as unknown as Record<string, unknown>
    const isShell = (e.tool === 'Bash' || e.tool === 'Monitor') && known
    const id = e.tool_use_id || `${e.tool}-${at}-${Math.random().toString(36).slice(2, 8)}`
    await beginCall($, e, at)
    if (isShell) {
      await startShell($, id, e, at)
      wake($)
      if (showPane && opensPane(e)) void openPane($)
    }
    let result: ToolCallResult | undefined
    try {
      result = await next(e)
      return result
    } finally {
      const end = await $.clock.now()
      await endCallOn($, e, result, end, callEpoch)
      if (isShell) await settleShell($, id, result, end)
    }
  })

  // The main loop's turn: from its start to its end the main row says Thinking.
  // turn.complete fires on every end (an answer, an interrupt, a refusal, an
  // error), so the state cannot stay on.
  on('turn.start', async ($, e, next) => {
    if (isTracking && !e.agentId) {
      await fresh($)
      const at = await $.clock.now()
      await update($, main, m => ({ ...m, turnAt: at }))
    }
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    if (!isTracking) return next(e)
    await fresh($, e.agentId)
    if (!e.agentId) await update($, main, m => ({ ...m, turnAt: 0 }))
    if (e.agentId) {
      const at = await $.clock.now()
      const status = e.isAborted ? 'stopped' : e.reason === 'error' || e.reason === 'refusal' ? 'failed' : 'done'
      await edit($, e.agentId!, card => ({ ...card, status, endedAt: at, lastTool: '' }))
      await endOwnedShells($, e.agentId, at)
    }
    return next(e)
  })

  // The owner's own prompts, and background tasks' notifications that end a shell.
  on('prompt.submit', async ($, e, next) => {
    if (!isTracking) return next(e)
    await fresh($)
    const at = await $.clock.now()
    const kind = e.origin.kind
    let opensNow = false
    if ((kind === 'composer' || kind === 'bridge') && !e.isMeta) {
      const line = fit(oneLine(e.text), 300)
      if (line) await update($, main, m => ({ ...m, lastPrompt: line, lastPromptAt: at }))
      if (e.text.trim()) {
        // The conversation's first prompt opens the pane, so the tab is there from
        // the start. Only the first: a pane the owner closes stays closed.
        await update($, hasPrompted, was => {
          opensNow = !was
          return true
        })
      }
    }
    if (kind === 'task-notification') {
      await noteShells($, e.text, at)
    }
    const result = await next(e)
    // Opened after the plugins beneath, so this is the newest pane of the first
    // prompt: the surface shows the newest opened pane, and this one should be
    // the one in front when a session starts. The other mods
    // open theirs before their next(e). Re-opening an open pane does not raise it,
    // so only the order of the opens decides.
    if (opensNow && showPane) {
      await openChecklist($)
      await openInFront($)
    }
    return result
  }).catch(($, e, next) => next(e))

  // A notification delivered into a helper's loop reaches it as a row, not a prompt.
  on('session.append', async ($, e, next) => {
    if (!isTracking) return next(e)
    await fresh($, e.agentId)
    if (e.origin.kind === 'task-notification') {
      const body = e.message.content
        .map(b => (b as { type: string; text?: unknown }).type === 'text' ? str((b as { text?: unknown }).text) : '')
        .join('\n')
      const at = await $.clock.now()
      await noteShells($, body, at)
    }
    return next(e)
  }).catch(($, e, next) => next(e))

  // The progress band above the prompt: shown while helpers run, and for the
  // grace after the last one ends. Every figure on it is an estimate.
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (!showBand || e.props.hasSurvey) return next(e)
    const all = Object.values(await read($, agents))
    const hidden = await read($, hiddenIds)
    const t = Math.max(await read($, now), await $.clock.now())
    const batch = batchOf(all)
    const isHidden = all.length > 0 && all.every(c => hidden.includes(c.id))
    if (isHidden || !isBandShown(batch, t)) return next(e)

    const { Box, Text, Button } = $.ui.resolve(e)
    const { est, isRunning, title, pct, eta, count, label } = barOf(batch, all, t)
    // Border and padding take 4 cells, the five gaps 5, the Hide button 8.
    const cols = e.props.bodyColumns || 60
    const fixed = 4 + 5 + 8 + title.length + pct.length + eta.length + count.length
    const track = Math.max(14, cols - fixed)
    const filled = filledOf(track, est.percent, label)

    return (
      <Box borderStyle="round" borderColor={BAND_ORANGE} paddingX={1} gap={1} alignItems="center">
        <Text color={isRunning ? BAND_ORANGE : 'success'} bold>{title}</Text>
        <Box>
          <Text color="#ffffff" backgroundColor={PILL_PURPLE} bold>{label.padEnd(filled)}</Text>
          {track > filled && <Text backgroundColor={TRACK_DARK}>{' '.repeat(track - filled)}</Text>}
        </Box>
        <Text bold>{pct}</Text>
        <Text dimColor>{eta}</Text>
        <Text color={BAND_ORANGE}>{count}</Text>
        <Button key="hide" label="Hide" onPress={() => hideBand($)} />
      </Box>
    )
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const els = $.ui.resolve(e)
    const { Box, Text, Button } = els
    if (!showPane) {
      return <Text dimColor>The Agents pane is switched off in /config.</Text>
    }
    const all = Object.values(await read($, agents)).sort((a, b) => a.startedAt - b.startedAt)
    const byId = Object.fromEntries(all.map(c => [c.id, c]))
    const collapsed = await read($, isCollapsed)
    const mainRow = await read($, main)
    const shellRows = Object.values(await read($, shells))
    const shellsCollapsed = await read($, isShellsCollapsed)
    const opened = await read($, openPrompts)
    const t = Math.max(await read($, now), await $.clock.now())
    // The pane's padding takes 2 cells; a card's text sits right of its crab.
    const cols = Math.max(20, (e.props?.bodyColumns ?? 40) - 2)
    const textCols = Math.max(12, cols - CRAB_COLS - 1)
    // The terminal alone draws a Raster and alone lacks Svg; the table answers
    // `in` for every name, so the surface decides.
    const Raster = e.surface === 'terminal' && 'Raster' in els ? els.Raster : undefined
    const Svg = e.surface !== 'terminal' && 'Svg' in els ? els.Svg : undefined

    const running = all.filter(c => c.status === 'running')
    const finished = all.filter(c => c.status !== 'running')
    const liveShells = shellRows.filter(r => r.status === 'running').sort((a, b) => a.startedAt - b.startedAt)
    const doneShells = shellRows.filter(r => r.status !== 'running').sort((a, b) => b.endedAt - a.endedAt)
    const sum = (f: (c: AgentCard) => number) => all.reduce((n, c) => n + f(c), 0)

    const tile = (label: string, value: string) => (
      <Box flexDirection="column" borderStyle="round" borderDimColor paddingX={1} flexGrow={1}>
        <Text dimColor>{label}</Text>
        <Text bold>{value}</Text>
      </Box>
    )

    const crab = (c: AgentCard) => {
      const hat = hatOf(c.type, c.description)
      const px = spriteOf(hat)
      const alt = `${hat.role} crab`
      if (Raster) return <Raster key={`crab-${c.id}`} columns={CRAB_COLS} rows={CRAB_ROWS} cells={rasterCells(px)} />
      if (Svg) return <Svg source={svgOf(px)} alt={alt} width={CRAB_COLS * 3} height={CRAB_COLS * 3} />
      return <Text dimColor>{alt}</Text>
    }

    const shellRow = (r: ShellRow) => {
      const mark = r.status === 'running' ? '…' : r.status === 'ok' ? '✓' : r.status === 'failed' ? '✗' : '■'
      const markColor = r.status === 'running' ? BAND_ORANGE : r.status === 'ok' ? 'success' : 'error'
      const owner = r.owner === 'main' ? 'main' : byId[r.owner]?.description ?? 'helper'
      const where = r.kind === 'monitor' ? 'monitor' : r.isBackground ? 'background' : 'foreground'
      const code = r.exitCode >= 0 ? ` (exit ${r.exitCode})` : ''
      const state = r.status === 'running'
        ? `running ${span(t - r.startedAt)}`
        : `${r.status}${code} · took ${span(r.endedAt - r.startedAt)} · ${span(t - r.endedAt)} ago`
      return (
        <Box key={`shell-${r.id}`} flexDirection="column">
          <Text wrap="truncate-end"><Text color={markColor}>{mark}</Text> {fit(r.description, cols - 2)}</Text>
          <Text dimColor wrap="truncate-end">{withTail(`  ${owner}`, ` · ${where} · ${state}`, cols)}</Text>
        </Box>
      )
    }

    const card = (c: AgentCard) => {
      const color = hatOf(c.type, c.description).color
      const elapsed = (c.endedAt || t) - c.startedAt
      const ctxWindow = window
      const pct = c.context ? Math.max(1, Math.round((100 * c.context) / ctxWindow)) : 0
      const contextLine = `Context ${short(c.context)} (${pct}% of ${short(window)}) · cost ${money(c.cost)}`
      const timeLine = `Time ${clock(elapsed)} · ${plural(c.tools, 'tool call')} · ${plural(c.steps, 'model call')}`
      const mark = c.status === 'done' ? '✓' : c.status === 'failed' ? '✗' : c.status === 'stopped' ? '■' : '…'
      const markColor = c.status === 'done' ? 'success' : c.status === 'running' ? color : 'error'
      const p = progressOf(c, all, t)
      const filled = Math.round(textCols * p.share)
      const bar = '━'.repeat(filled) + '─'.repeat(textCols - filled)
      const [head, tail] = doingNow(c, t)
      const isOpen = opened.includes(c.id)
      const asked = oneLine(c.prompt)
      const preview = asked.length > PROMPT_PREVIEW ? `${asked.slice(0, PROMPT_PREVIEW)}…` : asked
      return (
        <Box key={c.id} flexDirection="row" gap={1} marginTop={1}>
          <Box flexDirection="column" width={CRAB_COLS} flexShrink={0}>{crab(c)}</Box>
          <Box flexDirection="column" flexGrow={1}>
            <Box justifyContent="space-between">
              <Text bold wrap="truncate-end">{fit(c.description, textCols - 2)}</Text>
              <Text color={markColor}> {mark}</Text>
            </Box>
            <Text wrap="truncate-end">
              <Text color={color}>{c.type}</Text>
              <Text dimColor> {modelName(c.model)}{c.effort ? ` · ${c.effort}` : ''}</Text>
            </Text>
            <Text wrap="truncate-end">{head ? withTail(`▶ ${head}`, tail, textCols) : '▶ starting'}</Text>
            <Text wrap="truncate-end" color={color}>{withTail(p.label, '', textCols)}</Text>
            <Text color={color} dimColor={c.status !== 'running' && c.status !== 'done'}>{bar}</Text>
            <Text dimColor wrap="truncate-end">{fit(`Tokens ${short(c.tokens)} total · ↓${short(c.outTokens)} output`, textCols)}</Text>
            <Text dimColor wrap="truncate-end">{fit(contextLine, textCols)}</Text>
            <Text dimColor wrap="truncate-end">{fit(timeLine, textCols)}</Text>
            {asked ? <Text dimColor>Asked: {isOpen ? c.prompt : preview}</Text> : null}
            {asked.length > PROMPT_PREVIEW && (
              <Button
                key={`prompt-${c.id}`}
                plain
                label={isOpen ? '▾ Hide the prompt' : '▸ Show the whole prompt'}
                onPress={() => togglePrompt($, c.id)}
              />
            )}
            {c.recent.length > 0 && <Text dimColor>Recent</Text>}
            {c.recent.map((a, i) => (
              <Text key={`recent-${c.id}-${i}`} dimColor wrap="truncate-end">{withTail(`  ${a.label}`, ` · ${span(t - a.at)} ago`, textCols)}</Text>
            ))}
          </Box>
        </Box>
      )
    }

    // A row stored by an older version has no turnAt, which reads as no turn running.
    const mainState = mainStateOf(mainRow, running.length, liveShells.length)
    const isMainWorking = mainRow.active > 0 || !!mainRow.turnAt
    // Under the state, what it did last; a call in flight is the state itself.
    const [mainHead, mainTail] = mainRow.active > 0 ? ['', ''] : doingNow(mainRow, t)
    const mainLast = mainRow.doing ? 'last action' : 'said'
    const promptTail = mainRow.lastPrompt ? `" · ${span(t - mainRow.lastPromptAt)} ago` : ''

    // The helpers' progress bar, at the top of the pane: on
    // two lines, so it fits a narrow pane, while the band's rules show it.
    const batch = batchOf(all)
    const helpersBar = () => {
      const b = barOf(batch, all, t)
      // The border and padding take 4 cells.
      const track = Math.max(10, cols - 4)
      const filled = filledOf(track, b.est.percent, b.label)
      return (
        <Box key="helpers-bar" flexDirection="column" borderStyle="round" borderColor={BAND_ORANGE} paddingX={1} marginTop={1}>
          <Text wrap="truncate-end">
            <Text color={b.isRunning ? BAND_ORANGE : 'success'} bold>{b.title}</Text>
            <Text bold> {b.pct}</Text>
            <Text dimColor> · {b.eta}</Text>
            <Text color={BAND_ORANGE}> {b.count}</Text>
          </Text>
          <Box>
            <Text color="#ffffff" backgroundColor={PILL_PURPLE} bold>{fit(b.label, track).padEnd(filled)}</Text>
            {track > filled && <Text backgroundColor={TRACK_DARK}>{' '.repeat(track - filled)}</Text>}
          </Box>
        </Box>
      )
    }

    return (
      <Box flexDirection="column" paddingX={1}>
        <Text bold>{fit(`${plural(running.length, 'agent')} · ${plural(liveShells.length, 'shell')} running`, cols)}</Text>
        {isBandShown(batch, t) && helpersBar()}
        <Box flexDirection="column" marginTop={1}>
          <Text wrap="truncate-end" color={BAND_ORANGE} bold>● Main · Orchestrator</Text>
          <Text wrap="truncate-end" bold color={isMainWorking ? BAND_ORANGE : undefined}>{fit(mainState, cols)}</Text>
          {mainHead ? <Text dimColor wrap="truncate-end">{withTail(`${mainLast}: ${mainHead}`, mainTail, cols)}</Text> : null}
          {mainRow.lastPrompt ? <Text dimColor wrap="truncate-end">{withTail(`last "${mainRow.lastPrompt}`, promptTail, cols)}</Text> : null}
        </Box>
        <Box flexDirection="column" marginTop={1}>
          {shellRows.length === 0
            ? <Text dimColor>No shell commands yet.</Text>
            : <Text bold>Shells · {liveShells.length} running</Text>}
          {liveShells.map(shellRow)}
          {doneShells.length > 0 && (
            <Button
              key="shells-toggle"
              plain
              label={`${shellsCollapsed ? '▸' : '▾'} Finished shells · ${doneShells.length}`}
              onPress={() => update($, isShellsCollapsed, v => !v)}
            />
          )}
          {!shellsCollapsed && doneShells.map(shellRow)}
        </Box>
        {all.length === 0 && (
          <Box marginTop={1}>
            <Text dimColor>No helper agents in this session yet.</Text>
          </Box>
        )}
        {all.length > 0 && (
          <Box gap={1} marginTop={1}>
            {tile('Cost', money(sum(c => c.cost)))}
            {tile('Tokens', short(sum(c => c.tokens)))}
            {tile('Time', clock((running.length ? t : Math.max(...all.map(c => c.endedAt || c.startedAt))) - Math.min(...all.map(c => c.startedAt))))}
          </Box>
        )}
        {running.length > 0 && <Text bold>Running · {running.length}</Text>}
        {running.map(card)}
        {finished.length > 0 && (
          <Box marginTop={1}>
            <Button
              key="toggle"
              plain
              label={`${collapsed ? '▸' : '▾'} Finished · ${finished.length}`}
              onPress={() => update($, isCollapsed, v => !v)}
            />
          </Box>
        )}
        {!collapsed && finished.map(card)}
        {all.length > 0 && <Text dimColor>Cost is approximate: list prices times the tokens each helper used.</Text>}
      </Box>
    )
  })

  // The main session's own task list: one heading per group, one line per step
  // (check mark done, ⏳ running, ☐ to do; the owner's steps start "You:"), then the
  // three-line footer worked out from the same rows.
  on('ui.render', { component: 'Pane', requestId: CHECKLIST_PANE }, async ($, e) => {
    const { Box, Text } = $.ui.resolve(e)
    if (!showPane) {
      return <Text dimColor>The Checklist is switched off in /config ("Show the Agents and Checklist panes").</Text>
    }
    const list = await read($, checklist)
    if (list.length === 0) {
      return (
        <Box flexDirection="column" paddingX={1}>
          <Text dimColor>No checklist yet in this session.</Text>
        </Box>
      )
    }
    const foot = checklistFooter(list)
    const line = (step: ChecklistStep) => {
      const isDone = step.status === 'completed'
      const isRunning = step.status === 'in_progress'
      const mark = isDone ? '✔' : isRunning ? '⏳' : '☐'
      const color = isDone ? 'success' : isRunning ? BAND_ORANGE : undefined
      return (
        <Text key={`step-${step.id}`}>
          <Text color={color} bold>{mark} </Text>
          {step.isOwners && <Text bold color={isDone ? undefined : BAND_ORANGE}>You: </Text>}
          <Text>{isRunning && step.active ? step.active : step.title}</Text>
        </Text>
      )
    }
    return (
      <Box flexDirection="column" paddingX={1}>
        {checklistGroups(list).map((g, i) => (
          <Box key={`group-${i}`} flexDirection="column" marginTop={i === 0 ? 0 : 1}>
            {g.heading ? <Text bold>{g.heading}</Text> : null}
            {g.steps.map(line)}
          </Box>
        ))}
        <Box flexDirection="column" marginTop={1}>
          <Text bold>{foot.done}</Text>
          <Text>{foot.now}</Text>
          <Text>{foot.you}</Text>
        </Box>
      </Box>
    )
  })
}
