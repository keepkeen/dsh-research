import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  detectCaps, createStyles, pickSymbols,
  createRenderState, registerOwnPrompt, reduceSessionEvent, turnEndDetail,
  createMdState, renderMdLine, createMarkdownStream,
  briefLine, previewLines, truncateDisplay, displayWidth, formatDuration, formatTokens,
} from '../client/lib/tui-render.mjs'
import {
  SLASH_COMMANDS, completeSlash, continuationFromKey, isDoubleEscape,
  shouldPopSlashMenu, foldLine, pastedLineCount,
} from '../client/lib/tui-input.mjs'

let nextSeq = 0
const ev = (type, data, { seq = nextSeq += 1, time = 1000 + seq } = {}) => ({ type, seq, time, data })
const chunk = (c, opts) => ev('assistant/chunk', { turn: 1, step: 1, chunk: c }, opts)

function reduceAll(state, events) {
  return events.flatMap(event => reduceSessionEvent(state, event))
}

test('text-delta chunks concatenate in order and close with message-end', () => {
  const state = createRenderState()
  const ops = reduceAll(state, [
    chunk({ type: 'text-delta', index: 0, text: '你' }),
    chunk({ type: 'text-delta', index: 0, text: '好' }),
    ev('assistant/message', { turn: 1, step: 1, message: { content: [{ type: 'text', text: '你好' }] } }),
  ])
  assert.deepEqual(ops.map(op => op.kind), ['text', 'text', 'message-end'])
  assert.equal(ops[0].text + ops[1].text, '你好')
})

test('assistant/message with no streamed chunks emits the full text (replay path)', () => {
  const state = createRenderState()
  const ops = reduceAll(state, [
    ev('assistant/message', { turn: 1, step: 1, message: { content: [{ type: 'text', text: '完整回复' }] } }),
  ])
  assert.deepEqual(ops.map(op => op.kind), ['text', 'message-end'])
  assert.equal(ops[0].text, '完整回复')
})

test('reasoning deltas collapse to one thinking op per block', () => {
  const state = createRenderState()
  const ops = reduceAll(state, [
    chunk({ type: 'reasoning-delta', index: 0, text: 'a' }),
    chunk({ type: 'reasoning-delta', index: 0, text: 'b' }),
    chunk({ type: 'block-end', index: 0, block: { type: 'reasoning', text: 'ab' } }),
    chunk({ type: 'reasoning-delta', index: 1, text: 'c' }),
  ])
  assert.deepEqual(ops.map(op => op.kind), ['thinking', 'thinking'])
})

test('text-delta after reasoning closes the thinking block', () => {
  const state = createRenderState()
  const ops = reduceAll(state, [
    chunk({ type: 'reasoning-delta', index: 0, text: 'hm' }),
    chunk({ type: 'text-delta', index: 1, text: 'ok' }),
    chunk({ type: 'reasoning-delta', index: 2, text: 'more' }),
  ])
  assert.deepEqual(ops.map(op => op.kind), ['thinking', 'text', 'thinking'])
})

test('tool/call carries name and raw argument string', () => {
  const state = createRenderState()
  const ops = reduceAll(state, [
    ev('tool/call', { turn: 1, step: 1, callId: 'c1', name: 'paper_search', arguments: '{"query":"kv cache"}' }),
  ])
  assert.deepEqual(ops, [{ kind: 'tool-call', callId: 'c1', name: 'paper_search', args: '{"query":"kv cache"}' }])
})

test('tool/result resolves the call name, success flag, text, and duration', () => {
  const state = createRenderState()
  const ops = reduceAll(state, [
    ev('tool/call', { turn: 1, step: 1, callId: 'c1', name: 'exp_record', arguments: '{}' }, { seq: 10, time: 5000 }),
    ev('tool/result', {
      turn: 1,
      step: 1,
      message: {
        role: 'user',
        source: { kind: 'tool', callId: 'c1' },
        content: [{ type: 'tool-result', toolCallId: 'c1', content: [{ type: 'text', text: 'Recorded exp-1' }], isError: false }],
      },
    }, { seq: 11, time: 7300 }),
  ])
  assert.equal(ops[1].kind, 'tool-result')
  assert.equal(ops[1].name, 'exp_record')
  assert.equal(ops[1].ok, true)
  assert.equal(ops[1].text, 'Recorded exp-1')
  assert.equal(ops[1].durationMs, 2300)
})

