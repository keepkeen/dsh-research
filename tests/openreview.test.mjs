import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fakeCtx, callTool } from './fake-ctx.mjs'
import * as openreview from '../plugins/openreview.js'

function boot() {
  const world = fakeCtx()
  openreview.apply(world.ctx)
  return world
}

test('registers openreview_search only (review threads are challenge-blocked upstream)', () => {
  const { tools } = boot()
  assert.deepEqual([...tools.keys()], ['openreview_search'])
})

test('rejects a bad scope', async () => {
  const { tools } = boot()
  await assert.rejects(callTool(tools, 'openreview_search', { query: 'x', scope: 'reviews' }), /unknown scope/)
})

test('papers scope finds the ViT ICLR submission with its outcome-bearing venue', async () => {
  const { tools } = boot()
  const { value, text } = await callTool(tools, 'openreview_search', {
    query: 'An Image is Worth 16x16 Words: Transformers for Image Recognition',
    scope: 'papers',
    limit: 10,
  })
  assert.ok(value.count >= 1)
  const vit = value.results.find(row => row.forum === 'YicbFdNTTy')
  assert.ok(vit !== undefined, `expected the ICLR 2021 ViT forum among ${JSON.stringify(value.results.map(row => row.forum))}`)
  assert.match(vit.venue ?? '', /ICLR 2021/)
  assert.equal(vit.url, 'https://openreview.net/forum?id=YicbFdNTTy')
  assert.match(text, /ICLR 2021/)
})

test('discussions scope returns reviewer replies with kinds and excerpts', async () => {
  const { tools } = boot()
  const { value } = await callTool(tools, 'openreview_search', {
    query: 'transformers image recognition 16x16',
    scope: 'discussions',
    limit: 8,
  })
  assert.ok(value.count >= 1, 'expected at least one discussion hit')
  const kinds = new Set(['review', 'meta-review', 'decision', 'rebuttal', 'comment'])
  for (const row of value.results) {
    assert.ok(kinds.has(row.kind), `unexpected kind ${row.kind}`)
    assert.match(row.url, /^https:\/\/openreview\.net\/forum\?id=/)
  }
  assert.ok(value.results.some(row => row.excerpt !== undefined), 'expected at least one excerpt')
})
