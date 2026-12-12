#!/usr/bin/env node
/**
 * dsh-research TUI — an interactive terminal client for the research preset.
 * Starts dsh web or attaches with its full launch URL. Streams the session
 * over one authenticated Typert WebSocket and answers tool
 * approvals and ask-user questions right in the terminal.
 *
 *   node client/research-tui.mjs                 start and chat
 *   node client/research-tui.mjs --url URL       full dsh launch URL (or DSH_RESEARCH_URL)
 *   node client/research-tui.mjs --port 3080     port when self-starting
 *   node client/research-tui.mjs --workspace DIR workspace (default: cwd)
 *   node client/research-tui.mjs --preset NAME   agent preset (default: research)
 *   node client/research-tui.mjs --plain         no colors / ASCII symbols
 *
 * In-chat commands: /new  /cancel  /last  /help  /exit — typing '/' on an
 * empty line pops the menu, Tab completes.
 * Keys: Esc interrupts the current turn (work done so far is kept; Esc Esc
 * clears the draft when idle); Ctrl+C interrupts when running, clears the
 * draft when typing, and exits on a second press when idle — it never quits
 * in one keystroke. Multi-line input: end a line with \ to continue, or
 * Ctrl+J for a hard newline; multi-line pastes stay one message (bracketed
 * paste). Typing while the agent is running steers it (message lands
 * mid-turn). NO_COLOR / non-TTY output degrades to plain text.
 *
 * Zero dependencies; use the Node version required by dsh; macOS / Linux / Windows (ANSI-capable
 * terminal — Windows Terminal or VS Code terminal work).
 */