test('tool/result marks failure from the tool-result block or the error slot', () => {
  const state = createRenderState()
  const failing = ev('tool/result', {
    turn: 1,
    step: 1,
    message: { role: 'user', content: [{ type: 'tool-result', toolCallId: 'x', content: [{ type: 'text', text: 'boom' }], isError: true }] },
  })
  assert.equal(reduceSessionEvent(state, failing)[0].ok, false)
  const crashed = ev('tool/result', {
    turn: 1,
    step: 1,
    error: { name: 'ToolError', code: 'ECRASH' },
    message: { role: 'user', content: [{ type: 'tool-result', toolCallId: 'y', content: [], isError: false }] },
  })
  assert.equal(reduceSessionEvent(state, crashed)[0].ok, false)
})

test('seq cursor drops duplicates and out-of-order replays', () => {
  const state = createRenderState()
  const events = [
    chunk({ type: 'text-delta', index: 0, text: 'a' }, { seq: 1 }),
    chunk({ type: 'text-delta', index: 0, text: 'b' }, { seq: 2 }),
  ]
  const first = reduceAll(state, events)
  assert.equal(first.length, 2)
  assert.deepEqual(reduceAll(state, events), [])
  assert.deepEqual(reduceSessionEvent(state, chunk({ type: 'text-delta', index: 0, text: 'a' }, { seq: 1 })), [])
  assert.equal(state.cursor, 2)
})

test('own prompt echoes are suppressed; foreign and injected messages filtered correctly', () => {
  const state = createRenderState()
  registerOwnPrompt(state, 'rpc-1')
  const own = ev('user/message', { content: [{ type: 'text', text: 'hi' }], source: { kind: 'user', rpcId: 'rpc-1' } })
  assert.deepEqual(reduceSessionEvent(state, own), [])
  const replayed = ev('user/message', { content: [{ type: 'text', text: 'from history' }], source: { kind: 'user', rpcId: 'rpc-2' } })
  assert.deepEqual(reduceSessionEvent(state, replayed), [{ kind: 'user', text: 'from history' }])
  const injected = ev('user/message', { content: [{ type: 'text', text: 'catalog' }], source: { kind: 'skill-catalog' } })
  assert.deepEqual(reduceSessionEvent(state, injected), [])
})

test('turn lifecycle: duration, token usage, and end reasons', () => {
  const state = createRenderState()
  const ops = reduceAll(state, [
    ev('turn/start', { turn: 1 }, { seq: 1, time: 1000 }),
    chunk({ type: 'usage', usage: { inputTokens: 1200, outputTokens: 300 } }, { seq: 2 }),
    ev('turn/end', { turn: 1, reason: { kind: 'completed' } }, { seq: 3, time: 6000 }),
  ])
  const end = ops.at(-1)
  assert.equal(end.kind, 'turn-end')
  assert.equal(end.detail, null)
  assert.equal(end.durationMs, 5000)
  assert.deepEqual(end.usage, { input: 1200, output: 300 })
  assert.equal(turnEndDetail({ kind: 'aborted', reason: {} }), '已打断(已生成的内容保留)')
  assert.match(turnEndDetail({ kind: 'error', error: { message: 'rate limited' } }), /rate limited/)
  assert.equal(turnEndDetail(undefined), null)
})

test('unknown event types are ignored but still advance the cursor', () => {
  const state = createRenderState()
  assert.deepEqual(reduceSessionEvent(state, ev('session/title', { title: 'x' }, { seq: 42 })), [])
  assert.equal(state.cursor, 42)
})

test('briefLine flattens whitespace and truncates by display width', () => {
  assert.equal(briefLine('a\n  b\tc', 100), 'a b c')
  const cut = briefLine('汉字'.repeat(40), 20)
  assert.ok(displayWidth(cut) <= 20)
  assert.ok(cut.endsWith('…'))
})

test('truncateDisplay counts CJK as two cells and strips ANSI', () => {
  assert.equal(displayWidth('汉字ab'), 6)
  assert.equal(truncateDisplay('汉字汉字', 5), '汉字…')
  assert.equal(truncateDisplay('\u001b[31mred\u001b[0m plain', 100), 'red plain')
})

test('previewLines keeps the head on success and the tail on failure', () => {
  const text = ['l1', 'l2', 'l3', 'l4', 'l5', 'l6', 'l7'].join('\n')
  const head = previewLines(text, { maxLines: 3 })
  assert.deepEqual(head.lines, ['l1', 'l2', 'l3'])
  assert.equal(head.hidden, 4)
  const tail = previewLines(text, { maxLines: 3, tail: true })
  assert.deepEqual(tail.lines, ['l5', 'l6', 'l7'])
  assert.equal(tail.hidden, 4)
  assert.deepEqual(previewLines('\n\n only \n\n', { maxLines: 5 }).lines, [' only'])
})

