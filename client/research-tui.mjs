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
 *
 * In-chat commands: /new  /cancel  /help  /exit
 * Typing while the agent is running steers it (message lands mid-turn).
 *
 * Zero dependencies; Node >= 22; macOS / Linux / Windows (ANSI-capable
 * terminal — Windows Terminal or VS Code terminal work).
 */

import { createInterface, cursorTo, clearLine } from 'node:readline'
import { resolve } from 'node:path'
import { ensureServer, rpc, respond, openEvents, createResearchSession } from './lib/harness.mjs'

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

// ── tiny ANSI layer ──────────────────────────────────────────────────────────

const tty = process.stdout.isTTY === true
const paint = (code) => (text) => (tty ? `\u001b[${code}m${text}\u001b[0m` : String(text))
const dim = paint('2')
const cyan = paint('36')
const green = paint('32')
const red = paint('31')
const yellow = paint('33')
const bold = paint('1')

/** Truncate for single-line display. */
const brief = (value, max = 110) => {
  const text = typeof value === 'string' ? value : JSON.stringify(value)
  const flat = text.replace(/\s+/g, ' ')
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}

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
  if (rl !== null && !running && awaitingAnswer === null) rl.prompt(true)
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

async function ask(promptText) {
  return new Promise((resolveAnswer) => {
    awaitingAnswer = resolveAnswer
    clearPromptLine()
    rl.setPrompt(promptText)
    rl.prompt(true)
  })
}

// ── event handling ───────────────────────────────────────────────────────────

function onSessionEvent(event) {
  switch (event.type) {
    case 'turn/start':
      running = true
      break
    case 'turn/end':
      running = false
      line(dim('─'.repeat(Math.min(60, process.stdout.columns ?? 60))))
      break
    case 'assistant/chunk': {
      const chunk = event.data?.chunk ?? {}
      if (chunk.type === 'text-delta' && typeof chunk.text === 'string') stream(chunk.text)
      else if (chunk.type === 'reasoning-delta' && typeof chunk.text === 'string') stream(dim(chunk.text))
      break
    }
    case 'tool/call':
      line(cyan(`\u2699 ${event.data?.name ?? 'tool'} ${dim(brief(event.data?.arguments ?? {}))}`))
      break
    case 'tool/result': {
      const isError = event.data?.isError === true
      const content = Array.isArray(event.data?.content) ? event.data.content : []
      const text = content.map(block => (block?.type === 'text' ? block.text : `[${block?.type}]`)).join(' ')
      line(isError ? red(`\u2717 ${brief(text)}`) : green(`\u2713 ${dim(brief(text))}`))
      break
    }
    default:
      break
  }
}

async function onApprovalRequested(payload, rpcId) {
  const reason = payload.reason === undefined ? '' : ` — ${payload.reason}`
  const answer = await ask(yellow(`[\u5ba1\u6279] \u5141\u8bb8\u5de5\u5177 ${bold(payload.toolName)}?${reason} (y/N) \u276f `))
  const outcome = /^y(es)?$/i.test(answer.trim()) ? 'allowed-once' : 'rejected'
  await respond(baseUrl, rpcId, { sessionId: payload.sessionId, approvalId: payload.approvalId, outcome })
  line(dim(`\u2192 ${outcome === 'allowed-once' ? '\u5df2\u5141\u8bb8' : '\u5df2\u62d2\u7edd'}`))
}

async function onQuestionRequested(payload, rpcId) {
  const answers = []
  for (const question of payload.questions ?? []) {
    line(yellow(`[\u63d0\u95ee] ${question.header === undefined ? '' : `${bold(question.header)}: `}${question.question}`))
    const options = Array.isArray(question.options) ? question.options : []
    options.forEach((option, index) => {
      line(`  ${index + 1}. ${option.label}${option.description === undefined ? '' : dim(` — ${option.description}`)}`)
    })
    const hint = options.length > 0
      ? (question.multi_select === true ? '\u9009\u9879\u53f7(\u9017\u53f7\u5206\u9694)\u6216\u76f4\u63a5\u56de\u7b54' : '\u9009\u9879\u53f7\u6216\u76f4\u63a5\u56de\u7b54')
      : '\u76f4\u63a5\u56de\u7b54'
    const raw = (await ask(yellow(`  (${hint}) \u276f `))).trim()
    const picks = raw.split(',').map(part => Number.parseInt(part.trim(), 10))
      .filter(number => Number.isInteger(number) && number >= 1 && number <= options.length)
    if (options.length > 0 && picks.length > 0) {
      answers.push({ id: question.id, selected: picks.map(number => options[number - 1].label) })
    } else {
      answers.push({ id: question.id, selected: [], custom: raw })
    }
  }
  await respond(baseUrl, rpcId, { sessionId: payload.sessionId, answer: { answers } })
  line(dim('\u2192 \u5df2\u56de\u7b54'))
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
  if (created.fallback) {
    line(yellow(`\u9884\u8bbe "${PRESET}" \u4e0d\u53ef\u7528\uff0c\u5df2\u56de\u9000\u5230\u9ed8\u8ba4\u9884\u8bbe\uff08\u8fd0\u884c install.mjs \u53ef\u5b89\u88c5\u79d1\u7814\u6a21\u5f0f\uff09`))
  }
  line(dim(`session ${sessionId.slice(0, 20)}\u2026 · preset ${created.agentPreset ?? 'default'} · ${WORKSPACE}`))
}

