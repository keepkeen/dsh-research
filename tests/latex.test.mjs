import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fakeCtx, callTool, fakeAgent } from './fake-ctx.mjs'
import * as latex from '../plugins/latex.js'
import { parseLatexLog } from '../plugins/latex.js'

// Keep the default suite offline: Tectonic may fetch an uncached bundle.
const engine = process.env.DSH_RESEARCH_TEST_TEX ?? 'pdflatex'

function boot(config) {
  const world = fakeCtx()
  latex.apply(world.ctx, config)
  return world
}

const FIXTURE_LOG = `
This is pdfTeX, Version 3.14159265
! Undefined control sequence.
l.12 \\undefinedmacro
       {oops}
LaTeX Warning: Reference \`fig:arch' on page 3 undefined on input line 40.
LaTeX Warning: Citation \`vaswani2017' on page 1 undefined on input line 9.
Overfull \\hbox (12.3pt too wide) in paragraph at lines 55--57
Overfull \\vbox (2.0pt too high) has occurred while \\output is active
LaTeX Warning: Label(s) may have changed. Rerun to get cross-references right.
! Missing $ inserted.
l.80 x_i
`

test('parseLatexLog extracts structured diagnostics', () => {
  const parsed = parseLatexLog(FIXTURE_LOG)
  assert.equal(parsed.errors.length, 2)
  assert.equal(parsed.errors[0].message, 'Undefined control sequence.')
  assert.equal(parsed.errors[0].line, 12)
  assert.equal(parsed.errors[1].message, 'Missing $ inserted.')
  assert.equal(parsed.errors[1].line, 80)
  assert.deepEqual(parsed.undefined_references, ['fig:arch'])
  assert.deepEqual(parsed.undefined_citations, ['vaswani2017'])
  assert.equal(parsed.overfull_boxes, 2)
  assert.equal(parsed.rerun_needed, true)
})

test('registers latex_compile and a section', () => {
  const { tools, sections } = boot()
  assert.ok(tools.has('latex_compile'))
  assert.equal(sections[0].name, 'research:latex')
})

test('compiles a clean document and reports pages/words', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-research-latex-'))
  try {
    writeFileSync(join(dir, 'main.tex'), [
      '\\documentclass{article}',
      '\\begin{document}',
      'Hello dsh-research \\LaTeX{} smoke test with several words to count.',
      '\\end{document}',
    ].join('\n'))
    const { tools } = boot()
    const { value, text } = await callTool(tools, 'latex_compile', { file: 'main.tex', engine }, { agent: fakeAgent(dir) })
    assert.equal(value.ok, true)
    assert.equal(value.engine, engine)
    assert.equal(value.pages, 1)
    assert.ok(value.words > 5, `expected words, got ${value.words}`)
    assert.equal(value.errors.length, 0)
    assert.match(text, /BUILD OK/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('reports errors with line numbers and undefined citations on a broken document', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-research-latex-'))
  try {
    writeFileSync(join(dir, 'broken.tex'), [
      '\\documentclass{article}',
      '\\begin{document}',
      'Cites \\cite{ghostkey}.',
      '\\undefinedmacro',
      '\\end{document}',
    ].join('\n'))
    const { tools } = boot()
    const { value, text } = await callTool(tools, 'latex_compile', { file: 'broken.tex', engine }, { agent: fakeAgent(dir) })
    assert.equal(value.ok, false)
    assert.ok(value.errors.length >= 1)
    assert.match(value.errors[0].message, /Undefined control sequence/)
    assert.equal(value.errors[0].line, 4)
    assert.deepEqual(value.undefined_citations, ['ghostkey'])
    assert.match(text, /BUILD FAILED/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('missing file and unknown engine fail loudly', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-research-latex-'))
  try {
    const { tools } = boot()
    await assert.rejects(callTool(tools, 'latex_compile', { file: 'nope.tex' }, { agent: fakeAgent(dir) }), /file not found/)
    writeFileSync(join(dir, 'x.tex'), '\\documentclass{article}\\begin{document}x\\end{document}')
    await assert.rejects(
      callTool(tools, 'latex_compile', { file: 'x.tex', engine: 'wordpad' }, { agent: fakeAgent(dir) }),
      /unknown engine/,
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
