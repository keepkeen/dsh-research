/**
 * dsh-research latex plugin: `latex_compile` builds a LaTeX document and
 * returns a structured report — errors with line numbers, undefined
 * references/citations, overfull boxes, page and approximate word counts —
 * so the model can fix problems and check page limits without eyeballing a
 * raw log. Engines: tectonic (self-contained, auto-installs packages),
 * latexmk, pdflatex, xelatex — first available wins under `auto`.
 *
 * Page/word counts read the produced PDF through poppler (pdfinfo/pdftotext)
 * when installed; absent poppler they are simply omitted.
 *
 * Config:
 *   engine     'auto' (default) | 'tectonic' | 'latexmk' | 'pdflatex' | 'xelatex'
 *   timeoutMs  compile budget (default 300000; tectonic's first run also
 *              downloads its package bundle)
 */

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { existsSync, readFileSync } from 'node:fs'
import { isAbsolute, join, dirname, basename } from 'node:path'
import { workspaceOf, textBlock, truncate, requireArgs } from './lib/util.js'

export const name = 'dsh-research-latex'
export const inject = ['tools', 'systemPrompt']

const execFileAsync = promisify(execFile)

const ENGINES = ['tectonic', 'latexmk', 'pdflatex', 'xelatex']

/** PATH probe results, cached per process. */
const engineProbes = new Map()

/** Whether an engine binary resolves on PATH. */
function engineExists(engine) {
  let probe = engineProbes.get(engine)
  if (probe === undefined) {
    probe = execFileAsync(engine, ['--version'], { timeout: 15_000 }).then(
      () => true,
      error => !(error !== null && typeof error === 'object' && 'code' in error && error.code === 'ENOENT'),
    )
    engineProbes.set(engine, probe)
  }
  return probe
}

/** Argv for one engine run (all engines emit the PDF beside the source). */
function engineArgv(engine, texFile) {
  switch (engine) {
    case 'tectonic': return ['tectonic', '--keep-logs', texFile]
    case 'latexmk': return ['latexmk', '-pdf', '-interaction=nonstopmode', '-f', texFile]
    default: return [engine, '-interaction=nonstopmode', texFile]
  }
}

/**
 * Parse TeX diagnostics out of combined log text (a .log file, or engine
 * stdout/stderr when no log was written). Pure; exported for tests.
 * @param {string} log
 * @returns {{ errors: { message: string, line?: number, detail?: string }[],
 *   undefined_references: string[], undefined_citations: string[],
 *   overfull_boxes: number, rerun_needed: boolean }}
 */
export function parseLatexLog(log) {
  const lines = log.split('\n')
  const errors = []
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]
    let message = null
    if (line.startsWith('! ')) message = line.slice(2).trim()
    else {
      // tectonic prefixes TeX errors with `error: `; skip its wrapper line
      // for the ! form (already captured) and keep its own diagnostics.
      const tectonic = line.match(/^error: (.+)$/)
      if (tectonic !== null && !tectonic[1].startsWith('halted on')) message = tectonic[1].trim()
    }
    if (message === null) continue
    let lineNumber
    let detail
    for (let look = index + 1; look < Math.min(index + 8, lines.length); look += 1) {
      const context = lines[look].match(/^l\.(\d+)\s?(.*)$/)
      if (context !== null) {
        lineNumber = Number.parseInt(context[1], 10)
        detail = context[2].trim()
        break
      }
    }
    errors.push({
      message,
      ...lineNumber === undefined ? {} : { line: lineNumber },
      ...detail === undefined || detail === '' ? {} : { detail },
    })
  }

  const collect = (pattern) => {
    const found = new Set()
    for (const match of log.matchAll(pattern)) found.add(match[1])
    return [...found]
  }
  return {
    errors,
    undefined_references: collect(/LaTeX Warning: Reference `([^']+)' on page .* undefined/g),
    undefined_citations: collect(/LaTeX Warning: Citation [`']([^']+)' .* undefined/g),
    overfull_boxes: [...log.matchAll(/Overfull \\[hv]box/g)].length,
    rerun_needed: /Rerun to get (?:cross-references|outlines)|Label\(s\) may have changed/.test(log),
  }
}

