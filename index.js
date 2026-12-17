/**
 * Host half of dsh-rclone: the rclone CLI calls behind the Explorer, the
 * per-profile favorites/last-location state, and the agent tools.
 *
 * The plugin does not start an HTTP server of its own. Every read runs the
 * locally configured `rclone` executable through the DSH subprocess
 * capability and is exposed on the same-origin routes under
 * `/dsh-rclone/*`; the browser half is `client.js`.
 */
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

/** Route prefix owned by this plugin. Registered as one HTTP prefix route. */
const ROUTE_PREFIX = '/dsh-rclone'
/** Cap on saved favorites; older entries beyond it are dropped on add. */
const MAX_FAVORITES = 100
/** How long the remote list is reused before asking rclone again. */
const REMOTES_CACHE_MS = 30_000
/** Hard cap on a command's in-memory stdout when a caller does not set one. */
const DEFAULT_OUTPUT_CAP = 32 * 1024 * 1024

/** The subprocess service runs rclone; the Web server carries the routes. */
export const inject = ['webServer', 'subprocess']

/** Resolve the data directory under the running DSH home. */
function defaultDataDir() {
  const home = process.env.DSH_HOME
  const root = typeof home === 'string' && home !== '' ? home : path.join(os.homedir(), '.dsh')
  return path.join(root, 'rclone')
}

/** Normalise the loader row config; every omitted key gets its default. */
function resolveConfig(raw) {
  const input = raw !== null && typeof raw === 'object' ? raw : {}
  const dataDir = typeof input.dataDir === 'string' && input.dataDir !== ''
    ? path.resolve(input.dataDir)
    : defaultDataDir()
  const rclonePath = typeof input.rclonePath === 'string' && input.rclonePath.trim() !== ''
    ? input.rclonePath.trim()
    : 'rclone'
  const timeoutMs = Number.isFinite(input.timeoutMs)
    ? Math.min(600_000, Math.max(1_000, Math.trunc(input.timeoutMs)))
    : 60_000
  const maxOutputBytes = Number.isFinite(input.maxOutputBytes)
    ? Math.min(128 * 1024 * 1024, Math.max(64 * 1024, Math.trunc(input.maxOutputBytes)))
    : DEFAULT_OUTPUT_CAP
  return { dataDir, rclonePath, timeoutMs, maxOutputBytes }
}

/** Slash-separated, trimmed path relative to a remote ("" means the root). */
function normalizePath(value) {
  if (typeof value !== 'string') return ''
  return value
    .split('/')
    .map((segment) => segment.trim())
    .filter(Boolean)
    .join('/')
}

/** A remote name that can prefix a path safely; empty or colon-bearing names are rejected. */
function normalizeRemoteName(value) {
  if (typeof value !== 'string') return ''
  const name = value.trim()
  if (name === '' || name.includes(':') || name.includes('\0')) return ''
  return name
}

/** `remote:` or `remote:path` as rclone expects it. */
function specOf(remote, pathValue) {
  return pathValue === '' ? `${remote}:` : `${remote}:${pathValue}`
}

/** Pick the most useful line out of rclone's stderr/stdout noise. */
function summarizeError(result) {
  const raw = [result.stderr, result.stdout].filter(Boolean).join('\n')
  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.replace(/^\d{4}\/\d{2}\/\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\.\d+)?\s+/, '').trim())
    .filter(Boolean)
  const severity = lines.find((line) => /^(?:ERROR|CRITICAL)\b/.test(line))
  if (severity !== undefined) {
    return severity.replace(/^(?:ERROR|CRITICAL)\s*:?\s*/, '').slice(0, 500)
  }
  const notice = lines.find((line) => /^NOTICE\b/.test(line))
  const message = notice ?? lines[lines.length - 1]
  return (message ?? '').slice(0, 500) || (result.exitCode === null
    ? 'rclone was terminated'
    : `rclone exited with code ${result.exitCode}`)
}

/**
 * Read a persistable UI state file: favorites (newest first) plus the last
 * visited remote/path. Corrupt or missing files become an empty state.
 */
