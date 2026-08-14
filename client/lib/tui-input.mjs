/**
 * Pure input-composition helpers for the dsh-research TUI. The terminal
 * layer owns readline and keypress; this module decides whether a key or a
 * finished line continues the draft, submits, or completes a slash command.
 * Side-effect-free and unit-tested (tests/tui.test.mjs).
 */

export const SLASH_COMMANDS = [
  ['/new', '新会话'],
  ['/cancel', '中断当前回合'],
  ['/last', '最近一次工具完整输出'],
  ['/help', '命令与快捷键'],
  ['/exit', '退出'],
]

/** Tab completer for slash commands. Unknown prefixes fall back to the full list. */
export function completeSlash(partial) {
  if (!partial.startsWith('/')) return [[], partial]
  const names = SLASH_COMMANDS.map(([command]) => command)
  const hits = names.filter(command => command.startsWith(partial))
  return [hits.length > 0 ? hits : names, partial]
}

/**
 * Whether a keypress should queue the coming readline 'line' as a draft
 * continuation instead of submitting.
 *
 * Enter is CR (`return`). Ctrl+J is LF (`enter`). Some terminals translate
 * CR to LF, so LF only means "hard newline" after we have seen a real CR —
 * otherwise every Enter would continue the draft. Newlines inside a
 * bracketed paste always continue (benchmark P0-6).
 */
export function continuationFromKey(key, { pasting, sawReturnKey }) {
  const name = key?.name
  const nextSaw = sawReturnKey === true || name === 'return'
  if (pasting === true && (name === 'return' || name === 'enter')) {
    return { continuation: true, sawReturnKey: nextSaw }
  }
  if (name === 'enter' && sawReturnKey === true) {
    return { continuation: true, sawReturnKey: nextSaw }
  }
  return { continuation: false, sawReturnKey: nextSaw }
}

/**
 * Fast Esc Esc arrives as one keypress whose sequence is two ESC bytes;
 * a slow pair arrives as two events. A lone Esc also has meta=true (Node's
 * decoder), so meta must not be used to detect a double press.
 */
export function isDoubleEscape(key, lastEscAt, now = Date.now()) {
  if (key?.name !== 'escape') return false
  return key.sequence === '\u001b\u001b' || now - lastEscAt < 600
}

/** '/' on an empty idle draft pops the command menu (benchmark P0-7). */
export function shouldPopSlashMenu(str, { line, draftCount, awaiting }) {
  return str === '/' && line === '' && draftCount === 0 && awaiting !== true
}

/**
 * Fold one finished readline line into the draft.
 * A trailing `\` continues (a trailing `\\` is a literal backslash and submits).
 * @returns {{ kind: 'continue', lines: string[] } | { kind: 'submit', text: string }}
 */
export function foldLine(draftLines, input, { continuation }) {
  if (continuation === true) {
    return { kind: 'continue', lines: [...draftLines, input] }
  }
  if (input.endsWith('\\') && !input.endsWith('\\\\')) {
    return { kind: 'continue', lines: [...draftLines, input.slice(0, -1)] }
  }
  return { kind: 'submit', text: [...draftLines, input].join('\n').trim() }
}

/** Lines already queued plus the unfinished row, if it has text. */
export function pastedLineCount(draftLines, currentLine) {
  return draftLines.length + (String(currentLine ?? '').length > 0 ? 1 : 0)
}

