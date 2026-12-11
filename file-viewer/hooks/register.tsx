import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { ViewerPage } from '../types'
import { baseName, cut, dirOf, fromHref, htmlToMarkdown, kindOf, linkify, selectionPaths } from './convert'

// Click an .html, .md, .py, .sh, .json or .ts file link in a reply: the file opens rendered in the
// Viewer pane (markdown drawn as a reply is; HTML as a reader view of its
// headings, lists, tables and links), with back, source, reload and browser.
//
// How the click reaches the mod: a reply block holding such a path is drawn
// again by this mod as a Markdown element whose file links it answers
// (`onLinkPress`); the engine draws every other block as before. A plain click
// in the fullscreen terminal reaches the mod; a cmd, ctrl or alt click opens the
// link the engine's own way.
//
// A file name that is not a link: select it with the mouse, then type
// /file-viewer, press ctrl+x v, or press "Open selected" in the pane. Any
// file opens; one that is not .html or .md shows as code.

const PANE = 'file-viewer'
const TITLE = 'Viewer'
// Always shown at the foot of the tab, so the select-and-press route is visible.
const TIP = 'Tip: select any file name on screen, then press ctrl+x v (or type /file-viewer) to open it here.'
const history = atom({ plugin: 'file-viewer', key: 'history' } as const, [] as string[], { shape: 'history-1' })
const page = atom({ plugin: 'file-viewer', key: 'page' } as const, null as ViewerPage | null, { shape: 'page-1' })
const isSource = atom({ plugin: 'file-viewer', key: 'isSource' } as const, false)

// Where relative names and "~/" resolve. A reload runs session.start again,
// which sets both anew.
let cwd = ''
let home = ''

async function load($: EngineInterface, path: string): Promise<ViewerPage> {
  const kind = kindOf(path)
  try {
    const source = await $.fs.read(path)
    if (kind === 'text') return { path, kind, text: '', hrefs: [], source: cut(source) }
    const markdown = kind === 'html' ? htmlToMarkdown(source, dirOf(path)) : cut(source)
    const linked = linkify(markdown, { cwd: dirOf(path), home })
    return { path, kind, text: linked.text, hrefs: linked.hrefs, source: cut(source) }
  } catch (err) {
    return { path, kind, text: '', hrefs: [], source: '', error: err instanceof Error ? err.message : String(err) }
  }
}

async function show($: EngineInterface, path: string, push: boolean) {
  const next = await load($, path)
  await update($, page, () => next)
  await update($, isSource, () => false)
  if (push) await update($, history, list => (list[list.length - 1] === path ? list : [...list, path].slice(-50)))
  await $.ui.open({ id: PANE, title: TITLE, focus: true })
}

async function openHref($: EngineInterface, href: string) {
  const path = fromHref(href, { cwd, home })
  if (!path) {
    $.ui.toast(`This link is not a file the viewer opens (.html, .md, .py, .sh, .json, .ts): ${href}`)
    return
  }
  if (!(await $.fs.exists(path))) {
    $.ui.toast(`No such file: ${path}`)
    return
  }
  await show($, path, true)
}

// Opens the file the person last selected with the mouse. Returns false and
// shows a toast when the selection names no file.
async function openSelection($: EngineInterface): Promise<boolean> {
  const selected = await $.ui.selection()
  if (!selected || !selected.text.trim()) {
    $.ui.toast('Select a file name with the mouse first, then try again.')
    return false
  }
  for (const path of selectionPaths(selected.text, { cwd, home })) {
    try {
      if ((await $.fs.stat(path)).kind !== 'file') continue
    } catch {
      continue
    }
    await show($, path, true)
    return true
  }
  const shown = selected.text.trim().slice(0, 80)
  $.ui.toast(`No file found for "${shown}" (looked in ${cwd || 'the session folder'}).`)
  return false
}

async function goBack($: EngineInterface) {
  const list = await read($, history)
  if (list.length < 2) return
  const rest = list.slice(0, -1)
  await update($, history, () => rest)
  await show($, rest[rest.length - 1]!, false)
}

// The command that hands a file to its default app: macOS, then Linux, then
// Windows. If a command fails to start, the next one is tried.
const OPENERS: readonly (readonly string[])[] = [['open'], ['xdg-open'], ['cmd', '/c', 'start', '""']]

async function openOutside($: EngineInterface, path: string) {
  let reason = ''
  for (const opener of OPENERS) {
    let ran
    try {
      ran = await $.process.run([...opener, path])
    } catch (err) {
      reason = err instanceof Error ? err.message : String(err)
      continue
    }
    if (ran.exitCode !== 0) $.ui.toast(`Could not open it: ${ran.stderr.trim() || `exit ${ran.exitCode}`}`)
    return
  }
  $.ui.toast(`Could not open it: ${reason}`)
}