function normalizeState(raw) {
  const value = raw !== null && typeof raw === 'object' ? raw : {}
  const favorites = []
  const seen = new Set()
  if (Array.isArray(value.favorites)) {
    for (const entry of value.favorites) {
      if (entry === null || typeof entry !== 'object') continue
      const remote = normalizeRemoteName(entry.remote)
      if (remote === '') continue
      const pathValue = normalizePath(entry.path)
      const key = `${remote}\u0000${pathValue}`
      if (seen.has(key)) continue
      seen.add(key)
      favorites.push({
        remote,
        path: pathValue,
        addedAt: Number.isFinite(entry.addedAt) ? entry.addedAt : Date.now(),
      })
      if (favorites.length >= MAX_FAVORITES) break
    }
  }
  let last = null
  if (value.last !== null && typeof value.last === 'object') {
    const remote = normalizeRemoteName(value.last.remote)
    if (remote !== '') last = { remote, path: normalizePath(value.last.path) }
  }
  return { favorites, last }
}

/**
 * Host half factory.
 * @param {import('@deepseek-ai/dsh').Context} ctx - plugin context.
 * @param {unknown} rawConfig - loader row config.
 */
export function apply(ctx, rawConfig) {
  const config = resolveConfig(rawConfig)
  const log = (message) => {
    try {
      ctx.logger?.info?.(`rclone: ${message}`)
    } catch {
      // Logging is never worth failing a request over.
    }
  }

  // ── Child-process lifecycle ───────────────────────────────────────────────

  const activeHandles = new Set()
  ctx.effect(() => () => {
    for (const handle of activeHandles) {
      try {
        handle.terminate()
      } catch {
        // The provider may already have reaped it.
      }
    }
    activeHandles.clear()
  }, 'rclone: subprocesses')

  let executable = null
  async function resolveExecutable() {
    if (executable !== null) return executable
    executable = await ctx.subprocess.resolveExecutable(config.rclonePath)
    return executable
  }

  /**
   * Run rclone once with captured output and a bounded runtime.
   * @param {string[]} args - arguments after the executable name.
   * @param {{stdin?: string, timeoutMs?: number, maxOutputBytes?: number}} [options]
   */
  async function runRclone(args, options = {}) {
    const file = await resolveExecutable()
    const timeoutMs = options.timeoutMs ?? config.timeoutMs
    const handle = ctx.subprocess.spawn({
      argv: [file, ...args],
      cwd: os.homedir(),
      stdio: {
        stdin: options.stdin === undefined ? 'ignore' : { data: options.stdin },
        stdout: { maxBytes: options.maxOutputBytes ?? config.maxOutputBytes },
        stderr: { maxBytes: 128 * 1024 },
      },
      graceMs: 2_000,
    })
    activeHandles.add(handle)
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      try {
        handle.terminate()
      } catch {
        // Termination is best effort; done will settle either way.
      }
    }, timeoutMs)
    try {
      const outcome = await handle.done
      const out = handle.collected.stdout?.readFrom(0)
      const err = handle.collected.stderr?.readFrom(0)
      return {
        exitCode: outcome.exitCode,
        stdout: out?.text ?? '',
        stderr: err?.text ?? '',
        stdoutTruncated: out?.lossy === true,
        stderrTruncated: err?.lossy === true,
        timedOut,
      }
    } finally {
      clearTimeout(timer)
      activeHandles.delete(handle)
    }
  }

  // ── Remotes ───────────────────────────────────────────────────────────────

  let remotesCache = null
  let remotesCachedAt = 0

  /** List configured remotes without secrets. */
  async function listRemotes(options = {}) {
    const fresh = options.fresh === true
    if (!fresh && remotesCache !== null && Date.now() - remotesCachedAt < REMOTES_CACHE_MS) {
      return remotesCache
    }
    const result = await runRclone(['listremotes', '--json'])
    if (result.timedOut) throw new Error(`rclone listremotes timed out after ${config.timeoutMs} ms`)
    if (result.exitCode !== 0) throw new Error(summarizeError(result))
    let parsed
    try {
      parsed = JSON.parse(result.stdout === '' ? '[]' : result.stdout)
    } catch {
      throw new Error('rclone listremotes returned invalid JSON')
    }
    const remotes = (Array.isArray(parsed) ? parsed : [])
      .filter((entry) => entry !== null && typeof entry === 'object' && typeof entry.name === 'string' && entry.name !== '')
      .map((entry) => ({
        name: String(entry.name),
        type: typeof entry.type === 'string' ? entry.type : '',
        description: typeof entry.description === 'string' ? entry.description : '',
        source: typeof entry.source === 'string' ? entry.source : '',
      }))
      .sort((left, right) => left.name.localeCompare(right.name))
    remotesCache = remotes
    remotesCachedAt = Date.now()
    return remotes
  }

  /** Confirm the remote is configured before passing its name to rclone. */
  async function requireRemote(value) {
    const remote = normalizeRemoteName(value)
    if (remote === '') throw new Error('remote is required')
    let remotes = await listRemotes()
    if (!remotes.some((entry) => entry.name === remote)) {
      remotes = await listRemotes({ fresh: true })
      if (!remotes.some((entry) => entry.name === remote)) {
        throw new Error(`remote not found: ${remote}`)
      }
    }
    return remote
  }

  // ── Listings and quota ────────────────────────────────────────────────────

  /** List one folder's direct children through `rclone lsjson`. */
  async function listPath(remoteValue, rawPath) {
    const remote = await requireRemote(remoteValue)
    const pathValue = normalizePath(rawPath)
    const result = await runRclone([
      'lsjson',
      '--max-depth',
      '1',
      '--no-mimetype',
      specOf(remote, pathValue),
    ])
    if (result.timedOut) throw new Error(`rclone lsjson timed out after ${config.timeoutMs} ms`)
    if (result.exitCode !== 0) throw new Error(summarizeError(result))
    let parsed
    try {
      parsed = JSON.parse(result.stdout === '' ? '[]' : result.stdout)
    } catch {
      throw new Error('rclone lsjson returned invalid JSON')
    }
    const items = (Array.isArray(parsed) ? parsed : [])
      .filter((entry) => entry !== null && typeof entry === 'object')
      .map((entry) => {
        const name = String(entry.Name ?? entry.Path ?? '')
        const size = Number(entry.Size)
        return {
          name,
          path: String(entry.Path ?? name),
          size: Number.isFinite(size) && size >= 0 ? size : 0,
          modTime: typeof entry.ModTime === 'string' ? entry.ModTime : '',
          isDir: entry.IsDir === true || entry.IsBucket === true,
          isBucket: entry.IsBucket === true,
        }
      })
      .filter((entry) => entry.name !== '')
    return { remote, path: pathValue, items, truncated: result.stdoutTruncated === true }
  }

  /** Read quota numbers via `rclone about --full`; backends without about give null. */
  async function readUsage(remoteValue) {
    const remote = await requireRemote(remoteValue)
    const result = await runRclone(['about', '--full', `${remote}:`], {
      timeoutMs: Math.min(config.timeoutMs, 20_000),
    })
    if (result.timedOut || result.exitCode !== 0) return null
    const fields = {}
    for (const line of result.stdout.split(/\r?\n/)) {
      const match = /^([A-Za-z][A-Za-z ]*):\s*(\d+)\s*$/.exec(line.trim())
      if (match === null) continue
      fields[match[1].trim().toLowerCase().replace(/\s+/g, '_')] = Number(match[2])
    }
    const pick = (key) => (Number.isFinite(fields[key]) ? fields[key] : null)
    const usage = {
      total: pick('total'),
      used: pick('used'),
      free: pick('free'),
      trashed: pick('trashed'),
      other: pick('other'),
      objects: pick('objects'),
    }
    if (Object.values(usage).every((value) => value === null)) return null
    return usage
  }

  // ── Persisted UI state: favorites + last location ─────────────────────────

  const statePath = path.join(config.dataDir, 'ui-state.json')
  let state = null
  let stateLoading = null
  let saveChain = Promise.resolve()

  function loadState() {
    if (state !== null) return Promise.resolve(state)
    if (stateLoading === null) {
      stateLoading = fsp.readFile(statePath, 'utf8')
        .then((text) => {
          state = normalizeState(JSON.parse(text))
          return state
        })
        .catch(() => {
          state = { favorites: [], last: null }
          return state
        })
    }
    return stateLoading
  }

  /** Serialise writes through a temp file + rename; failures are logged, not fatal. */
  function persistState() {
    const snapshot = JSON.stringify(state)
    saveChain = saveChain.then(async () => {
      await fsp.mkdir(config.dataDir, { recursive: true })
      const tmp = `${statePath}.tmp`
      await fsp.writeFile(tmp, snapshot, 'utf8')
      await fsp.rename(tmp, statePath)
    }).catch((error) => log(`could not save ui state: ${error?.message ?? error}`))
    return saveChain
  }

  async function getUiState() {
    const current = await loadState()
    return {
      favorites: current.favorites.map((entry) => ({ ...entry })),
      last: current.last === null ? null : { ...current.last },
    }
  }

  async function setFavorite(remoteValue, rawPath, favorite) {
    const remote = normalizeRemoteName(remoteValue)
    if (remote === '') throw new Error('remote is required')
    const pathValue = normalizePath(rawPath)
    const current = await loadState()
    const key = `${remote}\u0000${pathValue}`
    const exists = current.favorites.some((entry) => `${entry.remote}\u0000${entry.path}` === key)
    if (favorite) {
      if (!exists) current.favorites.unshift({ remote, path: pathValue, addedAt: Date.now() })
      current.favorites = current.favorites.slice(0, MAX_FAVORITES)
    } else {
      current.favorites = current.favorites.filter((entry) => `${entry.remote}\u0000${entry.path}` !== key)
    }
    await persistState()
    return { added: favorite, favorites: current.favorites.map((entry) => ({ ...entry })) }
  }

  async function setLast(remoteValue, rawPath) {
    const remote = normalizeRemoteName(remoteValue)
    if (remote === '') throw new Error('remote is required')
    const current = await loadState()
    current.last = { remote, path: normalizePath(rawPath) }
    await persistState()
    return { ...current.last }
  }

  // ── HTTP routes ───────────────────────────────────────────────────────────

  function sendJson(res, status, body) {
    const text = JSON.stringify(body)
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    })
    res.end(text)
  }

  /** Apply the browser-trust fence; true when the request was already answered. */
  function rejected(req, res) {
    const connection = ctx.get('connection')
    if (connection === undefined) return false
    const rejection = connection.requestRejection({ headers: req.headers })
    if (rejection === undefined) return false
    sendJson(res, rejection, { ok: false, error: 'untrusted' })
    return true
  }

  async function readJson(req) {
    const chunks = []
    let size = 0
    for await (const chunk of req) {
      size += chunk.length
      if (size > 65536) throw new Error('request body too large')
      chunks.push(chunk)
    }
    if (size === 0) return {}
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    return parsed !== null && typeof parsed === 'object' ? parsed : {}
  }

  async function handle(req, res) {
    const url = new URL(req.url ?? '/', 'http://dsh.invalid')
    const action = url.pathname.slice(ROUTE_PREFIX.length).replace(/^\/+/, '')
    const query = url.searchParams

    if (action === '' && req.method === 'GET') {
      sendJson(res, 200, {
        ok: true,
        plugin: 'dsh-rclone',
        routes: ['remotes', 'list', 'usage', 'ui-state', 'favorites'],
      })
      return
    }

    if (action === 'remotes' && req.method === 'GET') {
      const remotes = await listRemotes({ fresh: query.get('fresh') === '1' })
      sendJson(res, 200, { ok: true, remotes })
      return
    }

    if (action === 'list' && req.method === 'GET') {
      const result = await listPath(query.get('remote') ?? '', query.get('path') ?? '')
      sendJson(res, 200, { ok: true, ...result, count: result.items.length })
      return
    }

    if (action === 'usage' && req.method === 'GET') {
      const remote = await requireRemote(query.get('remote') ?? '')
      const usage = await readUsage(remote)
      sendJson(res, 200, { ok: true, remote, usage })
      return
    }

    if (action === 'ui-state' && req.method === 'GET') {
      sendJson(res, 200, { ok: true, ...(await getUiState()) })
      return
    }

    if (action === 'ui-state' && req.method === 'POST') {
      const body = await readJson(req)
      if (body.last === null || typeof body.last !== 'object') {
        throw new Error('last is required')
      }
      const last = await setLast(body.last.remote, body.last.path)
      sendJson(res, 200, { ok: true, last, ...(await getUiState()) })
      return
    }

    if (action === 'favorites' && req.method === 'POST') {
      const body = await readJson(req)
      if (typeof body.favorite !== 'boolean') throw new Error('favorite must be a boolean')
      const result = await setFavorite(body.remote, body.path, body.favorite)
      sendJson(res, 200, { ok: true, ...result })
      return
    }

    sendJson(res, 404, { ok: false, error: 'not found' })
  }

  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path: ROUTE_PREFIX,
    handler: (req, res) => {
      if (rejected(req, res)) return
      Promise.resolve(handle(req, res)).catch((error) => {
        const message = typeof error?.message === 'string' && error.message !== ''
          ? error.message
          : 'request failed'
        const status = typeof error?.status === 'number' && error.status >= 400 && error.status < 600
          ? error.status
          : 400
        if (status >= 500) log(`route failed: ${message}`)
        if (res.headersSent) {
          try {
            res.end()
          } catch {
            // The response may already be gone.
          }
          return
        }
        try {
          sendJson(res, status, { ok: false, error: message })
        } catch {
          // The response may already be gone.
        }
      })
    },
  }), 'rclone: http routes')

  // ── Agent tools ───────────────────────────────────────────────────────────

  const textRender = (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }]

  ctx.inject(['tools'], (scoped) => {
    scoped.tools.register({
      name: 'rclone_remotes',
      description: 'List the remotes configured in rclone: name, type, description and whether the entry comes from the config file or the environment. Never returns credentials.',
      parameters: { type: 'object', additionalProperties: false, properties: {} },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: textRender,
      },
      async execute() {
        const remotes = await listRemotes({ fresh: true })
        return {
          remotes: remotes.map(({ name, type, description, source }) => ({ name, type, description, source })),
        }
      },
      presentCall: (args) => ({ card: 'generic', title: 'rclone_remotes', rawInput: args }),
    })

    scoped.tools.register({
      name: 'rclone_list',
      description: 'List the direct children of one folder on an rclone remote. `path` is relative to the remote root; use "" or omit it for the root. Returns name, path, isDir, size and modTime, folders first. Some restricted credentials cannot list the bucket root but can list a bucket/prefix path; pass that path directly.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          remote: { type: 'string', description: 'Remote name as returned by rclone_remotes.' },
          path: { type: 'string', description: 'Folder path relative to the remote root; omit or use "" for the root.' },
          limit: { type: 'number', description: 'Maximum entries to return, 1–1000. Default 200.' },
        },
        required: ['remote'],
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: textRender,
      },
      async execute(args) {
        const remote = String(args.remote ?? '')
        if (remote.trim() === '') throw new Error('remote is required')
        const limit = Number.isFinite(args.limit) ? Math.min(1000, Math.max(1, Math.trunc(args.limit))) : 200
        const result = await listPath(remote, String(args.path ?? ''))
        const ordered = [...result.items].sort((left, right) => {
          if (left.isDir !== right.isDir) return left.isDir ? -1 : 1
          return left.name.localeCompare(right.name, undefined, { numeric: true, sensitivity: 'base' })
        })
        return {
          remote: result.remote,
          path: result.path,
          count: ordered.length,
          returned: Math.min(ordered.length, limit),
          truncated: ordered.length > limit || result.truncated,
          items: ordered.slice(0, limit).map((entry) => ({
            name: entry.name,
            path: entry.path,
            isDir: entry.isDir,
            size: entry.size,
            modTime: entry.modTime,
          })),
        }
      },
      presentCall: (args) => ({ card: 'generic', title: 'rclone_list', rawInput: args }),
    })
  }, 'rclone: agent tools')
}
