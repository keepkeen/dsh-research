import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { fakeCtx, callTool } from './fake-ctx.mjs'
import * as papers from '../plugins/papers.js'
import { extractCitationIds } from '../plugins/lib/sources.js'
import { atom, entry, literatureFetch } from './fixtures.mjs'

beforeEach(t => {
  if (process.env.DSH_RESEARCH_LIVE !== '1') t.mock.method(globalThis, 'fetch', literatureFetch)
})

function boot() {
  const world = fakeCtx()
  papers.apply(world.ctx, { mailto: 'dsh-research-test@example.com' })
  return world
}

test('registers four paper tools and one prompt section', () => {
  const { tools, sections } = boot()
  assert.deepEqual([...tools.keys()].sort(), ['paper_bibtex', 'paper_citations', 'paper_get', 'paper_search'])
  assert.equal(sections.length, 1)
  assert.equal(sections[0].name, 'research:papers')
})

test('extractCitationIds finds contextual arXiv ids and DOIs only', () => {
  const text = [
    'We follow arXiv:1706.03762v5 and https://arxiv.org/abs/2005.14165.',
    'The dataset (10.5281/zenodo.123456) and eprint = {2401.00001},',
    'but plain numbers like 1234.5678 or v2.5000 are not citations.',
    'Old style: arXiv:cs/0112017 too. DOI in prose: doi:10.1038/s41586-021-03819-2.',
  ].join('\n')
  const ids = extractCitationIds(text)
  assert.deepEqual(ids.arxiv, ['1706.03762v5', '2005.14165', '2401.00001', 'cs/0112017'])
  assert.deepEqual(ids.dois, ['10.5281/zenodo.123456', '10.1038/s41586-021-03819-2'])
})

test('paper_search rejects bad input', async () => {
  const { tools } = boot()
  await assert.rejects(callTool(tools, 'paper_search', {}), /missing required argument "query"/)
  await assert.rejects(callTool(tools, 'paper_search', { query: 'x', source: 'scholar' }), /unknown source/)
})

test('paper_search on arXiv returns parsed results', async () => {
  const { tools } = boot()
  const { value, text } = await callTool(tools, 'paper_search', {
    query: 'attention is all you need transformer',
    source: 'arxiv',
    max_results: 3,
  })
  assert.equal(value.source, 'arxiv')
  assert.ok(value.count >= 1, `expected results, got ${value.count}`)
  const first = value.results[0]
  assert.ok(first.title.length > 0)
  assert.match(first.url, /^https:\/\/arxiv\.org\/abs\//)
  assert.ok(Array.isArray(first.authors) && first.authors.length > 0)
  assert.match(text, /result/)
})

test('paper_search on OpenAlex returns parsed results with citations', async () => {
  const { tools } = boot()
  const { value } = await callTool(tools, 'paper_search', {
    query: 'attention is all you need',
    source: 'openalex',
    max_results: 3,
  })
  assert.ok(value.count >= 1)
  assert.ok(value.results.some(record => typeof record.citations === 'number'))
})

test('paper_get resolves an arXiv id', async () => {
  const { tools } = boot()
  const { value } = await callTool(tools, 'paper_get', { id: 'arXiv:1706.03762' })
  assert.match(value.title, /attention/i)
  assert.equal(value.arxiv_id, '1706.03762')
  assert.ok(value.abstract.length > 100)
})

test('paper_get resolves a DOI through OpenAlex', async () => {
  const { tools } = boot()
  const { value } = await callTool(tools, 'paper_get', { id: '10.1038/s41586-021-03819-2' })
  assert.equal(value.doi, '10.1038/s41586-021-03819-2')
  assert.ok(value.title.length > 0)
})

test('paper_get rejects an unresolvable id shape', async () => {
  const { tools } = boot()
  await assert.rejects(callTool(tools, 'paper_get', { id: 'not-an-id' }), /neither an arXiv id nor a DOI/)
})

test('paper_citations walks the citation graph in both directions', async () => {
  const { tools } = boot()
  const citing = await callTool(tools, 'paper_citations', { id: '1706.03762', max_results: 5 })
  assert.match(citing.value.seed, /attention/i)
  assert.equal(citing.value.direction, 'citing')
  assert.ok(citing.value.total > 1000, `expected a heavily cited seed, got total=${citing.value.total}`)
  assert.ok(citing.value.count >= 1 && citing.value.count <= 5)
  assert.ok(citing.value.results[0].title.length > 0)

  const referenced = await callTool(tools, 'paper_citations', { id: '1706.03762', direction: 'referenced', max_results: 10 })
  assert.equal(referenced.value.direction, 'referenced')
  assert.ok(referenced.value.count >= 1, 'expected referenced works')
  await assert.rejects(callTool(tools, 'paper_citations', { id: 'nonsense' }), /neither an arXiv id nor a DOI/)
})

test('paper_bibtex builds arXiv entries and resolves DOIs', async () => {
  const { tools } = boot()
  const { value, text } = await callTool(tools, 'paper_bibtex', {
    ids: ['1706.03762', '10.1038/s41586-021-03819-2', 'garbage-id'],
  })
  const [arxivEntry, doiEntry, badEntry] = value.entries
  assert.equal(arxivEntry.ok, true)
  assert.match(arxivEntry.bibtex, /^@misc\{/)
  assert.match(arxivEntry.bibtex, /eprint = \{1706\.03762\}/)
  assert.equal(badEntry.ok, false)
  // DOI resolution depends on registrar availability; when it works it must be BibTeX.
  if (doiEntry.ok) assert.match(doiEntry.bibtex, /^@/)
  assert.match(text, /resolved/)
})

test('paper_get does not attach a wrong arXiv revision or unrelated DOI to a requested id', async t => {
  t.mock.method(globalThis, 'fetch', async url => url.includes('arxiv.org')
    ? atom([entry('1706.03762v5')]) : Response.json({ doi: '10.9999/unrelated' }))
  const { tools } = boot()
  await assert.rejects(callTool(tools, 'paper_get', { id: 'https://arxiv.org/pdf/1706.03762v99.pdf' }), /revision/)
  await assert.rejects(callTool(tools, 'paper_get', { id: 'doi:10.1234/other' }), /requested DOI/)
})
