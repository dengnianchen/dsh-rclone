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

      const aliveRef = React.useRef(true)
      const seqRef = React.useRef(0)
      const toastTimerRef = React.useRef(null)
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
        toastTimerRef.current = setTimeout(() => setToast(null), 2600)
      }, [])

      const rememberLast = React.useCallback((remoteName, pathValue) => {
        void postJson('/ui-state', { last: { remote: remoteName, path: pathValue } }).catch(() => {})
      }, [])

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
        rememberLast(remoteName, pathValue)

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
      }, [rememberLast])

      const goHome = React.useCallback(() => {
        seqRef.current += 1
        setRemote(null)
        setPath('')
        setItems(null)
        setError(null)
        setLoading(false)
        setUsage(null)
        setQuery('')
      }, [])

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

      // Initial state load. The main panel resumes the last location; the
      // sidebar tab opens on the home view (favorites + remotes).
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
            if (mode === 'main' && payload.last && typeof payload.last.remote === 'string' && payload.last.remote !== '') {
              void load(payload.last.remote, payload.last.path ?? '')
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
      }
    }

    // ── glyphs ──────────────────────────────────────────────────────────────

    /** Plugin mark: two remote-sync arcs. */
    function Glyph({ size = 16 }) {
      return h('svg', {
        width: size, height: size, viewBox: '0 0 36 36', fill: 'none', 'aria-hidden': true,
      },
        h('path', {
          d: 'M9 14.5a10 10 0 0 1 16.8-5.3', stroke: 'currentColor', 'stroke-width': 2.8,
          'stroke-linecap': 'round',
        }),
        h('path', {
          d: 'M27 8v5h-5', stroke: 'currentColor', 'stroke-width': 2.8,
          'stroke-linecap': 'round', 'stroke-linejoin': 'round',
        }),
        h('path', {
          d: 'M27 21.5a10 10 0 0 1-16.8 5.3', stroke: 'currentColor', 'stroke-width': 2.8,
          'stroke-linecap': 'round',
        }),
        h('path', {
          d: 'M9 28v-5h5', stroke: 'currentColor', 'stroke-width': 2.8,
          'stroke-linecap': 'round', 'stroke-linejoin': 'round',
        }),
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

    function Listing({ model, t }) {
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
      return h('div', { className: 'rclone-main' },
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
        h('div', { className: 'rclone-list-head' },
          h(SortButton, { column: 'name', label: t('name'), className: 'rclone-head-name', model, t }),
          h(SortButton, { column: 'size', label: t('size'), className: 'rclone-head-size', model, t }),
          h(SortButton, { column: 'modTime', label: t('modified'), className: 'rclone-head-date', model, t }),
        ),
        h('div', { className: 'rclone-list' },
          items.length === 0
            ? h('div', { className: 'rclone-empty' },
              model.items !== null && model.items.length > 0 ? t('noItemsMatch') : t('emptyFolder'),
            )
            : items.map((item) => {
              const nameNode = h('span', { className: 'rclone-item-name' },
                item.isDir
                  ? h('span', { className: 'rclone-folder-icon' }, h(FolderGlyph))
                  : h('span', { className: 'rclone-file-icon' }, h(FileGlyph)),
                h('span', { className: 'rclone-item-text' }, item.name),
              )
              if (item.isDir) {
                return h('button', {
                  key: `${item.path}:${item.name}`,
                  type: 'button',
                  className: 'rclone-item',
                  title: item.name,
                  onClick: () => { void model.load(model.remote, joinPath(model.path, item.name)) },
                },
                  nameNode,
                  h('span', { className: 'rclone-item-size' }, '—'),
                  h('span', { className: 'rclone-item-date', title: fullTime(item.modTime) }, formatTime(item.modTime)),
                )
              }
              return h('div', {
                key: `${item.path}:${item.name}`,
                className: 'rclone-item rclone-item-file',
                title: item.name,
              },
                nameNode,
                h('span', { className: 'rclone-item-size' }, formatSize(item.size)),
                h('span', { className: 'rclone-item-date', title: fullTime(item.modTime) }, formatTime(item.modTime)),
              )
            }),
        ),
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
          const threshold = mode === 'main' ? 720 : 540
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
        if (event.key === 'Escape' || event.key === 'Backspace') {
          event.preventDefault()
          model.goUp()
        }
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
          ? h('div', { className: 'rclone-foot' }, t(mode === 'sidebar' ? 'footHintSidebar' : 'footHint'))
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
.rclone-list-head,.rclone-item{display:grid;grid-template-columns:minmax(0,1fr) 84px 108px;gap:8px;align-items:center}
.rclone-list-head{flex:none;padding:0 12px;min-height:26px;border-bottom:.5px solid var(--dsw-alias-border-l1);font-size:10.5px;color:var(--dsw-alias-label-secondary);background:var(--dsw-alias-bg-base)}
.rclone-sort{display:inline-flex;align-items:center;gap:3px;border:none;background:none;color:inherit;font:inherit;cursor:pointer;padding:2px 4px;border-radius:4px;min-width:0}
.rclone-sort:hover{background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary)}
.rclone-sort.cur{color:var(--dsw-alias-label-primary)}
.rclone-head-size,.rclone-head-date{justify-self:end}
.rclone-sort-arrow{font-size:9px;opacity:.8}
.rclone-list{flex:1 1 auto;min-height:0;overflow:auto}
.rclone-item{width:100%;min-height:34px;padding:0 12px;border:none;border-bottom:.5px solid var(--dsw-alias-border-l1);background:none;color:var(--dsw-alias-label-primary);font:inherit;text-align:left;cursor:pointer;min-width:0}
.rclone-item:hover{background:var(--dsw-alias-interactive-bg-hover, var(--dsw-alias-bg-layer-2))}
.rclone-item:focus-visible{outline:1px solid var(--dsw-alias-brand-primary);outline-offset:-1px}
.rclone-item-file{cursor:default}
.rclone-item-file:hover{background:none}
.rclone-item-name{display:flex;align-items:center;gap:7px;min-width:0}
.rclone-item-text{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px}
.rclone-folder-icon{flex:0 0 auto;display:inline-flex;color:var(--dsw-alias-brand-primary);opacity:.9}
.rclone-file-icon{flex:0 0 auto;display:inline-flex;color:var(--dsw-alias-label-secondary)}
.rclone-item-size,.rclone-item-date{justify-self:end;font-size:10.5px;color:var(--dsw-alias-label-secondary);font-family:ui-monospace,monospace;white-space:nowrap}
.rclone-compact .rclone-list-head,.rclone-compact .rclone-item{grid-template-columns:minmax(0,1fr) 76px}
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
.rclone-toast{position:absolute;left:50%;bottom:14px;transform:translateX(-50%);max-width:86%;background:var(--dsw-alias-bg-overlay);border:1px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-primary);padding:5px 10px;border-radius:6px;font-size:11px;overflow-wrap:anywhere;text-align:center;z-index:9;box-shadow:0 4px 14px rgba(0,0,0,.18)}
.rclone-tab-title{display:inline-flex;align-items:center;gap:4px;font-size:12px}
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
      },
    }
  },
})