test('formatDuration and formatTokens humanize values', () => {
  assert.equal(formatDuration(340), '0.3s')
  assert.equal(formatDuration(12_400), '12s')
  assert.equal(formatDuration(65_000), '1m05s')
  assert.equal(formatTokens(12_345), '12.3k')
  assert.equal(formatTokens(42), '42')
  assert.equal(formatTokens(0), '0')
})

test('detectCaps honours NO_COLOR, TERM=dumb, FORCE_COLOR, and Windows consoles', () => {
  const base = { platform: 'darwin', env: {}, isTTY: true }
  assert.equal(detectCaps(base).color, true)
  assert.equal(detectCaps({ ...base, env: { NO_COLOR: '1' } }).color, false)
  assert.equal(detectCaps({ ...base, env: { TERM: 'dumb' } }).color, false)
  assert.equal(detectCaps({ ...base, isTTY: false }).color, false)
  assert.equal(detectCaps({ ...base, isTTY: false, env: { FORCE_COLOR: '1' } }).color, true)
  assert.equal(detectCaps({ platform: 'win32', env: {}, isTTY: true }).utf8, false)
  assert.equal(detectCaps({ platform: 'win32', env: { WT_SESSION: 'x' }, isTTY: true }).utf8, true)
  assert.equal(detectCaps({ platform: 'win32', env: { TERM_PROGRAM: 'vscode' }, isTTY: true }).utf8, true)
})

test('renderMdLine styles headings, quotes, inline marks, and list markers', () => {
  const on = createStyles(true)
  const state = createMdState()
  assert.equal(renderMdLine('# 标题', state, on), '\u001b[1m# 标题\u001b[0m')
  assert.equal(renderMdLine('> 引用', state, on), '\u001b[90m> 引用\u001b[0m')
  assert.equal(renderMdLine('有 **重点** 和 `code`', state, on), '有 \u001b[1m重点\u001b[0m 和 \u001b[33mcode\u001b[0m')
  assert.equal(renderMdLine('- 项目', state, on), '\u001b[36m- \u001b[0m项目')
  assert.equal(state.inFence, false)
})

test('renderMdLine keeps fenced code verbatim and colors diff fences by line', () => {
  const off = createStyles(false)
  const state = createMdState()
  renderMdLine('```js', state, off)
  assert.equal(state.inFence, true)
  assert.equal(state.fenceLang, 'js')
  // Verbatim: no indent, no inline markdown inside a fence (copy stays clean).
  assert.equal(renderMdLine('const x = `a**b**`', state, off), 'const x = `a**b**`')
  renderMdLine('```', state, off)
  assert.equal(state.inFence, false)

  const on = createStyles(true)
  const diffState = createMdState()
  renderMdLine('```diff', diffState, on)
  assert.equal(renderMdLine('+added', diffState, on), '\u001b[32m+added\u001b[0m')
  assert.equal(renderMdLine('-removed', diffState, on), '\u001b[31m-removed\u001b[0m')
  assert.equal(renderMdLine('@@ -1 +1 @@', diffState, on), '\u001b[36m@@ -1 +1 @@\u001b[0m')
})

test('markdown stream solidifies completed lines and re-renders only the tail', () => {
  const md = createMarkdownStream(createStyles(false))
  assert.deepEqual(md.push('第一行\n第二').completed, ['第一行'])
  assert.equal(md.pending, true)
  assert.equal(md.renderTail(), '第二')
  assert.deepEqual(md.push('行\n').completed, ['第二行'])
  assert.equal(md.pending, false)
  assert.deepEqual(md.flush(), [])
})

test('markdown stream fence state survives line splits but a partial fence does not toggle it', () => {
  const md = createMarkdownStream(createStyles(false))
  md.push('```\ncode line\n')
  // A tail that merely starts with backticks must not flip the fence state
  // until the line completes (renderTail works on a cloned state).
  md.push('``')
  assert.equal(md.renderTail(), '``')
  md.push('`\n')
  const after = md.push('普通 **文本**\n').completed
  assert.deepEqual(after, ['普通 文本']) // inline markdown active again → fence closed
})

test('markdown stream flush renders the tail and resets fence state across messages', () => {
  const md = createMarkdownStream(createStyles(true))
  md.push('```\n未闭合')
  assert.deepEqual(md.flush(), ['\u001b[36m未闭合\u001b[0m'])
  // Next message starts outside any fence.
  assert.deepEqual(md.push('# 新标题\n').completed, ['\u001b[1m# 新标题\u001b[0m'])
})

