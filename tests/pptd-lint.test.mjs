import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, existsSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const LINT = join(ROOT, 'skills', 'group-meeting', 'scripts', 'pptd_lint.py')

function pythonWithYaml() {
  try {
    execFileSync('python3', ['-c', 'import yaml'], { stdio: 'ignore', timeout: 15_000 })
    return true
  } catch {
    return false
  }
}
const HAS_PYTHON = pythonWithYaml()

function runLint(target, extra = []) {
  try {
    const stdout = execFileSync('python3', [LINT, target, ...extra], { encoding: 'utf8', timeout: 60_000 })
    return { status: 0, stdout }
  } catch (error) {
    return { status: error.status ?? 1, stdout: String(error.stdout ?? '') }
  }
}

const BAD_MANIFEST = `version: v2
title: bad deck
size: [960, 540]
theme:
  textStyles:
    body: {fontSize: 13, lineHeight: 1.5}
pages:
  - pages/01_bad.page
  - pages/02_missing.page
`

const BAD_PAGE = `pageType: content
elements:
  - elementId: escapee
    elementType: text
    bounds: [900, 500, 200, 100]
    content: {fontSize: 12, text: out of canvas}
  - elementId: typoed
    elementTyep: text
    bounds: [10, 10, 100, 20]
  - elementId: stuffed
    elementType: text
    bounds: [48, 100, 300, 40]
    content:
      style: body
      text: 这是一段非常非常长的中文说明文字，用来验证多行折行之后必然会超出这个只有四十像素高的小盒子，结构化审计脚本应该把它抓出来而不是放过去。
  - elementId: gates
    elementType: table
    bounds: [48, 200, 500, 300]
    rowHeights: [0.5, 0.1, 0.1, 0.1, 0.1, 0.1]
    columnWidths: [0.3, 0.8]
    style:
      border: {style: solid, width: 1, color: "#000000"}
    rows:
      - - content: {text: gate}
        - content: {text: value}
      - - content: {text: a}
        - content: {text: b}
`

test('pptd_lint flags every seeded defect class', { skip: !HAS_PYTHON && 'python3+PyYAML unavailable' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-pptd-lint-'))
  try {
    mkdirSync(join(dir, 'pages'))
    writeFileSync(join(dir, 'deck.pptd'), BAD_MANIFEST)
    writeFileSync(join(dir, 'pages', '01_bad.page'), BAD_PAGE)
    const { status, stdout } = runLint(join(dir, 'deck.pptd'))
    assert.equal(status, 1, 'missing page file is an ERROR → exit 1')
    assert.match(stdout, /02_missing\.page: referenced page file does not exist/)
    assert.match(stdout, /'escapee': bounds .* exceed the 960×540 canvas/)
    assert.match(stdout, /'typoed' missing elementType/)
    assert.match(stdout, /'stuffed': ~\d+ line\(s\).*overflows box height 40px/)
    assert.match(stdout, /'gates': rowHeights sums to 1\.000|'gates': rowHeights max ratio 0\.50/)
    assert.match(stdout, /'gates': columnWidths sums to 1\.100/)
    assert.match(stdout, /'gates': rowHeights has 6 entries for 2 rows/)
    assert.match(stdout, /'gates': style\.border is a single spec = full grid/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('pptd_lint passes the vendored example decks with zero findings', {
  skip: (!HAS_PYTHON && 'python3+PyYAML unavailable')
    || (!existsSync(join(ROOT, 'vendor', 'open-kimi-ppt-skill', 'example', 'dji-pocket4')) && 'vendor examples absent'),
}, () => {
  const { status, stdout } = runLint(join(ROOT, 'vendor', 'open-kimi-ppt-skill', 'example', 'dji-pocket4'), ['--strict'])
  assert.equal(status, 0, stdout)
  assert.match(stdout, /0 error\(s\), 0 warning\(s\)/)
})
