import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync, existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fakeCtx, callTool, fakeAgent } from './fake-ctx.mjs'
import * as pdf from '../plugins/pdf.js'
import { normalizePdfUrl } from '../plugins/pdf.js'

function boot(config) {
  const world = fakeCtx()
  pdf.apply(world.ctx, config)
  return world
}

/** A minimal one-page PDF with known text (poppler reconstructs the missing xref). */
function minimalPdf(text) {
  const stream = `BT /F1 18 Tf 72 720 Td (${text}) Tj ET\n`
  return [
    '%PDF-1.4',
    '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj',
    '2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj',
    '3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >> endobj',
    `4 0 obj << /Length ${Buffer.byteLength(stream)} >> stream`,
    stream + 'endstream endobj',
    '5 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj',
    'trailer << /Root 1 0 R /Size 6 >>',
    '%%EOF',
  ].join('\n')
}

test('normalizePdfUrl rewrites arXiv abs links', () => {
  assert.equal(normalizePdfUrl('https://arxiv.org/abs/1706.03762v5'), 'https://arxiv.org/pdf/1706.03762v5')
  assert.equal(normalizePdfUrl('http://arxiv.org/pdf/1706.03762'), 'https://arxiv.org/pdf/1706.03762')
  assert.equal(normalizePdfUrl('https://example.com/x.pdf'), 'https://example.com/x.pdf')
})

test('registers pdf_extract and a section', () => {
  const { tools, sections } = boot()
  assert.ok(tools.has('pdf_extract'))
  assert.equal(sections[0].name, 'research:pdf')
})

test('extracts a local PDF with pdftotext and saves the full text', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-research-pdf-'))
  try {
    const pdfPath = join(dir, 'sample.pdf')
    writeFileSync(pdfPath, minimalPdf('Deep research harness test PDF'))
    const { tools } = boot({ extractor: 'pdftotext' })
    const { value, text } = await callTool(tools, 'pdf_extract', { source: 'sample.pdf' }, { agent: fakeAgent(dir) })
    assert.equal(value.extractor, 'pdftotext')
    assert.match(value.inline, /Deep research harness test PDF/)
    assert.equal(value.text_path, join(dir, '.research', 'pdf', 'sample.txt'))
    assert.ok(existsSync(value.text_path))
    assert.match(readFileSync(value.text_path, 'utf8'), /harness test PDF/)
    assert.match(text, /read\/grep this file/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('missing file and bad args fail loudly', async () => {
  const { tools } = boot({ extractor: 'pdftotext' })
  const dir = mkdtempSync(join(tmpdir(), 'dsh-research-pdf-'))
  try {
    await assert.rejects(
      callTool(tools, 'pdf_extract', { source: 'nope.pdf' }, { agent: fakeAgent(dir) }),
      /file not found/,
    )
    await assert.rejects(callTool(tools, 'pdf_extract', {}, { agent: fakeAgent(dir) }), /missing required argument/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('downloads and extracts an arXiv paper by abs URL', async t => {
  const live = process.env.DSH_RESEARCH_LIVE === '1'
  if (!live) {
    t.mock.method(globalThis, 'fetch', async url => {
      assert.equal(url, 'https://arxiv.org/pdf/1706.03762')
      return new Response(minimalPdf('Attention fixture PDF'), { headers: { 'content-type': 'application/pdf' } })
    })
  }
  const dir = mkdtempSync(join(tmpdir(), 'dsh-research-pdf-'))
  try {
    const { tools } = boot()
    const { value } = await callTool(tools, 'pdf_extract', {
      source: 'https://arxiv.org/abs/1706.03762',
      max_inline_chars: 1500,
    }, { agent: fakeAgent(dir) })
    assert.equal(value.pdf_path, join(dir, '.research', 'pdf', '1706.03762.pdf'))
    if (live) assert.ok(value.chars > 10_000, `expected a real paper, got ${value.chars} chars`)
    assert.match(value.inline.toLowerCase(), /attention/)
    assert.equal(value.inline.length <= 1500, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