test('markdown stream commitTail drops the buffer but keeps fence state (resize path)', () => {
  const md = createMarkdownStream(createStyles(false))
  md.push('```\npartial code')
  md.commitTail()
  assert.equal(md.pending, false)
  assert.deepEqual(md.push(' still code\n').completed, [' still code'])
  assert.deepEqual(md.push('```\n**b**\n').completed, ['```', 'b'])
})

test('createStyles is a pass-through without color and paints with 16-color SGR', () => {
  const off = createStyles(false)
  assert.equal(off.red('x'), 'x')
  const on = createStyles(true)
  assert.equal(on.red('x'), '\u001b[31mx\u001b[0m')
  assert.equal(on.dim('x'), '\u001b[90mx\u001b[0m')
  assert.ok(pickSymbols(true).ok !== pickSymbols(false).ok)
})

test('completeSlash filters prefixes and falls back to the full list', () => {
  assert.deepEqual(completeSlash('hello'), [[], 'hello'])
  assert.deepEqual(completeSlash('/l'), [['/last'], '/l'])
  assert.deepEqual(completeSlash('/zzz')[0], SLASH_COMMANDS.map(([command]) => command))
  assert.ok(SLASH_COMMANDS.some(([command]) => command === '/help'))
})

test('foldLine continues on trailing backslash and on an explicit continuation', () => {
  assert.deepEqual(foldLine([], 'hello\\', { continuation: false }), { kind: 'continue', lines: ['hello'] })
  assert.deepEqual(foldLine(['hello'], 'world', { continuation: true }), { kind: 'continue', lines: ['hello', 'world'] })
  assert.deepEqual(foldLine(['hello'], 'world', { continuation: false }), { kind: 'submit', text: 'hello\nworld' })
  // A trailing escaped backslash is literal and submits.
  assert.deepEqual(foldLine([], 'path\\\\', { continuation: false }), { kind: 'submit', text: 'path\\\\' })
  assert.equal(foldLine(['  a  '], '  ', { continuation: false }).text, 'a')
})

test('continuationFromKey: paste newlines and Ctrl+J continue; Enter submits', () => {
  const enter = continuationFromKey({ name: 'enter' }, { pasting: false, sawReturnKey: false })
  assert.equal(enter.continuation, false)
  const afterCr = continuationFromKey({ name: 'return' }, { pasting: false, sawReturnKey: false })
  assert.equal(afterCr.continuation, false)
  assert.equal(afterCr.sawReturnKey, true)
  const ctrlJ = continuationFromKey({ name: 'enter' }, { pasting: false, sawReturnKey: true })
  assert.equal(ctrlJ.continuation, true)
  const pasteReturn = continuationFromKey({ name: 'return' }, { pasting: true, sawReturnKey: false })
  assert.equal(pasteReturn.continuation, true)
  const pasteEnter = continuationFromKey({ name: 'enter' }, { pasting: true, sawReturnKey: false })
  assert.equal(pasteEnter.continuation, true)
})

test('isDoubleEscape uses the merged sequence, not the meta flag', () => {
  const lone = { name: 'escape', sequence: '\u001b', meta: true }
  const merged = { name: 'escape', sequence: '\u001b\u001b', meta: true }
  assert.equal(isDoubleEscape(lone, 0, 1_000_000), false)
  assert.equal(isDoubleEscape(merged, 0, 1_000_000), true)
  assert.equal(isDoubleEscape(lone, 999_500, 1_000_000), true)
  assert.equal(isDoubleEscape(lone, 999_000, 1_000_000), false)
  assert.equal(isDoubleEscape({ name: 'return' }, 999_900, 1_000_000), false)
})

test('shouldPopSlashMenu only on a fresh idle slash', () => {
  assert.equal(shouldPopSlashMenu('/', { line: '', draftCount: 0, awaiting: false }), true)
  assert.equal(shouldPopSlashMenu('/', { line: '/', draftCount: 0, awaiting: false }), false)
  assert.equal(shouldPopSlashMenu('/', { line: '', draftCount: 1, awaiting: false }), false)
  assert.equal(shouldPopSlashMenu('/', { line: '', draftCount: 0, awaiting: true }), false)
  assert.equal(shouldPopSlashMenu('a', { line: '', draftCount: 0, awaiting: false }), false)
})

test('pastedLineCount does not invent a row for an empty current line', () => {
  assert.equal(pastedLineCount(['a', 'b'], ''), 2)
  assert.equal(pastedLineCount(['a'], 'b'), 2)
  assert.equal(pastedLineCount([], 'only'), 1)
  assert.equal(pastedLineCount([], ''), 0)
})

