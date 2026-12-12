/**
 * Pure rendering logic for the dsh-research TUI: session events go in, plain
 * data "ops" come out, and the terminal layer turns ops into ANSI. Everything
 * here is side-effect-free and unit-tested (tests/tui.test.mjs); nothing in
 * this module touches process, stdout, or the network.
 */

// ── capability detection & styling ──────────────────────────────────────────

/**
 * Decide color and symbol capabilities from the environment.
 * Order (per the TUI UX benchmark): !TTY → plain; NO_COLOR / TERM=dumb →
 * plain; FORCE_COLOR overrides; Windows outside Windows Terminal / VS Code →
 * ASCII symbols (old conhost fonts render ✓/⠋ as tofu).
 * @param {{ platform: string, env: Record<string, string|undefined>, isTTY: boolean }} input
 * @returns {{ color: boolean, utf8: boolean }}
 */
export function detectCaps({ platform, env, isTTY }) {
  const noColor = env.NO_COLOR !== undefined && env.NO_COLOR !== ''
  const dumb = env.TERM === 'dumb'
  const forced = env.FORCE_COLOR !== undefined && env.FORCE_COLOR !== '' && env.FORCE_COLOR !== '0'
  const color = forced || (isTTY && !noColor && !dumb)
  const modernWindowsTerminal = env.WT_SESSION !== undefined
    || env.TERM_PROGRAM === 'vscode'
    || (env.TERM ?? '').includes('xterm')
  const utf8 = platform !== 'win32' || modernWindowsTerminal
  return { color, utf8 }
}

/**
 * Named semantic painters (16-color SGR only; secondary text uses bright
 * black 90 instead of SGR 2 dim, which old conhost ignores). All painters
 * are identity functions when color is off.
 */
export function createStyles(color) {
  const paint = (code) => (color ? (text) => `\u001b[${code}m${text}\u001b[0m` : (text) => String(text))
  return {
    color,
    bold: paint('1'),
    dim: paint('90'),
    red: paint('31'),
    green: paint('32'),
    yellow: paint('33'),
    cyan: paint('36'),
  }
}

/** Symbol set with an ASCII fallback for non-UTF-8-safe consoles. */
export function pickSymbols(utf8) {
  return utf8
    ? { tool: '⚙', ok: '✓', fail: '✗', think: '∴', user: '›', stop: '⨯', more: '…', rule: '─', spinner: ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'] }
    : { tool: '*', ok: 'v', fail: 'x', think: '~', user: '>', stop: 'x', more: '...', rule: '-', spinner: ['-', '\\', '|', '/'] }
}

// ── text helpers ─────────────────────────────────────────────────────────────

/** Approximate terminal cell width of one code point (CJK & fullwidth = 2). */
function cellWidth(codePoint) {
  if (
    (codePoint >= 0x1100 && codePoint <= 0x115f)
    || (codePoint >= 0x2e80 && codePoint <= 0x303e)
    || (codePoint >= 0x3041 && codePoint <= 0x33ff)
    || (codePoint >= 0x3400 && codePoint <= 0x4dbf)
    || (codePoint >= 0x4e00 && codePoint <= 0x9fff)
    || (codePoint >= 0xa000 && codePoint <= 0xa4cf)
    || (codePoint >= 0xac00 && codePoint <= 0xd7a3)
    || (codePoint >= 0xf900 && codePoint <= 0xfaff)
    || (codePoint >= 0xfe30 && codePoint <= 0xfe4f)
    || (codePoint >= 0xff00 && codePoint <= 0xff60)
    || (codePoint >= 0xffe0 && codePoint <= 0xffe6)
    || (codePoint >= 0x20000 && codePoint <= 0x3fffd)
  ) return 2
  return 1
}

/** Visible width of a string in terminal cells (ANSI sequences count zero). */
export function displayWidth(text) {
  let width = 0
  for (const char of stripControl(String(text))) width += cellWidth(char.codePointAt(0))
  return width
}

/** Cut a string to at most `maxCols` terminal cells, appending `…` when cut. */
export function truncateDisplay(text, maxCols, ellipsis = '…') {
  const clean = stripControl(String(text))
  if (displayWidth(clean) <= maxCols) return clean
  const budget = Math.max(1, maxCols - displayWidth(ellipsis))
  let width = 0
  let out = ''
  for (const char of clean) {
    const w = cellWidth(char.codePointAt(0))
    if (width + w > budget) break
    width += w
    out += char
  }
  return out + ellipsis
}

/** Drop ANSI escapes and C0 control characters (keeps text copy-safe). */
export function stripControl(text) {
  return String(text)
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)?/g, '')
    // oxlint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '')
}

