/**
 * Browser half of dsh-rclone.
 *
 * Two surfaces share one Explorer:
 *
 *   - the right-sidebar tab (`SidebarPanel`): a compact home view listing
 *     favorites and remotes, then the folder listing; a button opens the main
 *     panel at the current remote/path;
 *   - the main panel (`MainPanel`) with the left-sidebar entry: the wider
 *     Explorer that opens at the last visited remote/path.
 *
 * Every read and favorite change goes through the Host half's `/dsh-rclone/*`
 * routes, which run the local rclone CLI and persist favorites under
 * `<DSH_HOME>/rclone`.
 */
window.__ModuleLoader__.load({
  id: '@dyapple/dsh-rclone',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    /** Client locale namespace. */
    const NS = 'rclone'
    /** Tab type id; also the key the pane slots dispatch on. */
    const TYPE_ID = 'rclone'
    const KIND = 'rclone'
    /** Main-panel id: sidebar entry, main slot key and layout panel id. */
    const PANEL_ID = 'rclone'
    /** Host route prefix registered by index.js. */
    const ROUTE = '/dsh-rclone'

    // ── helpers ─────────────────────────────────────────────────────────────

    function normalizePath(value) {
      if (typeof value !== 'string') return ''
      return value
        .split('/')
        .map((segment) => segment.trim())
        .filter(Boolean)
        .join('/')
    }

    function joinPath(base, name) {
      const prefix = normalizePath(base)
      return prefix === '' ? name : `${prefix}/${name}`
    }

    function parentPath(value) {
      const normalized = normalizePath(value)
      if (normalized === '') return null
      const index = normalized.lastIndexOf('/')
      return index < 0 ? '' : normalized.slice(0, index)
    }

    function formatSize(bytes) {
      if (bytes === null || bytes === undefined || !Number.isFinite(bytes)) return '—'
      const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB']
      let value = bytes
      let index = 0
      while (value >= 1024 && index < units.length - 1) {
        value /= 1024
        index += 1
      }
      const digits = value >= 100 || index === 0 ? 0 : value >= 10 ? 1 : 2
      return `${value.toFixed(digits)} ${units[index]}`
    }

    function formatTime(value) {
      if (typeof value !== 'string' || value === '') return '—'
      const date = new Date(value)
      if (Number.isNaN(date.getTime())) return '—'
      // rclone uses 2000-01-01T00:00:00Z as the placeholder when a backend has no modtime.
      if (date.getTime() === Date.UTC(2000, 0, 1)) return '—'
      return date.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' })
    }

    function fullTime(value) {
      if (typeof value !== 'string' || value === '') return ''
      const date = new Date(value)
      if (Number.isNaN(date.getTime())) return value
      return date.toLocaleString()
    }

    function favoriteKey(favorite) {
      return `${favorite.remote}\u0000${normalizePath(favorite.path)}`
    }

    function favoriteLabel(favorite) {
      const pathValue = normalizePath(favorite.path)
      return pathValue === '' ? `${favorite.remote}:` : `${favorite.remote}:${pathValue}`
    }

    function favoriteName(favorite) {
      const pathValue = normalizePath(favorite.path)
      const last = pathValue.split('/').filter(Boolean).pop()
      return last ?? favorite.remote
    }

    function sortItems(items, query, sort) {
      const needle = query.trim().toLowerCase()
      const filtered = needle === ''
        ? items
        : items.filter((item) => item.name.toLowerCase().includes(needle))
      const direction = sort.direction === 'asc' ? 1 : -1
      return [...filtered].sort((left, right) => {
        if (left.isDir !== right.isDir) return left.isDir ? -1 : 1
        let order = 0
        if (sort.column === 'size') order = (left.size || 0) - (right.size || 0)
        else if (sort.column === 'modTime') order = String(left.modTime || '').localeCompare(String(right.modTime || ''))
        else order = left.name.localeCompare(right.name, undefined, { numeric: true, sensitivity: 'base' })
        return order * direction
      })
    }

    // ── host reads ──────────────────────────────────────────────────────────

    async function request(pathAndQuery, init) {
      const response = await fetch(`${ROUTE}${pathAndQuery}`, {
        credentials: 'same-origin',
        headers: { accept: 'application/json', ...(init?.headers ?? {}) },
        ...init,
      })
      const text = await response.text()
      let body = null
      if (text !== '') {
        try {
          body = JSON.parse(text)
        } catch {
          body = null
        }
      }
      if (!response.ok || body?.ok === false) {
        const error = new Error(body?.error ?? `HTTP ${response.status}`)
        error.status = response.status
        throw error
      }
      return body ?? {}
    }

    function getJson(pathAndQuery) {
      return request(pathAndQuery)
    }

    function postJson(pathAndQuery, payload) {
      return request(pathAndQuery, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      })
    }

    // ── state ───────────────────────────────────────────────────────────────

    /**
     * All page state for one surface.
     *
     * `remote === null` is the home view (favorites + remotes). Loading a
     * remote keeps the header visible even when listing fails, so a restricted
     * bucket root can still be escaped through the path input or favorites.
     * @param {Function} t - bound locale translator.
     * @param {'main'|'sidebar'} mode - which surface is using the model.
     */
    function useRcloneModel(t, mode) {
      const [remotes, setRemotes] = React.useState(null)
      const [favorites, setFavorites] = React.useState([])
      const [remote, setRemote] = React.useState(null)
      const [path, setPath] = React.useState('')
      const [items, setItems] = React.useState(null)
      const [loading, setLoading] = React.useState(false)
      const [error, setError] = React.useState(null)
      const [usage, setUsage] = React.useState(null)
      const [bootError, setBootError] = React.useState(null)
      const [toast, setToast] = React.useState(null)
      const [sort, setSort] = React.useState({ column: 'name', direction: 'asc' })
      const [query, setQuery] = React.useState('')
      const [uploading, setUploading] = React.useState(false)

      const aliveRef = React.useRef(true)
      const seqRef = React.useRef(0)
      const toastTimerRef = React.useRef(null)
      const writeQueueRef = React.useRef(Promise.resolve())
      const remoteRef = React.useRef(null)
      const pathRef = React.useRef('')

      remoteRef.current = remote
      pathRef.current = path

      React.useEffect(() => {
        aliveRef.current = true
        return () => {
          aliveRef.current = false
          if (toastTimerRef.current) clearTimeout(toastTimerRef.current)
        }
      }, [])

      const showToast = React.useCallback((message) => {
        setToast(message)
        if (toastTimerRef.current) clearTimeout(toastTimerRef.current)
        toastTimerRef.current = setTimeout(() => setToast(null), 3200)
      }, [])

      /**
       * Remember the current location on the Host. The main panel writes
       * `last`, the sidebar tab writes `sidebar`; null clears it on goHome.
       * Writes are serialised so fast navigation cannot persist out of order.
       */
      const rememberLocation = React.useCallback((remoteName, rawPath) => {
        const key = mode === 'main' ? 'last' : 'sidebar'
        const payload = remoteName === null
          ? { [key]: null }
          : { [key]: { remote: remoteName, path: normalizePath(rawPath) } }
        writeQueueRef.current = writeQueueRef.current
          .then(() => postJson('/ui-state', payload))
          .catch(() => {})
      }, [mode])

      /** Load one folder: listing + quota, remembering the location. */
      const load = React.useCallback(async (remoteName, rawPath) => {
        if (typeof remoteName !== 'string' || remoteName === '') return
        const pathValue = normalizePath(rawPath)
        const sameLocation = remoteRef.current === remoteName && pathRef.current === pathValue
        const seq = seqRef.current + 1
        seqRef.current = seq
        setRemote(remoteName)
        setPath(pathValue)
        if (!sameLocation) setItems(null)
        setError(null)
        setUsage(null)
        setLoading(true)
        setQuery('')
        rememberLocation(remoteName, pathValue)

        try {
          const payload = await getJson(`/list?remote=${encodeURIComponent(remoteName)}&path=${encodeURIComponent(pathValue)}`)
          if (!aliveRef.current || seq !== seqRef.current) return
          setItems(Array.isArray(payload.items) ? payload.items : [])
          setLoading(false)
        } catch (failure) {
          if (!aliveRef.current || seq !== seqRef.current) return
          setItems(null)
          setError(failure?.message ?? String(failure))
          setLoading(false)
        }

        try {
          const payload = await getJson(`/usage?remote=${encodeURIComponent(remoteName)}`)
          if (!aliveRef.current || seq !== seqRef.current) return
          setUsage(payload.usage ?? null)
        } catch {
          // Quota is optional and never blocks the listing.
        }
      }, [rememberLocation])

      const goHome = React.useCallback(() => {
        seqRef.current += 1
        setRemote(null)
        setPath('')
        setItems(null)
        setError(null)
        setLoading(false)
        setUsage(null)
        setQuery('')
        rememberLocation(null)
      }, [rememberLocation])

      /** Resolve a typed path, accepting `bucket/folder` and `remote:bucket/folder`. */
      const navigate = React.useCallback((raw) => {
        const text = String(raw ?? '').trim()
        if (text === '') return false
        let targetRemote = remoteRef.current
        let targetPath = text
        const colon = text.indexOf(':')
        if (colon > 0) {
          const prefix = text.slice(0, colon)
          if (Array.isArray(remotes) && remotes.some((entry) => entry.name === prefix)) {
            targetRemote = prefix
            targetPath = text.slice(colon + 1)
          }
        }
        if (targetRemote === null) {
          if (Array.isArray(remotes) && remotes.some((entry) => entry.name === text)) {
            targetRemote = text
            targetPath = ''
          } else if (colon <= 0 && Array.isArray(remotes) && remotes.length === 1) {
            // With a single remote there is nothing to disambiguate: accept a bare relative path.
            targetRemote = remotes[0].name
            targetPath = text
          } else {
            showToast(t('unknownPath', { path: text }))
            return false
          }
        }
        void load(targetRemote, normalizePath(targetPath))
        return true
      }, [load, remotes, showToast, t])

      const refresh = React.useCallback(() => {
        if (remoteRef.current !== null) void load(remoteRef.current, pathRef.current)
      }, [load])

      const goUp = React.useCallback(() => {
        if (remoteRef.current === null) return
        const parent = parentPath(pathRef.current)
        if (parent === null) {
          goHome()
          return
        }
        void load(remoteRef.current, parent)
      }, [goHome, load])

      const toggleSort = React.useCallback((column) => {
        setSort((previous) => (
          previous.column === column
            ? { column, direction: previous.direction === 'asc' ? 'desc' : 'asc' }
            : { column, direction: column === 'name' ? 'asc' : 'desc' }
        ))
      }, [])

      const setFavorite = React.useCallback(async (remoteName, rawPath, favorite) => {
        try {
          const payload = await postJson('/favorites', {
            remote: remoteName,
            path: normalizePath(rawPath),
            favorite: favorite === true,
          })
          if (aliveRef.current && Array.isArray(payload.favorites)) setFavorites(payload.favorites)
          showToast(favorite ? t('favoriteAdded') : t('favoriteRemoved'))
          return true
        } catch (failure) {
          showToast(failure?.message ?? String(failure))
          return false
        }
      }, [showToast, t])

      const reloadHome = React.useCallback(async () => {
        setBootError(null)
        try {
          const [statePayload, remotesPayload] = await Promise.all([
            getJson('/ui-state').catch(() => null),
            getJson('/remotes?fresh=1'),
          ])
          if (!aliveRef.current) return
          if (statePayload !== null) {
            if (Array.isArray(statePayload.favorites)) setFavorites(statePayload.favorites)
          }
          setRemotes(Array.isArray(remotesPayload.remotes) ? remotesPayload.remotes : [])
        } catch (failure) {
          if (!aliveRef.current) return
          setBootError(failure?.message ?? String(failure))
        }
      }, [])

      const refreshListing = React.useCallback(() => {
        if (remoteRef.current !== null) void load(remoteRef.current, pathRef.current)
      }, [load])

      // ── file and folder operations for the Explorer ─────────────────────

      const makeFolder = React.useCallback(async (name) => {
        const segment = String(name ?? '').trim()
        if (segment === '' || segment === '.' || segment === '..' || segment.includes('/') || segment.includes('\\')) {
          showToast(t('invalidName'))
          return false
        }
        if (remoteRef.current === null) return false
        try {
          await postJson('/mkdir', {
            remote: remoteRef.current,
            path: joinPath(pathRef.current, segment),
          })
          showToast(t('folderCreated'))
          refreshListing()
          return true
        } catch (failure) {
          showToast(failure?.message ?? String(failure))
          return false
        }
      }, [refreshListing, showToast, t])

      const deleteItems = React.useCallback(async (list) => {
        if (!Array.isArray(list) || list.length === 0 || remoteRef.current === null) return true
        let failed = 0
        let lastError = ''
        for (const item of list) {
          try {
            await postJson('/delete', {
              remote: remoteRef.current,
              path: joinPath(pathRef.current, item.name),
              isDir: item.isDir === true,
            })
          } catch (failure) {
            failed += 1
            lastError = failure?.message ?? String(failure)
          }
        }
        if (failed === 0) showToast(t('deletedCount', { n: list.length }))
        else showToast(t('deleteFailed', { message: lastError }))
        refreshListing()
        return failed === 0
      }, [refreshListing, showToast, t])

      const renameItem = React.useCallback(async (item, newName) => {
        const segment = String(newName ?? '').trim()
        if (segment === '' || segment === '.' || segment === '..' || segment.includes('/') || segment.includes('\\')) {
          showToast(t('invalidName'))
          return false
        }
        if (remoteRef.current === null || !item) return false
        try {
          await postJson('/rename', {
            remote: remoteRef.current,
            path: joinPath(pathRef.current, item.name),
            newName: segment,
          })
          showToast(t('renamed'))
          refreshListing()
          return true
        } catch (failure) {
          showToast(failure?.message ?? String(failure))
          return false
        }
      }, [refreshListing, showToast, t])

      const transferItems = React.useCallback(async (action, list, dstRemote, dstPath) => {
        if (!Array.isArray(list) || list.length === 0 || remoteRef.current === null) return false
        try {
          const payload = await postJson('/transfer', {
            action,
            srcRemote: remoteRef.current,
            items: list.map((item) => ({
              path: joinPath(pathRef.current, item.name),
              isDir: item.isDir === true,
            })),
            dstRemote,
            dstPath: normalizePath(dstPath),
          })
          const failed = Number(payload.failed) || 0
          if (failed === 0) {
            showToast(t(action === 'copy' ? 'copiedCount' : 'movedCount', { n: list.length }))
          } else {
            const first = Array.isArray(payload.results) ? payload.results.find((entry) => entry && entry.ok === false) : undefined
            showToast(t('transferFailed', { message: first?.error ?? String(failed) }))
          }
          refreshListing()
          return failed === 0
        } catch (failure) {
          showToast(failure?.message ?? String(failure))
          return false
        }
      }, [refreshListing, showToast, t])

      const uploadFiles = React.useCallback(async (files) => {
        if (!files || files.length === 0 || remoteRef.current === null) return false
        setUploading(true)
        let failed = 0
        let lastError = ''
        try {
          for (const file of files) {
            try {
              const url = `${ROUTE}/upload?remote=${encodeURIComponent(remoteRef.current)}&path=${encodeURIComponent(pathRef.current)}&name=${encodeURIComponent(file.name)}`
              const response = await fetch(url, {
                method: 'POST',
                credentials: 'same-origin',
                headers: { 'content-type': 'application/octet-stream' },
                body: file,
              })
              const text = await response.text()
              let body = null
              try {
                body = text === '' ? null : JSON.parse(text)
              } catch {
                body = null
              }
              if (!response.ok || body?.ok === false) {
                throw new Error(body?.error ?? `HTTP ${response.status}`)
              }
            } catch (failure) {
              failed += 1
              lastError = failure?.message ?? String(failure)
            }
          }
        } finally {
          if (aliveRef.current) setUploading(false)
        }
        if (failed === 0) showToast(t('uploadedCount', { n: files.length }))
        else showToast(t('uploadFailed', { message: lastError }))
        refreshListing()
        return failed === 0
      }, [refreshListing, showToast, t])

      const downloadItems = React.useCallback((list) => {
        const files = Array.isArray(list) ? list.filter((item) => item && item.isDir !== true) : []
        if (files.length === 0) return
        const trigger = (item) => {
          const link = document.createElement('a')
          link.href = `${ROUTE}/download?remote=${encodeURIComponent(remoteRef.current)}&path=${encodeURIComponent(joinPath(pathRef.current, item.name))}`
          link.download = item.name
          link.style.display = 'none'
          document.body.appendChild(link)
          link.click()
          link.remove()
        }
        files.forEach((item, index) => {
          // Keep the first download inside the click's user activation; stagger extras.
          if (index === 0) trigger(item)
          else window.setTimeout(() => trigger(item), index * 180)
        })
      }, [])

      // Initial state load. The main panel resumes `last`, the sidebar tab
      // resumes `sidebar`; both fall back to the home view.
      React.useEffect(() => {
        let cancelled = false
        ;(async () => {
          const [stateResult, remotesResult] = await Promise.allSettled([
            getJson('/ui-state'),
            getJson('/remotes?fresh=1'),
          ])
          if (cancelled) return
          if (stateResult.status === 'fulfilled') {
            const payload = stateResult.value
            if (Array.isArray(payload.favorites)) setFavorites(payload.favorites)
            const restored = payload[mode === 'main' ? 'last' : 'sidebar']
            if (restored && typeof restored.remote === 'string' && restored.remote !== '') {
              void load(restored.remote, restored.path ?? '')
            }
          }
          if (remotesResult.status === 'fulfilled') {
            const payload = remotesResult.value
            setRemotes(Array.isArray(payload.remotes) ? payload.remotes : [])
          } else {
            setBootError(remotesResult.reason?.message ?? String(remotesResult.reason))
          }
        })()
        return () => {
          cancelled = true
        }
      }, [load, mode])

      // The settings page edits rclone's remote config in place; refresh the
      // visible lists so new or removed remotes show up without a reload.
      React.useEffect(() => {
        const handler = () => {
          void reloadHome()
          if (remoteRef.current !== null) void load(remoteRef.current, pathRef.current)
        }
        window.addEventListener('dsh-rclone:config-changed', handler)
        return () => window.removeEventListener('dsh-rclone:config-changed', handler)
      }, [load, reloadHome])

      const visibleItems = React.useMemo(
        () => (items === null ? null : sortItems(items, query, sort)),
        [items, query, sort]
      )

      return {
        remotes,
        favorites,
        remote,
        path,
        items,
        visibleItems,
        loading,
        error,
        usage,
        bootError,
        toast,
        sort,
        query,
        uploading,
        load,
        goHome,
        navigate,
        refresh,
        goUp,
        toggleSort,
        setQuery,
        setFavorite,
        reloadHome,
        showToast,
        makeFolder,
        deleteItems,
        renameItem,
        transferItems,
        uploadFiles,
        downloadItems,
      }
    }

    // ── glyphs ──────────────────────────────────────────────────────────────

    /**
     * Plugin mark: a data bucket drawn as a stacked-disk database cylinder.
     * It is shared by the tab, guide card, left-sidebar entry and the
     * `rclone 配置` settings page icon.
     */
    function Glyph({ size = 16 }) {
      const band = (top, bottom) => `M6.5 ${top} Q 18 ${top + 8} 29.5 ${top} V ${bottom} Q 18 ${bottom + 8} 6.5 ${bottom} Z`
      return h('svg', {
        width: size, height: size, viewBox: '0 0 36 36', fill: 'none', 'aria-hidden': true,
      },
        h('ellipse', { cx: 18, cy: 9.2, rx: 11.5, ry: 3.8, fill: 'currentColor', opacity: 0.95 }),
        h('path', { d: band(11.5, 15.0), fill: 'currentColor', opacity: 0.9 }),
        h('path', { d: band(16.8, 20.3), fill: 'currentColor', opacity: 0.9 }),
        h('path', { d: band(22.1, 25.6), fill: 'currentColor', opacity: 0.9 }),
      )
    }

    function CloudGlyph({ size = 15 }) {
      return h('svg', {
        width: size, height: size, viewBox: '0 0 16 16', fill: 'none',
        stroke: 'currentColor', 'stroke-width': 1.3, 'stroke-linecap': 'round',
        'stroke-linejoin': 'round', 'aria-hidden': true,
      },
        h('path', { d: 'M4.4 12.2a2.9 2.9 0 0 1-.3-5.8 4.1 4.1 0 0 1 7.9.3 2.6 2.6 0 0 1 .1 5.2l-.5.3H4.4Z' }),
      )
    }

    function FolderGlyph({ size = 15 }) {
      return h('svg', {
        width: size, height: size, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': true,
      },
        h('path', {
          d: 'M1.8 4.2A1.2 1.2 0 0 1 3 3h3l1.5 1.8H13a1.2 1.2 0 0 1 1.2 1.2v5.6A1.2 1.2 0 0 1 13 12.8H3a1.2 1.2 0 0 1-1.2-1.2V4.2Z',
          fill: 'currentColor', opacity: 0.82,
        }),
      )
    }

    function FileGlyph({ size = 15 }) {
      return h('svg', {
        width: size, height: size, viewBox: '0 0 16 16', fill: 'none',
        stroke: 'currentColor', 'stroke-width': 1.25, 'stroke-linecap': 'round',
        'stroke-linejoin': 'round', 'aria-hidden': true,
      },
        h('path', { d: 'M4 1.8h5l3.2 3.2v9.2H4V1.8Z' }),
        h('path', { d: 'M9 1.8V5h3.2' }),
      )
    }

    function StarGlyph({ size = 15, filled = false }) {
      return h('svg', {
        width: size, height: size, viewBox: '0 0 16 16', fill: filled ? 'currentColor' : 'none',
        stroke: 'currentColor', 'stroke-width': 1.3, 'stroke-linejoin': 'round', 'aria-hidden': true,
      },
        h('path', { d: 'm8 1.9 1.9 3.8 4.2.6-3 3 .7 4.2L8 11.5l-3.8 2 .7-4.2-3-3 4.2-.6L8 1.9Z' }),
      )
    }

    function OpenMainIcon({ size = 14 }) {
      return h('svg', {
        width: size, height: size, viewBox: '0 0 16 16', fill: 'none',
        stroke: 'currentColor', 'stroke-width': 1.5, 'stroke-linecap': 'round',
        'stroke-linejoin': 'round', 'aria-hidden': true,
      },
        h('path', { d: 'M9.5 2.5h4v4' }),
        h('path', { d: 'M13.5 2.5 7.5 8.5' }),
        h('path', { d: 'M12 9.2v3.3a1 1 0 0 1-1 1H3.5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1h3.3' }),
      )
    }

    function PencilGlyph({ size = 13 }) {
      return h('svg', {
        width: size, height: size, viewBox: '0 0 16 16', fill: 'none',
        stroke: 'currentColor', 'stroke-width': 1.4, 'stroke-linecap': 'round',
        'stroke-linejoin': 'round', 'aria-hidden': true,
      },
        h('path', { d: 'M10.6 2.6 13.4 5.4 5.6 13.2 2.4 13.8l.6-3.2 7.6-8Z' }),
        h('path', { d: 'M9.5 3.7 12.3 6.5' }),
      )
    }

    // ── header ──────────────────────────────────────────────────────────────

    function Header({ model, t, mode, compact, onOpenMain }) {
      const [editing, setEditing] = React.useState(false)
      const [draft, setDraft] = React.useState('')
      const inputRef = React.useRef(null)
      const browsing = model.remote !== null
      const parts = browsing ? model.path.split('/').filter(Boolean) : []
      const tail = compact && parts.length > 4 ? parts.slice(-4) : parts
      const offset = parts.length - tail.length
      const isFavorite = browsing && model.favorites.some((favorite) => (
        favorite.remote === model.remote && normalizePath(favorite.path) === model.path
      ))

      React.useEffect(() => {
        if (!editing) return
        inputRef.current?.focus()
        inputRef.current?.select()
      }, [editing])

      // Any navigation from elsewhere (favorite, breadcrumb, remote row) closes the editor.
      React.useEffect(() => {
        setEditing(false)
      }, [model.remote, model.path])

      const beginEdit = () => {
        const base = browsing ? `${model.remote}:${model.path}` : ''
        setDraft(base)
        setEditing(true)
      }

      const commit = () => {
        const value = draft.trim()
        if (value === '') {
          setEditing(false)
          return
        }
        if (model.navigate(value)) setEditing(false)
      }

      const refresh = () => {
        if (browsing) model.refresh()
        else model.reloadHome()
      }

      return h('header', { className: `rclone-header${mode === 'sidebar' ? ' rclone-side-header' : ''}` },
        h('button', {
          type: 'button',
          className: 'rclone-brand',
          title: t('homeTitle'),
          onClick: model.goHome,
        }, 'rclone'),
        editing
          ? h('input', {
            ref: inputRef,
            className: 'rclone-pathinput',
            value: draft,
            spellCheck: false,
            autoComplete: 'off',
            'aria-label': t('pathLabel'),
            placeholder: browsing ? t('pathPlaceholder') : t('homePathPlaceholder'),
            onChange: (event) => setDraft(event.target.value),
            onKeyDown: (event) => {
              if (event.key === 'Enter') {
                event.preventDefault()
                event.stopPropagation()
                commit()
              } else if (event.key === 'Escape') {
                event.preventDefault()
                event.stopPropagation()
                setEditing(false)
              }
            },
            onBlur: () => setEditing(false),
          })
          : browsing
            ? h('nav', { className: 'rclone-crumbs', title: `${model.remote}:${model.path}` },
              h('button', {
                type: 'button',
                className: `rclone-crumb${parts.length === 0 ? ' cur' : ''}`,
                title: t('remoteRoot'),
                onClick: () => {
                  if (parts.length === 0) beginEdit()
                  else void model.load(model.remote, '')
                },
              }, `${model.remote}:`),
              offset > 0 ? h('span', { className: 'rclone-crumb-ellipsis', 'aria-hidden': true }, '…/') : null,
              tail.map((part, index) => {
                const absoluteIndex = offset + index
                const target = parts.slice(0, absoluteIndex + 1).join('/')
                const last = index === tail.length - 1
                return h(React.Fragment, { key: target },
                  h('span', { className: 'rclone-slash', 'aria-hidden': true }, '/'),
                  h('button', {
                    type: 'button',
                    className: `rclone-crumb${last ? ' cur' : ''}`,
                    title: last ? t('pathLabel') : target,
                    onClick: () => {
                      if (last) beginEdit()
                      else void model.load(model.remote, target)
                    },
                  }, part),
                )
              }),
            )
            : null,
        h('span', { className: 'rclone-bar-spacer' }),
        editing ? null : h('button', {
          type: 'button',
          className: 'rclone-btn rclone-btn-text',
          title: t('goToPath'),
          'aria-label': t('goToPath'),
          onClick: beginEdit,
        }, h(PencilGlyph), h('span', { className: 'rclone-btn-label' }, t('pathButton'))),
        browsing ? h('button', {
          type: 'button',
          className: 'rclone-btn',
          title: t('up'),
          'aria-label': t('up'),
          onClick: model.goUp,
        }, '↑') : null,
        browsing ? h('button', {
          type: 'button',
          className: `rclone-btn rclone-star-btn${isFavorite ? ' on' : ''}`,
          title: isFavorite ? t('unfavorite') : t('favorite'),
          'aria-label': isFavorite ? t('unfavorite') : t('favorite'),
          'aria-pressed': isFavorite,
          onClick: () => { void model.setFavorite(model.remote, model.path, !isFavorite) },
        }, h(StarGlyph, { filled: isFavorite })) : null,
        h('button', {
          type: 'button',
          className: 'rclone-btn',
          title: t('refresh'),
          'aria-label': t('refresh'),
          disabled: browsing && model.loading,
          onClick: refresh,
        }, '↻'),
        mode === 'sidebar' ? h('button', {
          type: 'button',
          className: 'rclone-btn',
          title: t('openInMain'),
          'aria-label': t('openInMain'),
          onClick: () => onOpenMain?.(model.remote, model.path),
        }, h(OpenMainIcon)) : null,
      )
    }

    // ── home view ───────────────────────────────────────────────────────────

    function FavoriteRow({ favorite, model, t }) {
      const label = favoriteLabel(favorite)
      return h('div', { className: 'rclone-fav-row' },
        h('button', {
          type: 'button',
          className: 'rclone-row rclone-fav-main',
          title: label,
          onClick: () => { void model.load(favorite.remote, favorite.path) },
        },
          h('span', { className: 'rclone-star-icon' }, h(StarGlyph, { filled: true })),
          h('span', { className: 'rclone-row-main' },
            h('span', { className: 'rclone-row-name' }, favoriteName(favorite)),
            h('span', { className: 'rclone-row-sub' }, label),
          ),
        ),
        h('button', {
          type: 'button',
          className: 'rclone-x',
          title: t('removeFavorite', { name: label }),
          'aria-label': t('removeFavorite', { name: label }),
          onClick: () => { void model.setFavorite(favorite.remote, favorite.path, false) },
        }, '×'),
      )
    }

    function HomeView({ model, t }) {
      const remotes = model.remotes
      const favorites = model.favorites
      return h('div', { className: 'rclone-home' },
        favorites.length > 0 ? h('section', { className: 'rclone-section' },
          h('h3', null,
            t('favorites'),
            h('span', { className: 'rclone-count' }, `(${favorites.length})`),
          ),
          h('div', { className: 'rclone-rows' },
            favorites.map((favorite) => h(FavoriteRow, {
              key: favoriteKey(favorite),
              favorite,
              model,
              t,
            })),
          ),
        ) : null,
        h('section', { className: 'rclone-section' },
          h('h3', null,
            t('remotes'),
            Array.isArray(remotes) ? h('span', { className: 'rclone-count' }, `(${remotes.length})`) : null,
          ),
          h('div', { className: 'rclone-rows' },
            model.bootError !== null
              ? h('div', { className: 'rclone-inline-error' },
                h('div', { className: 'rclone-error' }, model.bootError),
                h('button', { type: 'button', className: 'rclone-primary', onClick: () => { void model.reloadHome() } }, t('retry')),
              )
              : remotes === null
                ? h('div', { className: 'rclone-empty' }, t('loading'))
                : remotes.length === 0
                  ? h('div', { className: 'rclone-empty' }, t('noRemotes'))
                  : remotes.map((entry) => h('button', {
                    key: entry.name,
                    type: 'button',
                    className: 'rclone-row',
                    title: entry.name,
                    onClick: () => { void model.load(entry.name, '') },
                  },
                    h('span', { className: 'rclone-cloud-icon' }, h(CloudGlyph)),
                    h('span', { className: 'rclone-row-main' },
                      h('span', { className: 'rclone-row-name' }, entry.name),
                      entry.description !== '' ? h('span', { className: 'rclone-row-sub' }, entry.description) : null,
                    ),
                    entry.type !== '' ? h('span', { className: 'rclone-badge' }, entry.type) : null,
                  )),
          ),
        ),
      )
    }

    // ── explorer view ───────────────────────────────────────────────────────

    /** Persistent left column of the main panel: favorites + remotes. */
    function MainSidebar({ model, t }) {
      const favorites = model.favorites
      return h('aside', { className: 'rclone-main-side' },
        h('div', { className: 'rclone-side-scroll' },
          h('section', { className: 'rclone-side-section' },
            h('h3', null,
              t('favorites'),
              h('span', { className: 'rclone-count' }, `(${favorites.length})`),
            ),
            favorites.length === 0
              ? h('div', { className: 'rclone-empty rclone-side-empty' }, t('noFavorites'))
              : h('div', { className: 'rclone-rows' }, favorites.map((favorite) => h(FavoriteRow, {
                key: favoriteKey(favorite),
                favorite,
                model,
                t,
              }))),
          ),
          h('section', { className: 'rclone-side-section' },
            h('h3', null,
              t('remotes'),
              Array.isArray(model.remotes)
                ? h('span', { className: 'rclone-count' }, `(${model.remotes.length})`)
                : null,
            ),
            h('div', { className: 'rclone-rows' },
              model.bootError !== null
                ? h('div', { className: 'rclone-inline-error' },
                  h('div', { className: 'rclone-error' }, model.bootError),
                  h('button', { type: 'button', className: 'rclone-secondary', onClick: () => { void model.reloadHome() } }, t('retry')),
                )
                : model.remotes === null
                  ? h('div', { className: 'rclone-empty rclone-side-empty' }, t('loading'))
                  : model.remotes.length === 0
                    ? h('div', { className: 'rclone-empty rclone-side-empty' }, t('noRemotes'))
                    : model.remotes.map((entry) => h('button', {
                      key: entry.name,
                      type: 'button',
                      className: `rclone-row rclone-side-remote${model.remote === entry.name ? ' active' : ''}`,
                      title: entry.name,
                      'aria-current': model.remote === entry.name ? 'true' : undefined,
                      onClick: () => { void model.load(entry.name, '') },
                    },
                      h('span', { className: 'rclone-cloud-icon' }, h(CloudGlyph)),
                      h('span', { className: 'rclone-row-main' },
                        h('span', { className: 'rclone-row-name' }, entry.name),
                        entry.description !== ''
                          ? h('span', { className: 'rclone-row-sub' }, entry.description)
                          : null,
                      ),
                      entry.type !== '' ? h('span', { className: 'rclone-badge' }, entry.type) : null,
                    )),
            ),
          ),
        ),
      )
    }

    /** Right side of the main panel before a remote or favorite is chosen. */
    function MainEmpty({ model, t }) {
      return h('div', { className: 'rclone-msg' },
        h('h2', null, t('mainEmptyTitle')),
        h('div', { className: 'rclone-sub' }, t('mainEmptyHint')),
        h('button', { type: 'button', className: 'rclone-secondary', onClick: () => { void model.reloadHome() } }, t('refresh')),
      )
    }

    function UsageLine({ usage, t }) {
      if (usage === null || usage === undefined) return null
      const total = usage.total ?? (
        usage.used !== null && usage.used !== undefined && usage.free !== null && usage.free !== undefined
          ? usage.used + usage.free
          : null
      )
      const used = usage.used ?? null
      if (total === null && used === null) return null
      const parts = []
      if (used !== null && total !== null) {
        const percent = total > 0 ? Math.min(100, Math.max(0, (used / total) * 100)) : 0
        parts.push(h('span', { key: 'track', className: 'rclone-usage-track' },
          h('i', { style: { width: `${percent.toFixed(1)}%` } }),
        ))
        parts.push(h('span', { key: 'text', className: 'rclone-usage-text' }, t('usedOfTotal', {
          used: formatSize(used),
          total: formatSize(total),
        })))
      } else if (used !== null) {
        parts.push(h('span', { key: 'text', className: 'rclone-usage-text' }, t('usedOnly', { used: formatSize(used) })))
      } else {
        parts.push(h('span', { key: 'text', className: 'rclone-usage-text' }, t('totalOnly', { total: formatSize(total) })))
      }
      return h('span', { className: 'rclone-usage', title: t('usageTitle') }, ...parts)
    }

    function SortButton({ column, label, className, model, t }) {
      const active = model.sort.column === column
      return h('button', {
        type: 'button',
        className: `rclone-sort ${className}${active ? ' cur' : ''}`,
        title: t('sortBy', { name: label }),
        'aria-sort': active ? (model.sort.direction === 'asc' ? 'ascending' : 'descending') : 'none',
        onClick: () => model.toggleSort(column),
      },
        label,
        active ? h('span', { className: 'rclone-sort-arrow', 'aria-hidden': true }, model.sort.direction === 'asc' ? '↑' : '↓') : null,
      )
    }

    function ListError({ model, t }) {
      const [draft, setDraft] = React.useState(`${model.remote}:${model.path}`)
      const inputRef = React.useRef(null)
      React.useEffect(() => {
        inputRef.current?.focus()
        inputRef.current?.select()
      }, [])
      const submit = () => {
        const value = draft.trim()
        if (value !== '') model.navigate(value)
      }
      return h('div', { className: 'rclone-msg' },
        h('h2', { className: 'rclone-error-title' }, t('listError')),
        h('div', { className: 'rclone-path' }, favoriteLabel({ remote: model.remote, path: model.path })),
        h('div', { className: 'rclone-error' }, model.error),
        h('div', { className: 'rclone-sub' }, t('listErrorHint')),
        h('form', {
          className: 'rclone-recover',
          onSubmit: (event) => {
            event.preventDefault()
            submit()
          },
        },
          h('input', {
            ref: inputRef,
            className: 'rclone-pathinput',
            value: draft,
            spellCheck: false,
            autoComplete: 'off',
            'aria-label': t('goToPath'),
            placeholder: t('pathPlaceholder'),
            onChange: (event) => setDraft(event.target.value),
            onKeyDown: (event) => {
              if (event.key === 'Escape') {
                event.preventDefault()
                event.stopPropagation()
                setDraft(`${model.remote}:${model.path}`)
                inputRef.current?.blur()
              }
            },
          }),
          h('button', { type: 'submit', className: 'rclone-primary' }, t('openPath')),
        ),
        h('div', { className: 'rclone-recover-actions' },
          h('button', { type: 'button', className: 'rclone-secondary', onClick: model.refresh }, t('retry')),
          h('button', { type: 'button', className: 'rclone-secondary', onClick: model.goHome }, t('backHome')),
        ),
      )
    }

    function Modal({ title, t, onClose, children }) {
      const panelRef = React.useRef(null)
      const closeRef = React.useRef(onClose)
      closeRef.current = onClose
      React.useEffect(() => {
        const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null
        const panel = panelRef.current
        const focusables = () => {
          if (!panel) return []
          return Array.from(panel.querySelectorAll(
            'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])',
          )).filter((element) => element instanceof HTMLElement && (element.offsetParent !== null || element === document.activeElement))
        }
        if (panel) {
          const target = panel.querySelector('input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled])')
            ?? panel.querySelector('button:not([disabled])')
          if (target instanceof HTMLElement) target.focus()
        }
        const handler = (event) => {
          if (event.key === 'Escape') {
            event.preventDefault()
            event.stopPropagation()
            closeRef.current?.()
            return
          }
          if (event.key !== 'Tab') return
          const items = focusables()
          if (items.length === 0) {
            event.preventDefault()
            return
          }
          const first = items[0]
          const last = items[items.length - 1]
          const active = document.activeElement
          if (event.shiftKey) {
            if (active === first || panel === null || !panel.contains(active)) {
              event.preventDefault()
              last.focus()
            }
          } else if (active === last || panel === null || !panel.contains(active)) {
            event.preventDefault()
            first.focus()
          }
        }
        window.addEventListener('keydown', handler, true)
        return () => {
          window.removeEventListener('keydown', handler, true)
          if (previous !== null && previous.isConnected) previous.focus()
        }
      }, [])
      return h('div', {
        className: 'rclone-modal-backdrop',
        onMouseDown: (event) => {
          if (event.target === event.currentTarget) closeRef.current?.()
        },
        onKeyDown: (event) => {
          event.stopPropagation()
          if (event.key === 'Escape') {
            event.preventDefault()
            closeRef.current?.()
          }
        },
      },
        h('div', { ref: panelRef, className: 'rclone-modal', role: 'dialog', 'aria-modal': 'true', 'aria-label': title },
          h('div', { className: 'rclone-modal-head' },
            h('h2', null, title),
            h('button', {
              type: 'button',
              className: 'rclone-btn',
              title: t('close'),
              'aria-label': t('close'),
              onClick: () => closeRef.current?.()
            }, '×'),
          ),
          h('div', { className: 'rclone-modal-body' }, children),
        ),
      )
    }

    function PromptDialog({ title, label, initialValue, placeholder, confirmLabel, onConfirm, onClose, t }) {
      const [value, setValue] = React.useState(initialValue ?? '')
      const [busy, setBusy] = React.useState(false)
      const inputRef = React.useRef(null)
      React.useEffect(() => {
        inputRef.current?.focus()
        inputRef.current?.select()
      }, [])
      const submit = async (event) => {
        if (event) event.preventDefault()
        if (busy) return
        setBusy(true)
        try {
          const result = await onConfirm(value)
          if (result !== false) onClose()
        } finally {
          setBusy(false)
        }
      }
      return h(Modal, { title, t, onClose },
        h('form', { className: 'rclone-form', onSubmit: submit },
          h('label', { className: 'rclone-field-label', htmlFor: 'rclone-prompt-input' }, label),
          h('input', {
            ref: inputRef,
            id: 'rclone-prompt-input',
            className: 'rclone-text-input',
            value,
            spellCheck: false,
            autoComplete: 'off',
            placeholder: placeholder ?? '',
            disabled: busy,
            onChange: (event) => setValue(event.target.value),
          }),
          h('div', { className: 'rclone-modal-actions' },
            h('button', { type: 'button', className: 'rclone-secondary', disabled: busy, onClick: onClose }, t('cancel')),
            h('button', { type: 'submit', className: 'rclone-primary', disabled: busy }, confirmLabel ?? t('confirm')),
          ),
        ),
      )
    }

    function ConfirmDialog({ title, message, confirmLabel, onConfirm, onClose, t, danger }) {
      const [busy, setBusy] = React.useState(false)
      const submit = async () => {
        if (busy) return
        setBusy(true)
        try {
          const result = await onConfirm()
          if (result !== false) onClose()
        } finally {
          setBusy(false)
        }
      }
      return h(Modal, { title, t, onClose },
        h('div', { className: 'rclone-form' },
          h('div', { className: 'rclone-modal-text' }, message),
          h('div', { className: 'rclone-modal-actions' },
            h('button', { type: 'button', className: 'rclone-secondary', disabled: busy, onClick: onClose }, t('cancel')),
            h('button', {
              type: 'button',
              className: `rclone-primary${danger ? ' rclone-danger' : ''}`,
              disabled: busy,
              onClick: submit,
            }, confirmLabel ?? t('confirm')),
          ),
        ),
      )
    }

    function TransferDialog({ action, items, model, t, onClose }) {
      const [dstRemote, setDstRemote] = React.useState(model.remote ?? '')
      const [dstPath, setDstPath] = React.useState('')
      const [busy, setBusy] = React.useState(false)
      const remotes = Array.isArray(model.remotes) ? model.remotes : []
      const submit = async (event) => {
        event.preventDefault()
        if (busy || dstRemote === '') return
        setBusy(true)
        try {
          const result = await model.transferItems(action, items, dstRemote, dstPath)
          if (result) onClose()
        } finally {
          setBusy(false)
        }
      }
      return h(Modal, { title: action === 'copy' ? t('copyToTitle') : t('moveToTitle'), t, onClose },
        h('form', { className: 'rclone-form', onSubmit: submit },
          h('div', { className: 'rclone-modal-text' }, t(items.length === 1 ? 'transferOne' : 'transferMany', {
            n: items.length,
            name: items[0]?.name ?? '',
          })),
          h('label', { className: 'rclone-field-label', htmlFor: 'rclone-transfer-remote' }, t('destRemote')),
          h('select', {
            id: 'rclone-transfer-remote',
            className: 'rclone-select',
            value: dstRemote,
            disabled: busy || remotes.length === 0,
            onChange: (event) => setDstRemote(event.target.value),
          }, remotes.map((entry) => h('option', { key: entry.name, value: entry.name },
            entry.type === '' ? entry.name : `${entry.name} (${entry.type})`,
          ))),
          h('label', { className: 'rclone-field-label', htmlFor: 'rclone-transfer-path' }, t('destPath')),
          h('input', {
            id: 'rclone-transfer-path',
            className: 'rclone-text-input',
            value: dstPath,
            spellCheck: false,
            autoComplete: 'off',
            placeholder: t('destPathPlaceholder'),
            disabled: busy,
            onChange: (event) => setDstPath(event.target.value),
          }),
          h('div', { className: 'rclone-modal-actions' },
            h('button', { type: 'button', className: 'rclone-secondary', disabled: busy, onClick: onClose }, t('cancel')),
            h('button', { type: 'submit', className: 'rclone-primary', disabled: busy || dstRemote === '' }, action === 'copy' ? t('copy') : t('move')),
          ),
        ),
      )
    }

    function MountDialog({ model, t, onClose }) {
      const remotes = Array.isArray(model.remotes) ? model.remotes : []
      const [mounts, setMounts] = React.useState(null)
      const [error, setError] = React.useState('')
      const [busy, setBusy] = React.useState(false)
      const [remote, setRemote] = React.useState(model.remote ?? remotes[0]?.name ?? '')
      const [pathValue, setPathValue] = React.useState(model.path ?? '')
      const [mountPoint, setMountPoint] = React.useState('')
      const [readOnly, setReadOnly] = React.useState(false)
      const [confirmUnmount, setConfirmUnmount] = React.useState(null)
      const aliveRef = React.useRef(true)
      React.useEffect(() => {
        aliveRef.current = true
        return () => { aliveRef.current = false }
      }, [])
      const loadMounts = React.useCallback(async () => {
        try {
          const payload = await getJson('/mounts')
          if (aliveRef.current && Array.isArray(payload.mounts)) setMounts(payload.mounts)
        } catch (failure) {
          if (aliveRef.current) {
            setError(failure?.message ?? String(failure))
            setMounts([])
          }
        }
      }, [])
      React.useEffect(() => {
        void loadMounts()
      }, [loadMounts])
      const submit = async (event) => {
        event.preventDefault()
        if (busy) return
        if (remote === '' || mountPoint.trim() === '') {
          setError(t('mountNeedFields'))
          return
        }
        setBusy(true)
        setError('')
        try {
          const payload = await postJson('/mounts', {
            remote,
            path: pathValue,
            mountPoint: mountPoint.trim(),
            readOnly,
          })
          if (Array.isArray(payload.mounts)) setMounts(payload.mounts)
        } catch (failure) {
          setError(failure?.message ?? String(failure))
        } finally {
          setBusy(false)
        }
      }
      const unmount = async (entry) => {
        if (busy) return
        setBusy(true)
        setError('')
        try {
          const payload = await postJson('/mounts/remove', { mountPoint: entry.mountPoint })
          if (Array.isArray(payload.mounts)) setMounts(payload.mounts)
        } catch (failure) {
          setError(failure?.message ?? String(failure))
        } finally {
          setBusy(false)
        }
      }
      return h(Modal, { title: t('mountTitle'), t, onClose },
        h('div', { className: 'rclone-form' },
          h('div', { className: 'rclone-modal-text' }, t('mountHelp')),
          error !== '' ? h('div', { className: 'rclone-error', role: 'alert' }, error) : null,
          h('h3', { className: 'rclone-dialog-section' }, t('activeMounts')),
          mounts === null
            ? h('div', { className: 'rclone-empty' }, t('loading'))
            : mounts.length === 0
              ? h('div', { className: 'rclone-empty' }, t('noMounts'))
              : h('div', { className: 'rclone-mount-list' }, mounts.map((entry) => h('div', {
                key: entry.mountPoint,
                className: 'rclone-mount-row',
              },
                h('div', { className: 'rclone-mount-main' },
                  h('div', { className: 'rclone-mount-source' },
                    `${entry.remote}:${entry.path}`,
                    entry.readOnly ? h('span', { className: 'rclone-badge' }, t('readOnly')) : null,
                  ),
                  h('div', { className: 'rclone-mount-target', title: entry.mountPoint }, entry.mountPoint),
                ),
                confirmUnmount === entry.mountPoint
                  ? h('div', { className: 'rclone-settings-confirm' },
                    h('span', null, t('confirmUnmount')),
                    h('button', {
                      type: 'button',
                      className: 'rclone-primary rclone-danger',
                      disabled: busy,
                      onClick: () => {
                        setConfirmUnmount(null)
                        void unmount(entry)
                      },
                    }, t('unmountConfirm')),
                    h('button', {
                      type: 'button',
                      className: 'rclone-secondary',
                      disabled: busy,
                      onClick: () => setConfirmUnmount(null),
                    }, t('cancel')),
                  )
                  : h('button', {
                    type: 'button',
                    className: 'rclone-secondary',
                    disabled: busy,
                    onClick: () => setConfirmUnmount(entry.mountPoint),
                  }, t('unmount')),
              ))),
          h('h3', { className: 'rclone-dialog-section' }, t('newMount')),
          h('form', { className: 'rclone-form', onSubmit: submit },
            h('label', { className: 'rclone-field-label', htmlFor: 'rclone-mount-remote' }, t('mountRemote')),
            h('select', {
              id: 'rclone-mount-remote',
              className: 'rclone-select',
              value: remote,
              disabled: busy || remotes.length === 0,
              onChange: (event) => setRemote(event.target.value),
            }, remotes.map((entry) => h('option', { key: entry.name, value: entry.name }, entry.name))),
            h('label', { className: 'rclone-field-label', htmlFor: 'rclone-mount-path' }, t('mountPath')),
            h('input', {
              id: 'rclone-mount-path',
              className: 'rclone-text-input',
              value: pathValue,
              spellCheck: false,
              autoComplete: 'off',
              placeholder: t('pathPlaceholder'),
              disabled: busy,
              onChange: (event) => setPathValue(event.target.value),
            }),
            h('label', { className: 'rclone-field-label', htmlFor: 'rclone-mount-point' }, t('mountPoint')),
            h('input', {
              id: 'rclone-mount-point',
              className: 'rclone-text-input',
              value: mountPoint,
              spellCheck: false,
              autoComplete: 'off',
              placeholder: t('mountPointPlaceholder'),
              disabled: busy,
              onChange: (event) => setMountPoint(event.target.value),
            }),
            h('label', { className: 'rclone-checkbox-row' },
              h('input', {
                type: 'checkbox',
                checked: readOnly,
                disabled: busy,
                onChange: (event) => setReadOnly(event.target.checked),
              }),
              h('span', null, t('mountReadOnly')),
            ),
            h('div', { className: 'rclone-modal-actions' },
              h('button', { type: 'button', className: 'rclone-secondary', disabled: busy, onClick: onClose }, t('close')),
              h('button', { type: 'submit', className: 'rclone-primary', disabled: busy || remotes.length === 0 }, busy ? t('mounting') : t('mount')),
            ),
          ),
        ),
      )
    }

    function Listing({ model, t }) {
      const [selected, setSelected] = React.useState({})
      const [dialog, setDialog] = React.useState(null)
      const fileInputRef = React.useRef(null)

      React.useEffect(() => {
        setSelected({})
        setDialog(null)
      }, [model.remote, model.path])

      if (model.loading && model.items === null) {
        return h('div', { className: 'rclone-msg' },
          h('div', { className: 'rclone-spinner' }),
          h('div', { className: 'rclone-sub' }, t('loading')),
        )
      }
      if (model.error !== null) {
        return h(ListError, { key: `${model.remote}:${model.path}`, model, t })
      }
      const items = model.visibleItems
      if (items === null) return null

      const selectedList = Object.values(selected)
      const selectedCount = selectedList.length
      const allVisibleSelected = items.length > 0 && items.every((item) => selected[item.name] !== undefined)
      const hasSelectedDir = selectedList.some((item) => item.isDir === true)

      const toggleOne = (item) => {
        setSelected((previous) => {
          const next = { ...previous }
          if (next[item.name]) delete next[item.name]
          else next[item.name] = item
          return next
        })
      }
      const toggleAll = () => {
        setSelected(allVisibleSelected
          ? {}
          : Object.fromEntries(items.map((item) => [item.name, item])))
      }
      const clearSelection = () => setSelected({})
      const closeDialog = () => setDialog(null)
      const onUploadPick = async (event) => {
        const files = Array.from(event.target.files ?? [])
        event.target.value = ''
        if (files.length > 0) await model.uploadFiles(files)
      }

      let dialogNode = null
      if (dialog !== null) {
        if (dialog.type === 'new-folder') {
          dialogNode = h(PromptDialog, {
            title: t('newFolder'),
            label: t('newFolderLabel'),
            initialValue: '',
            placeholder: t('folderNamePlaceholder'),
            confirmLabel: t('create'),
            onConfirm: model.makeFolder,
            onClose: closeDialog,
            t,
          })
        } else if (dialog.type === 'rename') {
          dialogNode = h(PromptDialog, {
            title: t('rename'),
            label: t('newNameLabel'),
            initialValue: dialog.item.name,
            confirmLabel: t('renameConfirm'),
            onConfirm: async (value) => {
              const ok = await model.renameItem(dialog.item, value)
              if (ok) clearSelection()
              return ok
            },
            onClose: closeDialog,
            t,
          })
        } else if (dialog.type === 'delete') {
          dialogNode = h(ConfirmDialog, {
            title: t('deleteTitle'),
            message: t(dialog.items.length === 1 ? 'deleteOneConfirm' : 'deleteManyConfirm', {
              n: dialog.items.length,
              name: dialog.items[0]?.name ?? '',
            }),
            confirmLabel: t('deleteConfirm'),
            danger: true,
            onConfirm: async () => {
              const ok = await model.deleteItems(dialog.items)
              if (ok) clearSelection()
              return ok
            },
            onClose: closeDialog,
            t,
          })
        } else if (dialog.type === 'copy' || dialog.type === 'move') {
          dialogNode = h(TransferDialog, {
            action: dialog.type,
            items: dialog.items,
            model,
            t,
            onClose: () => {
              setDialog(null)
              clearSelection()
            },
          })
        } else if (dialog.type === 'mount') {
          dialogNode = h(MountDialog, { model, t, onClose: closeDialog })
        }
      }

      return h(React.Fragment, null,
        h('div', { className: 'rclone-main' },
          h('div', { className: 'rclone-toolbar' },
            h('input', {
              className: 'rclone-filter',
              type: 'search',
              value: model.query,
              spellCheck: false,
              placeholder: t('filterPlaceholder'),
              'aria-label': t('filterPlaceholder'),
              onChange: (event) => model.setQuery(event.target.value),
            }),
            h('span', { className: 'rclone-stats' }, model.loading ? t('loading') : t('entriesCount', { n: items.length })),
            h(UsageLine, { usage: model.usage, t }),
          ),
          h('div', { className: 'rclone-actionbar' },
            h('button', {
              type: 'button',
              className: 'rclone-action',
              disabled: model.uploading || model.loading,
              onClick: () => fileInputRef.current?.click(),
            }, model.uploading ? t('uploading') : t('upload')),
            h('button', {
              type: 'button',
              className: 'rclone-action',
              disabled: model.uploading,
              onClick: () => setDialog({ type: 'new-folder' }),
            }, t('newFolder')),
            h('button', {
              type: 'button',
              className: 'rclone-action',
              disabled: model.uploading,
              onClick: () => setDialog({ type: 'mount' }),
            }, t('mount')),
            selectedCount > 0 ? h('span', { className: 'rclone-action-sep', 'aria-hidden': true }) : null,
            selectedCount > 0
              ? h('span', { className: 'rclone-selected-count' }, t('selectedCount', { n: selectedCount }))
              : null,
            selectedCount > 0 ? h('button', {
              type: 'button',
              className: 'rclone-action',
              disabled: hasSelectedDir || model.uploading,
              title: hasSelectedDir ? t('downloadFolderUnsupported') : t('download'),
              'aria-label': hasSelectedDir ? t('downloadFolderUnsupported') : t('download'),
              onClick: () => model.downloadItems(selectedList),
            }, t('download')) : null,
            selectedCount > 0 ? h('button', {
              type: 'button',
              className: 'rclone-action',
              disabled: model.uploading,
              onClick: () => setDialog({ type: 'copy', items: selectedList }),
            }, t('copy')) : null,
            selectedCount > 0 ? h('button', {
              type: 'button',
              className: 'rclone-action',
              disabled: model.uploading,
              onClick: () => setDialog({ type: 'move', items: selectedList }),
            }, t('move')) : null,
            selectedCount > 0 ? h('button', {
              type: 'button',
              className: 'rclone-action',
              disabled: selectedCount !== 1 || model.uploading,
              title: selectedCount !== 1 ? t('renameSingleOnly') : t('rename'),
              onClick: () => setDialog({ type: 'rename', item: selectedList[0] }),
            }, t('rename')) : null,
            selectedCount > 0 ? h('button', {
              type: 'button',
              className: 'rclone-action rclone-action-danger',
              disabled: model.uploading,
              onClick: () => setDialog({ type: 'delete', items: selectedList }),
            }, t('delete')) : null,
            selectedCount > 0 ? h('button', {
              type: 'button',
              className: 'rclone-action',
              disabled: model.uploading,
              onClick: clearSelection,
            }, t('clearSelection')) : null,
          ),
          h('input', {
            ref: fileInputRef,
            type: 'file',
            multiple: true,
            className: 'rclone-hidden-input',
            onChange: (event) => { void onUploadPick(event) },
          }),
          h('div', { className: 'rclone-list-head' },
            h('span', { className: 'rclone-select-cell' },
              h('input', {
                type: 'checkbox',
                checked: allVisibleSelected,
                disabled: items.length === 0,
                'aria-label': t('selectAll'),
                onChange: toggleAll,
              }),
            ),
            h(SortButton, { column: 'name', label: t('name'), className: 'rclone-head-name', model, t }),
            h(SortButton, { column: 'size', label: t('size'), className: 'rclone-head-size', model, t }),
            h(SortButton, { column: 'modTime', label: t('modified'), className: 'rclone-head-date', model, t }),
          ),
          h('div', { className: 'rclone-list', role: 'list' },
            items.length === 0
              ? h('div', { className: 'rclone-empty' },
                model.items !== null && model.items.length > 0 ? t('noItemsMatch') : t('emptyFolder'),
              )
              : items.map((item) => {
                const checked = selected[item.name] !== undefined
                const nameContent = h(React.Fragment, null,
                  item.isDir
                    ? h('span', { className: 'rclone-folder-icon' }, h(FolderGlyph))
                    : h('span', { className: 'rclone-file-icon' }, h(FileGlyph)),
                  h('span', { className: 'rclone-item-text' }, item.name),
                )
                return h('div', {
                  key: `${item.path}:${item.name}`,
                  className: 'rclone-item',
                  role: 'listitem',
                },
                  h('span', { className: 'rclone-select-cell' },
                    h('input', {
                      type: 'checkbox',
                      checked,
                      'aria-label': t('selectItem', { name: item.name }),
                      onChange: () => toggleOne(item),
                    }),
                  ),
                  item.isDir
                    ? h('button', {
                      type: 'button',
                      className: 'rclone-item-open',
                      title: item.name,
                      onClick: () => { void model.load(model.remote, joinPath(model.path, item.name)) },
                    }, nameContent)
                    : h('button', {
                      type: 'button',
                      className: 'rclone-item-open',
                      title: t('selectItem', { name: item.name }),
                      onClick: () => toggleOne(item),
                    }, nameContent),
                  h('span', { className: 'rclone-item-size' }, item.isDir ? '—' : formatSize(item.size)),
                  h('span', { className: 'rclone-item-date', title: fullTime(item.modTime) }, formatTime(item.modTime)),
                )
              }),
          ),
        ),
        dialogNode,
      )
    }

    // ── surfaces ────────────────────────────────────────────────────────────

    function ExplorerSurface({ mode, t, onOpenMain }) {
      const model = useRcloneModel(t, mode)
      const rootRef = React.useRef(null)
      const [compact, setCompact] = React.useState(mode === 'sidebar')

      React.useEffect(() => {
        const element = rootRef.current
        if (!element) return undefined
        const observer = new ResizeObserver((entries) => {
          const width = entries[0]?.contentRect?.width ?? 0
          const threshold = mode === 'main' ? 860 : 540
          setCompact(width > 0 && width < threshold)
        })
        observer.observe(element)
        return () => observer.disconnect()
      }, [mode])

      // The sidebar's "open in main" click also fires this so an already
      // mounted main panel jumps to the location without remounting.
      React.useEffect(() => {
        if (mode !== 'main') return undefined
        const handler = (event) => {
          const detail = event?.detail
          if (detail && typeof detail.remote === 'string' && detail.remote !== '') {
            void model.load(detail.remote, detail.path ?? '')
          }
        }
        window.addEventListener('dsh-rclone:open', handler)
        return () => window.removeEventListener('dsh-rclone:open', handler)
      }, [mode, model.load])

      const onKeyDown = (event) => {
        const target = event.target
        const typing = target instanceof HTMLElement
          && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)
        if (typing) return
        if (event.key === 'Escape') {
          event.preventDefault()
          model.goUp()
          return
        }
        if (event.key === 'Backspace') {
          // Backspace must not navigate while a control, link or dialog owns the focus.
          if (target instanceof HTMLElement
            && target.closest('input, textarea, select, button, a, [contenteditable="true"], .rclone-modal') !== null) return
          event.preventDefault()
          model.goUp()
        }
      }

      if (mode === 'main') {
        return h('div', {
          className: `rclone-root rclone-main-page${compact ? ' rclone-compact' : ''}`,
          ref: rootRef,
          tabIndex: 0,
          onKeyDown,
        },
          h('style', null, CSS),
          h('div', { className: 'rclone-main-layout' },
            h(MainSidebar, { model, t }),
            h('div', { className: 'rclone-main-pane' },
              h(Header, { model, t, mode: 'main', compact }),
              model.remote === null
                ? h(MainEmpty, { model, t })
                : h(Listing, { model, t }),
              model.remote !== null && !model.loading && model.error === null
                ? h('div', { className: 'rclone-foot' }, t('footHint'))
                : null,
            ),
          ),
          model.toast === null
            ? null
            : h('div', { className: 'rclone-toast', role: 'status', 'aria-live': 'polite' }, model.toast),
        )
      }

      return h('div', {
        className: `rclone-root rclone-${mode}-page${compact ? ' rclone-compact' : ''}`,
        ref: rootRef,
        tabIndex: 0,
        onKeyDown,
      },
        h('style', null, CSS),
        h(Header, { model, t, mode, compact, onOpenMain }),
        model.remote === null
          ? h(HomeView, { model, t })
          : h(Listing, { model, t }),
        model.remote !== null && !model.loading && model.error === null
          ? h('div', { className: 'rclone-foot' }, t('footHintSidebar'))
          : null,
        model.toast === null
          ? null
          : h('div', { className: 'rclone-toast', role: 'status', 'aria-live': 'polite' }, model.toast),
      )
    }

    /** Right-sidebar tab. */
    function SidebarPanel({ t, onOpenMain }) {
      return h(ExplorerSurface, { mode: 'sidebar', t, onOpenMain })
    }

    /** Main panel (left-sidebar entry). */
    function MainPanel({ t }) {
      return h(ExplorerSurface, { mode: 'main', t })
    }

    function TabTitle({ t }) {
      return h('span', { className: 'rclone-tab-title' }, h(Glyph, { size: 14 }), t('tabTitle'))
    }

    function PanelIcon({ size = 16 }) {
      return h(Glyph, { size })
    }

    // ── settings page: rclone config editor ─────────────────────────────────

    function RcloneSettingsPage({ t }) {
      const [config, setConfig] = React.useState(null)
      const [phase, setPhase] = React.useState('loading')
      const [error, setError] = React.useState('')
      const [notice, setNotice] = React.useState(null)
      const [editor, setEditor] = React.useState(null)
      const [busy, setBusy] = React.useState(false)
      const [deleting, setDeleting] = React.useState(null)
      const schemaSeqRef = React.useRef(0)
      const aliveRef = React.useRef(true)
      const editorRef = React.useRef(null)

      React.useEffect(() => {
        aliveRef.current = true
        return () => {
          aliveRef.current = false
        }
      }, [])

      const loadConfig = React.useCallback(async () => {
        try {
          const payload = await getJson('/config')
          if (!aliveRef.current) return
          setConfig(payload)
          setPhase('ready')
          setError('')
        } catch (failure) {
          if (!aliveRef.current) return
          setPhase('error')
          setError(failure?.message ?? String(failure))
        }
      }, [])

      React.useEffect(() => {
        void loadConfig()
      }, [loadConfig])

      // Bring a newly opened editor into view and focus its first field.
      React.useEffect(() => {
        if (editor === null || editorRef.current === null) return
        editorRef.current.scrollIntoView({ block: 'nearest' })
        const target = editorRef.current.querySelector('input:not([disabled]), select:not([disabled])')
        if (target instanceof HTMLElement) target.focus()
      }, [editor?.mode, editor?.name])

      const notifyChange = () => {
        window.dispatchEvent(new CustomEvent('dsh-rclone:config-changed'))
      }

      const startCreate = () => {
        setEditor({ mode: 'create', name: '', type: '', rows: [], custom: [], schemaLoading: false, providerHelp: '' })
        setError('')
        setNotice(null)
      }

      const startUpdate = (remote) => {
        const rows = Object.entries(remote.options ?? {}).map(([key, value]) => ({
          key,
          value: String(value ?? ''),
          original: String(value ?? ''),
          fixed: true,
          help: '',
          required: false,
        }))
        setEditor({ mode: 'update', name: remote.name, type: remote.type, rows, custom: [], schemaLoading: false, providerHelp: '' })
        setError('')
        setNotice(null)
      }

      const loadSchema = async (type) => {
        const seq = ++schemaSeqRef.current
        setEditor((previous) => previous === null ? previous : { ...previous, type, schemaLoading: type !== '', providerHelp: '', rows: [] })
        if (type === '') return
        try {
          const schema = await getJson(`/config/provider?type=${encodeURIComponent(type)}`)
          if (!aliveRef.current || seq !== schemaSeqRef.current) return
          const rows = (schema.options ?? []).map((field) => ({
            key: field.name,
            value: '',
            original: '',
            fixed: true,
            help: field.help ?? '',
            required: field.required === true,
            placeholder: field.default !== ''
              ? field.default
              : (Array.isArray(field.examples) && field.examples.length > 0 ? field.examples[0].value : ''),
            examples: Array.isArray(field.examples) ? field.examples : [],
          }))
          setEditor((previous) => previous === null ? previous : { ...previous, schemaLoading: false, rows, providerHelp: schema.description ?? '' })
        } catch (failure) {
          if (!aliveRef.current || seq !== schemaSeqRef.current) return
          setEditor((previous) => previous === null ? previous : { ...previous, schemaLoading: false, rows: [] })
          setError(failure?.message ?? String(failure))
        }
      }

      const updateRowValue = (key, value) => {
        setEditor((previous) => previous === null ? previous : {
          ...previous,
          rows: previous.rows.map((row) => row.key === key ? { ...row, value } : row),
        })
      }

      const updateCustom = (index, patch) => {
        setEditor((previous) => previous === null ? previous : {
          ...previous,
          custom: previous.custom.map((row, position) => position === index ? { ...row, ...patch } : row),
        })
      }

      const addCustom = () => {
        setEditor((previous) => previous === null ? previous : {
          ...previous,
          custom: [...previous.custom, { key: '', value: '' }],
        })
      }

      const removeCustom = (index) => {
        setEditor((previous) => previous === null ? previous : {
          ...previous,
          custom: previous.custom.filter((_row, position) => position !== index),
        })
      }

      const saveEditor = async (event) => {
        if (event) event.preventDefault()
        if (busy || editor === null) return
        setError('')
        setNotice(null)
        const name = editor.name.trim()
        if (name === '') {
          setError(t('remoteNameRequired'))
          return
        }
        const options = {}
        if (editor.mode === 'create') {
          if (editor.type === '') {
            setError(t('remoteTypeRequired'))
            return
          }
          for (const row of editor.rows) {
            if (row.value !== '') options[row.key] = row.value
          }
          for (const row of editor.custom) {
            const key = row.key.trim()
            if (key !== '' && row.value !== '') options[key] = row.value
          }
        } else {
          for (const row of editor.rows) {
            if (row.value !== row.original) options[row.key] = row.value
          }
          for (const row of editor.custom) {
            const key = row.key.trim()
            if (key !== '') options[key] = row.value
          }
        }
        if (editor.mode === 'update' && Object.keys(options).length === 0) {
          setNotice({ tone: 'plain', text: t('noChanges') })
          return
        }
        setBusy(true)
        try {
          await postJson('/config/save', {
            mode: editor.mode,
            name,
            type: editor.type,
            options,
          })
          if (aliveRef.current) setEditor(null)
          await loadConfig()
          notifyChange()
          if (aliveRef.current) setNotice({ tone: 'success', text: t('configSaved') })
        } catch (failure) {
          if (aliveRef.current) setError(failure?.message ?? String(failure))
        } finally {
          if (aliveRef.current) setBusy(false)
        }
      }

      const deleteRemote = async (name) => {
        if (busy) return
        setBusy(true)
        setError('')
        setNotice(null)
        try {
          await postJson('/config/delete', { name })
          if (aliveRef.current) setDeleting(null)
          await loadConfig()
          notifyChange()
          if (aliveRef.current) setNotice({ tone: 'success', text: t('configDeleted') })
        } catch (failure) {
          if (aliveRef.current) setError(failure?.message ?? String(failure))
        } finally {
          if (aliveRef.current) setBusy(false)
        }
      }

      const remotes = config !== null && Array.isArray(config.remotes) ? config.remotes : []
      const providers = config !== null && Array.isArray(config.providers) ? config.providers : []

      const renderEditor = () => {
        if (editor === null) return null
        const title = editor.mode === 'create' ? t('newRemote') : t('editRemote', { name: editor.name })
        return h('form', { ref: editorRef, className: 'rclone-settings-editor', onSubmit: saveEditor },
          h('h3', { className: 'rclone-settings-editor-title' }, title),
          error !== ''
            ? h('div', { className: 'rclone-settings-message rclone-settings-error', role: 'alert' }, error)
            : null,
          h('div', { className: 'rclone-settings-field' },
            h('label', { className: 'rclone-settings-label', htmlFor: 'rclone-settings-name' }, t('remoteName')),
            h('input', {
              id: 'rclone-settings-name',
              className: 'rclone-text-input',
              value: editor.name,
              spellCheck: false,
              autoComplete: 'off',
              placeholder: t('remoteNamePlaceholder'),
              disabled: busy || editor.mode === 'update',
              onChange: (event) => setEditor((previous) => previous === null ? previous : { ...previous, name: event.target.value }),
            }),
          ),
          editor.mode === 'create'
            ? [
              h('div', { className: 'rclone-settings-field', key: 'type' },
                h('label', { className: 'rclone-settings-label', htmlFor: 'rclone-settings-type' }, t('remoteType')),
                providers.length > 0
                  ? h('select', {
                    id: 'rclone-settings-type',
                    className: 'rclone-select',
                    value: editor.type,
                    disabled: busy,
                    onChange: (event) => { void loadSchema(event.target.value) },
                  },
                    h('option', { value: '' }, t('chooseType')),
                    providers.map((provider) => h('option', { key: provider.name, value: provider.name },
                      provider.description === '' ? provider.name : `${provider.name} — ${provider.description}`,
                    )),
                  )
                  : h('input', {
                    id: 'rclone-settings-type',
                    className: 'rclone-text-input',
                    value: editor.type,
                    spellCheck: false,
                    autoComplete: 'off',
                    placeholder: t('remoteTypePlaceholder'),
                    disabled: busy,
                    onChange: (event) => setEditor((previous) => previous === null ? previous : { ...previous, type: event.target.value }),
                  }),
                editor.providerHelp !== ''
                  ? h('div', { className: 'rclone-settings-help' }, editor.providerHelp)
                  : null,
                editor.schemaLoading ? h('div', { className: 'rclone-settings-help' }, t('loading')) : null,
              ),
            ]
            : [
              h('div', { className: 'rclone-settings-readonly', key: 'type' },
                `${t('remoteType')}: ${editor.type}`,
              ),
            ],
          h('div', { className: 'rclone-settings-subhead' }, t('remoteOptions')),
          editor.rows.map((row, index) => h('div', { className: 'rclone-settings-field', key: row.key },
            h('label', { className: 'rclone-settings-label', htmlFor: `rclone-option-${index}`, title: row.help }, row.key,
              row.required ? h('span', { className: 'rclone-required' }, ' *') : null,
            ),
            row.help !== ''
              ? h('div', { className: 'rclone-settings-help' }, row.help)
              : null,
            h('input', {
              id: `rclone-option-${index}`,
              className: 'rclone-text-input',
              value: row.value,
              spellCheck: false,
              autoComplete: 'off',
              placeholder: row.placeholder ?? '',
              list: Array.isArray(row.examples) && row.examples.length > 0 ? `rclone-examples-${index}` : undefined,
              disabled: busy,
              onChange: (event) => updateRowValue(row.key, event.target.value),
            }),
            Array.isArray(row.examples) && row.examples.length > 0
              ? h('datalist', { id: `rclone-examples-${index}` }, row.examples.map((example) => h('option', {
                key: example.value,
                value: example.value,
                label: example.help,
              })))
              : null,
          )),
          editor.custom.map((row, index) => h('div', { className: 'rclone-settings-custom-row', key: `custom-${index}` },
            h('input', {
              className: 'rclone-text-input',
              value: row.key,
              spellCheck: false,
              autoComplete: 'off',
              placeholder: t('optionKey'),
              'aria-label': t('optionKey'),
              disabled: busy,
              onChange: (event) => updateCustom(index, { key: event.target.value }),
            }),
            h('input', {
              className: 'rclone-text-input',
              value: row.value,
              spellCheck: false,
              autoComplete: 'off',
              placeholder: t('optionValue'),
              'aria-label': t('optionValue'),
              disabled: busy,
              onChange: (event) => updateCustom(index, { value: event.target.value }),
            }),
            h('button', {
              type: 'button',
              className: 'rclone-secondary',
              disabled: busy,
              onClick: () => removeCustom(index),
            }, t('remove')),
          )),
          h('button', {
            type: 'button',
            className: 'rclone-secondary',
            disabled: busy,
            onClick: addCustom,
          }, t('addField')),
          h('div', { className: 'rclone-modal-actions' },
            h('button', {
              type: 'button',
              className: 'rclone-secondary',
              disabled: busy,
              onClick: () => { setEditor(null); setError('') },
            }, t('cancel')),
            h('button', { type: 'submit', className: 'rclone-primary', disabled: busy }, busy ? t('saving') : t('save')),
          ),
        )
      }

      return h('div', { className: 'rclone-settings' },
        h('style', null, CSS),
        h('div', { className: 'rclone-settings-head' },
          h('div', null,
            h('h2', { className: 'rclone-settings-title' }, t('settingsTitle')),
            h('div', { className: 'rclone-settings-help' }, t('settingsHelp')),
          ),
          h('button', {
            type: 'button',
            className: 'rclone-primary',
            disabled: busy || phase === 'loading',
            onClick: startCreate,
          }, t('newRemote')),
        ),
        config !== null
          ? h('div', { className: 'rclone-settings-info' },
            h('div', null, h('span', { className: 'rclone-settings-info-key' }, t('configFile')), ' ', h('span', { className: 'rclone-settings-code' }, config.configFile || '—')),
            config.executable ? h('div', null, h('span', { className: 'rclone-settings-info-key' }, t('executable')), ' ', h('span', { className: 'rclone-settings-code' }, config.executable)) : null,
            config.dataDir ? h('div', null, h('span', { className: 'rclone-settings-info-key' }, t('dataDir')), ' ', h('span', { className: 'rclone-settings-code' }, config.dataDir)) : null,
          )
          : null,
        error !== '' ? h('div', { className: 'rclone-settings-message rclone-settings-error', role: 'alert' }, error) : null,
        notice !== null ? h('div', { className: `rclone-settings-message${notice.tone === 'success' ? ' rclone-settings-success' : ''}` }, notice.text) : null,
        renderEditor(),
        phase === 'loading'
          ? h('div', { className: 'rclone-empty' }, t('loading'))
          : phase === 'error'
            ? h('button', { type: 'button', className: 'rclone-secondary', onClick: () => { void loadConfig() } }, t('retry'))
            : h('div', { className: 'rclone-settings-remotes' },
              remotes.length === 0
                ? h('div', { className: 'rclone-empty' }, t('noRemotes'))
                : remotes.map((remote) => h('div', { className: 'rclone-settings-remote', key: remote.name },
                  h('div', { className: 'rclone-settings-remote-main' },
                    h('span', { className: 'rclone-settings-remote-name' }, remote.name),
                    remote.type !== '' ? h('span', { className: 'rclone-badge' }, remote.type) : null,
                  ),
                  deleting === remote.name
                    ? h('div', { className: 'rclone-settings-confirm' },
                      h('span', null, t('confirmDeleteRemote', { name: remote.name })),
                      h('button', { type: 'button', className: 'rclone-primary rclone-danger', disabled: busy, onClick: () => { void deleteRemote(remote.name) } }, t('deleteConfirm')),
                      h('button', { type: 'button', className: 'rclone-secondary', disabled: busy, onClick: () => setDeleting(null) }, t('cancel')),
                    )
                    : h('div', { className: 'rclone-settings-remote-actions' },
                      h('button', { type: 'button', className: 'rclone-secondary', disabled: busy, onClick: () => startUpdate(remote) }, t('edit')),
                      h('button', { type: 'button', className: 'rclone-secondary', disabled: busy, onClick: () => setDeleting(remote.name) }, t('delete')),
                    ),
                )),
            ),
        h('div', { className: 'rclone-settings-foot' }, t('settingsFoot')),
      )
    }

    // ── styles ──────────────────────────────────────────────────────────────

    const CSS = `
.rclone-root{position:relative;display:flex;flex-direction:column;height:100%;min-height:0;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font-size:var(--dsh-content-font-size-secondary, 13px);line-height:1.45}
.rclone-root:focus-visible{outline:1px solid var(--dsw-alias-brand-primary);outline-offset:-1px}
.rclone-header{flex:none;display:flex;align-items:center;gap:6px;padding:7px 12px;border-bottom:.5px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1);min-width:0}
.rclone-side-header{padding:5px 8px}
.rclone-brand{flex:none;border:none;background:none;padding:2px 4px;border-radius:4px;font-size:14px;font-weight:600;letter-spacing:.04em;color:var(--dsw-alias-brand-primary);cursor:pointer;font-family:inherit}
.rclone-brand:hover{background:var(--dsw-alias-bg-layer-2)}
.rclone-header-title{flex:1 1 auto;min-width:0;font-size:12px;color:var(--dsw-alias-label-secondary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.rclone-bar-spacer{flex:1 1 auto;min-width:0}
.rclone-crumbs{flex:1 1 auto;min-width:0;display:flex;align-items:center;gap:0;overflow:hidden;white-space:nowrap;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11.5px}
.rclone-crumb{flex:0 1 auto;border:none;background:none;padding:2px 2px;border-radius:4px;color:var(--dsw-alias-label-secondary);font:inherit;cursor:pointer;max-width:14em;overflow:hidden;text-overflow:ellipsis;min-width:0}
.rclone-crumb:hover{background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary)}
.rclone-crumb.cur{color:var(--dsw-alias-label-primary)}
.rclone-slash,.rclone-crumb-ellipsis{flex:0 0 auto;color:var(--dsw-alias-label-secondary);opacity:.75}
.rclone-pathinput{flex:1 1 auto;min-width:0;padding:3px 6px;border-radius:5px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font:11.5px ui-monospace,monospace}
.rclone-pathinput:focus{outline:none;border-color:var(--dsw-alias-brand-primary)}
.rclone-btn{flex:0 0 auto;min-width:24px;height:24px;display:inline-flex;align-items:center;justify-content:center;gap:4px;border-radius:5px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);cursor:pointer;font-size:12px;line-height:1;padding:0 4px}
.rclone-btn:hover:not(:disabled){background:var(--dsw-alias-bg-layer-2)}
.rclone-btn:disabled{opacity:.35;cursor:default}
.rclone-btn-text{padding:0 6px}
.rclone-btn-label{font-size:11px;white-space:nowrap}
.rclone-star-btn.on{color:var(--dsw-alias-brand-primary);border-color:var(--dsw-alias-brand-primary)}
.rclone-compact .rclone-btn-text{padding:0 5px}
.rclone-home{flex:1 1 auto;min-height:0;overflow:auto;padding:12px 12px 18px}
.rclone-section{margin-bottom:16px}
.rclone-section h3{margin:0 0 6px;padding:0 4px;font-size:10.5px;text-transform:uppercase;letter-spacing:.08em;color:var(--dsw-alias-label-secondary);font-weight:600}
.rclone-count{font-weight:400;text-transform:none;letter-spacing:0;opacity:.8;margin-left:4px}
.rclone-rows{display:flex;flex-direction:column;gap:1px}
.rclone-row{display:flex;align-items:center;gap:8px;width:100%;min-height:34px;padding:4px 8px;border:none;border-radius:6px;background:none;color:var(--dsw-alias-label-primary);font:inherit;text-align:left;cursor:pointer;min-width:0}
.rclone-row:hover{background:var(--dsw-alias-interactive-bg-hover, var(--dsw-alias-bg-layer-2))}
.rclone-row:focus-visible{outline:1px solid var(--dsw-alias-brand-primary);outline-offset:1px}
.rclone-row-main{display:flex;flex-direction:column;min-width:0;flex:1 1 auto;gap:1px}
.rclone-row-name{font-size:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.rclone-row-sub{font-size:10.5px;color:var(--dsw-alias-label-secondary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.rclone-cloud-icon,.rclone-star-icon{flex:0 0 auto;display:inline-flex;align-items:center;color:var(--dsw-alias-label-secondary)}
.rclone-star-icon{color:var(--dsw-alias-brand-primary)}
.rclone-badge{flex:0 0 auto;padding:1px 5px;border-radius:4px;border:1px solid var(--dsw-alias-border-l1);color:var(--dsw-alias-label-secondary);font-size:10px;font-family:ui-monospace,monospace}
.rclone-fav-row{display:flex;align-items:center;gap:1px;border-radius:6px}
.rclone-fav-row:hover{background:var(--dsw-alias-interactive-bg-hover, var(--dsw-alias-bg-layer-2))}
.rclone-fav-main{flex:1 1 auto;min-width:0}
.rclone-fav-main:hover{background:none}
.rclone-x{flex:0 0 auto;border:none;background:none;color:var(--dsw-alias-label-secondary);cursor:pointer;font-size:14px;line-height:1;padding:4px 7px;border-radius:4px;opacity:0}
.rclone-fav-row:hover .rclone-x,.rclone-x:focus-visible{opacity:1}
.rclone-x:hover{color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-layer-2)}
.rclone-x:focus-visible{outline:1px solid var(--dsw-alias-brand-primary)}
@media (hover:none){.rclone-x{opacity:1}}
.rclone-empty{padding:14px 8px;color:var(--dsw-alias-label-secondary);font-size:11.5px;text-align:center}
.rclone-inline-error{display:flex;flex-direction:column;align-items:flex-start;gap:8px;padding:8px}
.rclone-main{flex:1 1 auto;min-height:0;display:flex;flex-direction:column;overflow:hidden}
.rclone-toolbar{flex:none;display:flex;align-items:center;gap:8px;padding:6px 12px;border-bottom:.5px solid var(--dsw-alias-border-l1);min-width:0}
.rclone-filter{flex:1 1 120px;min-width:0;max-width:260px;padding:3px 8px;border-radius:5px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font-family:inherit;font-size:11.5px}
.rclone-filter:focus{outline:none;border-color:var(--dsw-alias-brand-primary)}
.rclone-stats{flex:none;font-size:11px;color:var(--dsw-alias-label-secondary);white-space:nowrap}
.rclone-usage{flex:none;display:inline-flex;align-items:center;gap:6px;margin-left:auto;min-width:0;font-size:11px;color:var(--dsw-alias-label-secondary)}
.rclone-usage-text{white-space:nowrap}
.rclone-usage-track{flex:0 0 56px;height:5px;border-radius:3px;background:var(--dsw-alias-bg-layer-2);overflow:hidden}
.rclone-usage-track i{display:block;height:100%;border-radius:3px;background:var(--dsw-alias-brand-primary)}
.rclone-compact .rclone-usage-text{display:none}
.rclone-compact .rclone-stats{display:none}
.rclone-list-head,.rclone-item{display:grid;grid-template-columns:20px minmax(0,1fr) 84px 108px;gap:8px;align-items:center}
.rclone-list-head{flex:none;padding:0 12px;min-height:26px;border-bottom:.5px solid var(--dsw-alias-border-l1);font-size:10.5px;color:var(--dsw-alias-label-secondary);background:var(--dsw-alias-bg-base)}
.rclone-sort{display:inline-flex;align-items:center;gap:3px;border:none;background:none;color:inherit;font:inherit;cursor:pointer;padding:2px 4px;border-radius:4px;min-width:0}
.rclone-sort:hover{background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary)}
.rclone-sort.cur{color:var(--dsw-alias-label-primary)}
.rclone-head-size,.rclone-head-date{justify-self:end}
.rclone-sort-arrow{font-size:9px;opacity:.8}
.rclone-list{flex:1 1 auto;min-height:0;overflow:auto}
.rclone-item{min-height:34px;padding:0 12px;border-bottom:.5px solid var(--dsw-alias-border-l1);color:var(--dsw-alias-label-primary);font:inherit;text-align:left;min-width:0}
.rclone-item:hover{background:var(--dsw-alias-interactive-bg-hover, var(--dsw-alias-bg-layer-2))}
.rclone-item-open{display:flex;align-items:center;gap:7px;min-width:0;border:none;background:none;color:inherit;font:inherit;text-align:left;padding:4px 0;cursor:pointer}
.rclone-item-open:hover{color:var(--dsw-alias-label-primary)}
.rclone-item-open:focus-visible{outline:1px solid var(--dsw-alias-brand-primary);outline-offset:1px}
.rclone-item-static{cursor:default}
.rclone-select-cell{display:flex;align-items:center;justify-content:center;min-width:0}
.rclone-select-cell input{width:14px;height:14px;margin:0;accent-color:var(--dsw-alias-brand-primary);cursor:pointer}
.rclone-item-text{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px}
.rclone-folder-icon{flex:0 0 auto;display:inline-flex;color:var(--dsw-alias-brand-primary);opacity:.9}
.rclone-file-icon{flex:0 0 auto;display:inline-flex;color:var(--dsw-alias-label-secondary)}
.rclone-item-size,.rclone-item-date{justify-self:end;font-size:10.5px;color:var(--dsw-alias-label-secondary);font-family:ui-monospace,monospace;white-space:nowrap}
.rclone-compact .rclone-list-head,.rclone-compact .rclone-item{grid-template-columns:20px minmax(0,1fr) 76px}
.rclone-compact .rclone-head-date,.rclone-compact .rclone-item-date{display:none}
.rclone-foot{flex:none;padding:5px 12px;border-top:.5px solid var(--dsw-alias-border-l1);color:var(--dsw-alias-label-secondary);font-size:10.5px;opacity:.85;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.rclone-msg{flex:1 1 auto;min-height:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:8px;text-align:center;padding:20px 16px}
.rclone-msg h2{margin:0;font-size:14px;font-weight:600;color:var(--dsw-alias-label-primary)}
.rclone-error-title{color:var(--dsw-alias-state-error-primary)!important}
.rclone-sub{color:var(--dsw-alias-label-secondary);font-size:11.5px;max-width:36em}
.rclone-path{font-family:ui-monospace,monospace;font-size:11px;color:var(--dsw-alias-brand-primary);word-break:break-all}
.rclone-error{color:var(--dsw-alias-state-error-primary);font-size:11.5px;max-width:36em;word-break:break-word}
.rclone-primary{padding:5px 14px;border-radius:6px;border:1px solid var(--dsw-alias-brand-primary);background:var(--dsw-alias-brand-primary);color:var(--dsw-alias-bg-base);font-size:12px;cursor:pointer}
.rclone-primary:hover{filter:brightness(1.06)}
.rclone-secondary{padding:5px 12px;border-radius:6px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font-size:12px;cursor:pointer}
.rclone-secondary:hover{background:var(--dsw-alias-bg-layer-2)}
.rclone-recover{display:flex;flex-wrap:wrap;align-items:center;justify-content:center;gap:6px;width:100%;max-width:540px}
.rclone-recover .rclone-pathinput{flex:1 1 260px}
.rclone-recover-actions{display:flex;gap:8px;justify-content:center}
.rclone-spinner{width:24px;height:24px;border-radius:50%;border:3px solid var(--dsw-alias-border-l1);border-top-color:var(--dsw-alias-brand-primary);animation:rclone-spin .8s linear infinite}
@keyframes rclone-spin{to{transform:rotate(360deg)}}
.rclone-toast{position:absolute;left:50%;bottom:14px;transform:translateX(-50%);max-width:86%;background:var(--dsw-alias-bg-overlay);border:1px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-primary);padding:5px 10px;border-radius:6px;font-size:11px;overflow-wrap:anywhere;text-align:center;z-index:1100;box-shadow:0 4px 14px rgba(0,0,0,.18)}
.rclone-tab-title{display:inline-flex;align-items:center;gap:4px;font-size:12px}

.rclone-main-page{height:100%}
.rclone-main-layout{flex:1 1 auto;min-height:0;min-width:0;display:flex;flex-direction:row}
.rclone-main-side{flex:0 0 232px;min-width:0;display:flex;flex-direction:column;border-right:.5px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-base)}
.rclone-compact .rclone-main-side{flex-basis:190px}
.rclone-side-scroll{flex:1 1 auto;min-height:0;overflow:auto;padding:10px 8px 16px}
.rclone-side-section{margin-bottom:16px}
.rclone-side-section h3{margin:0 0 6px;padding:0 4px;font-size:10.5px;text-transform:uppercase;letter-spacing:.08em;color:var(--dsw-alias-label-secondary);font-weight:600}
.rclone-side-remote.active{background:var(--dsw-alias-bg-layer-2)}
.rclone-side-empty{padding:4px 8px;text-align:left}
.rclone-main-pane{flex:1 1 auto;min-width:0;min-height:0;display:flex;flex-direction:column}
.rclone-actionbar{flex:none;display:flex;flex-wrap:wrap;align-items:center;gap:4px;padding:5px 12px;border-bottom:.5px solid var(--dsw-alias-border-l1);min-width:0}
.rclone-action{flex:0 0 auto;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);border-radius:5px;padding:2px 8px;font-family:inherit;font-size:11px;line-height:18px;cursor:pointer;white-space:nowrap}
.rclone-action:hover:not(:disabled){background:var(--dsw-alias-bg-layer-2)}
.rclone-action:disabled{opacity:.4;cursor:default}
.rclone-action-danger{color:var(--dsw-alias-state-error-primary);border-color:var(--dsw-alias-state-error-primary)}
.rclone-action-sep{flex:0 0 1px;height:16px;background:var(--dsw-alias-border-l1);margin:0 3px}
.rclone-selected-count{flex:0 0 auto;font-size:11px;color:var(--dsw-alias-label-secondary);white-space:nowrap;padding:0 2px}
.rclone-hidden-input{position:absolute;left:-9999px;width:1px;height:1px;opacity:0;overflow:hidden}
.rclone-modal-backdrop{position:fixed;inset:0;z-index:1000;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,.42);padding:20px}
.rclone-modal{width:min(540px,100%);max-height:min(86vh,780px);overflow:auto;display:flex;flex-direction:column;background:var(--dsw-alias-bg-base);border:1px solid var(--dsw-alias-border-l2);border-radius:10px;box-shadow:0 14px 40px rgba(0,0,0,.3);color:var(--dsw-alias-label-primary)}
.rclone-modal-head{position:sticky;top:0;z-index:1;display:flex;align-items:center;justify-content:space-between;gap:12px;padding:10px 14px;border-bottom:.5px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-base)}
.rclone-modal-head h2{margin:0;font-size:14px;font-weight:600}
.rclone-modal-body{padding:12px 14px 16px;min-height:0}
.rclone-form{display:flex;flex-direction:column;gap:10px}
.rclone-field-label{font-size:12px;color:var(--dsw-alias-label-primary)}
.rclone-text-input,.rclone-select{box-sizing:border-box;width:100%;height:32px;padding:0 8px;border-radius:6px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font-family:inherit;font-size:12px}
.rclone-select{height:32px}
.rclone-text-input:focus,.rclone-select:focus{outline:none;border-color:var(--dsw-alias-brand-primary)}
.rclone-text-input:disabled,.rclone-select:disabled{opacity:.6}
.rclone-text-input::placeholder{color:var(--dsw-alias-label-secondary);opacity:.8}
.rclone-modal-text{font-size:12px;color:var(--dsw-alias-label-secondary);line-height:1.5;word-break:break-word}
.rclone-modal-actions{display:flex;justify-content:flex-end;gap:8px;flex-wrap:wrap;padding-top:4px}
.rclone-primary.rclone-danger{background:var(--dsw-alias-state-error-primary);border-color:var(--dsw-alias-state-error-primary)}
.rclone-dialog-section{margin:6px 0 0;font-size:10.5px;text-transform:uppercase;letter-spacing:.08em;color:var(--dsw-alias-label-secondary);font-weight:600}
.rclone-checkbox-row{display:flex;align-items:center;gap:6px;font-size:12px;cursor:pointer}
.rclone-mount-list{display:flex;flex-direction:column;gap:4px;max-height:200px;overflow:auto}
.rclone-mount-row{display:flex;align-items:center;gap:8px;padding:6px 8px;border:1px solid var(--dsw-alias-border-l1);border-radius:6px;min-width:0}
.rclone-mount-main{flex:1 1 auto;min-width:0;display:flex;flex-direction:column;gap:2px}
.rclone-mount-source{display:flex;align-items:center;gap:6px;font-size:11.5px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.rclone-mount-target{font-size:10.5px;color:var(--dsw-alias-label-secondary);font-family:ui-monospace,monospace;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.rclone-settings{display:flex;flex-direction:column;gap:10px;width:100%;min-width:0;color:var(--dsw-alias-label-primary)}
.rclone-settings-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;flex-wrap:wrap}
.rclone-settings-title{margin:0 0 4px;font-size:15px;font-weight:600}
.rclone-settings-help{font-size:11.5px;line-height:1.45;color:var(--dsw-alias-label-secondary);word-break:break-word}
.rclone-settings-info{display:flex;flex-direction:column;gap:3px;font-size:11px;color:var(--dsw-alias-label-secondary);background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l1);border-radius:6px;padding:8px 10px;min-width:0}
.rclone-settings-info-key{color:var(--dsw-alias-label-primary);font-weight:500;margin-right:4px}
.rclone-settings-code{font-family:ui-monospace,monospace;word-break:break-all}
.rclone-settings-message{font-size:12px;padding:6px 8px;border-radius:6px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1);word-break:break-word}
.rclone-settings-error{color:var(--dsw-alias-state-error-primary);border-color:var(--dsw-alias-state-error-primary)}
.rclone-settings-success{color:var(--dsw-alias-state-success-primary, var(--dsw-alias-brand-primary))}
.rclone-settings-remotes{display:flex;flex-direction:column;gap:2px}
.rclone-settings-remote{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:6px 8px;border-bottom:.5px solid var(--dsw-alias-border-l1);min-width:0;flex-wrap:wrap}
.rclone-settings-remote-main{display:flex;align-items:center;gap:6px;min-width:0;flex:1 1 auto}
.rclone-settings-remote-name{font-size:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.rclone-settings-remote-actions,.rclone-settings-confirm{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.rclone-settings-confirm{font-size:11.5px;color:var(--dsw-alias-state-error-primary)}
.rclone-settings-editor{display:flex;flex-direction:column;gap:8px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;padding:10px 12px;background:var(--dsw-alias-bg-layer-1);min-width:0}
.rclone-settings-editor-title{margin:0;font-size:13px;font-weight:600}
.rclone-settings-field{display:flex;flex-direction:column;gap:4px;min-width:0}
.rclone-settings-label{font-size:11.5px;color:var(--dsw-alias-label-primary);font-family:ui-monospace,monospace}
.rclone-required{color:var(--dsw-alias-state-error-primary)}
.rclone-settings-readonly{font-size:11.5px;color:var(--dsw-alias-label-secondary)}
.rclone-settings-subhead{margin-top:4px;font-size:10.5px;text-transform:uppercase;letter-spacing:.08em;color:var(--dsw-alias-label-secondary);font-weight:600}
.rclone-settings-custom-row{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1.4fr) auto;gap:6px;align-items:center}
.rclone-settings-foot{font-size:11px;color:var(--dsw-alias-label-secondary);line-height:1.45}
.rclone-settings .rclone-primary,.rclone-settings .rclone-secondary{font-size:12px}
.rclone-settings .rclone-secondary{padding:4px 10px}
@media (prefers-reduced-motion: reduce){.rclone-spinner{animation-duration:2.4s}}
`

    // ── dictionaries ────────────────────────────────────────────────────────

    const zh = {
      tabTitle: 'rclone 存储',
      cardDesc: '浏览远程文件：直达路径、收藏夹、配额',
      homeTitle: '远程存储',
      favorites: '收藏夹',
      remotes: '远程存储',
      loading: '读取中…',
      noRemotes: '尚未配置 rclone 远程存储',
      listError: '无法列出目录',
      listErrorHint: '在下面输入有权限的目录，或返回收藏夹进入。',
      homePathPlaceholder: '输入 remote:bucket/folder',
      openPath: '打开',
      backHome: '返回首页',
      up: '上一级',
      sortBy: '按 {name} 排序',
      retry: '重试',
      refresh: '刷新',
      pathLabel: '路径',
      pathButton: '路径',
      goToPath: '跳转到路径',
      pathPlaceholder: '输入路径，如 bucket/folder 或 remote:bucket/folder',
      remoteRoot: '远程存储根目录',
      favorite: '收藏当前目录',
      unfavorite: '取消收藏',
      removeFavorite: '移除收藏 {name}',
      favoriteAdded: '已加入收藏夹',
      favoriteRemoved: '已取消收藏',
      name: '名称',
      size: '大小',
      modified: '修改时间',
      entriesCount: '{n} 项',
      emptyFolder: '此目录为空',
      noItemsMatch: '没有匹配的项目',
      filterPlaceholder: '筛选当前目录…',
      unknownPath: '无法识别路径：{path}',
      openInMain: '在主面板打开',
      usedOfTotal: '已用 {used} / {total}',
      usedOnly: '已用 {used}',
      totalOnly: '总计 {total}',
      usageTitle: '配额来自 rclone about',
      footHint: '点击文件夹进入 · ↑ / Esc 返回上一级 · 路径按钮可直达任意目录',
      footHintSidebar: '点击进入 · ↑ / Esc 返回上一级 · 路径按钮直达目录',
      invalidName: "名称不能为空，也不能包含 / 或 \\",
      folderCreated: "文件夹已创建",
      deletedCount: "已删除 {n} 项",
      deleteFailed: "删除失败：{message}",
      renamed: "已重命名",
      transferFailed: "传输失败：{message}",
      copiedCount: "已复制 {n} 项",
      movedCount: "已移动 {n} 项",
      uploadedCount: "已上传 {n} 个文件",
      uploadFailed: "上传失败：{message}",
      noFavorites: "暂无收藏",
      mainEmptyTitle: "选择一个远程开始浏览",
      mainEmptyHint: "从左侧选择远程或收藏夹，或点击顶栏的「路径」按钮直接输入 remote:bucket/folder。",
      close: "关闭",
      cancel: "取消",
      confirm: "确定",
      copyToTitle: "复制到",
      moveToTitle: "移动到",
      destRemote: "目标远程",
      destPath: "目标目录",
      destPathPlaceholder: "目录路径，留空表示远程根目录",
      transferOne: "将 {name} 传到目标目录",
      transferMany: "将 {n} 项传到目标目录",
      copy: "复制",
      move: "移动",
      mountNeedFields: "请选择远程并填写挂载点",
      mountTitle: "挂载",
      mountHelp: "把远程目录挂载到本地空目录；挂载随 DSH 宿主运行，重启后需要重新挂载。",
      activeMounts: "当前挂载",
      noMounts: "没有活动挂载",
      readOnly: "只读",
      unmount: "卸载",
      newMount: "新建挂载",
      mountRemote: "远程",
      mountPath: "远程目录",
      mountPoint: "本地挂载点",
      mountPointPlaceholder: "/home/you/mnt/remote 或 ~/mnt/remote",
      mountReadOnly: "只读挂载",
      mounting: "挂载中…",
      mount: "挂载",
      newFolder: "新建文件夹",
      newFolderLabel: "文件夹名称",
      folderNamePlaceholder: "输入文件夹名称",
      create: "创建",
      rename: "重命名",
      newNameLabel: "新名称",
      renameConfirm: "重命名",
      deleteTitle: "删除",
      deleteConfirm: "删除",
      deleteOneConfirm: "确定删除「{name}」吗？此操作不可恢复。",
      deleteManyConfirm: "确定删除所选的 {n} 项吗？此操作不可恢复。",
      uploading: "上传中…",
      upload: "上传",
      selectedCount: "已选 {n} 项",
      downloadFolderUnsupported: "文件夹不能直接下载",
      download: "下载",
      delete: "删除",
      clearSelection: "取消选择",
      selectAll: "全选当前目录",
      selectItem: "选择 {name}",
      remoteNameRequired: "请输入远程名称",
      remoteTypeRequired: "请选择远程类型",
      noChanges: "没有需要保存的修改",
      configSaved: "已保存远程配置",
      configDeleted: "已删除远程",
      newRemote: "新建远程",
      editRemote: "编辑远程 {name}",
      remoteName: "名称",
      remoteNamePlaceholder: "例如 my-s3",
      remoteType: "类型",
      chooseType: "选择后端类型",
      remoteTypePlaceholder: "例如 s3",
      remoteOptions: "配置项",
      optionKey: "字段名",
      optionValue: "值",
      remove: "移除",
      addField: "添加字段",
      saving: "保存中…",
      save: "保存",
      settingsTitle: "rclone 远程配置",
      settingsHelp: "直接编辑 rclone 的远程配置；保存会让 Explorer 立刻看到变化。前端只展示非高级选项，留空的项交给 rclone 默认值。",
      configFile: "配置文件",
      executable: "rclone",
      dataDir: "数据目录",
      confirmDeleteRemote: "删除远程「{name}」？",
      edit: "编辑",
      settingsFoot: "远程配置写入 rclone 配置文件；收藏夹与最近访问位置保存在数据目录。",
      settingsNav: "rclone 配置",
      renameSingleOnly: "重命名只支持选中一项",
      confirmUnmount: "确认卸载？",
      unmountConfirm: "卸载",
    }

    const en = {
      tabTitle: 'rclone storage',
      cardDesc: 'Browse remotes: jump to a path, favorites, quota',
      homeTitle: 'Remote storages',
      favorites: 'Favorites',
      remotes: 'Remotes',
      loading: 'Loading…',
      noRemotes: 'No rclone remotes are configured',
      listError: 'Unable to list this folder',
      listErrorHint: 'Enter a folder you can access below, or go back to favorites.',
      homePathPlaceholder: 'Enter remote:bucket/folder',
      openPath: 'Open',
      backHome: 'Home',
      up: 'Up one level',
      sortBy: 'Sort by {name}',
      retry: 'Retry',
      refresh: 'Refresh',
      pathLabel: 'Path',
      pathButton: 'Path',
      goToPath: 'Go to path',
      pathPlaceholder: 'Enter a path, e.g. bucket/folder or remote:bucket/folder',
      remoteRoot: 'Remote root',
      favorite: 'Favorite current folder',
      unfavorite: 'Remove from favorites',
      removeFavorite: 'Remove {name} from favorites',
      favoriteAdded: 'Added to favorites',
      favoriteRemoved: 'Removed from favorites',
      name: 'Name',
      size: 'Size',
      modified: 'Modified',
      entriesCount: '{n} items',
      emptyFolder: 'This folder is empty',
      noItemsMatch: 'No items match the filter',
      filterPlaceholder: 'Filter this folder…',
      unknownPath: 'Cannot resolve path: {path}',
      openInMain: 'Open in main panel',
      usedOfTotal: '{used} of {total} used',
      usedOnly: '{used} used',
      totalOnly: '{total} total',
      usageTitle: 'Quota from rclone about',
      footHint: 'Click a folder to open it · ↑ / Esc goes up · the Path button jumps anywhere',
      footHintSidebar: 'Click to open · ↑ / Esc goes up · the Path button jumps anywhere',
      invalidName: "Name must not be empty or contain / or \\",
      folderCreated: "Folder created",
      deletedCount: "Deleted {n} items",
      deleteFailed: "Delete failed: {message}",
      renamed: "Renamed",
      transferFailed: "Transfer failed: {message}",
      copiedCount: "Copied {n} items",
      movedCount: "Moved {n} items",
      uploadedCount: "Uploaded {n} files",
      uploadFailed: "Upload failed: {message}",
      noFavorites: "No favorites yet",
      mainEmptyTitle: "Choose a remote to start browsing",
      mainEmptyHint: "Pick a remote or favorite on the left, or use the Path button above to type remote:bucket/folder.",
      close: "Close",
      cancel: "Cancel",
      confirm: "Confirm",
      copyToTitle: "Copy to",
      moveToTitle: "Move to",
      destRemote: "Destination remote",
      destPath: "Destination folder",
      destPathPlaceholder: "Folder path; leave empty for the remote root",
      transferOne: "Send {name} to the destination folder",
      transferMany: "Send {n} items to the destination folder",
      copy: "Copy",
      move: "Move",
      mountNeedFields: "Choose a remote and enter a mount point",
      mountTitle: "Mounts",
      mountHelp: "Mount a remote folder at an empty local directory. Mounts live with the DSH Host process and must be re-created after a restart.",
      activeMounts: "Active mounts",
      noMounts: "No active mounts",
      readOnly: "read-only",
      unmount: "Unmount",
      newMount: "New mount",
      mountRemote: "Remote",
      mountPath: "Remote folder",
      mountPoint: "Local mount point",
      mountPointPlaceholder: "/home/you/mnt/remote or ~/mnt/remote",
      mountReadOnly: "Mount read-only",
      mounting: "Mounting…",
      mount: "Mount",
      newFolder: "New folder",
      newFolderLabel: "Folder name",
      folderNamePlaceholder: "Enter a folder name",
      create: "Create",
      rename: "Rename",
      newNameLabel: "New name",
      renameConfirm: "Rename",
      deleteTitle: "Delete",
      deleteConfirm: "Delete",
      deleteOneConfirm: "Delete \"{name}\"? This cannot be undone.",
      deleteManyConfirm: "Delete the {n} selected items? This cannot be undone.",
      uploading: "Uploading…",
      upload: "Upload",
      selectedCount: "{n} selected",
      downloadFolderUnsupported: "Folders cannot be downloaded directly",
      download: "Download",
      delete: "Delete",
      clearSelection: "Clear selection",
      selectAll: "Select all in this folder",
      selectItem: "Select {name}",
      remoteNameRequired: "Enter a remote name",
      remoteTypeRequired: "Choose a backend type",
      noChanges: "Nothing to save",
      configSaved: "Remote configuration saved",
      configDeleted: "Remote deleted",
      newRemote: "New remote",
      editRemote: "Edit remote {name}",
      remoteName: "Name",
      remoteNamePlaceholder: "e.g. my-s3",
      remoteType: "Type",
      chooseType: "Choose a backend type",
      remoteTypePlaceholder: "e.g. s3",
      remoteOptions: "Options",
      optionKey: "Field",
      optionValue: "Value",
      remove: "Remove",
      addField: "Add field",
      saving: "Saving…",
      save: "Save",
      settingsTitle: "rclone remote configuration",
      settingsHelp: "Edit rclone remotes directly; saving refreshes the Explorer. Only non-advanced backend options are shown; empty fields keep rclone defaults.",
      configFile: "Config file",
      executable: "rclone",
      dataDir: "Data directory",
      confirmDeleteRemote: "Delete remote \"{name}\"?",
      edit: "Edit",
      settingsFoot: "Remote configuration is written to the rclone config file; favorites and remembered locations stay in the data directory.",
      settingsNav: "rclone config",
      renameSingleOnly: "Rename works on exactly one item",
      confirmUnmount: "Unmount now?",
      unmountConfirm: "Unmount",
    }

    return {
      inject: ['slots', 'locale', 'sidebarRightTabs'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'rclone: dictionaries')
        const t = ctx.locale.bind(NS)

        /** Open the main panel, persisting and broadcasting the location. */
        const openMain = async (remote, pathValue) => {
          if (typeof remote === 'string' && remote !== '') {
            const targetPath = normalizePath(pathValue)
            try {
              await postJson('/ui-state', { last: { remote, path: targetPath } })
            } catch {
              // Still open the panel; it falls back to the last saved location.
            }
            window.dispatchEvent(new CustomEvent('dsh-rclone:open', {
              detail: { remote, path: targetPath },
            }))
          }
          const layout = ctx.get('layout')
          if (layout !== undefined) layout.selectPanel(PANEL_ID)
        }

        ctx.effect(() => ctx.sidebarRightTabs.register({
          id: TYPE_ID,
          kind: KIND,
          multiple: false,
          keepMounted: true,
          title: () => t('tabTitle'),
          guide: [{
            id: TYPE_ID,
            order: 37,
            title: () => t('tabTitle'),
            description: () => t('cardDesc'),
            icon: Glyph,
          }],
        }), 'rclone: tab type')

        ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
          name: 'sidebar.right.pane.tab',
          key: TYPE_ID,
          locale: NS,
        }, (props) => h(SidebarPanel, { ...props, t, onOpenMain: openMain }))), 'rclone: tab body')

        ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab.title', () => ctx.slots.register({
          name: 'sidebar.right.pane.tab.title',
          key: TYPE_ID,
          locale: NS,
        }, () => h(TabTitle, { t }))), 'rclone: tab title')

        ctx.effect(() => ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist',
          id: PANEL_ID,
          order: 41,
          label: () => t('tabTitle'),
        }, (owner) => h(PanelIcon, { size: owner?.size ?? 16 }))), 'rclone: sidebar entry')

        ctx.effect(() => ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main',
          key: PANEL_ID,
          locale: NS,
        }, () => h(MainPanel, { t }))), 'rclone: main panel')

        ctx.effect(() => ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: 'rclone',
          order: 70,
          locale: NS,
          label: () => t('settingsNav'),
        }, RcloneSettingsPage)), 'rclone: settings section')

        ctx.effect(() => ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
          name: 'settings.section.icon',
          id: 'rclone',
          order: 70,
        }, PanelIcon)), 'rclone: settings icon')
      },
    }
  },
})
