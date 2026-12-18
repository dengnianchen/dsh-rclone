/**
 * dsh-oss-usage — Host half.
 *
 * Reads one configurable aggregation endpoint that reports every OSS account
 * (the SDOC mirrors and the xsky query API are wrapped by the same service),
 * and republishes the normalized snapshot on a same-origin JSON route the
 * sidebar card and the Settings page read. The endpoints send no CORS headers,
 * so the fetch must happen here rather than in the browser.
 *
 *   GET  /dsh-rclone/oss-usage/quota      → { ok, endpoint, accounts: [...], totals }
 *   GET  /dsh-rclone/oss-usage/settings   → { ok, endpoint, refreshMs, timeoutMs, writable, defaultEndpoint }
 *   POST /dsh-rclone/oss-usage/settings   → persist { endpoint, refreshMs } through the profile config editor
 *
 * Accepted payload shapes, so a different mirror or a single-account URL still
 * works when the endpoint is changed in Settings:
 *   aggregate   { accounts: { name: { total_gb, used_gb, available_gb, used_percent, ok, raw } } }
 *               { accounts: [ { account, total_gb, used_gb, ... } ] }
 *   legacy      { success, account_name, hard_quota: "51200.00 GB", used: "46250.65 GB" }
 *               "账户id: datafrontier 总可用: 102400.00 GB, 已使用配额: 91842.86 GB"
 */

/** Default aggregation endpoint, editable in Settings → OSS usage. */
export const DEFAULT_ENDPOINT = 'http://s-20261029134631-tghmw.ailab-integrate.pjh-service.org.cn/oss-usage'

const QUOTA_PATH = '/dsh-rclone/oss-usage/quota'
const SETTINGS_PATH = '/dsh-rclone/oss-usage/settings'

const DEFAULT_REFRESH_MS = 30_000
const MIN_REFRESH_MS = 5_000
const MAX_REFRESH_MS = 3_600_000
const DEFAULT_TIMEOUT_MS = 20_000
const MIN_TIMEOUT_MS = 2_000
const MAX_TIMEOUT_MS = 120_000
/** Upstream cache floor: concurrent cards and manual refreshes share one fetch burst. */
const MIN_FETCH_INTERVAL_MS = 3_000
const MAX_CONFIG_BODY_BYTES = 8_192

const TOTAL_KEYS = [
  'total_gb', 'totalGB', 'total', 'hard_quota', 'hardQuota', 'quota', 'capacity', 'limit',
  '总可用', '总配额', '总容量', '总空间', '硬配额',
]
const USED_KEYS = [
  'used_gb', 'usedGB', 'used', 'usage_gb', 'usageGB', 'usage', 'used_quota',
  '已使用配额', '已使用容量', '已使用', '已用配额', '已用',
]
const FREE_KEYS = [
  'available_gb', 'availableGB', 'available', 'free_gb', 'freeGB', 'free', 'remaining_gb', 'remaining',
  '剩余', '可用',
]
const PERCENT_KEYS = ['used_percent', 'usedPercent', 'usage_percent', 'usagePercent', 'percent', '占比']
const LABEL_KEYS = ['account', 'account_name', 'accountName', 'username', 'name', 'id']

const TOTAL_LABELS = [
  '总可用', '总配额', '总容量', '总空间', '硬配额',
  'hard_quota', 'hard quota', 'hardquota', 'total_quota', 'total quota',
  'total_space', 'capacity', 'quota', 'total',
]
const USED_LABELS = [
  '已使用配额', '已使用容量', '已使用', '已用配额', '已用',
  'used_quota', 'used quota', 'used_space', 'usedquota', 'used', 'usage',
]
const UNIT_GB = { B: 1 / 1024 ** 3, KB: 1 / 1024 ** 2, MB: 1 / 1024, GB: 1, TB: 1024, PB: 1024 ** 2 }

