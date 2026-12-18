/**
 * Host half of dsh-rclone: rclone CLI calls behind the Explorer, file and
 * folder operations, mount management, remote configuration editing, the
 * per-profile UI state, and the agent tools.
 *
 * The plugin does not start an HTTP server of its own. Every operation runs
 * the locally configured `rclone` executable through the DSH subprocess
 * capability and is exposed on the same-origin routes under `/dsh-rclone/*`;
 * the browser half is `client.js`.
 */
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { applyOssUsage } from './lib/oss-usage.mjs'

/** Route prefix owned by this plugin. Registered as one HTTP prefix route. */
const ROUTE_PREFIX = '/dsh-rclone'
/** Cap on saved favorites; older entries beyond it are dropped on add. */
const MAX_FAVORITES = 100
/** How long the remote list is reused before asking rclone again. */
const REMOTES_CACHE_MS = 30_000
/** Hard cap on a command's in-memory stdout when a caller does not set one. */
const DEFAULT_OUTPUT_CAP = 32 * 1024 * 1024
/** Largest JSON request body accepted by the small POST routes. */
const MAX_JSON_BODY = 1024 * 1024
/** How long a freshly spawned mount may run before it is reported as active. */
const MOUNT_STARTUP_MS = 700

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
  const transferTimeoutMs = Number.isFinite(input.transferTimeoutMs)
    ? Math.min(3_600_000, Math.max(10_000, Math.trunc(input.transferTimeoutMs)))
    : 600_000
  const maxOutputBytes = Number.isFinite(input.maxOutputBytes)
    ? Math.min(128 * 1024 * 1024, Math.max(64 * 1024, Math.trunc(input.maxOutputBytes)))
    : DEFAULT_OUTPUT_CAP
  return { dataDir, rclonePath, timeoutMs, transferTimeoutMs, maxOutputBytes }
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

/** Remote names created through the settings editor are strict config-section names. */
function validConfigRemoteName(value) {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(value)
}

/** One path segment accepted as a new file/folder name. */
function validSegment(value) {
  if (typeof value !== 'string') return ''
  const segment = value.trim()
  if (segment === '' || segment === '.' || segment === '..') return ''
  if (segment.includes('/') || segment.includes('\\') || segment.includes('\0')) return ''
  return segment
}

/** `remote:` or `remote:path` as rclone expects it. */
function specOf(remote, pathValue) {
  return pathValue === '' ? `${remote}:` : `${remote}:${pathValue}`
}

