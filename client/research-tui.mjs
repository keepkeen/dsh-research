#!/usr/bin/env node
/**
 * dsh-research TUI — an interactive terminal client for the research preset.
 * Talks to a dsh web server over its own /api dialect (found or started
 * automatically), streams the session live over WebSocket, and answers tool
 * approvals and ask-user questions right in the terminal.
 *
 *   node client/research-tui.mjs                 start (or attach) and chat
 *   node client/research-tui.mjs --url URL       attach to a running server
 *   node client/research-tui.mjs --port 3080     port when self-starting
 *   node client/research-tui.mjs --workspace DIR workspace (default: cwd)
 *   node client/research-tui.mjs --preset NAME   agent preset (default: research)
 *   node client/research-tui.mjs --plain         no colors / ASCII symbols
 *
 * In-chat commands: /new  /cancel  /help  /exit
 * Typing while the agent is running steers it (message lands mid-turn).
 * Ctrl+C interrupts the current turn; NO_COLOR / non-TTY output degrades to
 * plain text.
 *
 * Zero dependencies; Node >= 22; macOS / Linux / Windows (ANSI-capable
 * terminal — Windows Terminal or VS Code terminal work).
 */

import { createInterface, cursorTo, clearLine } from 'node:readline'
import { resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { ensureServer, rpc, respond, openEvents, createResearchSession } from './lib/harness.mjs'
import {
  detectCaps, createStyles, pickSymbols,
  createRenderState, registerOwnPrompt, reduceSessionEvent,
  briefLine, previewLines, formatDuration, formatTokens,
} from './lib/tui-render.mjs'

// ── arguments ────────────────────────────────────────────────────────────────

const args = process.argv.slice(2)
const flag = (name) => {
  const index = args.indexOf(`--${name}`)
  return index !== -1 && args[index + 1] !== undefined ? args[index + 1] : undefined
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

// ── screen writer that cooperates with the readline prompt ──────────────────

let rl = null
let streaming = false // an assistant text stream is mid-line
let awaitingAnswer = null // resolver capturing the next input line (approvals/questions)

function clearPromptLine() {
  if (!tty) return
  cursorTo(process.stdout, 0)
  clearLine(process.stdout, 0)
}

/** Print one full line, keeping the prompt intact when idle. */
function line(text = '') {
  if (streaming) {
    process.stdout.write('\n')
    streaming = false
  }
  clearPromptLine()
  process.stdout.write(`${text}\n`)
  // Piped output must stay free of prompt strings (CI / driver cleanliness).
  if (rl !== null && tty && !running && awaitingAnswer === null) rl.prompt(true)
}

/** Append streamed text without a newline. */
function stream(text) {
  if (!streaming) clearPromptLine()
  streaming = true
  process.stdout.write(text)
}

// ── session state ────────────────────────────────────────────────────────────

let sessionId = ''
let running = false
const render = createRenderState()

async function ask(promptText) {
  return new Promise((resolveAnswer) => {
    awaitingAnswer = resolveAnswer
    clearPromptLine()
    if (tty) {
      rl.setPrompt(promptText)
      rl.prompt(true)
    } else {
      process.stdout.write(`${promptText}\n`)
    }
  })
}

// ── ops → terminal ───────────────────────────────────────────────────────────

const TODO_MARKS = { pending: '·', in_progress: sym.spinner[0], completed: sym.ok }

function applyOp(op) {
  switch (op.kind) {
    case 'text':
      stream(op.text)
      break
    case 'thinking':
      line(style.dim(`${sym.think} 思考中…(已折叠)`))
      break
    case 'tool-call':
      line(style.cyan(`${sym.tool} ${op.name}`) + ' ' + style.dim(briefLine(op.args, Math.max(30, columns() - op.name.length - 6))))
      break
    case 'tool-result': {
      const took = Number.isFinite(op.durationMs) ? style.dim(` (${formatDuration(op.durationMs)})`) : ''
      line(op.ok ? style.green(sym.ok) + ` ${op.name}${took}` : style.red(`${sym.fail} ${op.name} 失败`) + took)
      const { lines, hidden } = previewLines(op.text, { maxLines: op.ok ? 3 : 5, maxCols: columns() - 4, tail: !op.ok })
      for (const preview of lines) line('  ' + (op.ok ? style.dim(preview) : style.red(preview)))
      if (hidden > 0) line('  ' + style.dim(`${sym.more} 还有 ${hidden} 行`))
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
      running = true
      break
    case 'message-end':
      if (streaming) {
        process.stdout.write('\n')
        streaming = false
      }
      break
    case 'turn-end': {
      running = false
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

function onSessionEvent(event) {
  for (const op of reduceSessionEvent(render, event)) applyOp(op)
}

/** Refetch history after a reconnect; the seq cursor drops replayed events. */
async function backfill() {
  try {
    const value = await rpc(baseUrl, 'session.history', { sessionId })
    for (const entry of value.events ?? []) onSessionEvent(entry.event)
  } catch {
    // The next live event or backfill attempt will catch us up.
  }
}

// ── approvals & questions ────────────────────────────────────────────────────

async function onApprovalRequested(payload, rpcId) {
  const reason = payload.reason === undefined ? '' : ` — ${payload.reason}`
  const answer = await ask(style.yellow(`[审批] 允许工具 ${style.bold(payload.toolName)}?${reason} (y/N) ${sym.user} `))
  const outcome = /^y(es)?$/i.test(answer.trim()) ? 'allowed-once' : 'rejected'
  await respond(baseUrl, rpcId, { sessionId: payload.sessionId, approvalId: payload.approvalId, outcome })
  line(style.dim(`→ ${outcome === 'allowed-once' ? '已允许' : '已拒绝'}`))
}

async function onQuestionRequested(payload, rpcId) {
  const answers = []
  for (const question of payload.questions ?? []) {
    line(style.yellow(`[提问] ${question.header === undefined ? '' : `${style.bold(question.header)}: `}${question.question}`))
    const options = Array.isArray(question.options) ? question.options : []
    options.forEach((option, index) => {
      line(`  ${index + 1}. ${option.label}${option.description === undefined ? '' : style.dim(` — ${option.description}`)}`)
    })
    const hint = options.length > 0
      ? (question.multi_select === true ? '选项号(逗号分隔)或直接回答' : '选项号或直接回答')
      : '直接回答'
    const raw = (await ask(style.yellow(`  (${hint}) ${sym.user} `))).trim()
    const picks = raw.split(',').map(part => Number.parseInt(part.trim(), 10))
      .filter(number => Number.isInteger(number) && number >= 1 && number <= options.length)
    if (options.length > 0 && picks.length > 0) {
      answers.push({ id: question.id, selected: picks.map(number => options[number - 1].label) })
    } else {
      answers.push({ id: question.id, selected: [], custom: raw })
    }
  }
  await respond(baseUrl, rpcId, { sessionId: payload.sessionId, answer: { answers } })
  line(style.dim('→ 已回答'))
}

// ── boot ─────────────────────────────────────────────────────────────────────

const portFlag = flag('port')
const { url: baseUrl, child, stop } = await ensureServer({
  url: flag('url'),
  ...portFlag === undefined ? {} : { port: Number.parseInt(portFlag, 10) },
})

async function newSession() {
  const created = PRESET === 'research'
    ? await createResearchSession(baseUrl, WORKSPACE)
    : { ...await rpc(baseUrl, 'session.create', { cwd: WORKSPACE, agentPreset: PRESET }), fallback: false }
  sessionId = created.sessionId
  running = false
  render.cursor = -1
  render.toolCalls.clear()
  if (created.fallback) {
    line(style.yellow(`预设 "${PRESET}" 不可用,已回退到默认预设(运行 install.mjs 可安装科研模式)`))
  }
  line(style.dim(`session ${sessionId.slice(0, 20)}${sym.more} · preset ${created.agentPreset ?? 'default'} · ${WORKSPACE}`))
}

const disposers = []
let muxWasOpen = false
disposers.push(openEvents(baseUrl, 'mux', (payload, rpcId) => {
  if (payload.sessionId !== undefined && payload.sessionId !== sessionId) return
  switch (payload.type) {
    case 'session/event':
      onSessionEvent(payload.event)
      break
    case 'approval/requested':
      void onApprovalRequested(payload, rpcId).catch(error => line(style.red(`approval failed: ${error.message}`)))
      break
    case 'question/requested':
      void onQuestionRequested(payload, rpcId).catch(error => line(style.red(`answer failed: ${error.message}`)))
      break
    case 'stream/error':
      line(style.yellow(`stream error: ${briefLine(payload.error?.message ?? '', 120)}`))
      break
    default:
      break
  }
}, {
  onStatus: (status) => {
    if (status !== 'open') return
    if (muxWasOpen && sessionId !== '') void backfill()
    muxWasOpen = true
  },
}))
disposers.push(openEvents(baseUrl, 'host', (payload) => {
  if (payload.type === 'host/agent-error' && payload.sessionId === sessionId) {
    line(style.red(`agent error: ${payload.message}`))
    running = false
  }
}))

line(style.bold('dsh-research TUI') + style.dim(` · ${baseUrl}${child === null ? ' (attached)' : ' (started by tui)'}`))
line(style.dim('/help 查看命令;Ctrl+C 中断当前回合;运行中输入即 steer'))
await newSession()

rl = createInterface({ input: process.stdin, output: process.stdout, prompt: style.cyan(`${sym.user} `) })
if (tty) rl.prompt()

rl.on('line', (input) => {
  const text = input.trim()
  if (awaitingAnswer !== null) {
    const resolveAnswer = awaitingAnswer
    awaitingAnswer = null
    rl.setPrompt(style.cyan(`${sym.user} `))
    resolveAnswer(text)
    return
  }
  void (async () => {
    try {
      if (text === '') {
        // nothing to send
      } else if (text === '/exit' || text === '/quit') {
        await shutdown(0)
      } else if (text === '/help') {
        line(style.dim('/new 新会话 · /cancel 中断回合 · /exit 退出;运行中直接输入 = steer'))
      } else if (text === '/new') {
        await newSession()
      } else if (text === '/cancel') {
        await rpc(baseUrl, 'session.cancel', { sessionId })
        line(style.dim('→ 已请求中断'))
      } else {
        const mode = running ? 'steer' : 'queue'
        const promptRpcId = randomUUID()
        registerOwnPrompt(render, promptRpcId)
        await rpc(baseUrl, 'session.prompt', {
          sessionId,
          mode,
          content: [{ type: 'text', text }],
          clientTimeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        }, { rpcId: promptRpcId })
        if (mode === 'steer') line(style.dim('→ steering'))
        running = true
      }
    } catch (error) {
      line(style.red(error instanceof Error ? error.message : String(error)))
    }
    if (tty && !running && awaitingAnswer === null) rl.prompt(true)
  })()
})

let interrupts = 0
rl.on('SIGINT', () => {
  void (async () => {
    interrupts += 1
    if (running && interrupts === 1) {
      try {
        await rpc(baseUrl, 'session.cancel', { sessionId })
        line(style.dim('→ 已请求中断(再按一次 Ctrl+C 退出)'))
      } catch {
        line(style.dim('→ 中断请求失败'))
      }
      setTimeout(() => { interrupts = 0 }, 3_000)
      return
    }
    await shutdown(0)
  })()
})
rl.on('close', () => { void shutdown(0) })

async function shutdown(code) {
  for (const dispose of disposers) dispose()
  if (child !== null) {
    line(style.dim('stopping the dsh web server this TUI started …'))
    await stop()
  }
  process.exit(code)
}