/** @param {unknown} value - candidate numeric or textual size. @returns {number | undefined} size in GB. */
export function toGB(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  if (typeof value !== 'string') return undefined
  const match = /(-?\d[\d,]*(?:\.\d+)?)\s*(PB|TB|GB|MB|KB|B|bytes?)?/i.exec(value)
  if (match === null) return undefined
  const amount = Number(match[1].replace(/,/g, ''))
  if (!Number.isFinite(amount)) return undefined
  const unit = (match[2] ?? 'GB').toUpperCase()
  return amount * (UNIT_GB[unit === 'BYTE' || unit === 'BYTES' ? 'B' : unit] ?? 1)
}

/** @param {number} value - arbitrary number. @returns {number} two-decimal rounding. */
function round2(value) {
  return Math.round(value * 100) / 100
}

/** @param {unknown} value - any value. @returns {number | undefined} finite number. */
function numberOf(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value.replace(/,/g, ''))
    return Number.isFinite(parsed) ? parsed : undefined
  }
  return undefined
}

/** @param {string} text - literal label. @returns {string} a regex-safe literal. */
function escapeRe(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Read the first "<label> … <number><unit>" pair for any of the labels.
 * @param {string} text - upstream body or flattened object text.
 * @param {readonly string[]} labels - longest-first label candidates.
 * @returns {number | undefined} size in GB.
 */
function matchLabel(text, labels) {
  for (const label of labels) {
    const pattern = new RegExp(`${escapeRe(label)}[^0-9\\-]{0,24}?(-?\\d[\\d,]*(?:\\.\\d+)?)\\s*(PB|TB|GB|MB|KB|bytes?|B)?`, 'i')
    const match = pattern.exec(text)
    if (match === null) continue
    const gb = toGB(`${match[1]} ${match[2] ?? 'GB'}`)
    if (gb !== undefined) return gb
  }
  return undefined
}

/**
 * First exact or case-insensitive key hit converted to GB.
 * @param {Record<string, unknown>} value - decoded object. @param {readonly string[]} keys - key candidates. @returns {number | undefined} size in GB.
 */
function pickSize(value, keys) {
  const lowered = new Map(Object.keys(value).map(key => [key.toLowerCase(), key]))
  for (const key of keys) {
    const actual = Object.hasOwn(value, key) ? key : lowered.get(key.toLowerCase())
    if (actual === undefined) continue
    const size = toGB(value[actual])
    if (size !== undefined) return size
  }
  return undefined
}

/**
 * First exact or case-insensitive key hit converted to a plain number.
 * @param {Record<string, unknown>} value - decoded object. @param {readonly string[]} keys - key candidates. @returns {number | undefined} number.
 */
function pickNumber(value, keys) {
  const lowered = new Map(Object.keys(value).map(key => [key.toLowerCase(), key]))
  for (const key of keys) {
    const actual = Object.hasOwn(value, key) ? key : lowered.get(key.toLowerCase())
    if (actual === undefined) continue
    const parsed = numberOf(value[actual])
    if (parsed !== undefined) return parsed
  }
  return undefined
}

/**
 * First exact or case-insensitive key hit converted to text.
 * @param {Record<string, unknown>} value - decoded object. @param {readonly string[]} keys - key candidates. @returns {string | undefined} first non-empty string.
 */
function pickText(value, keys) {
  const lowered = new Map(Object.keys(value).map(key => [key.toLowerCase(), key]))
  for (const key of keys) {
    const actual = Object.hasOwn(value, key) ? key : lowered.get(key.toLowerCase())
    if (actual === undefined) continue
    const entry = value[actual]
    if (typeof entry === 'string' && entry.trim() !== '') return entry.trim()
    if (typeof entry === 'number') return String(entry)
  }
  return undefined
}

/**
 * Normalize one decoded object with a total/quota and a used field.
 * @param {Record<string, unknown>} value - decoded body object.
 * @returns {{ totalGB: number, usedGB: number, account?: string } | undefined} normalized sizes.
 */
function fromObject(value) {
  const totalGB = pickSize(value, TOTAL_KEYS)
  const usedGB = pickSize(value, USED_KEYS)
  if (totalGB === undefined || usedGB === undefined) return undefined
  const account = pickText(value, LABEL_KEYS)
  return account === undefined ? { totalGB, usedGB } : { totalGB, usedGB, account }
}

/**
 * Text-shaped bodies: labeled prose, or two bare sizes in visual order.
 * @param {string} text - plain text (or a JSON string that held text).
 * @returns {{ ok: true, shape: string, value: { totalGB: number, usedGB: number, account?: string } } | { ok: false, error: string }} parse result.
 */
function parseText(text) {
  const body = text.trim()
  if (body === '') return { ok: false, error: 'empty body' }
  const totalGB = matchLabel(body, TOTAL_LABELS)
  const usedGB = matchLabel(body, USED_LABELS)
  if (totalGB !== undefined && usedGB !== undefined) {
    const account = /账户(?:id|名)?\s*[:：]\s*([^\s,，;；]+)/i.exec(body)?.[1]
    return { ok: true, shape: 'text', value: account === undefined ? { totalGB, usedGB } : { totalGB, usedGB, account } }
  }
  // Last resort: unlabeled bodies that carry two sizes ("102400.00 GB 91842.86 GB").
  // The larger value is the quota; every SDOC mirror reports used <= quota.
  const sizes = [...body.matchAll(/(-?\d[\d,]*(?:\.\d+)?)\s*(PB|TB|GB|MB|KB|bytes?|B)\b/gi)]
    .map(match => toGB(`${match[1]} ${match[2]}`))
    .filter(size => size !== undefined)
  if (sizes.length >= 2) {
    const ordered = [...sizes].sort((a, b) => b - a)
    return { ok: true, shape: 'text-unlabeled', value: { totalGB: ordered[0], usedGB: ordered[1] } }
  }
  return { ok: false, error: `could not find quota and usage in ${JSON.stringify(body.slice(0, 120))}` }
}

/**
 * Parse one single-account body (either SDOC mirror shape or plain text).
 * @param {string} raw - response text.
 * @returns {{ ok: true, shape: string, value: { totalGB: number, usedGB: number, account?: string } } | { ok: false, error: string }} parse result.
 */
export function parseQuota(raw) {
  const body = String(raw ?? '').trim()
  if (body === '') return { ok: false, error: 'empty body' }
  if (body[0] === '{' || body[0] === '[' || body[0] === '"') {
    let value
    try {
      value = JSON.parse(body)
    } catch {
      return parseText(body)
    }
    if (typeof value === 'string') return { ...parseText(value), shape: 'json-string' }
    if (Array.isArray(value)) {
      const first = value.find(entry => entry !== null && typeof entry === 'object')
      const parsed = first === undefined ? undefined : fromObject(first)
      return parsed === undefined
        ? parseText(value.filter(entry => typeof entry === 'string' || typeof entry === 'number').join(' '))
        : { ok: true, shape: 'json-array', value: parsed }
    }
    if (value !== null && typeof value === 'object') {
      const parsed = fromObject(value)
      if (parsed !== undefined) return { ok: true, shape: 'json-object', value: parsed }
      const flattened = Object.values(value)
        .filter(entry => typeof entry === 'string' || typeof entry === 'number')
        .join(' ')
      if (flattened.trim() !== '') return parseText(flattened)
    }
  }
  return parseText(body)
}

/**
 * Build one normalized account row.
 * @param {string} key - container key (account name when the entry omits one).
 * @param {Record<string, unknown>} entry - one account object from the payload.
 * @returns {object} account row for the Client.
 */
function normalizeAccount(key, entry) {
  const source = entry !== null && typeof entry === 'object' ? entry : {}
  const label = String(pickText(source, LABEL_KEYS) ?? key)
  const url = typeof source.url === 'string' && source.url !== '' ? source.url : undefined
  let totalGB = pickSize(source, TOTAL_KEYS)
  let usedGB = pickSize(source, USED_KEYS)
  let availableGB = pickSize(source, FREE_KEYS)
  let percent = pickNumber(source, PERCENT_KEYS)
  // The aggregator reports a failed sub-endpoint with its raw body; recover the
  // sizes from that body when its own numeric fields are missing.
  if ((totalGB === undefined || usedGB === undefined) && typeof source.raw === 'string') {
    const recovered = parseQuota(source.raw)
    if (recovered.ok) {
      totalGB = totalGB ?? recovered.value.totalGB
      usedGB = usedGB ?? recovered.value.usedGB
    }
  }
  if (availableGB === undefined && totalGB !== undefined && usedGB !== undefined) availableGB = Math.max(totalGB - usedGB, 0)
  if (usedGB === undefined && totalGB !== undefined && availableGB !== undefined) usedGB = Math.max(totalGB - availableGB, 0)
  if (percent === undefined && totalGB !== undefined && usedGB !== undefined && totalGB > 0) {
    percent = round2((usedGB / totalGB) * 100)
  }
  const account = { id: key, label, url }
  if (totalGB !== undefined) account.totalGB = round2(totalGB)
  if (usedGB !== undefined) account.usedGB = round2(usedGB)
  if (availableGB !== undefined) account.availableGB = round2(availableGB)
  if (percent !== undefined) account.percent = Math.round(percent * 10) / 10
  const failed = source.ok === false
  const message = pickText(source, ['error', 'message', 'detail'])
  if (failed || (totalGB === undefined && usedGB === undefined)) {
    account.error = message ?? (failed ? 'endpoint reported failure' : 'no usage fields in this account')
  }
  return account
}

/**
 * Sum the accounts for the payload footer.
 * @param {object[]} accounts - normalized rows. @returns {{ totalGB: number, usedGB: number, availableGB: number, percent: number | undefined }} totals.
 */
function sumAccounts(accounts) {
  let totalGB = 0
  let usedGB = 0
  let availableGB = 0
  for (const account of accounts) {
    if (typeof account.totalGB !== 'number' || typeof account.usedGB !== 'number') continue
    totalGB += account.totalGB
    usedGB += account.usedGB
    availableGB += typeof account.availableGB === 'number' ? account.availableGB : Math.max(account.totalGB - account.usedGB, 0)
  }
  const percent = totalGB > 0 ? Math.round((usedGB / totalGB) * 1000) / 10 : undefined
  return {
    totalGB: round2(totalGB),
    usedGB: round2(usedGB),
    availableGB: round2(availableGB),
    ...(percent === undefined ? {} : { percent }),
  }
}

/**
 * Parse an aggregation (or single-account) body into normalized rows.
 * @param {string} raw - response text.
 * @returns {{ ok: true, accounts: object[], totals: object, updatedAt?: string } | { ok: false, error: string, detail?: string }} snapshot.
 */
export function parseSnapshot(raw) {
  const body = String(raw ?? '').trim()
  if (body === '') return { ok: false, error: 'empty body' }
  let value
  try {
    value = JSON.parse(body)
  } catch {
    value = undefined
  }
  if (value !== null && typeof value === 'object') {
    const container = Array.isArray(value) ? value : value.accounts
    if (container !== undefined && container !== null && typeof container === 'object') {
      const entries = Array.isArray(container)
        ? container.map((entry, index) => [String((entry && (entry.account ?? entry.name ?? entry.id)) ?? `account-${index + 1}`), entry])
        : Object.entries(container)
      const accounts = entries
        .filter(([, entry]) => entry !== null && typeof entry === 'object')
        .map(([key, entry]) => normalizeAccount(key, entry))
      if (accounts.length > 0) {
        const updatedAt = typeof value.updated_at === 'string' ? value.updated_at
          : typeof value.updatedAt === 'string' ? value.updatedAt : undefined
        return {
          ok: true,
          accounts,
          totals: sumAccounts(accounts),
          ...(updatedAt === undefined ? {} : { updatedAt }),
        }
      }
    }
    const single = fromObject(value)
    if (single !== undefined) {
      const account = normalizeAccount(single.account ?? 'account', { ...value, total_gb: single.totalGB, used_gb: single.usedGB })
      return { ok: true, accounts: [account], totals: sumAccounts([account]) }
    }
  }
  const legacy = parseQuota(body)
  if (!legacy.ok) {
    return { ok: false, error: legacy.error, detail: body.slice(0, 200) }
  }
  const account = normalizeAccount(legacy.value.account ?? 'account', {
    total_gb: legacy.value.totalGB,
    used_gb: legacy.value.usedGB,
    ...(legacy.value.account === undefined ? {} : { account: legacy.value.account }),
  })
  return { ok: true, accounts: [account], totals: sumAccounts([account]) }
}

/** @param {unknown} value - candidate number. @param {number} fallback - default. @param {number} min - lower bound. @param {number} max - upper bound. @returns {number} clamped integer. */
export function clampNumber(value, fallback, min, max) {
  const amount = Number(value)
  if (!Number.isFinite(amount)) return fallback
  return Math.min(Math.max(Math.trunc(amount), min), max)
}

/**
 * Resolve the row config into usable settings.
 * @param {unknown} config - the patch row's config.
 * @returns {{ endpoint: string, refreshMs: number, timeoutMs: number }} resolved settings.
 */
export function normalizeConfig(config) {
  const source = config !== null && typeof config === 'object' ? config : {}
  const endpoint = typeof source.ossEndpoint === 'string' && /^https?:\/\/\S+$/i.test(source.ossEndpoint.trim())
    ? source.ossEndpoint.trim()
    : DEFAULT_ENDPOINT
  return {
    endpoint,
    refreshMs: clampNumber(source.ossRefreshMs, DEFAULT_REFRESH_MS, MIN_REFRESH_MS, MAX_REFRESH_MS),
    timeoutMs: clampNumber(source.ossTimeoutMs, DEFAULT_TIMEOUT_MS, MIN_TIMEOUT_MS, MAX_TIMEOUT_MS),
  }
}

/** @param {number} status - HTTP status. @param {unknown} body - JSON payload. @returns {Response} no-store JSON response. */
function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' },
  })
}

