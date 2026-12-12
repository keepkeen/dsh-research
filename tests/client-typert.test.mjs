import test from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate as tick } from 'node:timers/promises'
import { parseLaunchUrl } from '../client/lib/harness.mjs'
import { connect } from '../client/lib/typert.mjs'
import { createRenderState, reduceFollowItem } from '../client/lib/tui-render.mjs'

// Pure in-memory DSH carrier: no port, account, credentials, or provider.
const launch = 'https://dsh.example.test/ui/?token=fixture-only'
const snapshot = id => ({ type: 'snapshot', header: { id }, records: [], cursor: -1 })
function fixture({ location = './api/remote.mux', mutation } = {}) {
  const posts = [], sent = []
  let socket
  class Socket extends EventTarget {
    constructor(url, init) {
      super()
      assert.equal(url, 'wss://dsh.example.test/ui/api/remote.mux')
      assert.equal(init.headers.cookie, 'fixture=peer')
      socket = this
      this.readyState = 1
      queueMicrotask(() => this.dispatchEvent(new Event('open')))
    }
    send(text) {
      const data = JSON.parse(text)
      sent.push(data)
      if (data.endpoint === '$events') {
        queueMicrotask(() => this.deliver('$events', { type: 'ready', clientId: 'generation' }))
      } else if (data.endpoint === 'session/follow') {
        queueMicrotask(() => this.deliver('session/follow', snapshot(data.payload.args.request.address.sessionId)))
      }
    }
    deliver(endpoint, value) {
      const streamId = sent.findLast(frame => frame.endpoint === endpoint).streamId
      this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ type: 'item', streamId, value }) }))
    }
    close() { this.readyState = 3 }
  }
  const transport = {
    WebSocket: Socket,
    async fetch(url, init) {
      if (url.pathname.endsWith('/connect')) {
        assert.equal(url.href, 'https://dsh.example.test/ui/connect?token=fixture-only&interactions=answer')
        assert.equal(init.redirect, 'manual')
        return new Response(null, { status: 302, headers: { location, 'set-cookie': 'fixture=peer; HttpOnly' } })
      }
      const body = JSON.parse(init.body)
      assert.equal(body.type, 'client-request')
      assert.equal(url.href, 'https://dsh.example.test/ui/api/' + body.method)
      assert.equal(init.method, 'POST')
      assert.equal(init.headers.cookie, 'fixture=peer')
      assert.equal(init.redirect, 'error')
      posts.push(body)
      const value = body.method === 'session/create' ? { sessionId: 's', agentPreset: 'research' } : { accepted: true }
      const response = { type: 'server-response', rpcId: body.rpcId, result: { ok: true, value } }
      mutation?.(response)
      return Response.json(response)
    },
  }
  return {
    transport, posts, sent,
    event: value => socket.deliver('$events', value),
    item: (endpoint, value) => socket.deliver(endpoint, value),
  }
}

test('launch URLs keep the mount, redact credentials and reject unsafe or missing tokens', () => {
  assert.equal(parseLaunchUrl(launch).url, 'https://dsh.example.test/ui/')
  assert.equal(parseLaunchUrl('http://127.0.0.1:3080/?token=fixture-only').url, 'http://127.0.0.1:3080/')
  for (const url of [launch.replace('https:', 'http:'), launch + '&token=again', launch.split('?')[0], 'invalid']) {
    assert.throws(() => parseLaunchUrl(url), error => !String(error).includes('fixture-only'))
  }
})

test('a cross-origin login redirect never receives the API cookie', async () => {
  await assert.rejects(connect(launch, {}, fixture({ location: 'https://other.example.test/api/remote.mux' }).transport), /login failed/)
})

test('one operator socket multiplexes $events and session/follow before prompt and cancel', async t => {
  const f = fixture()
  const seen = []
  const peer = await connect(launch, { onFollow: item => seen.push(item) }, f.transport)
  t.after(() => peer.close())
  await peer.createSession('/papers')
  assert.deepEqual(f.sent.map(row => row.endpoint), ['$events', 'session/follow'])
  assert.deepEqual(f.sent[1].payload.args.request, { address: { kind: 'session', sessionId: 's' }, assistantStream: true })
  assert.deepEqual(seen, [snapshot('s')])
  await peer.prompt('inspect DOI', 'steer', 'q1')
  await peer.cancel()
  assert.deepEqual(f.posts.map(post => post.method), ['session/create', 'session/prompt', 'session/cancel'])
  assert.deepEqual(f.posts[0].payload.args, { request: { cwd: '/papers', agentPreset: 'research' } })
  assert.deepEqual(f.posts[1].payload.args.request, {
    requestId: 'q1', mode: 'steer', sessionId: 's', content: [{ type: 'text', text: 'inspect DOI' }],
    clientTimeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  })
  assert.deepEqual(f.posts[2].payload.args.request, { sessionId: 's' })
})

