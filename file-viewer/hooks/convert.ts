// Pure text helpers for the file viewer: no engine calls, so tests run them
// directly.
//
// linkify: turns the .html, .md, .py, .sh, .json and .ts file paths in a reply into file: links a
//   Markdown element can answer (the engine draws https:, http: and file:
//   targets as links).
// htmlToMarkdown: a reader view of an HTML page (headings, paragraphs, lists,
//   tables, links, code), drawn as text in the terminal.

export const MAX_TEXT = 90_000

// File types a link in a reply opens in the viewer.
const EXT = '(?:md|markdown|html?|py|sh|json|ts)'
const FILE_EXT_RE = new RegExp(`\\.${EXT}$`, 'i')

export type LinkContext = { cwd: string; home: string }

export function kindOf(path: string): 'md' | 'html' | 'text' {
  if (/\.html?$/i.test(path)) return 'html'
  if (/\.(?:md|markdown)$/i.test(path)) return 'md'
  return 'text'
}

// The absolute paths a piece of selected text may name, best guess first:
// the whole selection (wrapped lines joined), then each path-like word in it.
// Any file type; the caller checks which one exists.
export function selectionPaths(text: string, ctx: LinkContext): string[] {
  const clean = (s: string) =>
    s
      .trim()
      .replace(/^file:\/\//i, '')
      .replace(/^[`'"<([{]+/, '')
      .replace(/[`'">)\]}.,;:!?]+$/, '')
  const tries = [
    text.replace(/\s*\n\s*/g, ''),
    text.trim(),
    ...text.split(/[\s`'"<>()[\]{}|,;]+/).filter(w => /[\w~]/.test(w) && /[/.]/.test(w)),
  ]
  const out: string[] = []
  for (const t of tries) {
    let p = clean(t)
    try {
      p = decodeURIComponent(p)
    } catch {
      // not URL-encoded; keep as written
    }
    if (!p || p.length > 1024 || p.includes('\n')) continue
    const absolute = toAbsolute(p, ctx)
    if (absolute && absolute !== '/' && !out.includes(absolute)) out.push(absolute)
  }
  return out
}

export function isViewable(path: string): boolean {
  return FILE_EXT_RE.test(stripFragment(path))
}

export function dirOf(path: string): string {
  const i = path.lastIndexOf('/')
  return i <= 0 ? '/' : path.slice(0, i)
}

export function baseName(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1)
}

function stripFragment(path: string): string {
  return path.replace(/[?#].*$/, '')
}

// Resolves "~/x", "/x", "x" and "../x" to an absolute path; '' when there is
// nothing to resolve against ("~" with no home known, a relative name with no base).
export function toAbsolute(path: string, ctx: LinkContext): string {
  let p = stripFragment(path)
  if (p.startsWith('~/')) {
    if (!ctx.home) return ''
    p = ctx.home + p.slice(1)
  } else if (!p.startsWith('/')) {
    if (!ctx.cwd) return ''
    p = `${ctx.cwd.replace(/\/+$/, '')}/${p}`
  }
  const out: string[] = []
  for (const part of p.split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') out.pop()
    else out.push(part)
  }
  return `/${out.join('/')}`
}

export function toHref(absolute: string): string {
  return `file://${encodeURI(absolute).replace(/\(/g, '%28').replace(/\)/g, '%29')}`
}

// The absolute path a pressed link names, or '' when it names no viewable file.
export function fromHref(href: string, ctx: LinkContext): string {
  let target = href.trim()
  if (/^file:\/\//i.test(target)) {
    target = target.slice('file://'.length)
    try {
      target = decodeURIComponent(stripFragment(target))
    } catch {
      return ''
    }
  } else if (/^[a-z][a-z0-9+.-]*:/i.test(target)) {
    return ''
  }
  const absolute = toAbsolute(target, ctx)
  return absolute && isViewable(absolute) ? absolute : ''
}

// One pass over the non-code parts of the text, left to right. Order of the
// alternatives matters: a code span or a whole markdown link or URL is taken
// before a bare path can match inside it.
const TOKEN_RE = new RegExp(
  [
    '(`[^`\\n]+`)', // 1: inline code
    '(\\[[^\\]\\n]*\\]\\((?:<[^>\\n]+>|[^)\\s]+)\\))', // 2: markdown link
    '((?:https?|file):\\/\\/[^\\s<>()\\[\\]`]+)', // 3: URL
    `((?<![\\w/.~-])~?\\/[^\\s<>()\\[\\]\`'"|]*?\\.${EXT}(?![\\w/-]))`, // 4: absolute or ~ path
    `((?<![\\w/.~:-])[\\w][\\w.\\-]*(?:\\/[\\w.\\-]+)*\\.${EXT}(?![\\w/-]))`, // 5: relative name
  ].join('|'),
  'gi',
)

// A name before the dot: a bare `.md` or `.py` names a file type, not a file.
const PATH_ONLY_RE = new RegExp(`^~?[^\\s\`]*[\\w~-]\\.${EXT}(?:#[^\\s\`]*)?$`, 'i')

function linkPart(text: string, ctx: LinkContext, hrefs: Set<string>): string {
  return text.replace(TOKEN_RE, (whole, code, mdLink, url, absPath, relPath) => {
    if (code) {
      const inner = code.slice(1, -1).trim()
      if (!PATH_ONLY_RE.test(inner) || /^[a-z]+:/i.test(inner)) return whole
      const absolute = toAbsolute(inner, ctx)
      if (!absolute) return whole
      const href = toHref(absolute)
      hrefs.add(href)
      return `[${inner}](${href})`
    }
    if (mdLink) {
      const m = /^\[([^\]]*)\]\((?:<([^>]+)>|([^)\s]+))\)$/.exec(mdLink)
      if (!m) return whole
      const label = m[1] ?? ''
      const target = m[2] ?? m[3] ?? ''
      if (/^https?:/i.test(target) || !isViewable(target)) return whole
      const absolute = /^file:/i.test(target) ? fromHref(target, ctx) : toAbsolute(target, ctx)
      if (!absolute) return whole
      const href = toHref(absolute)
      hrefs.add(href)
      return `[${label}](${href})`
    }
    if (url) {
      if (!/^file:/i.test(url)) return whole
      const absolute = fromHref(url, ctx)
      if (!absolute) return whole
      const href = toHref(absolute)
      hrefs.add(href)
      return `[${absolute}](${href})`
    }
    const path: string = absPath || relPath
    const absolute = toAbsolute(path, ctx)
    if (!absolute) return whole
    const href = toHref(absolute)
    hrefs.add(href)
    return `[${path}](${href})`
  })
}

// Returns the text with every viewable file path as a file: link, and the hrefs
// made (what `pressableLinks` lists). Fenced code blocks keep their text as written.
export function linkify(text: string, ctx: LinkContext): { text: string; hrefs: string[] } {
  const hrefs = new Set<string>()
  const lines = text.split('\n')
  const out: string[] = []
  let fence = ''
  let chunk: string[] = []
  const flush = () => {
    if (chunk.length) out.push(linkPart(chunk.join('\n'), ctx, hrefs))
    chunk = []
  }
  for (const line of lines) {
    const m = /^\s{0,3}(`{3,}|~{3,})/.exec(line)
    if (fence) {
      out.push(line)
      if (m && m[1]![0] === fence[0] && m[1]!.length >= fence.length) fence = ''
      continue
    }
    if (m) {
      flush()
      fence = m[1]!
      out.push(line)
      continue
    }
    chunk.push(line)
  }
  flush()
  return { text: out.join('\n'), hrefs: [...hrefs] }
}

// ---------------------------------------------------------------- HTML

const ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', mdash: '-',
  ndash: '-', hellip: '...', rsquo: "'", lsquo: "'", rdquo: '"', ldquo: '"',
  bull: '*', middot: '·', copy: '(c)', reg: '(R)', trade: '(TM)', times: 'x',
  larr: '←', rarr: '→', uarr: '↑', darr: '↓', harr: '↔', check: '✓',
  laquo: '«', raquo: '»', deg: '°', shy: '', zwj: '', zwnj: '', lrm: '', rlm: '',
}

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z][a-z0-9]*);/gi, (whole, name: string) => {
    if (name[0] === '#') {
      const code = name[1] === 'x' || name[1] === 'X' ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10)
      try {
        return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : whole
      } catch {
        return whole
      }
    }
    const v = ENTITIES[name.toLowerCase()]
    return v === undefined ? whole : v
  })
}

type Buf = { out: string; nl: number }
type Frame =
  | { kind: 'root'; buf: Buf }
  | { kind: 'a'; buf: Buf; href: string }
  | { kind: 'cell'; buf: Buf }
  | { kind: 'table'; buf: Buf; rows: string[][] }

const BLOCK_2 = new Set(['p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'pre', 'blockquote', 'table', 'figure', 'details', 'dl', 'fieldset', 'form', 'section', 'article', 'header', 'footer', 'main', 'nav', 'aside'])
const INLINE_CLOSE = new Set(['b', 'strong', 'span', 'em', 'i', 'small', 'label', 'code', 'a'])
const INLINE_OPEN = new Set(['span', 'small', 'label'])
const BLOCK_1 = new Set(['div', 'li', 'tr', 'dt', 'dd', 'summary', 'figcaption', 'address', 'ul', 'ol', 'label', 'legend', 'caption'])

function attr(attrs: string, name: string): string {
  const m = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(attrs)
  return m ? decodeEntities(m[1] ?? m[2] ?? m[3] ?? '') : ''
}

function atLineStart(b: Buf): boolean {
  return b.out === '' || b.out.endsWith('\n') || b.nl > 0
}

function put(b: Buf, s: string) {
  if (!s) return
  if (b.nl > 0) {
    if (b.out !== '') b.out = b.out.replace(/[ \t]+$/, '') + '\n'.repeat(b.nl)
    b.nl = 0
  }
  b.out += s
}

function block(b: Buf, n: number) {
  if (b.out !== '') b.nl = Math.max(b.nl, n)
}

function oneLine(s: string): string {
  return s.replace(/\s*\n\s*/g, ' ').replace(/\|/g, '\\|').trim()
}

function renderTable(rows: string[][]): string {
  const kept = rows.filter(r => r.some(c => c !== ''))
  if (kept.length === 0) return ''
  const width = Math.max(...kept.map(r => r.length))
  const pad = (r: string[]) => [...r, ...Array(width - r.length).fill('')]
  const line = (r: string[]) => `| ${pad(r).join(' | ')} |`
  const [head, ...body] = kept
  return [line(head!), `|${' --- |'.repeat(width)}`, ...body.map(line)].join('\n')
}

// A reader view of an HTML page as markdown. `baseDir` resolves the page's
// relative links, so a link to another local page stays clickable.
export function htmlToMarkdown(html: string, baseDir: string): string {
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)
  const title = titleMatch ? oneLine(decodeEntities(titleMatch[1]!.replace(/<[^>]*>/g, ''))) : ''
  // Classes the page's own CSS sets to keep line breaks (white-space: pre):
  // what such an element holds is drawn as a code block, lines kept.
  const preClasses = new Set<string>()
  for (const sheet of html.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/gi)) {
    for (const rule of sheet[1]!.matchAll(/([^{}]+)\{([^}]*)\}/g)) {
      if (!/white-space\s*:\s*pre(?:-wrap|-line)?\b/i.test(rule[2]!)) continue
      for (const selector of rule[1]!.split(',')) {
        const last = selector.trim().split(/\s+/).pop() ?? ''
        for (const c of last.matchAll(/\.([\w-]+)/g)) preClasses.add(c[1]!)
      }
    }
  }
  const keepsLines = (name: string, attrs: string) =>
    name === 'pre' ||
    /white-space\s*:\s*pre/i.test(attr(attrs, 'style')) ||
    attr(attrs, 'class').split(/\s+/).some(c => preClasses.has(c))

  const body = html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style|noscript|template|svg|head|iframe|canvas|object)\b[\s\S]*?<\/\1\s*>/gi, '')
    .replace(/<!doctype[^>]*>/gi, '')

  const root: Frame = { kind: 'root', buf: { out: '', nl: 0 } }
  const stack: Frame[] = [root]
  const lists: Array<{ ordered: boolean; n: number }> = []
  // The element keeping lines, and how deep its own tag nests inside itself.
  let pre: { name: string; depth: number } | null = null
  // Set after an inline element closes; text straight after a span that
  // follows gets " · ", so side-by-side pieces (a header band) stay apart.
  let sep = false
  let hasH1 = false
  const top = () => stack[stack.length - 1]!
  const buf = () => top().buf
  const closeCell = () => {
    const f = top()
    if (f.kind !== 'cell') return
    stack.pop()
    const table = [...stack].reverse().find(x => x.kind === 'table')
    if (table && table.kind === 'table') {
      if (table.rows.length === 0) table.rows.push([])
      table.rows[table.rows.length - 1]!.push(oneLine(f.buf.out))
    }
  }

  const TAG_RE = /<\/?([a-zA-Z][a-zA-Z0-9]*)\b((?:[^>"']|"[^"]*"|'[^']*')*)>|([^<]+)|(<)/g
  let m: RegExpExecArray | null
  while ((m = TAG_RE.exec(body))) {
    const [whole, rawName, attrs = '', text, lone] = m
    if (text !== undefined || lone !== undefined) {
      const raw = decodeEntities(text ?? lone ?? '')
      const f = top()
      if (f.kind === 'table') continue
      if (pre) {
        put(f.buf, raw)
        continue
      }
      let s = raw.replace(/\s+/g, ' ')
      if (sep && /^[^\s.,;:!?)]/.test(s) && !atLineStart(f.buf)) put(f.buf, ' · ')
      sep = false
      if (atLineStart(f.buf) || f.buf.out.endsWith(' ')) s = s.replace(/^ /, '')
      put(f.buf, s)
      continue
    }
    const name = rawName!.toLowerCase()
    const closing = whole.startsWith('</')
    if (pre) {
      if (name === 'br') put(buf(), '\n')
      else if (name === pre.name && !closing) pre.depth++
      else if (name === pre.name && --pre.depth === 0) {
        pre = null
        if (!buf().out.endsWith('\n')) put(buf(), '\n')
        put(buf(), '```')
        block(buf(), 2)
      }
      continue
    }
    if (!closing && keepsLines(name, attrs)) {
      block(buf(), 2)
      put(buf(), '```\n')
      pre = { name, depth: 1 }
      sep = false
      continue
    }
    // A span opening straight after a word ("pushed it<span>62dbf205") is a
    // piece set beside it by the page's layout, not part of the word.
    sep = closing
      ? INLINE_CLOSE.has(name)
      : INLINE_OPEN.has(name) && (sep || /[\p{L}\p{N}*)\].:]$/u.test(buf().out))

    if (/^h[1-6]$/.test(name)) {
      if (!closing) {
        if (name === 'h1') hasH1 = true
        block(buf(), 2)
        put(buf(), `${'#'.repeat(Number(name[1]))} `)
      } else block(buf(), 2)
      continue
    }
    switch (name) {
      case 'br':
        put(buf(), '  \n')
        continue
      case 'hr':
        block(buf(), 2)
        put(buf(), '---')
        block(buf(), 2)
        continue
      case 'img': {
        const alt = attr(attrs, 'alt')
        if (alt) put(buf(), `[image: ${alt}]`)
        continue
      }
      case 'input': {
        if (/checkbox/i.test(attr(attrs, 'type'))) put(buf(), /\bchecked\b/i.test(attrs) ? '[x] ' : '[ ] ')
        continue
      }
      case 'code':
        put(buf(), '`')
        continue
      case 'strong':
      case 'b':
        put(buf(), '**')
        continue
      case 'em':
      case 'i':
        put(buf(), '*')
        continue
      case 'a':
        if (!closing) stack.push({ kind: 'a', buf: { out: '', nl: 0 }, href: attr(attrs, 'href') })
        else if (top().kind === 'a') {
          const f = stack.pop() as Extract<Frame, { kind: 'a' }>
          const label = oneLine(f.buf.out)
          put(buf(), linkFor(label, f.href, baseDir))
        }
        continue
      case 'ul':
      case 'ol':
        if (!closing) lists.push({ ordered: name === 'ol', n: 0 })
        else lists.pop()
        block(buf(), lists.length === 0 ? 2 : 1)
        continue
      case 'li':
        if (!closing) {
          block(buf(), 1)
          const list = lists[lists.length - 1]
          const indent = '  '.repeat(Math.max(0, lists.length - 1))
          if (list) list.n++
          put(buf(), `${indent}${list?.ordered ? `${list.n}.` : '-'} `)
        } else block(buf(), 1)
        continue
      case 'table':
        if (!closing) {
          block(buf(), 2)
          stack.push({ kind: 'table', buf: { out: '', nl: 0 }, rows: [] })
        } else {
          closeCell()
          if (top().kind === 'table') {
            const f = stack.pop() as Extract<Frame, { kind: 'table' }>
            put(buf(), renderTable(f.rows))
            block(buf(), 2)
          }
        }
        continue
      case 'tr':
        closeCell()
        if (!closing) {
          const table = [...stack].reverse().find(x => x.kind === 'table')
          if (table && table.kind === 'table') table.rows.push([])
        }
        continue
      case 'td':
      case 'th':
        closeCell()
        if (!closing && [...stack].some(x => x.kind === 'table')) stack.push({ kind: 'cell', buf: { out: '', nl: 0 } })
        continue
      case 'summary':
        put(buf(), '**')
        if (closing) block(buf(), 1)
        continue
    }
    if (BLOCK_2.has(name)) block(buf(), 2)
    else if (BLOCK_1.has(name)) block(buf(), 1)
  }
  while (stack.length > 1) {
    const f = stack.pop()!
    put(buf(), f.kind === 'table' ? renderTable(f.rows) : f.buf.out)
  }
  let out = root.buf.out
    .split('\n')
    .map(l => l.replace(/[ \t]+$/, ''))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/\*\*\s*\*\*/g, '')
    .trim()
  if (title && !hasH1) out = `# ${title}\n\n${out}`
  return cut(out)
}

function linkFor(label: string, href: string, baseDir: string): string {
  const text = label || href
  if (!href || href.startsWith('#') || /^javascript:/i.test(href)) return label
  if (/^(https?|mailto):/i.test(href)) return `[${text}](${href})`
  const absolute = /^file:/i.test(href)
    ? fromHref(href, { cwd: baseDir, home: '' })
    : toAbsolute(href, { cwd: baseDir, home: '' })
  if (!absolute) return label
  return `[${text}](${toHref(absolute)})`
}

export function cut(text: string): string {
  return text.length <= MAX_TEXT ? text : `${text.slice(0, MAX_TEXT)}\n\n*(cut here: the file is longer than the pane can draw. Use "Open in browser".)*`
}