/**
 * Read one request header from either a Fetch `Request` or an `IncomingMessage`.
 * @param {object} request - Fetch request or Node request. @param {string} name - lowercase header name. @returns {string | undefined} value.
 */
function headerOf(request, name) {
  if (request.headers !== undefined && typeof request.headers.get === 'function') {
    const value = request.headers.get(name)
    return value === null ? undefined : value
  }
  const raw = request.headers?.[name]
  if (Array.isArray(raw)) return raw[0]
  return typeof raw === 'string' ? raw : undefined
}

/**
 * Same-origin fence: the page reads and writes these routes, so a matching Host
 * header and a non-cross-site request is the expected shape.
 * @param {object} request - Fetch request or Node request. @param {readonly string[]} methods - allowed methods. @returns {{ status: number, error: string } | undefined} rejection.
 */
function rejectRequest(request, methods) {
  if (!methods.includes(request.method)) return { status: 405, error: `method not allowed: use ${methods.join(' or ')}` }
  const site = headerOf(request, 'sec-fetch-site')
  if (site === 'cross-site' || site === 'same-site') return { status: 403, error: 'cross-site requests are not allowed' }
  const origin = headerOf(request, 'origin')
  if (origin !== undefined) {
    const host = headerOf(request, 'host')
    try {
      if (host === undefined || new URL(origin).host !== host) return { status: 403, error: 'origin does not match host' }
    } catch {
      return { status: 403, error: 'malformed origin' }
    }
  }
  return undefined
}

