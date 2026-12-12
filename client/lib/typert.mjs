/**
 * DSH operator connection (0.2.2-rc.5 / 0.3.0-alpha.1). Each connection owns
 * exactly one authenticated socket. Closing it invalidates its HTTP cookie;
 * reconnect by opening a new peer and following the same session, never by
 * replaying a prompt, approval, or session creation.
 */
import { randomUUID } from 'node:crypto'
import { parseLaunchUrl } from './harness.mjs'

const HANDSHAKE = 15_000

export async function connect(launchUrl, handlers = {}, transport = globalThis) {
  const { url } = parseLaunchUrl(launchUrl)
  const login = new URL('connect', url)
  login.search = new URL(launchUrl).search
  login.searchParams.set('interactions', 'answer')
  const auth = await transport.fetch(login, { redirect: 'manual', signal: AbortSignal.timeout(HANDSHAKE) })
  const mux = new URL('api/remote.mux', url)
  const location = auth.headers.get('location')
  const cookie = auth.headers.getSetCookie().map(entry => entry.split(';')[0]).join('; ')
  if (auth.status !== 302 || !location || new URL(location, login).href !== mux.href || !cookie) {
    throw new Error('DSH operator login failed (HTTP ' + auth.status + '). Use the current dsh web launch URL.')
  }
  mux.protocol = mux.protocol === 'https:' ? 'wss:' : 'ws:'
  const socket = new transport.WebSocket(mux.href, { headers: { cookie } })
  const streams = new Map()
  const pending = new Map()
  const lifetime = new AbortController()
  const ready = Promise.withResolvers()
  let clientId
  let sessionId
  let stopFollow
  let queue = Promise.resolve()

  function close(error) {
    if (lifetime.signal.aborted) return
    lifetime.abort()
    for (const card of pending.values()) card.abort()
    for (const listener of streams.values()) listener.end(new Error('DSH connection closed'))
    streams.clear()
    socket.close()
    if (!clientId) ready.reject(error ?? new Error('DSH closed before the event stream was ready'))
    else if (error) handlers.onDisconnect?.(error)
  }

  async function rpc(method, args, rpcId = randomUUID()) {
    lifetime.signal.throwIfAborted()
    const response = await transport.fetch(new URL('api/' + method, url), {
      method: 'POST', redirect: 'error',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'client-request', rpcId, method, payload: { args } }),
      signal: AbortSignal.any([lifetime.signal, AbortSignal.timeout(60_000)]),
    })
    if (!response.ok) throw new Error(method + ': HTTP ' + response.status)
    const body = await response.json()
    if (body?.type !== 'server-response' || body.rpcId !== rpcId) throw new Error(method + ': invalid response or rpcId')
    if (body.result?.ok !== true) {
      const error = body.result?.error
      throw new Error(method + ': ' + (error?.code ?? 'error') + ' — ' + (error?.message ?? 'invalid result'))
    }
    if ((method === 'session/prompt' || method === 'session/cancel') && body.result.value?.accepted !== true) {
      throw new Error(method + ': request was not accepted')
    }
    return body.result.value
  }

  function stream(endpoint, args, item, end) {
    lifetime.signal.throwIfAborted()
    const streamId = randomUUID()
    streams.set(streamId, { item, end })
    socket.send(JSON.stringify({ type: 'open', streamId, endpoint, payload: { args } }))
    return () => {
      if (streams.delete(streamId) && socket.readyState === 1) {
        socket.send(JSON.stringify({ type: 'cancel', streamId }))
      }
    }
  }

  function respond(eventId, outcome) {
    return rpc('$events/result', { clientId, eventId, outcome })
  }

  async function answer(frame, controller) {
    const { event, eventId, request } = frame
    const { signal } = controller
    let stopWait, timer
    try {
      if (signal.aborted) return
      // A timed ask_user_question needs a separate foreground claim. Keep
      // that stream open until the Host accepts the answer or cancels it.
      if (event === 'user-questions/request' && request.wait?.timed === true) {
        let claimActive = false
        const claim = Promise.withResolvers()
        signal.addEventListener('abort', () => claim.resolve(), { once: true })
        stopWait = stream('userQuestions/attachWait', { agentId: frame.agentId, callId: request.wait.callId },
          value => claim.resolve(value?.remainingMs), () => {
            if (!claimActive) claim.resolve()
            else controller.abort()
          })
        const remaining = await claim.promise
        if (signal.aborted) return
        if (!Number.isFinite(remaining)) return await respond(eventId, { kind: 'next' })
        claimActive = true
        timer = setTimeout(() => controller.abort('timeout'), Math.max(0, remaining))
      }
      const value = await handlers.onQuestion(event, request, signal)
      if (signal.aborted) {
        if (signal.reason === 'timeout') {
          await respond(eventId, { kind: 'rejected', error: {
            name: 'UserQuestionError', code: 'ASK_TIMED_OUT', message: 'Question timed out',
          } })
        }
        return
      }
      await respond(eventId, { kind: 'result', value })
      handlers.onAnswered?.(event, value)
    } finally {
      clearTimeout(timer)
      stopWait?.()
      pending.delete(eventId)
    }
  }

  function events(value) {
    if (!clientId) {
      if (value?.type !== 'ready' || !value.clientId) throw new Error('Missing DSH $events readiness frame')
      clientId = value.clientId
      ready.resolve()
      return
    }
    if (value.type === 'emit' && value.event === 'api-session/error' && value.args[0] === sessionId) {
      handlers.onAgentError?.(value.args[1])
    } else if (value.type === 'cancel') {
      pending.get(value.eventId)?.abort()
    } else if (value.type === 'waterfall') {
      if (!sessionId || value.agentId !== sessionId || !handlers.onQuestion ||
          !['approval/request', 'user-questions/request'].includes(value.event)) {
        void respond(value.eventId, { kind: 'next' }).catch(close)
        return
      }
      if (pending.has(value.eventId)) return
      const controller = new AbortController()
      pending.set(value.eventId, controller)
      // One readline prompt at a time. A cancelled card can never donate its
      // answer to a second request, even if both arrived in one socket tick.
      queue = queue.then(() => answer(value, controller)).catch(close)
    }
  }

  socket.addEventListener('open', () => {
    if (lifetime.signal.aborted) return
    try { stream('$events', {}, events, close) } catch (error) { close(error) }
  })
  socket.addEventListener('message', event => {
    try {
      const frame = JSON.parse(String(event.data))
      const listener = streams.get(frame.streamId)
      if (!listener) return // trailing data on an already cancelled stream
      if (frame.type === 'item') listener.item(frame.value)
      else {
        streams.delete(frame.streamId)
        listener.end(new Error(frame.error?.message ?? 'DSH stream ended'))
      }
    } catch (error) { close(error) }
  })
  socket.addEventListener('close', () => close(new Error('DSH socket closed')))
  socket.addEventListener('error', () => close(new Error('DSH socket connection failed')))
  const timer = setTimeout(() => close(new Error('Timed out opening DSH $events')), HANDSHAKE)
  try { await ready.promise } finally { clearTimeout(timer) }

  async function follow(id, fresh = false) {
    if (pending.size) throw new Error('Finish pending approvals or questions before changing sessions')
    stopFollow?.()
    sessionId = id
    const opening = Promise.withResolvers()
    let opened = false
    const request = { address: { kind: 'session', sessionId }, assistantStream: true }
    stopFollow = stream('session/follow', { request }, item => {
      if (!opened) {
        if (item.type !== 'snapshot' || item.header?.id !== sessionId) throw new Error('Unexpected session snapshot')
        if (fresh) handlers.onSession?.(id)
        opened = true
        opening.resolve()
      }
      handlers.onFollow?.(item)
    }, error => {
      if (!opened) opening.reject(error)
      else close(error)
    })
    const timeout = setTimeout(() => opening.reject(new Error('Timed out following DSH session')), HANDSHAKE)
    try { await opening.promise } catch (error) {
      close(error)
      throw error
    } finally { clearTimeout(timeout) }
  }

  return {
    close, follow,
    async createSession(cwd, agentPreset = 'research') {
      if (pending.size) throw new Error('Finish pending approvals or questions before changing sessions')
      const created = await rpc('session/create', { request: { cwd, agentPreset } })
      if (!created?.sessionId || created.agentPreset !== agentPreset) {
        throw new Error('Requested preset unavailable. Run node install.mjs and restart dsh web.')
      }
      await follow(created.sessionId, true)
      return created
    },
    prompt(text, mode, requestId = randomUUID()) {
      const request = {
        sessionId, mode, requestId, content: [{ type: 'text', text }],
        clientTimeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      }
      return rpc('session/prompt', { request }, requestId)
    },
    cancel: () => rpc('session/cancel', { request: { sessionId } }),
  }
}
