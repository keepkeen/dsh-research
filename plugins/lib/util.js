/**
 * Shared helpers for dsh-research plugins. Zero npm dependencies: Node
 * builtins and the global fetch only, so these plugins never couple to the
 * installed harness's package tree.
 */

import { mkdirSync, appendFileSync, readFileSync, existsSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { randomBytes } from 'node:crypto'

/** Default network timeout for one upstream API request. */
export const DEFAULT_TIMEOUT_MS = 30_000

/**
 * Fuse an optional caller signal with a timeout into one AbortSignal.
 * @param {AbortSignal | undefined} signal caller cancellation, usually `exec.signal`.
 * @param {number} timeoutMs per-request budget.
 * @returns {AbortSignal}
 */
export function fusedSignal(signal, timeoutMs) {
  const timeout = AbortSignal.timeout(timeoutMs)
  return signal === undefined ? timeout : AbortSignal.any([signal, timeout])
}

/**
 * GET a URL and return its body as text. Throws a descriptive Error on
 * non-2xx status or transport failure; honors cancellation.
 * @param {string} url
 * @param {{ signal?: AbortSignal, timeoutMs?: number, headers?: Record<string, string> }} [options]
 * @returns {Promise<{ status: number, text: string, finalUrl: string, contentType: string }>}
 */
export async function httpText(url, options = {}) {
  const { signal, timeoutMs = DEFAULT_TIMEOUT_MS, headers = {} } = options
  let response
  try {
    response = await fetch(url, {
      signal: fusedSignal(signal, timeoutMs),
      redirect: 'follow',
      headers: { 'user-agent': 'dsh-research/0.1 (research harness plugin)', ...headers },
    })
  } catch (error) {
    throw new Error(`request to ${url} failed: ${error instanceof Error ? error.message : String(error)}`)
  }
  const text = await response.text()
  if (!response.ok) {
    const error = new Error(`request to ${url} returned HTTP ${response.status}: ${truncate(text.replace(/\s+/g, ' '), 200)}`)
    error.status = response.status
    throw error
  }
  return {
    status: response.status,
    text,
    finalUrl: response.url,
    contentType: response.headers.get('content-type') ?? '',
  }
}

/**
 * GET a URL and parse its body as JSON.
 * @param {string} url
 * @param {{ signal?: AbortSignal, timeoutMs?: number, headers?: Record<string, string> }} [options]
 * @returns {Promise<any>}
 */
export async function httpJson(url, options = {}) {
  const { text } = await httpText(url, {
    ...options,
    headers: { accept: 'application/json', ...options.headers },
  })
  try {
    return JSON.parse(text)
  } catch {
    throw new Error(`request to ${url} returned unparsable JSON: ${truncate(text, 200)}`)
  }
}

/**
 * Download a URL to a file (binary-safe, size-capped).
 * @param {string} url
 * @param {string} filePath absolute destination; parent directories are created.
 * @param {{ signal?: AbortSignal, timeoutMs?: number, maxBytes?: number }} [options]
 * @returns {Promise<{ bytes: number, contentType: string }>}
 */
export async function httpDownload(url, filePath, options = {}) {
  const { signal, timeoutMs = 120_000, maxBytes = 200 * 1024 * 1024 } = options
  let response
  try {
    response = await fetch(url, {
      signal: fusedSignal(signal, timeoutMs),
      redirect: 'follow',
      headers: { 'user-agent': 'dsh-research/0.1 (research harness plugin)' },
    })
  } catch (error) {
    throw new Error(`download of ${url} failed: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (!response.ok) throw new Error(`download of ${url} returned HTTP ${response.status}`)
  const declared = Number(response.headers.get('content-length') ?? '0')
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new Error(`download of ${url} is ${declared} bytes, over the ${maxBytes}-byte limit`)
  }
  const buffer = Buffer.from(await response.arrayBuffer())
  if (buffer.length > maxBytes) {
    throw new Error(`download of ${url} is ${buffer.length} bytes, over the ${maxBytes}-byte limit`)
  }
  mkdirSync(dirname(filePath), { recursive: true })
  writeFileSync(filePath, buffer)
  return { bytes: buffer.length, contentType: response.headers.get('content-type') ?? '' }
}

/** Decode the XML entities the arXiv Atom feed uses. */
export function decodeXmlEntities(text) {
  return text
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&#39;', "'")
    .replaceAll('&apos;', "'")
    .replaceAll('&amp;', '&')
}

/** Collapse whitespace runs (Atom feeds hard-wrap titles and abstracts). */
export function collapseWhitespace(text) {
  return text.replace(/\s+/g, ' ').trim()
}

/**
 * Truncate to at most `max` characters, appending an ellipsis marker when cut.
 * @param {string} text
 * @param {number} max
 */
export function truncate(text, max) {
  if (text.length <= max) return text
  return `${text.slice(0, Math.max(0, max - 1))}…`
}

/**
 * Resolve the calling session's workspace directory.
 * @param {{ agent?: { session?: { header?: { cwd?: string } } } } | undefined} exec tool execution context.
 * @returns {string} absolute workspace path.
 */
export function workspaceOf(exec) {
  return exec?.agent?.session?.header?.cwd ?? process.env.DSH_CWD ?? process.cwd()
}

/** Append one JSON line to a JSONL file, creating parent directories. */
export function appendJsonl(filePath, record) {
  mkdirSync(dirname(filePath), { recursive: true })
  appendFileSync(filePath, `${JSON.stringify(record)}\n`, 'utf8')
}

/**
 * Read every valid JSON line of a JSONL file. A missing file is an empty
 * list; an unparsable line is skipped (the file is agent-visible and may be
 * hand-edited).
 * @param {string} filePath
 * @returns {any[]}
 */
export function readJsonl(filePath) {
  if (!existsSync(filePath)) return []
  const records = []
  for (const line of readFileSync(filePath, 'utf8').split('\n')) {
    const trimmed = line.trim()
    if (trimmed === '') continue
    try {
      records.push(JSON.parse(trimmed))
    } catch {
      // Hand-edited or torn line: skip rather than fail the whole read.
    }
  }
  return records
}

/** Short unique id with a semantic prefix, e.g. `exp-20260814-3f2a9c`. */
export function randId(prefix) {
  const stamp = new Date().toISOString().slice(0, 10).replaceAll('-', '')
  return `${prefix}-${stamp}-${randomBytes(3).toString('hex')}`
}

/** Filesystem-safe single path segment derived from arbitrary text. */
export function sanitizeFilename(text, fallback = 'file') {
  const cleaned = text.replace(/[^\w.-]+/g, '_').replace(/^[._]+|[._]+$/g, '')
  return cleaned === '' ? fallback : cleaned.slice(0, 120)
}

/** One text content block (the only block type these plugins render). */
export function textBlock(text) {
  return [{ type: 'text', text }]
}

/**
 * Map items through an async function with bounded concurrency, preserving
 * order. Rejections propagate (callers wanting per-item containment catch
 * inside `fn`).
 * @template T, R
 * @param {T[]} items
 * @param {number} limit maximum overlapping calls.
 * @param {(item: T, index: number) => Promise<R>} fn
 * @returns {Promise<R[]>}
 */
export async function mapLimit(items, limit, fn) {
  const results = new Array(items.length)
  let next = 0
  const worker = async () => {
    while (next < items.length) {
      const index = next
      next += 1
      results[index] = await fn(items[index], index)
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
  return results
}

/**
 * Validate that `args` is a plain object and required keys are present.
 * Raw-registered tools own their input validation.
 * @param {unknown} args
 * @param {string[]} required
 * @param {string} toolName
 * @returns {Record<string, unknown>}
 */
export function requireArgs(args, required, toolName) {
  if (typeof args !== 'object' || args === null || Array.isArray(args)) {
    throw new Error(`${toolName}: arguments must be an object`)
  }
  const record = /** @type {Record<string, unknown>} */ (args)
  for (const key of required) {
    if (record[key] === undefined || record[key] === null || record[key] === '') {
      throw new Error(`${toolName}: missing required argument "${key}"`)
    }
  }
  return record
}