/**
 * Read a small JSON body from a Node request stream.
 * @param {object} request - `IncomingMessage`-shaped request. @returns {Promise<Record<string, unknown> | undefined>} body, or undefined when unusable.
 */
async function readJsonBody(request) {
  const chunks = []
  let size = 0
  for await (const chunk of request) {
    size += chunk.length
    if (size > MAX_CONFIG_BODY_BYTES) return undefined
    chunks.push(chunk)
  }
  const text = Buffer.concat(chunks).toString('utf8')
  if (text.trim() === '') return {}
  try {
    const parsed = JSON.parse(text)
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

/**
 * Answer a Node request with JSON.
 * @param {import('node:http').ServerResponse} response - the response to own. @param {number} status - HTTP status. @param {unknown} body - JSON payload.
 */
function sendJson(response, status, body) {
  const payload = JSON.stringify(body)
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
    'content-length': Buffer.byteLength(payload),
  })
  response.end(payload)
}

/** @param {unknown} error - thrown value. @returns {string} readable message. */
function errorText(error) {
  if (error instanceof Error) {
    const cause = error.cause instanceof Error ? `: ${error.cause.message}` : ''
    return `${error.message}${cause}`
  }
  return String(error)
}

/**
 * Keep the last good numbers per account so one slow or failing sub-endpoint
 * does not blank its row: a row that came back without numbers is refilled from
 * memory and flagged stale.
 * @param {object[]} accounts - freshly parsed rows. @param {Map<string, object>} memory - last good rows by id.
 * @returns {{ rows: object[], memory: Map<string, object> }} rows to publish and the updated memory.
 */
