import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fakeCtx, callTool, runPreExecute } from './fake-ctx.mjs'
import { apply } from '../plugins/citation-guard.js'
import { extractCitationIds } from '../plugins/lib/sources.js'
import { atom, entry, work } from './fixtures.mjs'

function boot(config) {
  const world = fakeCtx()
  apply(world.ctx, config)
  const verify = (args, options) => callTool(world.tools, 'verify_citations', args, options)
  const gate = (name, args, agent) => world.guards[0]({ name, arguments: args, agent })
  const write = (content, agent, path = 'paper.md') => gate('write', { file_path: path, content }, agent)
  return { ...world, verify, gate, write }
}

const doi = '10.1038/s41586-021-03819-2'
const good = '1706.03762'
const absent = '2477.00001'

test('default strict policy registers one monotonic guard; off installs neither guard nor warning', () => {
  const { tools, sections, guards } = boot()
  assert.equal(guards.length, 1)
  assert.match(sections[0].text, /Strict/)
  assert.match(tools.get('verify_citations').description, /Strict/)
  const off = boot({ enforce: false })
  assert.equal(off.guards.length, 0)
  assert.equal(off.listeners.size, 0)
  assert.match(off.sections[0].text, /Advisory only/)
  for (const config of [{ mode: 'drfat' }, { enforce: 'false' }, { timeoutMs: 0 }, { extensions: [] }]) {
    assert.throws(() => boot(config), /citation-guard/)
  }
})

test('only configured mutation surfaces are gated; no reads, old text or view command', () => {
  const { gate, write } = boot()
  assert.equal(write('no identifiers'), undefined)
  assert.equal(write(doi, undefined, 'example.py'), undefined)
  assert.equal(gate('read', { file_path: 'paper.md', content: doi }), undefined)
  assert.equal(gate('edit', { file_path: 'paper.tex', old_string: doi, new_string: 'removed' }), undefined)
  assert.equal(gate('str_replace_editor', { command: 'view', path: 'paper.md', file_text: doi }), undefined)
  assert.match(gate('edit', { file_path: 'paper.TEX', new_string: doi }), /UNCHECKED/)
  for (const command of ['str_replace', 'insert', 'create']) {
    const key = command === 'create' ? 'file_text' : 'new_str'
    assert.match(gate('str_replace_editor', { command, path: 'paper.bib', [key]: doi }), /UNCHECKED/)
  }
  const custom = boot({ extensions: ['.NFO'] })
  assert.match(custom.write(doi, undefined, 'draft.nfo'), /UNCHECKED/)
  assert.equal(custom.write(doi), undefined)
})

test('a pre-execute allow cannot override the guard; unchecked denials give recovery instructions', async () => {
  const { listeners, guards, ctx } = boot()
  ctx.on('tools/pre-execute', async () => ({ kind: 'allow' }))
  const exec = { name: 'write', arguments: { file_path: 'out.qmd', content: 'arXiv:' + good + ' and ' + doi } }
  assert.equal((await runPreExecute(listeners, exec)).kind, 'allow')
  assert.match(guards[0](exec), /UNCHECKED: arXiv:1706\.03762, 10\.1038\/s41586-021-03819-2.*verify_citations/)
})

test('multi-file apply_patch checks additions at destination; ignores context, deletions and code', () => {
  const { gate } = boot()
  const input = [
    '*** Begin Patch', '*** Update File: old.md', '@@', ' ' + doi, '-arXiv:' + absent,
    ' *** Add File: context.py', '+clean',
    '*** Add File: example.py', '+arXiv:' + absent,
    '*** Update File: seed.txt', '*** Move to: seed.py', '@@', '+' + doi,
    '*** Delete File: unused.md', '*** End Patch',
  ].join('\r\n')
  assert.equal(gate('apply_patch', { input }), undefined)
  assert.match(gate('apply_patch', { input: input.replace('seed.py', 'seed.typ') }), /UNCHECKED: 10\.1038/)
  assert.match(gate('apply_patch', { input: input.replace('example.py', 'example.MD') }), /arXiv:2477\.00001/)
  assert.match(gate('apply_patch', { input: input.replace('+clean', '+' + doi) }), /UNCHECKED: 10\.1038/)
})