import { createInterface, cursorTo, clearLine } from 'node:readline'
import { resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { writeSync } from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'
import { ensureServer } from './lib/harness.mjs'
import { connect } from './lib/typert.mjs'
import {
  detectCaps, createStyles, pickSymbols,
  createRenderState, registerOwnPrompt, reduceFollowItem,
  createMarkdownStream, displayWidth,
  briefLine, previewLines, formatDuration, formatTokens,
} from './lib/tui-render.mjs'
import {
  SLASH_COMMANDS, completeSlash, continuationFromKey, isDoubleEscape,
  shouldPopSlashMenu, foldLine, pastedLineCount,
} from './lib/tui-input.mjs'

// ── arguments ────────────────────────────────────────────────────────────────

const args = process.argv.slice(2)
const flag = (name) => {
  const index = args.indexOf(`--${name}`)
  if (index < 0) return undefined
  const value = args[index + 1]
  if (!value || value.startsWith('--')) throw new Error('Missing value for --' + name)
  return value
}
if (args.includes('--help') || args.includes('-h')) {
  console.log((await import('node:fs')).readFileSync(new URL(import.meta.url), 'utf8').split('*/')[0].replace(/^\/\*\*|^ \* ?/gm, ''))
  process.exit(0)
}
const WORKSPACE = resolve(flag('workspace') ?? process.cwd())
const PRESET = flag('preset') ?? 'research'
const PLAIN = args.includes('--plain')

// ── presentation setup ───────────────────────────────────────────────────────

const caps = detectCaps({ platform: process.platform, env: process.env, isTTY: process.stdout.isTTY === true })
const style = createStyles(PLAIN ? false : caps.color)
const sym = pickSymbols(PLAIN ? false : caps.utf8)
const tty = process.stdout.isTTY === true
const columns = () => process.stdout.columns ?? 100
const PROMPT = style.cyan(`${sym.user} `)
const CONTINUE_PROMPT = style.dim(`${sym.more} `)

function setTitle(text) {
  if (tty) process.stdout.write(`\u001b]0;${text}\u0007`)
}

// Bracketed paste makes multi-line pastes arrive between paste-start /
// paste-end keys instead of as a burst of Enter presses (benchmark P0-6).
if (tty) process.stdout.write('\u001b[?2004h')

// Restore the terminal on every exit path (SGR reset + visible cursor +
// bracketed paste off); a left-dirty terminal is the fastest way to look
// broken.
process.on('exit', () => {
  if (tty) {
    try {
      writeSync(1, '\u001b[0m\u001b[?25h\u001b[?2004l')
    } catch {
      // Nothing to restore onto (stdout already gone).
    }
  }
})

// ── screen writer that cooperates with the readline prompt ──────────────────

let rl = null
let streaming = false // non-TTY only: raw assistant text is mid-line
let awaitingAnswer = null // resolver capturing the next input line (approvals/questions)
let statusShown = false // the transient spinner/status line occupies the current row

// Streaming markdown (TTY only): completed source lines solidify into the
// scrollback; the unfinished tail lives in the dynamic bottom area and is
// re-rendered from source on every delta (benchmark P0-5).
const md = createMarkdownStream(style)
let tailRows = 0 // visual rows the rendered tail currently occupies

function clearPromptLine() {
  if (!tty) return
  cursorTo(process.stdout, 0)
  clearLine(process.stdout, 0)
  statusShown = false
}

/** Remove the rendered tail from the screen (cursor ends at column 0). */
function clearTailArea() {
  if (!tty || tailRows === 0) return
  if (tailRows > 1) process.stdout.write(`\u001b[${tailRows - 1}A`)
  process.stdout.write('\r\u001b[J')
  tailRows = 0
}

/** Paint the unfinished markdown tail at the bottom of the scrollback. */
function redrawTail() {
  if (!tty) return
  const rendered = md.renderTail()
  if (rendered === '') return
  process.stdout.write(rendered)
  tailRows = Math.max(1, Math.ceil(displayWidth(rendered) / Math.max(20, columns())))
}

/** Solidify already-rendered lines beneath everything transient. */
function commitLines(renderedLines) {
  clearTailArea()
  clearPromptLine()
  for (const rendered of renderedLines) process.stdout.write(`${rendered}\n`)
}

/** Re-echo a steer draft that a fixed-line print just wiped off the row. */
function repaintDraft() {
  if (rl !== null && tty && running && typingDuringRun) rl.prompt(true)
}

/** Print one full line, keeping the prompt and the streaming tail intact. */
function line(text = '') {
  if (!tty && streaming) {
    process.stdout.write('\n')
    streaming = false
  }
  clearTailArea()
  clearPromptLine()
  process.stdout.write(`${text}\n`)
  if (typingDuringRun) {
    repaintDraft() // the tail stays withheld while a steer draft is on the row
  } else {
    redrawTail()
  }
  // Piped output must stay free of prompt strings (CI / driver cleanliness).
  if (rl !== null && tty && !running && awaitingAnswer === null && !md.pending) rl.prompt(true)
}

// A resize invalidates the tail's wrap math: commit what is on screen as-is
// and let the rest of the source line start a fresh tail (never re-wrap
// history — benchmark P0-5).
process.stdout.on('resize', () => {
  if (!tty || tailRows === 0) return
  process.stdout.write('\n')
  tailRows = 0
  md.commitTail()
})

// ── session state ────────────────────────────────────────────────────────────

let sessionId = ''
let running = false
let turnClockStart = 0
let sawOutputThisTurn = false
let typingDuringRun = false
let lastToolOutput = null // { name, ok, text } — served by /last (benchmark P0-4)
const pendingTools = new Map() // callId → name (calls whose result has not arrived)
let render = createRenderState()

function setRunning(value) {
  if (running === value) return
  running = value
  if (value) {
    turnClockStart = Date.now()
    sawOutputThisTurn = false
    setTitle('● dsh-research · 运行中')
  } else {
    typingDuringRun = false
    pendingTools.clear()
    setTitle('dsh-research')
  }
}

let cardShownAt = 0 // debounce: keystrokes in flight must not answer a card

async function ask(promptText, signal) {
  if (signal.aborted || !rl) return ''
  return new Promise((resolveAnswer) => {
    const cancel = () => {
      if (tty && rl.line) {
        rl.write(null, { ctrl: true, name: 'e' })
        rl.write(null, { ctrl: true, name: 'u' })
      }
      clearPromptLine()
      awaitingAnswer = null
      rl.setPrompt(PROMPT)
      resolveAnswer('')
    }
    signal.addEventListener('abort', cancel, { once: true })
    awaitingAnswer = text => {
      signal.removeEventListener('abort', cancel)
      resolveAnswer(text)
    }
    cardShownAt = Date.now()
    clearPromptLine()
    if (tty) {
      rl.setPrompt(promptText)
      rl.prompt(true)
    } else {
      process.stdout.write(`${promptText}\n`)
    }
  })
}

/** Resolve a pending approval/question prompt (from Enter or from Esc). */
function answerPending(text) {
  // ~200ms guard after the card renders (typing residue must not confirm).
  if (tty && Date.now() - cardShownAt < 200) return
  const resolveAnswer = awaitingAnswer
  awaitingAnswer = null
  rl.setPrompt(PROMPT)
  resolveAnswer(text)
}

// ── waiting status line (spinner · label · elapsed · how to stop) ───────────

let spinnerIndex = 0
function drawStatus() {
  if (!tty || !running || md.pending || awaitingAnswer !== null || typingDuringRun) return
  const label = pendingTools.size > 0
    ? `${[...pendingTools.values()].at(-1)} 运行中`
    : (sawOutputThisTurn ? '生成中' : '思考中')
  const elapsed = Math.max(0, Math.round((Date.now() - turnClockStart) / 1000))
  const frame = sym.spinner[spinnerIndex++ % sym.spinner.length]
  cursorTo(process.stdout, 0)
  clearLine(process.stdout, 0)
  process.stdout.write(style.dim(`${frame} ${label}… (${elapsed}s · Esc 中断)`))
  statusShown = true
}
const statusTimer = setInterval(drawStatus, 120)
statusTimer.unref()

// ── ops → terminal ───────────────────────────────────────────────────────────

const TODO_MARKS = { pending: '·', in_progress: sym.spinner[0], completed: sym.ok }

function applyOp(op) {
  switch (op.kind) {
    case 'text': {
      sawOutputThisTurn = true
      if (!tty) {
        // Piped output: raw passthrough, no markdown, no redraw sequences.
        streaming = true
        process.stdout.write(op.text)
        break
      }
      const { completed } = md.push(op.text)
      clearTailArea()
      if (completed.length > 0) commitLines(completed)
      else if (statusShown) clearPromptLine()
      if (typingDuringRun) {
        repaintDraft() // keep the steer draft visible; the tail waits its turn
      } else {
        redrawTail()
      }
      break
    }
    case 'thinking':
      line(style.dim(`${sym.think} 思考中…(已折叠)`))
      break
    case 'tool-call':
      pendingTools.set(op.callId, op.name)
      line(style.cyan(`${sym.tool} ${op.name}`) + ' ' + style.dim(briefLine(op.args, Math.max(30, columns() - op.name.length - 6))))
      break
    case 'tool-result': {
      pendingTools.delete(op.callId)
      lastToolOutput = { name: op.name, ok: op.ok, text: op.text }
      const took = Number.isFinite(op.durationMs) ? style.dim(` (${formatDuration(op.durationMs)})`) : ''
      line(op.ok ? style.green(sym.ok) + ` ${op.name}${took}` : style.red(`${sym.fail} ${op.name} 失败`) + took)
      const { lines, hidden } = previewLines(op.text, { maxLines: op.ok ? 3 : 5, maxCols: columns() - 4, tail: !op.ok })
      for (const preview of lines) line('  ' + (op.ok ? style.dim(preview) : style.red(preview)))
      if (hidden > 0) line('  ' + style.dim(`${sym.more} 还有 ${hidden} 行(/last 查看全量)`))
      break
    }
    case 'user':
      line(style.cyan(`${sym.user} `) + op.text)
      break
    case 'todos': {
      const total = op.todos.length
      const done = op.todos.filter(todo => todo.status === 'completed').length
      line(style.dim(`待办 ${done}/${total}:` + op.todos.map(todo => ` ${TODO_MARKS[todo.status] ?? '·'} ${briefLine(todo.content, 40)}`).join(' ')))
      break
    }
    case 'turn-start':
      setRunning(true)
      break
    case 'message-end':
      if (tty) {
        const rest = md.flush()
        if (rest.length > 0) commitLines(rest)
        else clearTailArea()
        repaintDraft()
      } else if (streaming) {
        process.stdout.write('\n')
        streaming = false
      }
      break
    case 'turn-end': {
      setRunning(false)
      if (op.detail !== null) {
        line(op.reason === 'error' ? style.red(`${sym.stop} ${op.detail}`) : style.yellow(`${sym.stop} ${op.detail}`))
      }
      const stats = []
      if (Number.isFinite(op.durationMs)) stats.push(formatDuration(op.durationMs))
      if (op.usage.input > 0 || op.usage.output > 0) stats.push(`↑${formatTokens(op.usage.input)} ↓${formatTokens(op.usage.output)} tok`)
      line(style.dim(`${sym.rule.repeat(3)} ${stats.join(' · ')} ${sym.rule.repeat(3)}`))
      break
    }
    default:
      break
  }
}

// ── approvals & questions ────────────────────────────────────────────────────

async function answerCard(event, payload, signal) {
  if (event === 'approval/request') {
    const reason = payload.displayReason?.zh ?? payload.reason ?? ''
    const answer = await ask(style.yellow(`[审批] 允许工具 ${style.bold(payload.toolName)}? ${reason} (y=允许一次 / N=拒绝 / Esc=拒绝) ${sym.user} `), signal)
    return /^y(es)?$/i.test(answer.trim()) ? 'allowed-once' : 'rejected'
  }

  const answers = []
  for (const question of payload.questions) {
    line(style.yellow(`[提问] ${question.header ? question.header + ': ' : ''}${question.question}`))
    if (question.detail) line(question.detail)
    const options = question.options ?? []
    options.forEach((option, index) => {
      line(`  ${index + 1}. ${option.label}${option.description ? style.dim(' — ' + option.description) : ''}`)
    })
    const hint = options.length === 0 ? '直接回答'
      : question.multiSelect ? '选项号(逗号分隔)或直接回答' : '选项号或直接回答'
    while (true) {
      const raw = (await ask(style.yellow(`  (${hint}) ${sym.user} `), signal)).trim()
      if (signal.aborted) return { answers: [] }
      if (raw === '') {
        answers.push({ id: question.id, selected: question.intent?.kind === 'approval' ? [question.intent.reject] : [] })
        break
      }
      const picks = raw.split(',').map(part => Number(part.trim()))
      if (picks.every(n => Number.isInteger(n) && n >= 1 && n <= options.length)
          && (question.multiSelect || picks.length === 1)) {
        answers.push({ id: question.id, selected: [...new Set(picks.map(n => options[n - 1].label))] })
      } else if (question.intent?.kind === 'approval') {
        line(style.dim('请按选项号选择，Esc 跳过'))
        continue
      } else {
        answers.push({ id: question.id, selected: [], custom: raw })
      }
      break
    }
  }
  return { answers }
}

// ── boot ─────────────────────────────────────────────────────────────────────

const portFlag = flag('port')
const { url: baseUrl, launchUrl, child, stop } = await ensureServer({
  url: flag('url'),
  ...portFlag === undefined ? {} : { port: Number(portFlag) },
})
let connection
let creating = false
let reconnecting = false
let closing = false

const handlers = {
  onSession(id) {
    sessionId = id
    setRunning(false)
    render = createRenderState()
    lastToolOutput = null
  },
  onFollow(item) {
    for (const op of reduceFollowItem(render, item)) applyOp(op)
  },
  onQuestion: answerCard,
  onAnswered(event, value) {
    if (event === 'approval/request') line(style.dim(value === 'allowed-once' ? '→ 已允许一次' : '→ 已拒绝'))
    else line(style.dim(value.answers.some(item => item.selected.length || item.custom) ? '→ 已回答' : '→ 已跳过'))
  },
  onAgentError(message) {
    line(style.red('agent error: ' + message))
    setRunning(false)
  },
  onDisconnect(error) {
    if (rl && !closing && !reconnecting) void reconnect(error)
  },
}

async function reconnect(error) {
  reconnecting = true
  line(style.yellow('连接中断，正在重新连接：' + error.message))
  for (let attempt = 0; attempt < 5 && !closing; attempt++) {
    await sleep(500 * 2 ** attempt)
    if (closing) return
    try {
      connection = await connect(launchUrl, handlers)
      await connection.follow(sessionId)
      reconnecting = false
      line(style.dim('已重新连接'))
      return
    } catch {
      connection?.close()
    }
  }
  line(style.red('无法重新连接，请使用 dsh web 打印的最新启动地址重试。'))
  await shutdown(1)
}

async function newSession() {
  if (creating || reconnecting || running) throw new Error('请等待当前会话就绪或先 /cancel')
  creating = true
  try {
    const created = await connection.createSession(WORKSPACE, PRESET)
    line(style.dim(`session ${created.sessionId.slice(0, 20)}${sym.more} · preset ${created.agentPreset} · ${WORKSPACE}`))
  } finally { creating = false }
}

process.on('SIGTERM', () => { void shutdown(0) })
setTitle('dsh-research')
line(style.bold('dsh-research TUI') + style.dim(` · ${baseUrl}${child === null ? ' (attached)' : ' (started by tui)'}`))
line(style.dim('/help 查看命令;Esc 中断当前回合;运行中输入即 steer'))
try {
  connection = await connect(launchUrl, handlers)
  await newSession()
} catch (error) {
  line(style.red(error.message))
  await shutdown(1)
}

// ── input composing: multi-line drafts, paste safety, slash menu ────────────

// A draft can span lines: earlier lines wait here while the last one is still
// on the readline row (benchmark P0-6).
let draftLines = []
let pasting = false // between paste-start and paste-end keys
let continuation = false // the coming 'line' event continues the draft
// Ctrl+J (LF) inserts a newline — but only once a CR ('return') keypress has
// proven this terminal distinguishes the two; where CR arrives translated to
// LF, every Enter must keep submitting.
let sawReturnKey = false

function resetDraft() {
  draftLines = []
  if (rl !== null) rl.setPrompt(PROMPT)
}

function showSlashMenu() {
  clearTailArea()
  clearPromptLine()
  for (const [command, description] of SLASH_COMMANDS) {
    process.stdout.write(`  ${style.cyan(command.padEnd(8))} ${style.dim(description)}\n`)
  }
  rl.prompt(true)
}

rl = createInterface({
  input: process.stdin,
  output: process.stdout,
  prompt: PROMPT,
  completer: completeSlash,
})
if (tty) rl.prompt()

// The keypress tap is PREPENDED so it runs ahead of readline's own handler —
// it clears the status line before a typed character lands, sets the
// continuation flag before 'line' fires, and gives Esc its interrupt
// semantics. Crucially the decoder must be the one createInterface installed:
// it carries the 500ms escape-code timeout, without which a bare Esc never
// surfaces until the next keystroke arrives. A fast Esc Esc reaches us merged
// as a single meta+escape keypress.
let lastEscAt = 0
process.stdin.prependListener('keypress', (str, key) => {
  if (key === undefined) return
  if (key.name === 'paste-start') {
    pasting = true
    return
  }
  if (key.name === 'paste-end') {
    pasting = false
    const count = pastedLineCount(draftLines, rl?.line ?? '')
    if (count >= 2 && tty) {
      clearPromptLine()
      process.stdout.write(style.dim(`[已粘贴 ${count} 行,Enter 发送 / Ctrl+C 清空]`) + '\n')
      rl.prompt(true)
    }
    return
  }
  const now = Date.now()
  const next = continuationFromKey(key, { pasting, sawReturnKey })
  sawReturnKey = next.sawReturnKey
  if (next.continuation) continuation = true
  if (pasting) {
    if (running && statusShown) {
      clearPromptLine()
      typingDuringRun = true
    }
    return
  }
  if (key.name === 'escape') {
    if (awaitingAnswer !== null) {
      answerPending('') // Esc on a card = deny/skip, never an interrupt
      return
    }
    if (running) {
      void connection.cancel()
        .then(() => line(style.yellow(`${sym.stop} 已请求中断(已生成的内容保留)`)))
        .catch(() => line(style.dim('→ 中断请求失败')))
      return
    }
    // Idle: Esc Esc clears the draft (benchmark P1-3).
    if (isDoubleEscape(key, lastEscAt, now) && rl !== null && (rl.line !== '' || draftLines.length > 0)) {
      resetDraft()
      rl.write(null, { ctrl: true, name: 'e' })
      rl.write(null, { ctrl: true, name: 'u' })
    }
    lastEscAt = now
    return
  }
  if (key.ctrl === true || key.meta === true) return
  // '/' on an empty draft pops the command menu (benchmark P0-7).
  if (shouldPopSlashMenu(str, { line: rl?.line ?? '', draftCount: draftLines.length, awaiting: awaitingAnswer !== null }) && tty) {
    setImmediate(() => {
      if (rl.line === '/') showSlashMenu()
    })
  }
  if (running && statusShown) {
    clearPromptLine()
    typingDuringRun = true // stop the spinner while a steer draft is being typed
    if (rl !== null && tty) rl.prompt(true)
  }
})

rl.on('line', (input) => {
  if (awaitingAnswer !== null) {
    typingDuringRun = false
    answerPending(input.trim())
    return
  }
  // Multi-line composing: a paste newline or Ctrl+J queues the line; a
  // trailing backslash asks to continue on the next line.
  const folded = foldLine(draftLines, input, { continuation })
  continuation = false
  if (folded.kind === 'continue') {
    draftLines = folded.lines
    if (tty) {
      rl.setPrompt(CONTINUE_PROMPT)
      if (!pasting) rl.prompt()
    }
    return
  }
  const text = folded.text
  resetDraft()
  typingDuringRun = false
  void (async () => {
    try {
      if (text === '') {
        // nothing to send
      } else if (text === '/exit' || text === '/quit') {
        await shutdown(0)
      } else if (text === '/help') {
        line(style.dim(SLASH_COMMANDS.map(([command, description]) => `${command} ${description}`).join(' · ')))
        line(style.dim('Esc 中断当前回合(Esc Esc 清空草稿);Ctrl+C 运行中=中断、空闲两次=退出;运行中直接输入 = steer'))
        line(style.dim('多行:行尾 \\ 续行,或 Ctrl+J 插入换行;多行粘贴不会被拆开发送;Tab 补全命令'))
      } else if (text === '/last') {
        if (lastToolOutput === null) {
          line(style.dim('还没有工具输出'))
        } else {
          line(style.dim(`${sym.rule.repeat(3)} ${lastToolOutput.name} 完整输出(${lastToolOutput.ok ? '成功' : '失败'}) ${sym.rule.repeat(3)}`))
          for (const outputLine of String(lastToolOutput.text).split('\n')) line(outputLine)
          line(style.dim(`${sym.rule.repeat(3)} 输出结束 ${sym.rule.repeat(3)}`))
        }
      } else if (text === '/new') {
        await newSession()
      } else if (text === '/cancel') {
        await connection.cancel()
        line(style.dim('→ 已请求中断'))
      } else {
        if (creating || reconnecting) throw new Error('会话尚未就绪，请稍后再发送')
        const mode = running ? 'steer' : 'queue'
        const promptRpcId = randomUUID()
        registerOwnPrompt(render, promptRpcId)
        // Set this before admission: a short turn may finish before its HTTP reply.
        setRunning(true)
        try {
          await connection.prompt(text, mode, promptRpcId)
          if (mode === 'steer') line(style.dim('→ steering'))
        } catch (error) {
          render.ownPromptRpcIds.delete(promptRpcId)
          if (mode === 'queue') setRunning(false)
          throw error
        }
      }
    } catch (error) {
      line(style.red(error instanceof Error ? error.message : String(error)))
    }
    if (tty && !running && awaitingAnswer === null) rl.prompt(true)
  })()
})

// Ctrl+C, three states, never a one-keystroke quit: running → interrupt the
// turn (second press within 3s exits); idle with a draft → clear the draft;
// idle and empty → confirm, second press within 2s exits.
let runInterrupts = 0
let idleSigintAt = 0
rl.on('SIGINT', () => {
  void (async () => {
    if (awaitingAnswer !== null) {
      answerPending('')
      return
    }
    if (running) {
      runInterrupts += 1
      if (runInterrupts > 1) {
        await shutdown(0)
        return
      }
      try {
        await connection.cancel()
        line(style.yellow(`${sym.stop} 已请求中断(再按一次 Ctrl+C 退出)`))
      } catch {
        line(style.dim('→ 中断请求失败(再按一次 Ctrl+C 退出)'))
      }
      setTimeout(() => { runInterrupts = 0 }, 3_000)
      return
    }
    if (rl.line !== '' || draftLines.length > 0) {
      resetDraft()
      rl.write(null, { ctrl: true, name: 'e' })
      rl.write(null, { ctrl: true, name: 'u' })
      return
    }
    const now = Date.now()
    if (now - idleSigintAt < 2_000) {
      await shutdown(0)
      return
    }
    idleSigintAt = now
    line(style.dim('再按一次 Ctrl+C 退出'))
  })()
})
rl.on('close', () => { void shutdown(0) })
process.on('uncaughtException', (error) => {
  line(style.red(`内部错误:${error.message}`))
  void shutdown(1)
})

async function shutdown(code) {
  if (closing) return
  closing = true
  clearPromptLine()
  connection?.close()
  if (child !== null) {
    line(style.dim('stopping the dsh web server this TUI started …'))
    await stop()
  }
  process.exit(code)
}