function rememberAccounts(accounts, memory) {
  const next = new Map(memory)
  const rows = accounts.map((account) => {
    const hasNumbers = typeof account.totalGB === 'number' || typeof account.usedGB === 'number'
    if (hasNumbers) {
      if (account.error === undefined || account.error === null) next.set(account.id, account)
      return account
    }
    const known = next.get(account.id)
    if (known === undefined) return account
    return {
      ...known,
      id: account.id,
      label: account.label ?? known.label,
      url: account.url ?? known.url,
      stale: true,
      error: account.error ?? 'latest read failed',
    }
  })
  return { rows, memory: next }
}

/**
 * Answer a failed read with the last good snapshot, marked stale, so the card
 * keeps its numbers and only shows a warning instead of an error screen.
 * @param {object} base - endpoint, fetch time and refresh interval.
 * @param {{ error: string, detail?: string }} failure - why the read failed.
 * @param {object | undefined} lastGood - the last successful payload, if any.
 * @returns {object} payload the client can still render.
 */
function withLastGood(base, failure, lastGood) {
  const accounts = Array.isArray(lastGood?.accounts) ? lastGood.accounts.map(row => ({ ...row, stale: true })) : []
  return {
    ...base,
    ...failure,
    ok: false,
    stale: true,
    accounts,
    ...(lastGood?.totals === undefined ? {} : { totals: lastGood.totals }),
    ...(lastGood?.updatedAt === undefined ? {} : { updatedAt: lastGood.updatedAt }),
  }
}