test('mixed fixture: exact positives pass, a confirmed source miss still blocks the whole write', async t => {
  const mock = t.mock.method(globalThis, 'fetch', async url => url.includes('arxiv.org')
    ? atom([entry(good + 'v5')]) : Response.json(work(doi)))
  const { verify, write } = boot()
  const { value, text } = await verify({
    ids: [good, doi, absent, 'doi:' + doi.toUpperCase()],
    text: 'arXiv:' + good + ' (https://doi.org/' + doi + ').',
  })
  assert.equal(mock.mock.callCount(), 2)
  assert.equal(value.scope, 'identifier-existence')
  assert.equal(value.checked, 3)
  assert.equal(value.verified, 2)
  assert.deepEqual(value.missing, [absent])
  assert.match(text, /MISSING/)
  assert.match(text, /Existence only/)
  const valid = 'arXiv:' + good + ' and ' + doi
  assert.equal(write(valid), undefined)
  assert.match(write(valid + ', arXiv:' + absent), /MISSING: arXiv:2477\.00001.*Correct or remove/)
})

test('version-specific matches do not authorize invented revisions; agents and plugin mounts are isolated', async t => {
  const mock = t.mock.method(globalThis, 'fetch', async () => atom([entry(good + 'v5')]))
  const { verify, write } = boot()
  const agent = {}
  const args = { text: 'arXiv:' + good + 'v5', ids: ['https://arxiv.org/pdf/1706.03762v5.pdf'] }
  const { value } = await verify(args, { agent })
  assert.equal(value.verified, 1)
  assert.equal(value.checked, 1)
  assert.equal(new URL(mock.mock.calls[0].arguments[0]).searchParams.get('id_list'), good + 'v5')
  assert.equal(write(args.text, agent), undefined)
  assert.match(write(args.text, {}), /UNCHECKED/)
  assert.match(boot().write(args.text, agent), /UNCHECKED/)
  assert.match(write('arXiv:' + good + 'v999', agent), /UNCHECKED/)
  const wrong = await verify({ ids: [good + 'v999'] }, { agent })
  assert.deepEqual(wrong.value.unverifiable, [good + 'v999'])
  assert.match(write('arXiv:' + good + 'v999', agent), /UNVERIFIABLE/)
})

test('arXiv: empty result is missing, transport/Atom errors and mismatched records are not negative evidence', async t => {
  let response
  t.mock.method(globalThis, 'fetch', async () => response)
  const { verify, write } = boot()
  for (response of [
    new Response('<html>busy</html>'), new Response('<feed></feed>'),
    atom(['<entry><title>Error</title></entry>']), atom([], 2), atom([entry('2401.99999v1')]),
    new Response('', { status: 429 }), new Response('', { status: 500 }),
  ]) {
    const { value } = await verify({ ids: [good] })
    assert.deepEqual(value.unverifiable, [good])
    assert.deepEqual(value.missing, [])
    assert.match(write('arXiv:' + good), /UNVERIFIABLE/)
  }
  response = atom([])
  assert.deepEqual((await verify({ ids: [good] })).value.missing, [good])
  assert.match(write('arXiv:' + good), /MISSING/)
})

test('strict mode requires a matching DOI; transient responses and malformed JSON cannot unlock a write', async t => {
  let response
  t.mock.method(globalThis, 'fetch', async () => response)
  const { verify, write } = boot()
  for (response of [
    Response.json(work('10.1111/other')), Response.json({}), new Response('{'),
    new Response('proxy body mentioning HTTP 404', { status: 502 }),
  ]) {
    const { value } = await verify({ ids: [doi] })
    assert.deepEqual(value.unverifiable, [doi])
    assert.deepEqual(value.missing, [])
    assert.match(write(doi), /UNVERIFIABLE/)
  }
  response = Response.json(work(doi))
  await verify({ ids: [doi] })
  assert.equal(write(doi), undefined)
  response = new Response('', { status: 503 })
  await verify({ ids: [doi] })
  assert.match(write(doi), /UNVERIFIABLE/)
})