/** Join a folder path and a child name. */
function joinRemotePath(parent, name) {
  return parent === '' ? name : `${parent}/${name}`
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

/** A persisted {remote, path} location, or null for "no saved location". */
function normalizeLocation(value) {
  if (value === null || value === undefined || typeof value !== 'object') return null
  const remote = normalizeRemoteName(value.remote)
  if (remote === '') return null
  return { remote, path: normalizePath(value.path) }
}

/**
 * Read a persistable UI state file: favorites (newest first), the main
 * panel's last location and the sidebar tab's last location. Corrupt or
 * missing files become an empty state.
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
  return {
    favorites,
    last: normalizeLocation(value.last),
    sidebar: normalizeLocation(value.sidebar),
  }
}

/** Render one config value as the string the config editor shows. */
function optionText(value) {
  if (typeof value === 'string') return value
  if (value === undefined || value === null) return ''
  if (typeof value === 'object') {
    try {
      return JSON.stringify(value)
    } catch {
      return String(value)
    }
  }
  return String(value)
}

/** RFC 5987-safe attachment download header. */
function contentDisposition(name) {
  const ascii = name.replace(/[^\x20-\x7E]/g, '_').replace(/["\\]/g, '_')
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`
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
   * Spawn rclone and keep it in the plugin's active set until it settles.
   * @param {string[]} args - arguments after the executable name.
   * @param {{stdin?: 'ignore'|'pipe'|string, stdout?: 'pipe'|'collect', stderr?: 'pipe'|'collect', stdoutMaxBytes?: number, stderrMaxBytes?: number, graceMs?: number}} [options]
   */
  async function spawnRclone(args, options = {}) {
    const file = await resolveExecutable()
    let stdin = 'ignore'
    if (options.stdin === 'pipe') stdin = 'pipe'
    else if (options.stdin !== undefined && options.stdin !== 'ignore') stdin = { data: String(options.stdin) }
    const handle = ctx.subprocess.spawn({
      argv: [file, ...args],
      cwd: os.homedir(),
      stdio: {
        stdin,
        stdout: options.stdout === 'pipe'
          ? 'pipe'
          : { maxBytes: options.stdoutMaxBytes ?? config.maxOutputBytes },
        stderr: options.stderr === 'pipe'
          ? 'pipe'
          : { maxBytes: options.stderrMaxBytes ?? 128 * 1024 },
      },
      graceMs: options.graceMs ?? 2_000,
    })
    activeHandles.add(handle)
    handle.done.then(() => activeHandles.delete(handle), () => activeHandles.delete(handle))
    return handle
  }

  /** Read the collected stdout/stderr of one handle. */
  function readOutput(handle) {
    const out = handle.collected.stdout?.readFrom(0)
    const err = handle.collected.stderr?.readFrom(0)
    return {
      stdout: out?.text ?? '',
      stderr: err?.text ?? '',
      stdoutTruncated: out?.lossy === true,
      stderrTruncated: err?.lossy === true,
    }
  }

  /**
   * Run rclone once with captured output and a bounded runtime.
   * @param {string[]} args - arguments after the executable name.
   * @param {{stdin?: string, timeoutMs?: number, maxOutputBytes?: number, stderrMaxBytes?: number, graceMs?: number}} [options]
   */
  async function runRclone(args, options = {}) {
    const timeoutMs = options.timeoutMs ?? config.timeoutMs
    const handle = await spawnRclone(args, {
      stdin: options.stdin,
      stdoutMaxBytes: options.maxOutputBytes,
      stderrMaxBytes: options.stderrMaxBytes,
      graceMs: options.graceMs,
    })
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
      return { exitCode: outcome.exitCode, ...readOutput(handle), timedOut }
    } finally {
      clearTimeout(timer)
    }
  }

  /** Run a system helper such as fusermount3; returns true on exit 0. */
  async function runSystemCommand(argv, timeoutMs = 5_000) {
    let file
    try {
      file = await ctx.subprocess.resolveExecutable(argv[0])
    } catch {
      return false
    }
    const handle = ctx.subprocess.spawn({
      argv: [file, ...argv.slice(1)],
      cwd: os.homedir(),
      stdio: {
        stdin: 'ignore',
        stdout: { maxBytes: 64 * 1024 },
        stderr: { maxBytes: 64 * 1024 },
      },
      graceMs: 2_000,
    })
    activeHandles.add(handle)
    handle.done.then(() => activeHandles.delete(handle), () => activeHandles.delete(handle))
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      try {
        handle.terminate()
      } catch {
        // Best effort.
      }
    }, timeoutMs)
    try {
      const outcome = await handle.done
      return !timedOut && outcome.exitCode === 0
    } catch {
      return false
    } finally {
      clearTimeout(timer)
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

  // ── File and folder operations ────────────────────────────────────────────

  /** Create a folder: `rclone mkdir remote:path`. */
  async function makeFolder(remoteValue, rawPath) {
    const remote = await requireRemote(remoteValue)
    const pathValue = normalizePath(rawPath)
    if (pathValue === '') throw new Error('path is required')
    const result = await runRclone(['mkdir', specOf(remote, pathValue)], {
      timeoutMs: config.transferTimeoutMs,
    })
    if (result.timedOut) throw new Error(`rclone mkdir timed out after ${config.transferTimeoutMs} ms`)
    if (result.exitCode !== 0) throw new Error(summarizeError(result))
    return { remote, path: pathValue }
  }

  /** Delete one file (`deletefile`) or one folder tree (`purge`). */
  async function deletePath(remoteValue, rawPath, isDir) {
    const remote = await requireRemote(remoteValue)
    const pathValue = normalizePath(rawPath)
    if (pathValue === '') throw new Error('path is required')
    const args = isDir === true
      ? ['purge', specOf(remote, pathValue)]
      : ['deletefile', specOf(remote, pathValue)]
    const result = await runRclone(args, { timeoutMs: config.transferTimeoutMs })
    if (result.timedOut) throw new Error(`rclone ${args[0]} timed out after ${config.transferTimeoutMs} ms`)
    if (result.exitCode !== 0) throw new Error(summarizeError(result))
    return { remote, path: pathValue }
  }

  /** Rename one entry within its current folder using `rclone moveto`. */
  async function renamePath(remoteValue, rawPath, newName) {
    const remote = await requireRemote(remoteValue)
    const pathValue = normalizePath(rawPath)
    if (pathValue === '') throw new Error('path is required')
    const segment = validSegment(newName)
    if (segment === '') throw new Error('invalid name')
    const slash = pathValue.lastIndexOf('/')
    const parent = slash < 0 ? '' : pathValue.slice(0, slash)
    const targetPath = joinRemotePath(parent, segment)
    if (targetPath === pathValue) return { remote, from: pathValue, to: targetPath, unchanged: true }
    const result = await runRclone([
      'moveto',
      specOf(remote, pathValue),
      specOf(remote, targetPath),
    ], { timeoutMs: config.transferTimeoutMs })
    if (result.timedOut) throw new Error(`rclone moveto timed out after ${config.transferTimeoutMs} ms`)
    if (result.exitCode !== 0) throw new Error(summarizeError(result))
    return { remote, from: pathValue, to: targetPath }
  }

  /**
   * Copy or move selected entries into a destination folder, preserving each
   * entry's basename. Directories use `copy` / `move` so the folder itself
   * lands beside other destination entries; files use `copyto` / `moveto`.
   */
  async function transferItems(payload) {
    const action = payload.action === 'move' ? 'move' : payload.action === 'copy' ? 'copy' : ''
    if (action === '') throw new Error('action must be copy or move')
    const srcRemote = await requireRemote(payload.srcRemote)
    const dstRemote = await requireRemote(payload.dstRemote)
    const dstPath = normalizePath(payload.dstPath)
    if (!Array.isArray(payload.items) || payload.items.length === 0) throw new Error('items are required')
    if (payload.items.length > 200) throw new Error('too many items')
    const results = []
    for (const item of payload.items) {
      const sourcePath = normalizePath(item?.path)
      const sourceName = sourcePath.split('/').filter(Boolean).pop() ?? ''
      if (sourcePath === '' || sourceName === '') {
        results.push({ path: sourcePath, name: sourceName, isDir: item?.isDir === true, ok: false, error: 'invalid source path' })
        continue
      }
      const targetPath = joinRemotePath(dstPath, sourceName)
      if (srcRemote === dstRemote && targetPath === sourcePath) {
        results.push({ path: sourcePath, name: sourceName, isDir: item?.isDir === true, ok: false, error: 'source and destination are the same' })
        continue
      }
      const isDir = item?.isDir === true
      const args = action === 'copy'
        ? (isDir
          ? ['copy', specOf(srcRemote, sourcePath), specOf(dstRemote, targetPath)]
          : ['copyto', specOf(srcRemote, sourcePath), specOf(dstRemote, targetPath)])
        : (isDir
          ? ['move', specOf(srcRemote, sourcePath), specOf(dstRemote, targetPath), '--delete-empty-src-dirs']
          : ['moveto', specOf(srcRemote, sourcePath), specOf(dstRemote, targetPath)])
      try {
        const result = await runRclone(args, { timeoutMs: config.transferTimeoutMs })
        if (result.timedOut) throw new Error(`rclone ${args[0]} timed out after ${config.transferTimeoutMs} ms`)
        if (result.exitCode !== 0) throw new Error(summarizeError(result))
        results.push({ path: sourcePath, name: sourceName, isDir, ok: true })
      } catch (error) {
        results.push({
          path: sourcePath,
          name: sourceName,
          isDir,
          ok: false,
          error: typeof error?.message === 'string' && error.message !== '' ? error.message : 'transfer failed',
        })
      }
    }
    return { action, results, failed: results.filter((entry) => !entry.ok).length }
  }

  // ── Remote configuration ──────────────────────────────────────────────────

  let providersCache = null

  /** Full provider metadata from `rclone config providers` (cached). */
  async function getProviders() {
    if (providersCache !== null) return providersCache
    const result = await runRclone(['config', 'providers'])
    if (result.timedOut) throw new Error(`rclone config providers timed out after ${config.timeoutMs} ms`)
    if (result.exitCode !== 0) throw new Error(summarizeError(result))
    let parsed
    try {
      parsed = JSON.parse(result.stdout === '' ? '[]' : result.stdout)
    } catch {
      throw new Error('rclone config providers returned invalid JSON')
    }
    providersCache = Array.isArray(parsed) ? parsed : []
    return providersCache
  }

  /** Raw config dump (contains secrets) and the config file path for the editor. */
  async function getConfigInfo() {
    let configFile = ''
    try {
      const fileResult = await runRclone(['config', 'file'])
      if (fileResult.exitCode === 0) {
        const lines = fileResult.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
        configFile = lines[lines.length - 1] ?? ''
      }
    } catch {
      configFile = ''
    }
    const dumpResult = await runRclone(['config', 'dump'])
    if (dumpResult.timedOut) throw new Error(`rclone config dump timed out after ${config.timeoutMs} ms`)
    if (dumpResult.exitCode !== 0) throw new Error(summarizeError(dumpResult))
    let dump = {}
    try {
      const parsed = JSON.parse(dumpResult.stdout === '' ? '{}' : dumpResult.stdout)
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) dump = parsed
    } catch {
      throw new Error('rclone config dump returned invalid JSON')
    }
    const remotes = []
    for (const [name, raw] of Object.entries(dump)) {
      if (raw === null || typeof raw !== 'object') continue
      const type = typeof raw.type === 'string' ? raw.type : ''
      if (type === '') continue
      const options = {}
      for (const [key, value] of Object.entries(raw)) {
        if (key === 'type') continue
        options[key] = optionText(value)
      }
      remotes.push({ name, type, options })
    }
    remotes.sort((left, right) => left.name.localeCompare(right.name))
    const providers = await getProviders().catch(() => [])
    let resolved = null
    try {
      resolved = await resolveExecutable()
    } catch {
      resolved = null
    }
    return {
      configFile,
      executable: resolved,
      dataDir: config.dataDir,
      remotes,
      providers: providers
        .filter((provider) => provider !== null && typeof provider === 'object' && typeof provider.Name === 'string')
        .map((provider) => ({
          name: provider.Name,
          description: typeof provider.Description === 'string' ? provider.Description : '',
        }))
        .sort((left, right) => left.name.localeCompare(right.name)),
    }
  }

  /** Non-advanced fields for one backend type, for the create/edit form. */
  async function getProviderSchema(typeValue) {
    const type = typeof typeValue === 'string' ? typeValue.trim() : ''
    if (type === '') throw new Error('type is required')
    const providers = await getProviders()
    const provider = providers.find((entry) => entry !== null && typeof entry === 'object' && entry.Name === type)
      ?? providers.find((entry) => entry !== null && typeof entry === 'object' && entry.Prefix === type)
    if (provider === undefined) throw new Error(`unknown backend type: ${type}`)
    const options = (Array.isArray(provider.Options) ? provider.Options : [])
      .filter((option) => option !== null && typeof option === 'object' && option.Advanced !== true)
      .map((option) => ({
        name: String(option.Name ?? ''),
        help: typeof option.Help === 'string' ? option.Help.slice(0, 500) : '',
        default: optionText(option.Default),
        required: option.Required === true,
        examples: Array.isArray(option.Examples)
          ? option.Examples.slice(0, 80).map((example) => ({
            value: String(example?.Value ?? ''),
            help: typeof example?.Help === 'string' ? example.Help.slice(0, 120) : '',
          }))
          : [],
      }))
      .filter((option) => option.name !== '')
    return {
      name: provider.Name,
      description: typeof provider.Description === 'string' ? provider.Description : '',
      options,
    }
  }

  /** Create or update one remote through `rclone config create/update`. */
  async function saveConfigRemote(payload) {
    const mode = payload.mode === 'create' ? 'create' : payload.mode === 'update' ? 'update' : ''
    if (mode === '') throw new Error('mode must be create or update')
    const name = typeof payload.name === 'string' ? payload.name.trim() : ''
    if (!validConfigRemoteName(name)) throw new Error('invalid remote name')
    const type = typeof payload.type === 'string' ? payload.type.trim() : ''
    if (mode === 'create' && !validConfigRemoteName(type)) throw new Error('invalid backend type')
    const rawOptions = payload.options !== null && typeof payload.options === 'object' && !Array.isArray(payload.options)
      ? payload.options
      : {}
    const pairs = []
    for (const [key, value] of Object.entries(rawOptions)) {
      if (typeof key !== 'string' || !/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(key) || key === 'type') {
        throw new Error(`invalid option name: ${key}`)
      }
      if (value === undefined || value === null) continue
      const text = String(value)
      if (mode === 'create' && text === '') continue
      pairs.push([key, text])
    }
    const dump = await runRclone(['config', 'dump'])
    if (dump.exitCode !== 0) throw new Error(summarizeError(dump))
    let existing = {}
    try {
      const parsed = JSON.parse(dump.stdout === '' ? '{}' : dump.stdout)
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) existing = parsed
    } catch {
      throw new Error('rclone config dump returned invalid JSON')
    }
    const exists = Object.prototype.hasOwnProperty.call(existing, name)
    if (mode === 'create' && exists) throw new Error(`remote already exists: ${name}`)
    if (mode === 'update' && !exists) throw new Error(`remote not found: ${name}`)
    if (mode === 'update' && pairs.length === 0) return { mode, name, options: {} }
    const args = mode === 'create'
      ? ['config', 'create', name, type, ...pairs.map(([key, value]) => `${key}=${value}`), '--non-interactive']
      : ['config', 'update', name, ...pairs.map(([key, value]) => `${key}=${value}`), '--non-interactive']
    const result = await runRclone(args, { timeoutMs: config.timeoutMs })
    if (result.timedOut) throw new Error(`rclone config ${mode} timed out after ${config.timeoutMs} ms`)
    if (result.exitCode !== 0) throw new Error(summarizeError(result))
    // An interactive OAuth-style question can come back as a JSON blob with exit 0.
    const trimmed = result.stdout.trim()
    if (trimmed.startsWith('{')) {
      try {
        const question = JSON.parse(trimmed)
        if (question !== null && typeof question === 'object' && typeof question.State === 'string' && question.State !== '') {
          throw new Error('this backend needs an interactive login; use `rclone config` in a terminal')
        }
      } catch (error) {
        if (error instanceof SyntaxError) {
          // Not JSON after all; treat as ordinary success output.
        } else {
          throw error
        }
      }
    }
    remotesCache = null
    return { mode, name, options: Object.fromEntries(pairs) }
  }

  /** Delete one remote through `rclone config delete`. */
  async function deleteConfigRemote(nameValue) {
    const name = typeof nameValue === 'string' ? nameValue.trim() : ''
    if (!validConfigRemoteName(name)) throw new Error('invalid remote name')
    const result = await runRclone(['config', 'delete', name])
    if (result.timedOut) throw new Error(`rclone config delete timed out after ${config.timeoutMs} ms`)
    if (result.exitCode !== 0) throw new Error(summarizeError(result))
    remotesCache = null
    return { name }
  }

  // ── Persisted UI state: favorites + last locations ────────────────────────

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
          state = normalizeState({})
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
      sidebar: current.sidebar === null ? null : { ...current.sidebar },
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

  /** Update the main-panel ('last') or sidebar ('sidebar') remembered location. */
  async function setLocation(key, value) {
    const current = await loadState()
    if (value === null) {
      current[key] = null
    } else {
      const location = normalizeLocation(value)
      if (location === null) throw new Error('remote is required')
      current[key] = location
    }
    await persistState()
    return current[key] === null ? null : { ...current[key] }
  }

  // ── Mounts ────────────────────────────────────────────────────────────────

  const mounts = new Map()
  let mountSeq = 0

  function publicMount(entry) {
    return {
      id: entry.id,
      remote: entry.remote,
      path: entry.path,
      mountPoint: entry.mountPoint,
      startedAt: entry.startedAt,
      readOnly: entry.readOnly,
    }
  }

  function listMounts() {
    return [...mounts.values()]
      .map(publicMount)
      .sort((left, right) => left.startedAt - right.startedAt)
  }

  async function resolveMountPoint(value) {
    if (typeof value !== 'string' || value.trim() === '') throw new Error('mountPoint is required')
    let text = value.trim()
    if (text === '~') text = os.homedir()
    else if (text.startsWith('~/')) text = path.join(os.homedir(), text.slice(2))
    if (!path.isAbsolute(text)) throw new Error('mountPoint must be an absolute path')
    return path.resolve(text)
  }

  /** Best-effort mountpoint cleanup after the mount process is terminated. */
  async function unmountPath(mountPoint) {
    if (process.platform === 'win32') return
    if (process.platform === 'darwin') {
      if (await runSystemCommand(['umount', mountPoint])) return
      await runSystemCommand(['diskutil', 'unmount', mountPoint])
      return
    }
    for (const command of ['fusermount3', 'fusermount']) {
      if (await runSystemCommand([command, '-u', mountPoint])) return
    }
    await runSystemCommand(['umount', mountPoint])
  }

  /** Start `rclone mount remote:path mountPoint`. Mounts live with the Host process. */
  async function startMount(payload) {
    const remote = await requireRemote(payload.remote)
    const pathValue = normalizePath(payload.path)
    const mountPoint = await resolveMountPoint(payload.mountPoint)
    const readOnly = payload.readOnly === true
    if (mounts.has(mountPoint)) throw new Error(`already mounted: ${mountPoint}`)
    let stats = null
    try {
      stats = await fsp.stat(mountPoint)
    } catch {
      stats = null
    }
    if (stats === null) {
      await fsp.mkdir(mountPoint, { recursive: true })
    } else {
      if (!stats.isDirectory()) throw new Error(`mount point is not a directory: ${mountPoint}`)
      const entries = await fsp.readdir(mountPoint)
      if (entries.length > 0) throw new Error(`mount point is not empty: ${mountPoint}`)
    }
    const args = [
      'mount',
      specOf(remote, pathValue),
      mountPoint,
      '--vfs-cache-mode',
      'writes',
    ]
    if (readOnly) args.push('--read-only')
    const handle = await spawnRclone(args, {
      graceMs: 5_000,
      stdoutMaxBytes: 64 * 1024,
      stderrMaxBytes: 256 * 1024,
    })
    // Catch immediate FUSE / option failures before claiming the mount is live.
    const early = await new Promise((resolve) => {
      let settled = false
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        resolve({ settled: false })
      }, MOUNT_STARTUP_MS)
      handle.done.then(
        (outcome) => {
          clearTimeout(timer)
          if (settled) return
          settled = true
          resolve({ settled: true, outcome })
        },
        (error) => {
          clearTimeout(timer)
          if (settled) return
          settled = true
          resolve({ settled: true, error })
        },
      )
    })
    if (early.settled) {
      const output = readOutput(handle)
      if (early.error !== undefined) {
        throw new Error(typeof early.error?.message === 'string' ? early.error.message : 'rclone mount failed')
      }
      const code = early.outcome?.exitCode ?? null
      try {
        handle.terminate()
      } catch {
        // Already gone.
      }
      if (code === 0) throw new Error('rclone mount exited immediately')
      throw new Error(summarizeError({ exitCode: code, ...output }))
    }
    const entry = {
      id: `mount-${++mountSeq}`,
      remote,
      path: pathValue,
      mountPoint,
      readOnly,
      startedAt: Date.now(),
      handle,
    }
    mounts.set(mountPoint, entry)
    handle.done.then(
      () => { if (mounts.get(mountPoint) === entry) mounts.delete(mountPoint) },
      () => { if (mounts.get(mountPoint) === entry) mounts.delete(mountPoint) },
    )
    return publicMount(entry)
  }

  /** Terminate one mount process and try to unmount its mountpoint. */
  async function stopMount(mountPointValue) {
    const text = typeof mountPointValue === 'string' ? mountPointValue.trim() : ''
    if (text === '') throw new Error('mountPoint is required')
    let entry = mounts.get(text)
    if (entry === undefined) {
      try {
        const resolved = await resolveMountPoint(text)
        entry = mounts.get(resolved)
      } catch {
        entry = undefined
      }
    }
    if (entry === undefined) throw new Error(`not mounted: ${text}`)
    // Ask FUSE to unmount first so rclone can flush its VFS cache and exit on
    // its own; terminate only if that did not settle the mount process.
    if (process.platform !== 'win32') {
      await unmountPath(entry.mountPoint)
      await Promise.race([
        entry.handle.waitForExit().catch(() => false),
        new Promise((resolve) => setTimeout(resolve, 3_000)),
      ])
    }
    try {
      entry.handle.terminate()
    } catch {
      // Already exited.
    }
    await Promise.race([
      entry.handle.waitForExit().catch(() => false),
      new Promise((resolve) => setTimeout(resolve, 5_000)),
    ])
    mounts.delete(entry.mountPoint)
    await unmountPath(entry.mountPoint)
    return { mountPoint: entry.mountPoint, id: entry.id }
  }

  ctx.effect(() => () => {
    const entries = [...mounts.values()]
    mounts.clear()
    return Promise.all(entries.map(async (entry) => {
      try {
        entry.handle.terminate()
      } catch {
        // Already exited.
      }
      try {
        await Promise.race([
          entry.handle.waitForExit().catch(() => false),
          new Promise((resolve) => setTimeout(resolve, 2_000)),
        ])
      } catch {
        // Best effort.
      }
      await unmountPath(entry.mountPoint)
    }))
  }, 'rclone: mounts')

  // ── HTTP routes ───────────────────────────────────────────────────────────

  function sendJson(res, status, body) {
    const text = JSON.stringify(body)
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    })
    res.end(text)
  }

  async function readJson(req) {
    const chunks = []
    let size = 0
    for await (const chunk of req) {
      size += chunk.length
      if (size > MAX_JSON_BODY) throw new Error('request body too large')
      chunks.push(chunk)
    }
    if (size === 0) return {}
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    return parsed !== null && typeof parsed === 'object' ? parsed : {}
  }

  /** Stream one upload body into `rclone rcat` (raw binary request body). */
  async function handleUpload(req, res, query) {
    const remote = await requireRemote(query.get('remote') ?? '')
    const folder = normalizePath(query.get('path') ?? '')
    const name = validSegment(query.get('name') ?? '')
    if (name === '') throw new Error('invalid file name')
    const target = joinRemotePath(folder, name)
    const handle = await spawnRclone(['rcat', specOf(remote, target)], {
      stdin: 'pipe',
      graceMs: 2_000,
      stdoutMaxBytes: 64 * 1024,
      stderrMaxBytes: 256 * 1024,
    })
    const stdin = handle.stdin
    if (stdin === undefined) throw new Error('rclone upload stdin is unavailable')
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      try {
        handle.terminate()
      } catch {
        // Best effort.
      }
    }, config.transferTimeoutMs)
    stdin.on('error', () => {})
    let aborted = false
    req.on('aborted', () => {
      aborted = true
      try {
        handle.terminate()
      } catch {
        // Best effort.
      }
    })
    req.on('error', () => {
      aborted = true
      try {
        handle.terminate()
      } catch {
        // Best effort.
      }
    })
    try {
      await new Promise((resolve) => {
        let settled = false
        const finish = () => {
          if (settled) return
          settled = true
          resolve()
        }
        handle.done.then(finish, finish)
        req.once('end', finish)
        req.once('error', finish)
        req.pipe(stdin)
      })
      const outcome = await handle.done
      const output = readOutput(handle)
      if (aborted) {
        throw new Error('upload aborted')
      }
      if (timedOut) throw new Error(`rclone rcat timed out after ${config.transferTimeoutMs} ms`)
      if (outcome.exitCode !== 0) throw new Error(summarizeError({ exitCode: outcome.exitCode, ...output }))
      sendJson(res, 200, { ok: true, remote, path: target, name })
    } finally {
      clearTimeout(timer)
    }
  }

  /** Stream one remote file to the browser as an attachment. */
  async function handleDownload(req, res, query) {
    const remote = await requireRemote(query.get('remote') ?? '')
    const pathValue = normalizePath(query.get('path') ?? '')
    if (pathValue === '') throw new Error('path is required')
    const name = pathValue.split('/').filter(Boolean).pop() ?? 'download'
    const handle = await spawnRclone(['cat', specOf(remote, pathValue)], {
      stdout: 'pipe',
      stderrMaxBytes: 128 * 1024,
      graceMs: 2_000,
    })
    const stream = handle.stdout
    if (stream === undefined) throw new Error('rclone download stdout is unavailable')
    stream.pause()
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      try {
        handle.terminate()
      } catch {
        // Best effort.
      }
    }, config.transferTimeoutMs)
    stream.on('error', () => {})
    let first
    try {
      first = await new Promise((resolve) => {
        let settled = false
        const finish = (value) => {
          if (settled) return
          settled = true
          clearTimeout(firstTimer)
          resolve(value)
        }
        const firstTimer = setTimeout(() => finish('timeout'), config.timeoutMs)
        stream.once('readable', () => finish('data'))
        stream.once('end', () => finish('end'))
        stream.once('error', () => finish('error'))
        handle.done.then(
          (outcome) => { if (outcome.exitCode !== null && outcome.exitCode !== 0) finish('exit') },
          () => finish('error'),
        )
      })
    } catch {
      clearTimeout(timer)
      throw new Error('download failed')
    }
    if (first === 'timeout') {
      clearTimeout(timer)
      try {
        handle.terminate()
      } catch {
        // Best effort.
      }
      throw new Error(`rclone cat timed out after ${config.timeoutMs} ms`)
    }
    if (first === 'error' || first === 'exit') {
      clearTimeout(timer)
      const outcome = await handle.done.catch(() => ({ exitCode: null }))
      const output = readOutput(handle)
      throw new Error(summarizeError({ exitCode: outcome?.exitCode ?? null, ...output }))
    }
    if (first === 'end') {
      const outcome = await handle.done.catch(() => ({ exitCode: null }))
      clearTimeout(timer)
      const output = readOutput(handle)
      if (timedOut) throw new Error(`rclone cat timed out after ${config.transferTimeoutMs} ms`)
      if (outcome?.exitCode !== 0) throw new Error(summarizeError({ exitCode: outcome?.exitCode ?? null, ...output }))
      res.writeHead(200, {
        'content-type': 'application/octet-stream',
        'content-disposition': contentDisposition(name),
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      })
      res.end()
      return
    }
    res.writeHead(200, {
      'content-type': 'application/octet-stream',
      'content-disposition': contentDisposition(name),
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    })
    stream.pipe(res)
    res.on('close', () => {
      clearTimeout(timer)
      if (!res.writableEnded) {
        try {
          handle.terminate()
        } catch {
          // Best effort.
        }
      }
    })
    handle.done
      .then(() => clearTimeout(timer), () => clearTimeout(timer))
  }

  async function handle(req, res) {
    const url = new URL(req.url ?? '/', 'http://dsh.invalid')
    const action = url.pathname.slice(ROUTE_PREFIX.length).replace(/^\/+/, '')
    const query = url.searchParams

    if (action === '' && req.method === 'GET') {
      sendJson(res, 200, {
        ok: true,
        plugin: 'dsh-rclone',
        routes: ['remotes', 'list', 'usage', 'ui-state', 'favorites', 'mkdir', 'delete', 'rename', 'transfer', 'upload', 'download', 'config', 'mounts'],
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
      const hasLast = Object.prototype.hasOwnProperty.call(body, 'last')
      const hasSidebar = Object.prototype.hasOwnProperty.call(body, 'sidebar')
      if (!hasLast && !hasSidebar) throw new Error('last or sidebar is required')
      let last
      let sidebar
      if (hasLast) last = await setLocation('last', body.last === null ? null : body.last)
      if (hasSidebar) sidebar = await setLocation('sidebar', body.sidebar === null ? null : body.sidebar)
      sendJson(res, 200, {
        ok: true,
        ...(last === undefined ? {} : { last }),
        ...(sidebar === undefined ? {} : { sidebar }),
        ...(await getUiState()),
      })
      return
    }

    if (action === 'favorites' && req.method === 'POST') {
      const body = await readJson(req)
      if (typeof body.favorite !== 'boolean') throw new Error('favorite must be a boolean')
      const result = await setFavorite(body.remote, body.path, body.favorite)
      sendJson(res, 200, { ok: true, ...result })
      return
    }

    if (action === 'mkdir' && req.method === 'POST') {
      const body = await readJson(req)
      const result = await makeFolder(body.remote, body.path)
      sendJson(res, 200, { ok: true, ...result })
      return
    }

    if (action === 'delete' && req.method === 'POST') {
      const body = await readJson(req)
      const result = await deletePath(body.remote, body.path, body.isDir === true)
      sendJson(res, 200, { ok: true, ...result })
      return
    }

    if (action === 'rename' && req.method === 'POST') {
      const body = await readJson(req)
      const result = await renamePath(body.remote, body.path, body.newName)
      sendJson(res, 200, { ok: true, ...result })
      return
    }

    if (action === 'transfer' && req.method === 'POST') {
      const body = await readJson(req)
      const result = await transferItems(body)
      sendJson(res, 200, { ok: true, ...result })
      return
    }

    if (action === 'upload' && req.method === 'POST') {
      await handleUpload(req, res, query)
      return
    }

    if (action === 'download' && req.method === 'GET') {
      await handleDownload(req, res, query)
      return
    }

    if (action === 'config' && req.method === 'GET') {
      sendJson(res, 200, { ok: true, ...(await getConfigInfo()) })
      return
    }

    if (action === 'config/provider' && req.method === 'GET') {
      sendJson(res, 200, { ok: true, ...(await getProviderSchema(query.get('type') ?? '')) })
      return
    }

    if (action === 'config/save' && req.method === 'POST') {
      const body = await readJson(req)
      const result = await saveConfigRemote(body)
      sendJson(res, 200, { ok: true, ...result })
      return
    }

    if (action === 'config/delete' && req.method === 'POST') {
      const body = await readJson(req)
      const result = await deleteConfigRemote(body.name)
      sendJson(res, 200, { ok: true, ...result })
      return
    }

    if (action === 'mounts' && req.method === 'GET') {
      sendJson(res, 200, { ok: true, mounts: listMounts() })
      return
    }

    if (action === 'mounts' && req.method === 'POST') {
      const body = await readJson(req)
      const mount = await startMount(body)
      sendJson(res, 200, { ok: true, mount, mounts: listMounts() })
      return
    }

    if (action === 'mounts/remove' && req.method === 'POST') {
      const body = await readJson(req)
      const result = await stopMount(body.mountPoint)
      sendJson(res, 200, { ok: true, ...result, mounts: listMounts() })
      return
    }

    sendJson(res, 404, { ok: false, error: 'not found' })
  }

  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path: ROUTE_PREFIX,
    // Route admission (login + Host/Origin checks) is owned by the current
    // WebServer route policy (auth defaults to required); do not repeat the
    // removed legacy Connection.requestRejection check here.
    handler: (req, res) => {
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

    scoped.tools.register({
      name: 'rclone_mkdir',
      description: 'Create a folder on an rclone remote. `path` is relative to the remote root.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          remote: { type: 'string', description: 'Remote name.' },
          path: { type: 'string', description: 'Folder path relative to the remote root.' },
        },
        required: ['remote', 'path'],
      },
      output: { schema: { type: 'object', additionalProperties: true }, render: textRender },
      async execute(args) {
        return makeFolder(String(args.remote ?? ''), String(args.path ?? ''))
      },
      presentCall: (args) => ({ card: 'generic', title: 'rclone_mkdir', rawInput: args }),
    })

    scoped.tools.register({
      name: 'rclone_delete',
      description: 'Delete one file or one folder tree on an rclone remote. This is irreversible. A non-empty folder path with isDir=true deletes all contents below it.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          remote: { type: 'string', description: 'Remote name.' },
          path: { type: 'string', description: 'File or folder path relative to the remote root.' },
          isDir: { type: 'boolean', description: 'True to purge a folder tree; false or omitted deletes a single file.' },
        },
        required: ['remote', 'path'],
      },
      output: { schema: { type: 'object', additionalProperties: true }, render: textRender },
      async execute(args) {
        return deletePath(String(args.remote ?? ''), String(args.path ?? ''), args.isDir === true)
      },
      presentCall: (args) => ({ card: 'generic', title: 'rclone_delete', rawInput: args }),
    })

    scoped.tools.register({
      name: 'rclone_rename',
      description: 'Rename one file or folder within its current parent folder on an rclone remote. `path` is the old relative path, `newName` is only the new basename.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          remote: { type: 'string', description: 'Remote name.' },
          path: { type: 'string', description: 'Current file or folder path relative to the remote root.' },
          newName: { type: 'string', description: 'New basename inside the same parent folder (no slash).' },
        },
        required: ['remote', 'path', 'newName'],
      },
      output: { schema: { type: 'object', additionalProperties: true }, render: textRender },
      async execute(args) {
        return renamePath(String(args.remote ?? ''), String(args.path ?? ''), String(args.newName ?? ''))
      },
      presentCall: (args) => ({ card: 'generic', title: 'rclone_rename', rawInput: args }),
    })

    scoped.tools.register({
      name: 'rclone_transfer',
      description: 'Copy or move items on rclone remotes into a destination folder. Each item keeps its basename inside the destination folder. `items` is a list of { path, isDir } where path is relative to the source remote root.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          action: { type: 'string', enum: ['copy', 'move'], description: 'copy keeps the source; move deletes it after a successful transfer.' },
          srcRemote: { type: 'string', description: 'Source remote name.' },
          items: {
            type: 'array',
            description: 'Items to transfer.',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                path: { type: 'string', description: 'Path relative to srcRemote root.' },
                isDir: { type: 'boolean', description: 'Whether the item is a folder.' },
              },
              required: ['path', 'isDir'],
            },
          },
          dstRemote: { type: 'string', description: 'Destination remote name.' },
          dstPath: { type: 'string', description: 'Destination folder relative to dstRemote root; use "" for the root.' },
        },
        required: ['action', 'srcRemote', 'items', 'dstRemote'],
      },
      output: { schema: { type: 'object', additionalProperties: true }, render: textRender },
      async execute(args) {
        return transferItems({
          action: args.action,
          srcRemote: args.srcRemote,
          items: args.items,
          dstRemote: args.dstRemote,
          dstPath: args.dstPath ?? '',
        })
      },
      presentCall: (args) => ({ card: 'generic', title: 'rclone_transfer', rawInput: args }),
    })

    scoped.tools.register({
      name: 'rclone_mounts',
      description: 'List the rclone mounts started by this DSH Host process, with their remote, path, local mount point, start time and read-only flag.',
      parameters: { type: 'object', additionalProperties: false, properties: {} },
      output: { schema: { type: 'object', additionalProperties: true }, render: textRender },
      async execute() {
        return { mounts: listMounts() }
      },
      presentCall: (args) => ({ card: 'generic', title: 'rclone_mounts', rawInput: args }),
    })

    scoped.tools.register({
      name: 'rclone_mount',
      description: 'Mount an rclone remote folder at a local directory. The directory must be empty or absent (it is created). The mount runs in the DSH Host process with `--vfs-cache-mode writes` and disappears when the Host restarts.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          remote: { type: 'string', description: 'Remote name.' },
          path: { type: 'string', description: 'Folder path relative to the remote root; omit or use "" for the root.' },
          mountPoint: { type: 'string', description: 'Absolute local directory where the remote is mounted; ~ is expanded.' },
          readOnly: { type: 'boolean', description: 'Mount read-only when true.' },
        },
        required: ['remote', 'mountPoint'],
      },
      output: { schema: { type: 'object', additionalProperties: true }, render: textRender },
      async execute(args) {
        const mount = await startMount({
          remote: args.remote,
          path: args.path ?? '',
          mountPoint: args.mountPoint,
          readOnly: args.readOnly === true,
        })
        return { mount, mounts: listMounts() }
      },
      presentCall: (args) => ({ card: 'generic', title: 'rclone_mount', rawInput: args }),
    })

    scoped.tools.register({
      name: 'rclone_unmount',
      description: 'Unmount one rclone mount started by this DSH Host process.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          mountPoint: { type: 'string', description: 'Local mount point of the mount to stop.' },
        },
        required: ['mountPoint'],
      },
      output: { schema: { type: 'object', additionalProperties: true }, render: textRender },
      async execute(args) {
        const result = await stopMount(String(args.mountPoint ?? ''))
        return { ...result, mounts: listMounts() }
      },
      presentCall: (args) => ({ card: 'generic', title: 'rclone_unmount', rawInput: args }),
    })
  }, 'rclone: agent tools')

  // OSS account usage: the sidebar footer card and the OSS usage settings
  // section were originally a separate plugin (@dyapple/dsh-oss-usage); they
  // live here now and share this row's config (`ossEndpoint` / `ossRefreshMs`
  // / `ossTimeoutMs`) while keeping their own routes and slots.
  applyOssUsage(ctx, rawConfig)
}
