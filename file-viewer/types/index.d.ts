// What the Viewer pane shows. `history` is the stack of opened files, newest
// last, so "back" pops one. `page` is what the pane draws for the newest one.
export type ViewerPage = {
  path: string
  // How the file is drawn: 'md' as markdown, 'html' as a reader view, 'text'
  // (any other file) as code.
  kind: 'md' | 'html' | 'text'
  // The page as markdown, ready for the Markdown element.
  text: string
  // The file: links in `text` the pane answers (another page opens in it).
  hrefs: string[]
  // The file as written, for the "Show source" view.
  source: string
  // Set when the file could not be read; the pane shows it instead.
  error?: string
}

declare module 'claude-code' {
  interface PluginState {
    'file-viewer': {
      history: Shaped<string[]>
      page: Shaped<ViewerPage | null>
      isSource: boolean
    }
  }
}