export const register: Register = (on, options) => {
  const isOn = options.showPane !== false

  on('session.start', async ($, e, next) => {
    cwd = e.cwd
    if (!isOn) return next(e)
    try {
      const { stdout } = await $.process.run(['printenv', 'HOME'])
      home = stdout.trim()
    } catch {
      home = ''
    }
    await $.command.register({
      name: 'file-viewer',
      description: 'Open a file in the Viewer pane: /file-viewer <path>, or select a file name and type /file-viewer',
    })
    return next(e)
  })

  on('command.run', { command: 'file-viewer' }, async ($, e) => {
    if (!isOn) return { text: 'The viewer is switched off. Turn "Open file links in the Viewer pane" back on in /config.' }
    const arg = e.args.trim().replace(/^["']|["']$/g, '')
    if (!arg) {
      const selected = await $.ui.selection()
      if (selected?.text.trim() && (await openSelection($))) return { text: 'Showing the selected file in the Viewer pane.' }
      await $.ui.open({ id: PANE, title: TITLE, focus: true })
      return { text: 'Viewer pane opened.' }
    }
    const path = fromHref(arg, { cwd, home })
    if (!path) {
      const any = selectionPaths(arg, { cwd, home })[0]
      if (!any) return { text: `Not a file path: ${arg}` }
      if (!(await $.fs.exists(any))) return { text: `No such file: ${any}` }
      await show($, any, true)
      return { text: `Showing ${any} in the Viewer pane.` }
    }
    if (!(await $.fs.exists(path))) return { text: `No such file: ${path}` }
    await show($, path, true)
    return { text: `Showing ${path} in the Viewer pane.` }
  })

  // ctrl+x v, at the prompt or in a pane: open the selected file name.
  on('ui.key', async ($, e, next) => {
    if (!isOn || e.key !== 'ctrl+x v') return next(e)
    await openSelection($)
    return {}
  })

  // A reply block with a file path in it: drawn again with its file links
  // answered here. A block with none goes to the engine untouched.
  on('ui.render', { component: 'AssistantMessage' }, async ($, e, next) => {
    if (!isOn) return next(e)
    const { text, hrefs } = linkify(e.props.text, { cwd, home })
    if (hrefs.length === 0) return next(e)
    const { Markdown } = $.ui.resolve(e)
    return (
      <Markdown key="file-links" text={text} pressableLinks={hrefs} onLinkPress={link => openHref($, link.href)} />
    )
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Button, Markdown, Code } = $.ui.resolve(e)
    if (!isOn) {
      return <Text dimColor>The viewer is switched off. Turn "Open file links in the Viewer pane" back on in /config.</Text>
    }
    const shown = await read($, page)
    if (!shown) {
      return (
        <Box flexDirection="column">
          <Text dimColor>Click a file link in a reply (.html, .md, .py, .sh, .json, .ts) to read it here.</Text>
          <Text dimColor>{TIP}</Text>
          <Button key="selected" plain label="Open selected" onPress={() => openSelection($)} />
        </Box>
      )
    }
    const list = await read($, history)
    const source = await read($, isSource)
    const where = shown.kind === 'html' ? 'Open in browser' : 'Open in app'
    let content
    if (shown.error) content = <Text color="red">Could not read the file: {shown.error}</Text>
    else if (source || shown.kind === 'text') content = <Code source={shown.source} path={shown.path} startLine={1} />
    else if (shown.hrefs.length > 0)
      content = <Markdown key="page" text={shown.text} pressableLinks={shown.hrefs} onLinkPress={link => openHref($, link.href)} />
    else content = <Markdown key="page" text={shown.text || '*(empty)*'} />

    return (
      <Box flexDirection="column">
        <Box flexDirection="row">
          {list.length > 1 && <Box marginRight={2}><Button key="back" plain label="← back" onPress={() => goBack($)} /></Box>}
          {shown.kind !== 'text' && (
            <Box marginRight={2}>
              <Button key="source" plain label={source ? 'Show page' : 'Show source'} onPress={() => update($, isSource, v => !v)} />
            </Box>
          )}
          <Box marginRight={2}>
            <Button key="reload" plain label="Reload" onPress={() => show($, shown.path, false)} />
          </Box>
          <Box marginRight={2}>
            <Button key="outside" plain label={where} onPress={() => openOutside($, shown.path)} />
          </Box>
          <Button key="selected" plain label="Open selected" onPress={() => openSelection($)} />
        </Box>
        <Text bold>{baseName(shown.path)}</Text>
        <Text dimColor>{shown.path}</Text>
        <Box overflowY="scroll" flexDirection="column" marginTop={1}>
          {content}
        </Box>
        <Text dimColor>{TIP}</Text>
      </Box>
    )
  })
}