test('wrong rpcId or silently substituted preset stops creation without a fallback request', async () => {
  for (const mutation of [body => { body.rpcId = 'other' }, body => { body.result.value.agentPreset = 'default' }]) {
    const f = fixture({ mutation })
    const peer = await connect(launch, {}, f.transport)
    await assert.rejects(peer.createSession('/papers'), /rpcId|preset/)
    assert.equal(f.posts.length, 1)
    peer.close()
  }
})

const approval = { type: 'waterfall', event: 'approval/request', agentId: 's', eventId: 'a', request: { toolName: 'read' } }
test('answers stay with the active session and generation; foreign approvals are delegated', async t => {
  const f = fixture()
  const answers = []
  const peer = await connect(launch, {
    onQuestion: (event, request) => { answers.push([event, request]); return 'rejected' },
  }, f.transport)
  t.after(() => peer.close())
  await peer.createSession('/papers')
  f.event({ ...approval, agentId: 'foreign', eventId: 'b' })
  f.event(approval)
  await tick()
  assert.deepEqual(answers, [['approval/request', { toolName: 'read' }]])
  assert.deepEqual(f.posts.filter(post => post.method === '$events/result').map(post => post.payload.args), [
    { clientId: 'generation', eventId: 'b', outcome: { kind: 'next' } },
    { clientId: 'generation', eventId: 'a', outcome: { kind: 'result', value: 'rejected' } },
  ])
})

test('withdrawn approvals cannot submit late answers; timed questions claim and release their own stream', async t => {
  const f = fixture()
  const answer = { answers: [{ id: 'q', selected: ['yes'] }] }
  const peer = await connect(launch, {
    onQuestion: (event, request, signal) => event === 'approval/request'
      ? new Promise(resolve => signal.addEventListener('abort', () => resolve('allowed-once')))
      : answer,
  }, f.transport)
  t.after(() => peer.close())
  await peer.createSession('/papers')
  f.event(approval)
  await tick()
  f.event({ type: 'cancel', eventId: 'a' })
  f.event({ ...approval, event: 'user-questions/request', eventId: 'q1', request: { wait: { timed: true, callId: 'c' } } })
  await tick()
  assert.deepEqual(f.sent.at(-1).payload.args, { agentId: 's', callId: 'c' })
  assert.equal(f.posts.length, 1)
  f.item('userQuestions/attachWait', { remainingMs: 1000 })
  await tick()
  assert.deepEqual(f.posts[1].payload.args, { clientId: 'generation', eventId: 'q1', outcome: { kind: 'result', value: answer } })
  assert.equal(f.sent.at(-1).type, 'cancel')
})

test('reconnect and compact delta replay do not lose suffixes or double-count durable usage', () => {
  const state = createRenderState()
  const apply = item => reduceFollowItem(state, item)
  const event = (seq, type, data) => ({ type: 'event', event: { seq, type, data, time: 10 + seq } })
  const live = frame => apply({ type: 'assistant-stream', frame: { attemptId: 'attempt', ...frame } })
  const turn = event(1, 'turn/start', { turn: 1 })
  apply(turn)
  live({ type: 'start' })
  assert.deepEqual(live({ type: 'chunk', index: 0, chunk: { type: 'text-delta', text: '甲' } }), [{ kind: 'text', text: '甲' }])
  assert.equal(state.cursor, 1)
  const opening = {
    ...snapshot('s'), records: [turn],
    assistantStream: { activeAttempt: { attemptId: 'attempt', nextIndex: 2, stream: [{ type: 'text-chunks', texts: ['甲', '乙'] }] } },
  }
  assert.deepEqual(apply(opening), [{ kind: 'text', text: '乙' }])
  assert.deepEqual(apply(opening), [])
  const usage = { inputTokens: 15, outputTokens: 5 }
  live({ type: 'chunk', index: 2, chunk: { type: 'usage', usage } })
  const final = event(2, 'assistant/message', { message: { content: [{ type: 'text', text: '甲乙丙' }] }, usage })
  assert.deepEqual(apply(final), [{ kind: 'text', text: '丙' }, { kind: 'message-end' }])
  assert.deepEqual(apply(final), [])
  assert.deepEqual(apply(event(3, 'turn/end', {}))[0].usage, { input: 15, output: 5 })
})

test('DSH tool-role results resolve the correct call, content and failure flag', () => {
  const state = createRenderState()
  const emit = (seq, type, data) => reduceFollowItem(state, { type: 'event', event: { seq, type, data, time: seq } })
  emit(0, 'tool/call', { callId: 'paper', name: 'paper_search' })
  const result = emit(1, 'tool/result', { message: {
    role: 'tool', toolCallId: 'paper', isError: true, content: [{ type: 'text', text: 'invalid DOI' }],
  } })
  assert.deepEqual(result, [{ kind: 'tool-result', callId: 'paper', name: 'paper_search', ok: false, text: 'invalid DOI', durationMs: 1 }])
})