const disposers = []
disposers.push(openEvents(baseUrl, 'mux', (payload, rpcId) => {
  if (payload.sessionId !== undefined && payload.sessionId !== sessionId) return
  switch (payload.type) {
    case 'session/event':
      onSessionEvent(payload.event)
      break
    case 'approval/requested':
      void onApprovalRequested(payload, rpcId).catch(error => line(red(`approval failed: ${error.message}`)))
      break
    case 'question/requested':
      void onQuestionRequested(payload, rpcId).catch(error => line(red(`answer failed: ${error.message}`)))
      break
    case 'stream/error':
      line(yellow(`stream error: ${brief(payload.error?.message ?? '')}`))
      break
    default:
      break
  }
}))
disposers.push(openEvents(baseUrl, 'host', (payload) => {
  if (payload.type === 'host/agent-error' && payload.sessionId === sessionId) {
    line(red(`agent error: ${payload.message}`))
    running = false
  }
}))

line(bold('dsh-research TUI') + dim(` · ${baseUrl}${child === null ? ' (attached)' : ' (started by tui)'}`))
line(dim('/help \u67e5\u770b\u547d\u4ee4\uff1bCtrl+C \u4e2d\u65ad\u5f53\u524d\u56de\u5408\uff1b\u8fd0\u884c\u4e2d\u8f93\u5165\u5373 steer'))
await newSession()

rl = createInterface({ input: process.stdin, output: process.stdout, prompt: cyan('\u276f ') })
rl.prompt()

rl.on('line', (input) => {
  const text = input.trim()
  if (awaitingAnswer !== null) {
    const resolveAnswer = awaitingAnswer
    awaitingAnswer = null
    rl.setPrompt(cyan('\u276f '))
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
        line(dim('/new \u65b0\u4f1a\u8bdd · /cancel \u4e2d\u65ad\u56de\u5408 · /exit \u9000\u51fa\uff1b\u8fd0\u884c\u4e2d\u76f4\u63a5\u8f93\u5165 = steer'))
      } else if (text === '/new') {
        await newSession()
      } else if (text === '/cancel') {
        await rpc(baseUrl, 'session.cancel', { sessionId })
        line(dim('\u2192 \u5df2\u8bf7\u6c42\u4e2d\u65ad'))
      } else {
        const mode = running ? 'steer' : 'queue'
        await rpc(baseUrl, 'session.prompt', {
          sessionId,
          mode,
          content: [{ type: 'text', text }],
          clientTimeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        })
        if (mode === 'steer') line(dim('\u2192 steering'))
        running = true
      }
    } catch (error) {
      line(red(error instanceof Error ? error.message : String(error)))
    }
    if (!running && awaitingAnswer === null) rl.prompt(true)
  })()
})

let interrupts = 0
rl.on('SIGINT', () => {
  void (async () => {
    interrupts += 1
    if (running && interrupts === 1) {
      try {
        await rpc(baseUrl, 'session.cancel', { sessionId })
        line(dim('\u2192 \u5df2\u8bf7\u6c42\u4e2d\u65ad\uff08\u518d\u6309\u4e00\u6b21 Ctrl+C \u9000\u51fa\uff09'))
      } catch {
        line(dim('\u2192 \u4e2d\u65ad\u8bf7\u6c42\u5931\u8d25'))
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
    line(dim('stopping the dsh web server this TUI started \u2026'))
    await stop()
  }
  process.exit(code)
}