/** Flatten to one display line and cut to `maxCols` cells. */
export function briefLine(value, maxCols = 100) {
  const text = typeof value === 'string' ? value : JSON.stringify(value) ?? ''
  return truncateDisplay(text.replace(/\s+/g, ' ').trim(), maxCols)
}

/**
 * Multi-line preview with a line budget: head for successes, tail for
 * failures (stderr's last lines carry the diagnosis). Every line is
 * width-truncated; blank edges are trimmed.
 * @returns {{ lines: string[], hidden: number }}
 */
export function previewLines(text, { maxLines = 5, maxCols = 100, tail = false } = {}) {
  const all = stripControl(String(text ?? '')).split('\n').map(line => line.trimEnd())
  while (all.length > 0 && all[0].trim() === '') all.shift()
  while (all.length > 0 && all[all.length - 1].trim() === '') all.pop()
  const kept = all.length <= maxLines ? all : (tail ? all.slice(all.length - maxLines) : all.slice(0, maxLines))
  return { lines: kept.map(line => truncateDisplay(line, maxCols)), hidden: all.length - kept.length }
}

/** Humanize a duration: 340ms → "0.3s", 65_000 → "1m05s". */
export function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '?'
  if (ms < 10_000) return `${(ms / 1000).toFixed(1)}s`
  if (ms < 60_000) return `${Math.round(ms / 1000)}s`
  const minutes = Math.floor(ms / 60_000)
  const seconds = Math.round((ms % 60_000) / 1000)
  return `${minutes}m${String(seconds).padStart(2, '0')}s`
}

/** Humanize a token count: 12_345 → "12.3k". */
export function formatTokens(count) {
  if (!Number.isFinite(count) || count <= 0) return '0'
  return count >= 1000 ? `${(count / 1000).toFixed(1)}k` : String(count)
}

// ── streaming markdown (stable prefix solidifies, only the tail redraws) ────

/** Fence-tracking state shared by consecutive lines of one message. */
export function createMdState() {
  return { inFence: false, fenceLang: '' }
}

/**
 * Render one complete markdown source line for the terminal. Deliberately
 * modest (benchmark P0-5): headings/quotes/fences get line styles, `**bold**`
 * and `` `code` `` get inline styles, list markers get an accent, fenced code
 * is kept VERBATIM (no indent, no hard wrap — copy stays clean) in a body
 * color, and ```diff fences color +/-/@@ lines. Mutates `state` on fence
 * boundaries.
 */
export function renderMdLine(line, state, style) {
  const fence = /^\s*(?:```|~~~)/.test(line)
  if (fence) {
    if (state.inFence) {
      state.inFence = false
      state.fenceLang = ''
    } else {
      state.inFence = true
      state.fenceLang = line.replace(/^\s*(?:```|~~~)/, '').trim().toLowerCase()
    }
    return style.dim(line)
  }
  if (state.inFence) {
    if (state.fenceLang.startsWith('diff')) {
      if (line.startsWith('+')) return style.green(line)
      if (line.startsWith('-')) return style.red(line)
      if (line.startsWith('@@')) return style.cyan(line)
    }
    return style.cyan(line)
  }
  if (/^#{1,6}\s/.test(line)) return style.bold(line)
  if (/^\s*>/.test(line)) return style.dim(line)
  const inline = line
    .replace(/\*\*([^*]+)\*\*/g, (_, text) => style.bold(text))
    .replace(/`([^`\n]+)`/g, (_, text) => style.yellow(text))
  return inline.replace(/^(\s*)([-*+] |\d+\. )/, (_, indent, marker) => indent + style.cyan(marker))
}

/**
 * Incremental markdown renderer for one assistant message. Completed source
 * lines are returned rendered (they solidify into the scrollback and are
 * never touched again); the unfinished tail is re-rendered on demand with a
 * cloned fence state so a partial ``` cannot corrupt the stream.
 */