/** Deduplicate parsed errors (nonstopmode repeats; tectonic mirrors log lines). */
function dedupeErrors(errors, cap) {
  const seen = new Set()
  const unique = []
  for (const error of errors) {
    const key = `${error.message}@${error.line ?? ''}`
    if (seen.has(key)) continue
    seen.add(key)
    unique.push(error)
    if (unique.length >= cap) break
  }
  return unique
}

const SECTION_TEXT = [
  'LaTeX: build with `latex_compile` after every substantive edit — it reports errors with line numbers,',
  'undefined references/citations, overfull boxes, and the page count. Fix errors and undefined references',
  'before presenting a draft as done; check the page count against the venue limit yourself. The first tectonic',
  'run may be slow while it downloads its package bundle.',
].join(' ')

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {{ engine?: string, timeoutMs?: number }} [config]
 */
export function apply(ctx, config = {}) {
  const configuredEngine = config.engine ?? 'auto'
  const timeoutMs = config.timeoutMs ?? 300_000

  ctx.systemPrompt.section({ name: 'research:latex', order: 124, text: SECTION_TEXT })

  ctx.tools.register({
    name: 'latex_compile',
    description: 'Compile a LaTeX document (tectonic/latexmk/pdflatex/xelatex, first available) and return a '
      + 'structured report: errors with source lines, undefined references and citations, overfull-box count, '
      + 'whether another run is needed, plus the produced PDF path with page and approximate word counts. '
      + 'Use it to fix builds and to check page limits.',
    parameters: {
      type: 'object',
      properties: {
        file: { type: 'string', description: 'The .tex file (absolute or workspace-relative).' },
        engine: { type: 'string', enum: ['auto', ...ENGINES], description: 'Engine override; auto picks the first installed.' },
        max_errors: { type: 'integer', description: 'Cap on reported errors (default 10).' },
      },
      required: ['file'],
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean', description: 'Engine exited 0 and a PDF exists.' },
          engine: { type: 'string' },
          file: { type: 'string' },
          pdf_path: { type: 'string' },
          pages: { type: 'integer' },
          words: { type: 'integer', description: 'Approximate word count from the PDF text.' },
          errors: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                message: { type: 'string' },
                line: { type: 'integer' },
                detail: { type: 'string' },
              },
              required: ['message'],
            },
          },
          undefined_references: { type: 'array', items: { type: 'string' } },
          undefined_citations: { type: 'array', items: { type: 'string' } },
          overfull_boxes: { type: 'integer' },
          rerun_needed: { type: 'boolean', description: 'TeX asked for another pass (latexmk/tectonic already rerun internally).' },
          log_path: { type: 'string' },
        },
        required: ['ok', 'engine', 'file', 'errors', 'undefined_references', 'undefined_citations', 'overfull_boxes', 'rerun_needed'],
      },
      render: (_args, value) => {
        const lines = [
          `${value.ok ? 'BUILD OK' : 'BUILD FAILED'} (${value.engine})`
          + `${value.pages === undefined ? '' : ` · ${value.pages} page${value.pages === 1 ? '' : 's'}`}`
          + `${value.words === undefined ? '' : ` · ~${value.words} words`}`,
        ]
        if (value.pdf_path !== undefined) lines.push(`PDF: ${value.pdf_path}`)
        for (const error of value.errors) {
          lines.push(`ERROR${error.line === undefined ? '' : ` l.${error.line}`}: ${error.message}${error.detail === undefined ? '' : ` — ${error.detail}`}`)
        }
        if (value.undefined_references.length > 0) lines.push(`Undefined references: ${value.undefined_references.join(', ')}`)
        if (value.undefined_citations.length > 0) lines.push(`Undefined citations: ${value.undefined_citations.join(', ')}`)
        if (value.overfull_boxes > 0) lines.push(`Overfull boxes: ${value.overfull_boxes}`)
        if (value.rerun_needed) lines.push('Another pass is needed for stable cross-references.')
        if (value.log_path !== undefined) lines.push(`Full log: ${value.log_path}`)
        return textBlock(lines.join('\n'))
      },
    },
    timeoutMs: 600_000,
    async execute(args, exec) {
      const input = requireArgs(args, ['file'], 'latex_compile')
      const workspace = workspaceOf(exec)
      const texFile = isAbsolute(String(input.file)) ? String(input.file) : join(workspace, String(input.file))
      if (!existsSync(texFile)) throw new Error(`latex_compile: file not found: ${texFile}`)
      const rawCap = input.max_errors === undefined ? 10 : Number(input.max_errors)
      const errorCap = Math.min(Math.max(Number.isFinite(rawCap) ? Math.trunc(rawCap) : 10, 1), 100)

      let engine = input.engine === undefined ? configuredEngine : String(input.engine)
      if (engine === 'auto') {
        for (const candidate of ENGINES) {
          if (await engineExists(candidate)) {
            engine = candidate
            break
          }
        }
        if (engine === 'auto') {
          throw new Error('latex_compile: no LaTeX engine installed '
            + '(macOS: brew install tectonic; Windows: winget install Tectonic.Tectonic or scoop install tectonic; or install TeX Live)')
        }
      } else if (!ENGINES.includes(engine)) {
        throw new Error(`latex_compile: unknown engine "${engine}" (expected ${ENGINES.join(', ')})`)
      } else if (!(await engineExists(engine))) {
        throw new Error(`latex_compile: engine "${engine}" is not installed`)
      }

      const dir = dirname(texFile)
      const stem = basename(texFile).replace(/\.tex$/i, '')
      const [command, ...argv] = engineArgv(engine, texFile)
      let exitCode = 0
      let stdout = ''
      let stderr = ''
      try {
        const result = await execFileAsync(command, argv, {
          cwd: dir,
          timeout: timeoutMs,
          signal: exec.signal,
          maxBuffer: 64 * 1024 * 1024,
          env: { ...process.env, TEXINPUTS: '' },
        })
        stdout = result.stdout
        stderr = result.stderr
      } catch (error) {
        if (error !== null && typeof error === 'object' && 'stdout' in error) {
          exitCode = typeof error.code === 'number' ? error.code : 1
          stdout = String(error.stdout ?? '')
          stderr = String(error.stderr ?? '')
          if (error.killed === true) {
            throw new Error(`latex_compile: ${engine} timed out after ${timeoutMs}ms`)
          }
        } else {
          throw error
        }
      }

      const logPath = join(dir, `${stem}.log`)
      const logText = existsSync(logPath) ? readFileSync(logPath, 'utf8') : ''
      const parsed = parseLatexLog(`${logText}\n${stdout}\n${stderr}`)
      const pdfPath = join(dir, `${stem}.pdf`)
      const pdfExists = existsSync(pdfPath)

      let pages
      let words
      if (pdfExists) {
        try {
          const { stdout: info } = await execFileAsync('pdfinfo', [pdfPath], { timeout: 30_000, signal: exec.signal })
          const match = info.match(/^Pages:\s+(\d+)/m)
          if (match !== null) pages = Number.parseInt(match[1], 10)
        } catch {
          // poppler absent or unreadable PDF: counts are best-effort extras.
        }
        try {
          const { stdout: text } = await execFileAsync('pdftotext', ['-enc', 'UTF-8', pdfPath, '-'], {
            timeout: 60_000,
            signal: exec.signal,
            maxBuffer: 64 * 1024 * 1024,
          })
          const count = text.split(/\s+/).filter(word => word !== '').length
          if (count > 0) words = count
        } catch {
          // Same best-effort stance as pdfinfo.
        }
      }

      return {
        ok: exitCode === 0 && pdfExists,
        engine,
        file: texFile,
        ...pdfExists ? { pdf_path: pdfPath } : {},
        ...pages === undefined ? {} : { pages },
        ...words === undefined ? {} : { words },
        errors: dedupeErrors(parsed.errors, errorCap),
        undefined_references: parsed.undefined_references,
        undefined_citations: parsed.undefined_citations,
        overfull_boxes: parsed.overfull_boxes,
        rerun_needed: parsed.rerun_needed,
        ...existsSync(logPath) ? { log_path: logPath } : {},
      }
    },
  })
}
