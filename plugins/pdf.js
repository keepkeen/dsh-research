/**
 * dsh-research pdf plugin: `pdf_extract` converts a PDF (local path or URL —
 * arXiv abs/pdf URLs are normalized) into text/Markdown for reading. Uses
 * the MinerU CLI when installed (layout/table/formula aware), otherwise
 * poppler's pdftotext. The full text is saved under
 * `<workspace>/.research/pdf/` and the head is returned inline; the model
 * reads/greps the saved file for the rest instead of re-extracting.
 *
 * Config:
 *   extractor       'auto' (default) | 'mineru' | 'pdftotext'
 *   inlineChars     inline head size (default 4000)
 *   timeoutMs       extraction budget (default 180000)
 */

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { existsSync, mkdirSync, mkdtempSync, writeFileSync, readFileSync, readdirSync, statSync, rmSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { isAbsolute, join, basename, extname } from 'node:path'
import { tmpdir } from 'node:os'
import { httpDownload, workspaceOf, textBlock, truncate, sanitizeFilename, requireArgs } from './lib/util.js'

export const name = 'dsh-research-pdf'
export const inject = ['tools', 'systemPrompt']

const execFileAsync = promisify(execFile)

/** Normalize paper-page URLs to their PDF form (arXiv abs → pdf). */
export function normalizePdfUrl(url) {
  const arxivAbs = url.match(/^https?:\/\/arxiv\.org\/abs\/([^\s?#]+)/i)
  if (arxivAbs !== null) return `https://arxiv.org/pdf/${arxivAbs[1]}`
  return url.replace(/^http:\/\/arxiv\.org/i, 'https://arxiv.org')
}

/**
 * Local file stem for a downloaded URL. arXiv PDFs keep their id (idempotent
 * re-extraction); other URLs get a short URL hash so distinct sources with
 * the same basename never overwrite each other.
 * @param {string} url normalized download URL.
 */
export function downloadStem(url) {
  const stem = sanitizeFilename(basename(new URL(url).pathname).replace(/\.pdf$/i, ''), 'paper')
  if (/^https:\/\/arxiv\.org\/pdf\//i.test(url)) return stem
  return `${stem}-${createHash('sha256').update(url).digest('hex').slice(0, 8)}`
}

/** PATH probe results, cached per process (availability does not flap). */
const commandProbes = new Map()

/** Whether an executable resolves on PATH (ENOENT is the signal; other failures mean "exists"). */
function commandExists(command) {
  let probe = commandProbes.get(command)
  if (probe === undefined) {
    probe = execFileAsync(command, ['--version'], { timeout: 10_000 }).then(
      () => true,
      error => !(error !== null && typeof error === 'object' && 'code' in error && error.code === 'ENOENT'),
    )
    commandProbes.set(command, probe)
  }
  return probe
}

/** Newest Markdown file under a directory tree, or null. */
function newestMarkdown(dir) {
  let best = null
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.isFile() && extname(entry.name).toLowerCase() === '.md') {
        const mtime = statSync(full).mtimeMs
        if (best === null || mtime > best.mtime) best = { path: full, mtime }
      }
    }
  }
  walk(dir)
  return best === null ? null : best.path
}

const SECTION_TEXT = [
  'PDF reading: `pdf_extract` converts a paper PDF (local path or URL; arXiv links work directly) to text under',
  '.research/pdf/ in the workspace and returns the head inline. For the rest of the document, read or grep the',
  'saved file — do not re-extract, and do not guess at content beyond what the extraction shows.',
].join(' ')

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {{ extractor?: 'auto' | 'mineru' | 'pdftotext', inlineChars?: number, timeoutMs?: number }} [config]
 */
export function apply(ctx, config = {}) {
  const configuredExtractor = config.extractor ?? 'auto'
  const defaultInline = config.inlineChars ?? 4000
  const timeoutMs = config.timeoutMs ?? 180_000

  ctx.systemPrompt.section({ name: 'research:pdf', order: 123, text: SECTION_TEXT })

  ctx.tools.register({
    name: 'pdf_extract',
    description: 'Extract a PDF to readable text/Markdown. `source` is a local path or an http(s) URL (arXiv abs/pdf '
      + 'URLs are normalized and downloaded). The full text is saved under .research/pdf/ in the workspace and the '
      + 'first part is returned inline — read or grep the saved file for the remainder. Uses MinerU when installed, '
      + 'else pdftotext.',
    parameters: {
      type: 'object',
      properties: {
        source: { type: 'string', description: 'PDF file path (absolute or workspace-relative) or http(s) URL.' },
        max_inline_chars: { type: 'integer', description: 'How much extracted text to return inline (default 4000).' },
      },
      required: ['source'],
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          source: { type: 'string' },
          pdf_path: { type: 'string', description: 'Local PDF location (downloaded when source was a URL).' },
          text_path: { type: 'string', description: 'Saved full extraction.' },
          extractor: { type: 'string', enum: ['mineru', 'pdftotext'] },
          chars: { type: 'integer', description: 'Total extracted characters.' },
          inline: { type: 'string', description: 'Head of the extraction.' },
        },
        required: ['source', 'pdf_path', 'text_path', 'extractor', 'chars', 'inline'],
      },
      render: (_args, value) => textBlock([
        `Extracted ${value.chars} chars via ${value.extractor}.`,
        `PDF: ${value.pdf_path}`,
        `Full text: ${value.text_path} (read/grep this file for the rest)`,
        '',
        value.inline,
      ].join('\n')),
    },
    isConcurrencySafe: () => true,
    timeoutMs: 300_000,
    async execute(args, exec) {
      const input = requireArgs(args, ['source'], 'pdf_extract')
      const source = String(input.source).trim()
      const rawInline = input.max_inline_chars === undefined ? defaultInline : Number(input.max_inline_chars)
      const inlineChars = Math.min(Math.max(Number.isFinite(rawInline) ? Math.trunc(rawInline) : defaultInline, 200), 60_000)
      const workspace = workspaceOf(exec)
      const pdfDir = join(workspace, '.research', 'pdf')

      let pdfPath
      if (/^https?:\/\//i.test(source)) {
        const url = normalizePdfUrl(source)
        pdfPath = join(pdfDir, `${downloadStem(url)}.pdf`)
        await httpDownload(url, pdfPath, { signal: exec.signal })
      } else {
        pdfPath = isAbsolute(source) ? source : join(workspace, source)
        if (!existsSync(pdfPath)) throw new Error(`pdf_extract: file not found: ${pdfPath}`)
      }

      let extractor = configuredExtractor
      if (extractor === 'auto') extractor = (await commandExists('mineru')) ? 'mineru' : 'pdftotext'
      if (extractor === 'pdftotext' && !(await commandExists('pdftotext'))) {
        throw new Error('pdf_extract: neither mineru nor pdftotext is installed '
          + '(macOS: brew install poppler; Windows: scoop install poppler or choco install poppler; or pip install mineru)')
      }

      const stem = sanitizeFilename(basename(pdfPath).replace(/\.pdf$/i, ''), 'paper')
      mkdirSync(pdfDir, { recursive: true })
      let text
      let textPath
      if (extractor === 'mineru') {
        const outDir = mkdtempSync(join(tmpdir(), 'dsh-research-mineru-'))
        try {
          await execFileAsync('mineru', ['-p', pdfPath, '-o', outDir], {
            timeout: timeoutMs,
            signal: exec.signal,
            maxBuffer: 64 * 1024 * 1024,
          })
          const markdown = newestMarkdown(outDir)
          if (markdown === null) throw new Error('pdf_extract: mineru produced no Markdown output')
          text = readFileSync(markdown, 'utf8')
        } finally {
          rmSync(outDir, { recursive: true, force: true })
        }
        textPath = join(pdfDir, `${stem}.md`)
      } else {
        const { stdout } = await execFileAsync('pdftotext', ['-layout', '-enc', 'UTF-8', pdfPath, '-'], {
          timeout: timeoutMs,
          signal: exec.signal,
          maxBuffer: 64 * 1024 * 1024,
        })
        text = stdout
        textPath = join(pdfDir, `${stem}.txt`)
      }
      writeFileSync(textPath, text, 'utf8')
      return {
        source,
        pdf_path: pdfPath,
        text_path: textPath,
        extractor,
        chars: text.length,
        inline: truncate(text, inlineChars),
      }
    },
  })
}