export function createMarkdownStream(style) {
  const state = createMdState()
  let buffer = ''
  return {
    /** @returns {{ completed: string[] }} newly finished rendered lines */
    push(delta) {
      buffer += String(delta)
      const completed = []
      let index
      while ((index = buffer.indexOf('\n')) !== -1) {
        completed.push(renderMdLine(buffer.slice(0, index), state, style))
        buffer = buffer.slice(index + 1)
      }
      return { completed }
    },
    /** Rendered view of the unfinished tail ('' when none). */
    renderTail() {
      return buffer === '' ? '' : renderMdLine(buffer, { ...state }, style)
    },
    /** Whether an unfinished tail is pending. */
    get pending() {
      return buffer !== ''
    },
    /**
     * Commit the current tail as-is (terminal resize path): the caller has
     * already printed it; later deltas start a fresh tail. Fence state is
     * kept — the source line was merely split visually.
     */
    commitTail() {
      buffer = ''
    },
    /** Finish the message: render any tail and reset fence state. */
    flush() {
      const rest = buffer === '' ? [] : [renderMdLine(buffer, state, style)]
      buffer = ''
      state.inFence = false
      state.fenceLang = ''
      return rest
    },
  }
}

// ── event → ops reducer ──────────────────────────────────────────────────────

/**
 * Ops vocabulary (all plain data; the terminal layer owns colors/symbols):
 *   { kind:'text', text }                                streamed assistant text
 *   { kind:'thinking' }                                  a reasoning block began (collapsed)
 *   { kind:'tool-call', callId, name, args }             args = raw JSON string
 *   { kind:'tool-result', callId, name, ok, text, durationMs }
 *   { kind:'user', text }                                replayed / external user message
 *   { kind:'turn-start', turn }
 *   { kind:'turn-end', reason, detail, durationMs, usage:{input,output} }
 *   { kind:'message-end' }                               assistant message finalized
 *   { kind:'todos', todos }                              whole-list todo snapshot
 */

/** Fresh reducer state; `cursor` deduplicates by event seq (safe replays). */
export function createRenderState() {
  return {
    cursor: -1,
    streamed: 0,
    attemptId: undefined,
    nextIndex: 0,
    reasoningOpen: false,
    toolCalls: new Map(),
    ownPromptRpcIds: new Set(),
    turnStartedAt: 0,
    usage: { input: 0, output: 0 },
  }
}

/** Record a prompt rpcId sent by this client, so its echo event is skipped. */
export function registerOwnPrompt(state, rpcId) {
  state.ownPromptRpcIds.add(rpcId)
}

/** Text of the content blocks, with non-text blocks as bracketed markers. */
function contentText(content) {
  if (!Array.isArray(content)) return ''
  return content
    .map(block => (block?.type === 'text' && typeof block.text === 'string' ? block.text : `[${block?.type ?? 'block'}]`))
    .join('')
}

/** Map a turn-end reason to a user-facing detail line (null = quiet success). */
export function turnEndDetail(reason) {
  switch (reason?.kind) {
    case undefined:
    case 'completed': return null
    case 'aborted': return '已打断(已生成的内容保留)'
    case 'interrupted': return '已中断'
    case 'error': return `模型出错:${briefLine(reason.error?.message ?? '未知错误', 160)}`
    case 'max-tokens': return '达到单轮输出上限'
    case 'blocked': return '等待外部输入(可能需要批准)'
    default: return `本轮结束(${reason.kind})`
  }
}

/**
 * Fold one session event into render ops. Events at or below the seq cursor
 * are dropped (dedup across live stream + history backfill); unknown event
 * types are ignored.
 * @param {ReturnType<typeof createRenderState>} state mutable reducer state
 * @param {{ type: string, seq: number, time: number, data: any }} event
 * @returns {Array<object>} ops
 */