test('draft: transient only, model-facing warning appended to successful write, missing stays blocked through a failed retry', async t => {
  let status = 503
  t.mock.method(globalThis, 'fetch', async () => new Response('', { status }))
  const { verify, write, guards, listeners, ctx } = boot({ mode: 'draft' })
  const warn = t.mock.method(ctx.logger, 'warn')
  const exec = { name: 'write', arguments: { file_path: 'paper.md', content: doi } }
  assert.match(guards[0](exec), /UNCHECKED/)
  await verify({ ids: [doi] })
  assert.equal(guards[0](exec), undefined)
  const post = listeners.get('tools/post-execute')[0]
  const decision = await post(exec, { isError: false }, async () => ({ kind: 'accept', content: [{ type: 'text', text: 'saved' }] }))
  assert.equal(warn.mock.callCount(), 1)
  assert.equal(decision.content[0].text, 'saved')
  assert.match(decision.content[1].text, /DRAFT ONLY.*UNVERIFIABLE/)
  assert.match(write(doi + ' and arXiv:' + absent), /UNCHECKED/)
  status = 404
  const missing = await verify({ ids: [doi] })
  assert.deepEqual(missing.value.missing, [doi])
  assert.match(write(doi), /MISSING/)
  status = 429
  await verify({ ids: [doi] })
  assert.match(write(doi), /MISSING/)
})

test('a slower old verification cannot undo a newer missing result', async t => {
  const first = Promise.withResolvers()
  let requests = 0
  t.mock.method(globalThis, 'fetch', async () => ++requests === 1 ? first.promise : new Response('', { status: 404 }))
  const { verify, write } = boot()
  const pending = verify({ ids: [doi] })
  await verify({ ids: [doi] })
  first.resolve(Response.json(work(doi)))
  await pending
  assert.match(write(doi), /MISSING/)
})

test('cancellation propagates, is never a draft exception, and stops queued lookups', async t => {
  const ctrl = new AbortController()
  const mock = t.mock.method(globalThis, 'fetch', async () => {
    ctrl.abort()
    throw ctrl.signal.reason
  })
  const { verify, write } = boot({ mode: 'draft' })
  const ids = Array.from({ length: 15 }, (_, i) => doi + i)
  await assert.rejects(verify({ ids }, { signal: ctrl.signal }), { name: 'AbortError' })
  assert.ok(mock.mock.callCount() <= 4)
  assert.match(write(ids[0]), /UNCHECKED/)
})

test('offline text parsing preserves balanced DOI suffixes, old arXiv revisions, and Chinese punctuation', () => {
  const text = '参考arXiv：cs/0112017v2，eprint={cs/0112017v3}。论文(10.1016/S0140-6736(20)30183-5)。'
  assert.deepEqual(extractCitationIds(text), {
    arxiv: ['cs/0112017v2', 'cs/0112017v3'], dois: ['10.1016/S0140-6736(20)30183-5'],
  })
  assert.deepEqual(extractCitationIds('test 1234.5678; arXiv:1706.037620'), { arxiv: [], dois: [] })
})

test('bad inputs fail before network; explicit invalid IDs never masquerade as a provider miss', async t => {
  const mock = t.mock.method(globalThis, 'fetch', () => assert.fail('must not contact provider'))
  const { verify } = boot()
  await assert.rejects(verify({ ids: [1] }), /strings/)
  await assert.rejects(verify({ text: 1 }), /string/)
  await assert.rejects(verify({ ids: Array.from({ length: 101 }, (_, i) => doi + i) }), /at most 100/)
  const { value } = await verify({ ids: ['not-an-id'] })
  assert.deepEqual(value.invalid, ['not-an-id'])
  assert.deepEqual(value.missing, [])
  assert.match((await verify({ text: 'not a citation' })).text, /not evidence/)
  assert.equal(mock.mock.callCount(), 0)
})