/**
 * Activate the Host half: fetch the aggregation endpoint and serve the routes.
 * @param {import('@deepseek-ai/cordis').Context} ctx - Host plugin context.
 * @param {unknown} config - the patch row's config (`endpoint`, `refreshMs`, `timeoutMs`).
 */
export function applyOssUsage(ctx, config) {
  const settings = normalizeConfig(config)
  const cache = { at: 0, payload: undefined, inflight: undefined, accounts: new Map() }

  /** @param {boolean} force - bypass the short cache (manual refresh). @returns {Promise<object>} snapshot. */
  const snapshot = async (force) => {
    const at = Date.now()
    if (!force && cache.payload !== undefined && at - cache.at < MIN_FETCH_INTERVAL_MS) return cache.payload
    if (cache.inflight !== undefined) return cache.inflight
    const task = (async () => {
      const base = { endpoint: settings.endpoint, fetchedAt: new Date().toISOString(), refreshMs: settings.refreshMs }
      /** A failed read still answers with the last good numbers, flagged stale. */
      const fallback = (error, detail) => withLastGood(base, detail === undefined ? { error } : { error, detail }, cache.payload)
      try {
        const response = await fetch(settings.endpoint, {
          signal: AbortSignal.timeout(settings.timeoutMs),
          headers: { accept: 'application/json, text/plain, */*', 'cache-control': 'no-cache' },
        })
        const text = await response.text()
        if (!response.ok) return fallback(`HTTP ${response.status}`, text.trim().slice(0, 200))
        const parsed = parseSnapshot(text)
        if (!parsed.ok) return fallback(parsed.error, parsed.detail ?? text.trim().slice(0, 200))
        const remembered = rememberAccounts(parsed.accounts, cache.accounts)
        const accounts = remembered.rows
        const payload = { ok: true, ...base, accounts, totals: sumAccounts(accounts), updatedAt: parsed.updatedAt }
        cache.accounts = remembered.memory
        return payload
      } catch (error) {
        // An aborted request is the common case here: upstream quotas are slow and
        // time out. Keep the numbers on screen and let the caller show a warning.
        return fallback(errorText(error))
      }
    })()
    cache.inflight = task
    try {
      const payload = await task
      if (payload.ok) {
        cache.payload = payload
        cache.at = Date.now()
      }
      return payload
    } finally {
      cache.inflight = undefined
    }
  }

  /** @returns {{ writable: boolean, reason?: string }} whether this run can persist the endpoint. */
  const writability = () => {
    const editor = ctx.get('configEditor')
    const entry = ctx.fiber?.entry
    if (editor === undefined) return { writable: false, reason: 'this build has no configuration editor' }
    if (entry === undefined) return { writable: false, reason: 'this plugin runs outside a profile entry' }
    return { writable: true }
  }

  /**
   * Persist endpoint and refresh interval through the profile config editor.
   * @param {{ endpoint: string, refreshMs: number }} next - validated values.
   * @returns {Promise<void>} fulfillment after the write and reload settle.
   */
  const persist = async (next) => {
    const editor = ctx.get('configEditor')
    const entry = ctx.fiber?.entry
    if (editor === undefined || entry === undefined) throw new Error(writability().reason ?? 'configuration cannot be saved')
    await editor.edit(entry, current => ({
      ...current,
      ossEndpoint: next.endpoint,
      ossRefreshMs: next.refreshMs,
    }))
  }

  const quotaResource = async (request) => {
    const rejection = rejectRequest(request, ['GET', 'HEAD'])
    if (rejection !== undefined) return jsonResponse(rejection.status, { ok: false, error: rejection.error })
    const url = new URL(request.url, 'http://localhost')
    const payload = await snapshot(url.searchParams.get('force') === '1')
    return jsonResponse(200, payload)
  }

  // A resource route only answers GET/HEAD (the carrier refuses every other
  // method before the handler runs), so the writable settings route is a plain
  // handler that owns its own request body and response.
  const settingsHandler = async (request, response) => {
    const rejection = rejectRequest(request, ['GET', 'HEAD', 'POST'])
    if (rejection !== undefined) {
      sendJson(response, rejection.status, { ok: false, error: rejection.error })
      return
    }
    if (request.method === 'GET' || request.method === 'HEAD') {
      sendJson(response, 200, {
        ok: true,
        endpoint: settings.endpoint,
        refreshMs: settings.refreshMs,
        timeoutMs: settings.timeoutMs,
        defaultEndpoint: DEFAULT_ENDPOINT,
        ...writability(),
      })
      return
    }
    const access = writability()
    if (!access.writable) {
      sendJson(response, 403, { ok: false, error: access.reason ?? 'configuration is read-only here' })
      return
    }
    const body = await readJsonBody(request)
    if (body === undefined) {
      sendJson(response, 400, { ok: false, error: 'malformed JSON body' })
      return
    }
    const endpoint = typeof body.endpoint === 'string' ? body.endpoint.trim() : ''
    if (!/^https?:\/\/\S+$/i.test(endpoint)) {
      sendJson(response, 400, { ok: false, error: 'endpoint must be an http(s) URL' })
      return
    }
    if (endpoint.length > 500) {
      sendJson(response, 400, { ok: false, error: 'endpoint is too long' })
      return
    }
    const refreshMs = clampNumber(body.refreshMs, settings.refreshMs, MIN_REFRESH_MS, MAX_REFRESH_MS)
    try {
      await persist({ endpoint, refreshMs })
    } catch (error) {
      sendJson(response, 409, { ok: false, error: errorText(error) })
      return
    }
    sendJson(response, 200, { ok: true, endpoint, refreshMs, timeoutMs: settings.timeoutMs, defaultEndpoint: DEFAULT_ENDPOINT })
  }

  ctx.inject(['webServer'], (webCtx) => {
    webCtx.effect(() => webCtx.webServer.register({
      kind: 'exact',
      path: QUOTA_PATH,
      resource: quotaResource,
    }), 'oss-usage: quota route')
    webCtx.effect(() => webCtx.webServer.register({
      kind: 'exact',
      path: SETTINGS_PATH,
      handler: settingsHandler,
    }), 'oss-usage: settings route')
  })
}