export function reduceSessionEvent(state, event) {
  if (!event || typeof event.seq !== 'number' || event.seq <= state.cursor) return []
  state.cursor = event.seq
  const data = event.data ?? {}
  switch (event.type) {
    case 'turn/start': {
      state.turnStartedAt = event.time
      state.usage = { input: 0, output: 0 }
      state.streamed = 0
      state.reasoningOpen = false
      return [{ kind: 'turn-start', turn: data.turn }]
    }
    case 'turn/end': {
      state.reasoningOpen = false
      state.streamed = 0
      return [{
        kind: 'turn-end',
        reason: data.reason?.kind ?? 'completed',
        detail: turnEndDetail(data.reason),
        durationMs: state.turnStartedAt > 0 ? event.time - state.turnStartedAt : NaN,
        usage: { ...state.usage },
      }]
    }
    case 'assistant/chunk': return reduceChunk(state, data.chunk ?? {})
    case 'assistant/attempt':
      // Failed or interrupted attempts cannot suppress the next reply.
      state.attemptId = undefined
      state.streamed = 0
      state.reasoningOpen = false
      return [{ kind: 'message-end' }]
    case 'assistant/message': {
      const ops = []
      // On reconnect only the committed suffix may be missing. Reasoning
      // and tool blocks are rendered separately, not part of this text.
      const full = contentText(data.message?.content?.filter(block => block.type === 'text'))
      if (full.length > state.streamed) ops.push({ kind: 'text', text: full.slice(state.streamed) })
      state.attemptId = undefined
      state.streamed = 0
      state.reasoningOpen = false
      if (data.usage) {
        state.usage.input += data.usage.inputTokens ?? 0
        state.usage.output += data.usage.outputTokens ?? 0
      }
      ops.push({ kind: 'message-end' })
      return ops
    }
    case 'tool/call': {
      if (data.callId !== undefined) state.toolCalls.set(data.callId, { name: data.name ?? 'tool', time: event.time })
      return [{ kind: 'tool-call', callId: data.callId, name: data.name ?? 'tool', args: typeof data.arguments === 'string' ? data.arguments : JSON.stringify(data.arguments ?? '') }]
    }
    case 'tool/result': {
      // Current DSH emits tool-role messages; retain historical nested results.
      const block = data.message?.role === 'tool'
        ? data.message
        : data.message?.content?.find(entry => entry?.type === 'tool-result')
      const callId = block?.toolCallId ?? data.message?.source?.callId
      const call = state.toolCalls.get(callId)
      if (callId !== undefined) state.toolCalls.delete(callId)
      return [{
        kind: 'tool-result',
        callId,
        name: call?.name ?? 'tool',
        ok: !(block?.isError === true || data.error !== undefined),
        text: contentText(block?.content),
        durationMs: call ? event.time - call.time : NaN,
      }]
    }
    case 'user/message': {
      const source = data.source ?? {}
      if (source.kind !== 'user') return []
      if (source.rpcId !== undefined && state.ownPromptRpcIds.delete(source.rpcId)) return []
      const text = contentText(data.content)
      return text === '' ? [] : [{ kind: 'user', text }]
    }
    case 'todo/write': {
      return [{ kind: 'todos', todos: Array.isArray(data.todos) ? data.todos : [] }]
    }
    default: return []
  }
}

function reduceChunk(state, chunk) {
  switch (chunk.type) {
    case 'text-delta': {
      if (typeof chunk.text !== 'string' || chunk.text === '') return []
      state.reasoningOpen = false
      state.streamed += chunk.text.length
      return [{ kind: 'text', text: chunk.text }]
    }
    case 'reasoning-delta': {
      if (state.reasoningOpen) return []
      state.reasoningOpen = true
      return [{ kind: 'thinking' }]
    }
    case 'block-end': {
      if (chunk.block?.type === 'reasoning') state.reasoningOpen = false
      return []
    }
    case 'usage': {
      state.usage.input += chunk.usage?.inputTokens ?? 0
      state.usage.output += chunk.usage?.outputTokens ?? 0
      return []
    }
    default: return []
  }
}

/**
 * A session/follow subscription mixes durable events and transient model
 * frames. Only durable seq numbers can advance the history cursor. A lost
 * chunk is filled in by the final assistant/message or a reconnect snapshot.
 */
export function reduceFollowItem(state, item) {
  if (item.type === 'event') return reduceSessionEvent(state, item.event)
  if (item.type === 'snapshot') {
    const ops = item.records.flatMap(record => reduceSessionEvent(state, record.event))
    const active = item.assistantStream?.activeAttempt
    if (active) {
      if (active.attemptId !== state.attemptId) state.streamed = 0
      state.attemptId = active.attemptId
      state.nextIndex = active.nextIndex
      const prefix = active.stream.map(record => {
        if (record.type === 'text-chunks') return record.texts.join('')
        return record.chunk?.type === 'text-delta' ? record.chunk.text : ''
      }).join('')
      ops.push(...reduceChunk(state, { type: 'text-delta', text: prefix.slice(state.streamed) }))
    }
    return ops
  }
  if (item.type !== 'assistant-stream') return []
  const frame = item.frame
  if (frame.type === 'start') {
    state.attemptId = frame.attemptId
    state.nextIndex = 0
    state.streamed = 0
    state.reasoningOpen = false
  } else if (frame.attemptId === state.attemptId && frame.type === 'chunk' && frame.index === state.nextIndex) {
    state.nextIndex++
    // DSH repeats token usage in the committed assistant/message. Count it once.
    if (frame.chunk.type !== 'usage') return reduceChunk(state, frame.chunk)
  } else if (frame.attemptId === state.attemptId && frame.type === 'end' && frame.outcome.kind === 'abandoned') {
    state.streamed = 0
    state.reasoningOpen = false
    state.attemptId = undefined
    return [{ kind: 'message-end' }]
  }
  return []
}
