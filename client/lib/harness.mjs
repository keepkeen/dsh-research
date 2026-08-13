/**
 * Shared plumbing for the dsh-research terminal and desktop clients: find or
 * start a dsh web server, speak its /api RPC dialect, answer server-requests,
 * and consume the two WebSocket event downlinks. Zero dependencies; needs
 * Node >= 22 (global fetch + WebSocket). Works on macOS, Linux, and Windows.
 */

import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'

const IS_WINDOWS = process.platform === 'win32'

/**
 * POST one client-request and return the unwrapped result value (throws on
 * business error). `rpcId` may be supplied by the caller — a prompt's rpcId
 * comes back on its user/message event, letting the TUI skip its own echo.
 */
export async function rpc(baseUrl, method, payload, { signal, rpcId = randomUUID() } = {}) {
  const response = await fetch(`${baseUrl}/api/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'client-request', rpcId, method, payload }),
    signal,
  })
  if (!response.ok) throw new Error(`${method}: HTTP ${response.status}`)
  const body = await response.json()
  const result = body?.result
  if (result?.ok !== true) {
    const error = result?.error ?? {}
    throw new Error(`${method}: ${error.code ?? 'error'} — ${error.message ?? JSON.stringify(error)}`)
  }
  return result.value
}

/**
 * Answer one answerable server-request (approval/question frame) by echoing
 * its rpcId on POST /api/respond.
 */
export async function respond(baseUrl, rpcId, value) {
  const response = await fetch(`${baseUrl}/api/respond`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'client-response', rpcId, result: { ok: true, value } }),
  })
  if (!response.ok) throw new Error(`respond: HTTP ${response.status}`)
  return response.json()
}

/** Whether a dsh web server answers at this base URL. */
export async function probe(baseUrl, timeoutMs = 2_000) {
  try {
    await rpc(baseUrl, 'host.describe', {}, { signal: AbortSignal.timeout(timeoutMs) })
    return true
  } catch {
    return false
  }
}

/**
 * Find a running dsh web server or start one.
 * @param {{ url?: string, port?: number, quiet?: boolean }} [options]
 *   url    attach to this server only (error when unreachable);
 *   port   port for a spawned server (default 3080, dsh's own default).
 * @returns {Promise<{ url: string, child: import('node:child_process').ChildProcess | null, stop: () => Promise<void> }>}
 */
export async function ensureServer(options = {}) {
  const { url, port = 3080, quiet = false } = options
  const say = quiet ? () => {} : (message) => process.stderr.write(`${message}\n`)
  if (url !== undefined) {
    if (!(await probe(url))) throw new Error(`no dsh web server answers at ${url}`)
    return { url, child: null, stop: async () => {} }
  }
  const defaultUrl = `http://127.0.0.1:${port}`
  if (await probe(defaultUrl)) {
    say(`attached to running dsh web at ${defaultUrl}`)
    return { url: defaultUrl, child: null, stop: async () => {} }
  }
  say(`starting dsh web at ${defaultUrl} …`)
  const child = spawn('dsh', ['web', '--port', String(port)], {
    shell: IS_WINDOWS,
    stdio: ['ignore', 'ignore', 'pipe'],
    env: { ...process.env, DSH_TELEMETRY_DISABLED: process.env.DSH_TELEMETRY_DISABLED ?? '1' },
  })
  let spawnError = null
  child.once('error', (error) => { spawnError = error })
  let stderrTail = ''
  child.stderr.on('data', (chunk) => { stderrTail = (stderrTail + String(chunk)).slice(-2_000) })
  const deadline = Date.now() + 60_000
  while (Date.now() < deadline) {
    if (spawnError !== null) {
      throw new Error(`could not run \`dsh\`: ${spawnError.message} — install DeepSeek Harness first (npm install -g @deepseek-ai/dsh)`)
    }
    if (child.exitCode !== null) {
      throw new Error(`dsh web exited with code ${child.exitCode}:\n${stderrTail}`)
    }
    if (await probe(defaultUrl)) {
      const stop = async () => {
        if (child.exitCode !== null) return
        child.kill()
        const gone = Date.now() + 5_000
        while (child.exitCode === null && Date.now() < gone) await sleep(100)
        if (child.exitCode === null) child.kill('SIGKILL')
      }
      return { url: defaultUrl, child, stop }
    }
    await sleep(300)
  }
  child.kill()
  throw new Error(`dsh web did not become ready within 60s:\n${stderrTail}`)
}

/**
 * Open one server event downlink (`events.mux` or `events.host`) with
 * automatic reconnection. Frames arrive as server-requests; `onFrame`
 * receives (payload, rpcId) where `payload.type` discriminates.
 * @returns {() => void} disposer closing the stream for good.
 */
export function openEvents(baseUrl, stream, onFrame, { onStatus } = {}) {
  const wsUrl = `${baseUrl.replace(/^http/, 'ws')}/api/events.${stream}`
  let closed = false
  let socket = null
  let attempt = 0
  const connect = () => {
    if (closed) return
    socket = new WebSocket(wsUrl)
    socket.addEventListener('open', () => {
      attempt = 0
      onStatus?.('open')
    })
    socket.addEventListener('message', (event) => {
      try {
        const frame = JSON.parse(String(event.data))
        if (frame?.type === 'server-request' && frame.payload !== undefined) {
          onFrame(frame.payload, frame.rpcId)
        }
      } catch {
        // A malformed frame is dropped; the stream itself stays healthy.
      }
    })
    socket.addEventListener('close', () => {
      onStatus?.('closed')
      if (closed) return
      attempt += 1
      setTimeout(connect, Math.min(500 * attempt, 5_000))
    })
    socket.addEventListener('error', () => {
      // close always follows; reconnection is handled there.
    })
  }
  connect()
  return () => {
    closed = true
    try {
      socket?.close()
    } catch {
      // Already closed sockets throw on double-close in some states; irrelevant here.
    }
  }
}

/**
 * Create one research session (falling back to the default preset when the
 * research preset is not installed).
 * @returns {Promise<{ sessionId: string, agentPreset?: string, fallback: boolean }>}
 */
export async function createResearchSession(baseUrl, cwd) {
  try {
    const value = await rpc(baseUrl, 'session.create', { cwd, agentPreset: 'research' })
    return { ...value, fallback: false }
  } catch (error) {
    const value = await rpc(baseUrl, 'session.create', { cwd })
    return { ...value, fallback: true, fallbackReason: error instanceof Error ? error.message : String(error) }
  }
}
