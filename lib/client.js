/**
 * Browser half of the Totoro desktop pet.
 *
 * The pet is a single `shell.overlay` entry, so it outlives any panel switch.
 * It renders the bundled Codex-format spritesheet (8 columns x 9 animation
 * rows) with CSS background slicing, follows live agent activity from the
 * Client session services, and lets the user drag, click, and resize it.
 * While a session runs it paces across the overlay with real displacement;
 * while idle it mostly rests in the idle loop, occasionally interrupted by a
 * small self-chosen quirk: a short stroll, a jump, or a rare wave. The host
 * half also fetches one poem a day (jinrishici, disk-cached with a TTL), and
 * while idle the pet shows its golden line in a bubble; clicking the bubble
 * opens the full poem, whose footer carries when that copy was fetched and a
 * control that fetches a fresh one.
 *
 * Both slot entries (the floating pet and the Settings section) read one
 * module-level store through `useSyncExternalStore`, so a config change in
 * Settings reaches the pet immediately. That store is the only place that
 * talks to the host half's `/dsh-pet-totoro` routes.
 */
window.__ModuleLoader__.load({
  id: 'dsh-pet-totoro',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } = React

    // Host primitives shared with the native settings pages. The web shell's
    // module table seeds this package (dsh-web-frontend `qJ()`), and the lazy
    // CJS `require` handed to factories resolves seed words first, so plugins
    // can reuse the same Switch/Button the built-in pages render.
    const { Switch, Button } = require('@deepseek-ai/dsh-client-ui-primitives')

    const NS = 'dsh-pet-totoro'
    const BASE = '/dsh-pet-totoro'

    /** Codex sprite protocol: cell geometry and the animation row of each pose. */
    const FRAME_WIDTH = 192
    const FRAME_HEIGHT = 208
    const COLUMNS = 8
    const ROWS = 9

    /**
     * Row and per-frame duration of every animation, following the Codex
     * 8-column protocol the spritesheet is authored against.
     */
    const ANIMATIONS = {
      idle: { row: 0, durations: [280, 110, 110, 140, 140, 320] },
      'running-right': { row: 1, durations: [120, 120, 120, 120, 120, 120, 120, 220] },
      'running-left': { row: 2, durations: [120, 120, 120, 120, 120, 120, 120, 220] },
      waving: { row: 3, durations: [140, 140, 140, 280] },
      jumping: { row: 4, durations: [140, 140, 140, 140, 280] },
      failed: { row: 5, durations: [140, 140, 140, 140, 140, 140, 140, 240] },
      waiting: { row: 6, durations: [150, 150, 150, 150, 150, 260] },
      running: { row: 7, durations: [120, 120, 120, 120, 120, 220] },
      review: { row: 8, durations: [150, 150, 150, 150, 150, 280] },
    }

    /** The pose when no session reports anything. */
    const IDLE_ACTIVITY = { pose: 'idle', text: '' }

    /** Placement used until the user drags the pet somewhere else. */
    const DEFAULT_POSITION = { x: 0.86, y: 0.82 }

    /**
     * How long a single click waits before waving. A second click inside this
     * window is a double click, which jumps instead; without the delay the first
     * click of a double click would wave and both gestures would look alike.
     */
    const DOUBLE_CLICK_MS = 260

    /**
     * Working-state walk. The pet paces with real displacement like the idle
     * stroll: one leg out, a short `idle` beat to turn around, one leg back.
     * The turn is an `idle` beat so the reversal reads as a transition instead
     * of a mirrored jump cut.
     */
    const WORK_TURN_MS = 400
    /** One working pass, in sprite widths; clipped to the room at an edge. */
    const WORK_LEG_MIN_CELLS = 1.5
    const WORK_LEG_MAX_CELLS = 3.5
    /**
     * How far the working walk may stray from the pet's placement, per side,
     * in sprite widths. This caps the visible movement range independently of
     * the leg length, and keeps the pet near where the user put it.
     */
    const WORK_RANGE_CELLS = 1.5

    /**
     * Idle quirks. The pet holds the plain idle loop for a random 9–20 s, then
     * plays one small self-chosen action — mostly a short stroll, occasionally
     * a jump, and rarely a wave — before resting again. Weights keep idle art
     * dominant, as the stroll reuses rows 1/2 rather than the row-7 walk.
     */
    const IDLE_QUIRK_MIN_MS = 9000
    const IDLE_QUIRK_MAX_MS = 20000
    const IDLE_STROLL_WEIGHT = 6
    const IDLE_JUMP_WEIGHT = 3
    const IDLE_WAVE_WEIGHT = 1
    /**
     * Pixels per second at the 120 px reference size, scaled with the pet.
     * Shared by the working walk and the idle stroll so both read as the same
     * gait; the rows animate at nearly the same cadence.
     */
    const WALK_SPEED = 26
    /** A stroll is 1–2 cell widths of the pet's own size, in either direction. */
    const IDLE_STROLL_MIN_CELLS = 1
    const IDLE_STROLL_MAX_CELLS = 2
    const IDLE_STROLL_TICK_MS = 1000 / 60

    /**
     * Daily poem bubble. During an idle stretch the bubble appears after a
     * random 30–75 s gap, holds the golden line for a random 20–45 s, then
     * hides again; a drag, a gesture, a quirk, or real agent activity retracts
     * it at once. Clicking the bubble expands the full poem, which stays
     * until it is clicked again. Each appearance and each hide re-reads
     * `/api/poem`, so the host's TTL-expired cache is refreshed in the
     * background and the next bubble shows the new content.
     */
    const POEM_APPEAR_MIN_MS = 30000
    const POEM_APPEAR_MAX_MS = 75000
    const POEM_HOLD_MIN_MS = 20000
    const POEM_HOLD_MAX_MS = 45000
    /** Slow retry while no poem has arrived yet, e.g. the host was down. */
    const POEM_RETRY_MS = 60000

    /** Total playback time of one animation row, from its frame durations. */
    const animationDuration = (pose) => (ANIMATIONS[pose] ?? ANIMATIONS.idle).durations.reduce((sum, duration) => sum + duration, 0)

    const DICT = {
      zh: {
        'pet.label': '{name}，{status}；拖动移动，单击招手，双击跳跃',
        'settings.title': '桌宠',
        'settings.heading': 'Totoro 桌宠',
        'settings.description': '把一只 Totoro 放在界面上，跟随 Agent 的工作状态做动作。',
        'settings.visible': '显示桌宠',
        'settings.visibleHint': '关闭后桌宠隐藏，位置和大小仍会保留。',
        'settings.size': '大小',
        'settings.sizeHint': '像素宽度，范围 64–224。',
        'settings.position': '位置',
        'settings.positionHint': '拖动桌宠即可移动，位置会随配置保存。',
        'settings.reset': '回到右下角',
        'settings.resetDone': '已重置位置',
        'settings.loading': '正在加载桌宠…',
        'settings.error': '桌宠资源加载失败：{message}',
        'settings.saveError': '配置保存失败：{message}',
        'status.idle': '待机中',
        'status.running': '正在工作',
        'status.waiting': '等待你处理',
        'status.review': '已完成，待你查看',
        'poem.updated': '更新于 {time}',
        'poem.updatedUnknown': '更新时间未知',
        'poem.refresh': '获取最新诗词',
      },
      en: {
        'pet.label': '{name}, {status}; drag to move, click to wave, double-click to jump',
        'settings.title': 'Pet',
        'settings.heading': 'Totoro desktop pet',
        'settings.description': 'Keeps a Totoro on screen and animates it with your agent activity.',
        'settings.visible': 'Show the pet',
        'settings.visibleHint': 'Hiding keeps its saved size and position.',
        'settings.size': 'Size',
        'settings.sizeHint': 'Pixel width, 64–224.',
        'settings.position': 'Position',
        'settings.positionHint': 'Drag the pet to move it; the position is saved with your config.',
        'settings.reset': 'Reset to bottom right',
        'settings.resetDone': 'Position reset',
        'settings.loading': 'Loading the pet…',
        'settings.error': 'Could not load the pet asset: {message}',
        'settings.saveError': 'Could not save the config: {message}',
        'status.idle': 'Idle',
        'status.running': 'Working',
        'status.waiting': 'Waiting for you',
        'status.review': 'Finished, ready to review',
        'poem.updated': 'Updated {time}',
        'poem.updatedUnknown': 'Update time unknown',
        'poem.refresh': 'Fetch the latest poem',
      },
    }

    /**
     * Render a poem's fetch stamp for the expanded bubble. Seconds are noise
     * on a once-a-day fetch, so only the local date and clock time are shown.
     * @param stamp - Epoch milliseconds, or `null` when the host had none.
     * @param language - The resolved language tag.
     * @returns A short local date and time, or `''` without a usable stamp.
     */
    function formatStamp(stamp, language) {
      if (typeof stamp !== 'number' || !Number.isFinite(stamp)) return ''
      const date = new Date(stamp)
      if (Number.isNaN(date.getTime())) return ''
      return date.toLocaleString(language === 'zh' ? 'zh-CN' : 'en-US', {
        month: 'numeric',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      })
    }

    /**
     * Resolve the UI language from the host locale service.
     * @param ctx - The Client plugin context.
     * @returns `'zh'` or `'en'`.
     */
    function languageOf(ctx) {
      const active = ctx.locale?.getSnapshot?.()?.active
      return typeof active === 'string' && active.toLowerCase().startsWith('zh') ? 'zh' : 'en'
    }

    /**
     * Build a translator for one language.
     * @param language - The resolved language tag.
     * @returns A `t(key, params)` function.
     */
    function translator(language) {
      const table = DICT[language] ?? DICT.en
      return (key, params) => {
        const template = table[key] ?? DICT.en[key] ?? key
        if (!params) return template
        return template.replace(/\{(\w+)\}/g, (match, name) => (name in params ? String(params[name]) : match))
      }
    }

    /**
     * Whether an unread completion on this session is one the user can
     * actually see and clear in the sidebar. The status stream also carries
     * rows the sidebar never renders — subagent sessions (`origin:
     * "subagent"`, folded into a counter on their parent row) and stale ids
     * the session list has already dropped — and a flag on those can never be
     * cleared by viewing a session, so it must not drive the pet. Archived
     * sessions are hidden behind the archive filter, so they count only when
     * that filter is unknown (no workspace list).
     * @param id - Session id keying the status row.
     * @param list - The `sessions.list` snapshot, when available.
     * @param archived - Archived ids as a Set (older clients) or array (0.3).
     * @returns Whether the unread completion is user-visible.
     */
    function isReviewable(id, list, archived) {
      const row = list?.byId?.[id]
      if (row === undefined) return false
      // The sidebar hides both child-agent and side-conversation rows. Their
      // completion flags cannot be cleared by selecting a visible parent row.
      if (row.origin === 'subagent' || row.origin === 'side') return false
      // 0.3's Workspace snapshot exposes the archive set as an array; accept a
      // Set too so older snapshots and test fixtures keep working.
      if (archived === undefined || archived === null) return true
      if (typeof archived.has === 'function') return !archived.has(id)
      if (typeof archived.includes === 'function') return !archived.includes(id)
      return true
    }

    /**
     * Reduce the harness session status map to the pet's pose.
     *
     * Only states the harness actually publishes are used, so the pet never
     * claims a status no session has: a pending interaction wins over a
     * running session, which wins over an unread completion. An unread
     * completion only counts when the session is one the sidebar can show
     * (`isReviewable`), otherwise the pet would sit in `review` on flags no
     * amount of viewing can clear.
     * @param statuses - The `uiSession.sessionStatus` snapshot map.
     * @param list - The `sessions.list` snapshot, when available.
     * @param archived - Archived ids as a Set (older clients) or array (0.3).
     * @returns An activity object with a pose and a status translation key.
     */
    function reduceActivity(statuses, list, archived) {
      const rows = [...(statuses?.entries?.() ?? [])]
      if (rows.some(([, row]) => row?.pendingInteraction !== undefined)) return { pose: 'waiting', text: 'status.waiting' }
      if (rows.some(([, row]) => row?.running === true)) return { pose: 'running', text: 'status.running' }
      if (rows.some(([id, row]) => row?.completionUnread === true && isReviewable(id, list, archived))) return { pose: 'review', text: 'status.review' }
      return IDLE_ACTIVITY
    }

    /**
     * The shared pet store: one fetch of the host state, one session-status
     * subscription, and one save path, read by both slot entries.
     */
    function createStore() {
      let state = { status: 'loading', pet: null, config: null, error: '', saveError: '', activity: IDLE_ACTIVITY, poem: null, fetchedAt: null }
      const listeners = new Set()
      let started = false

      const publish = (patch) => {
        state = { ...state, ...patch }
        for (const listener of listeners) listener()
      }

      const load = async () => {
        try {
          const response = await fetch(`${BASE}/api/state`, { headers: { accept: 'application/json' } })
          if (!response.ok) throw new Error(`HTTP ${response.status}`)
          const payload = await response.json()
          publish({ status: 'ready', pet: payload.pet, config: payload.config, error: '' })
        } catch (error) {
          publish({ status: 'error', error: error instanceof Error ? error.message : String(error) })
        }
      }

      /**
       * Fetch the current poem. The host half answers from its disk cache at
       * once and refreshes that cache in the background once its TTL has
       * passed, so this is cheap and safe to call at every bubble appearance
       * and hide; overlapping calls share one fetch. Unchanged content is not
       * republished — a new object identity alone would restart the bubble's
       * timers for no visible reason. The fetch stamp rides a separate field
       * for that reason: a refresh that returns the same poem still has a new
       * stamp to show in the expanded view.
       * @param force - Ask the host to skip its TTL and wait for the network.
       * A forced call is never answered by a read already in flight, whose
       * response would be the cached poem the caller asked to bypass.
       */
      let poemFetch = null
      let poemArrived = false
      let poemRetryTimer = 0
      let poemSeen = ''
      // Poem content without its stamp, which changes on every refresh.
      const poemSignature = (poem) => (poem === null ? '' : JSON.stringify({ ...poem, fetchedAt: 0 }))
      const refreshPoem = (force = false) => {
        if (poemFetch !== null) return force ? poemFetch.then(() => refreshPoem(true)) : poemFetch
        poemFetch = (async () => {
          try {
            const response = await fetch(force ? `${BASE}/api/poem?fresh=1` : `${BASE}/api/poem`, { headers: { accept: 'application/json' } })
            if (!response.ok) throw new Error(`HTTP ${response.status}`)
            const payload = await response.json()
            const poem = payload.poem ?? null
            poemArrived = poem !== null
            const patch = {}
            const signature = poemSignature(poem)
            if (signature !== poemSeen) {
              poemSeen = signature
              patch.poem = poem
            }
            // The host states the stamp on its own; older builds only carry it
            // inside the poem, so fall back to that rather than lose the time.
            const stamped = typeof payload.fetchedAt === 'number' ? payload.fetchedAt : poem?.fetchedAt
            const fetchedAt = typeof stamped === 'number' ? stamped : null
            if (fetchedAt !== state.fetchedAt) patch.fetchedAt = fetchedAt
            if (Object.keys(patch).length > 0) publish(patch)
            // A null also lands here (cache lost upstream down): re-arm the
            // retry loop so silence can never wedge until a page reload.
            refreshPoemSoon()
          } catch {
            // The host half already degrades to `{ poem: null }`; a network
            // miss just leaves the current poem (or silence) in place.
          } finally {
            poemFetch = null
          }
        })()
        return poemFetch
      }

      // Until a poem has arrived, retry slowly — the pet is silent anyway,
      // and this recovers from a host or network hiccup without a tight loop.
      const refreshPoemSoon = () => {
        if (poemArrived || poemRetryTimer !== 0) return
        poemRetryTimer = window.setTimeout(() => {
          poemRetryTimer = 0
          void refreshPoem().then(refreshPoemSoon)
        }, POEM_RETRY_MS)
      }

      return {
        subscribe(listener) {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
        getSnapshot() {
          return state
        },
        /** Start loading on first use; a repeated call is a no-op. */
        ensure() {
          if (started) return
          started = true
          void load()
          void refreshPoem().then(refreshPoemSoon)
        },
        /** Re-read the poem; overlapping calls share one fetch. */
        refreshPoem,
        /** Record the activity derived from the session status stream. */
        setActivity(activity) {
          if (activity.pose === state.activity.pose && activity.text === state.activity.text) return
          publish({ activity })
        },
        /** Optimistically apply a patch, then persist it through the host half. */
        async save(patch) {
          if (state.config) publish({ config: { ...state.config, ...patch }, saveError: '' })
          try {
            const response = await fetch(`${BASE}/api/config`, {
              method: 'POST',
              headers: { 'content-type': 'application/json', 'x-dsh-pet-totoro': '1' },
              body: JSON.stringify(patch),
            })
            if (!response.ok) throw new Error(`HTTP ${response.status}`)
            const payload = await response.json()
            publish({ config: payload.config, saveError: '' })
            return payload.config
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            publish({ saveError: message })
            throw error
          }
        },
      }
    }

    const store = createStore()

    /** Subscribe a component to the shared store. */
    function usePetState() {
      return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
    }

    /** Subscribe a component to the host language. */
    function useLanguage(ctx) {
      const subscribe = useCallback((listener) => ctx.locale?.subscribe?.(listener) ?? (() => {}), [ctx])
      const getSnapshot = useCallback(() => languageOf(ctx), [ctx])
      return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
    }

    /**
     * Render one animation cell of the spritesheet.
     *
     * The sheet is sliced by background-position, so a frame change is a style
     * write with no layout or image-decoding work.
     */
    function Sprite({ url, size, pose, animate, flip }) {
      const element = useRef(null)
      useEffect(() => {
        const node = element.current
        if (!node) return undefined
        const animation = ANIMATIONS[pose] ?? ANIMATIONS.idle
        const ratio = FRAME_HEIGHT / FRAME_WIDTH
        let frame = 0
        let last = null
        let handle = 0
        const reduced = window.matchMedia('(prefers-reduced-motion: reduce)')
        const paint = () => {
          node.style.backgroundPosition = `${-frame * size}px ${-animation.row * size * ratio}px`
        }
        paint()
        if (!animate || reduced.matches) return undefined
        const tick = (time) => {
          if (last === null || document.hidden) last = time
          if (!document.hidden && time - last >= animation.durations[frame]) {
            last = time
            frame = (frame + 1) % animation.durations.length
            paint()
          }
          handle = window.requestAnimationFrame(tick)
        }
        handle = window.requestAnimationFrame(tick)
        return () => window.cancelAnimationFrame(handle)
      }, [url, size, pose, animate])

      return h('div', {
        ref: element,
        'aria-hidden': true,
        style: {
          width: size,
          height: size * (FRAME_HEIGHT / FRAME_WIDTH),
          backgroundImage: `url("${url}")`,
          backgroundRepeat: 'no-repeat',
          backgroundSize: `${size * COLUMNS}px ${size * (FRAME_HEIGHT / FRAME_WIDTH) * ROWS}px`,
          // The `running` row is authored facing right, so a leftward pass is
          // the same art mirrored. Totoro holds no prop and its silhouette is
          // symmetric about its own center, so mirroring is safe; the cell
          // slice is unaffected because the transform wraps the whole box.
          transform: flip ? 'scaleX(-1)' : undefined,
          pointerEvents: 'none',
          flexShrink: 0,
        },
      })
    }

    /**
     * Horizontal walk driver over the pet's transient offset.
     *
     * The working walk and the idle stroll need the same three things: how much
     * room the pet has to each overlay edge, painting `base + offset` onto the
     * positioned wrapper, and an rAF chain that advances the offset at a
     * constant speed. The wrapper is placed by percentage, so the offset stays
     * transient and is never persisted by the driver; each caller decides what
     * happens when a walk ends.
     * @param wrapper - Ref on the positioned wrapper.
     * @param base - Ref on the placement the offset is measured from.
     * @param getSize - Reads the current sprite width, for the edge margin.
     */
    function createWalkDriver(wrapper, base, getSize) {
      let offset = 0
      let frame = 0
      /**
       * How far the pet may stray from its base center before touching the
       * overlay edge, per direction. The pet is placed off-center by
       * percentage, so the room is asymmetric and must not be clamped
       * symmetrically — a rightward walk from a pet parked at the right edge
       * has almost none.
       */
      const room = () => {
        const layer = wrapper.current?.closest?.('[data-shell-overlay]') ?? wrapper.current?.offsetParent
        const width = layer?.clientWidth ?? 0
        const half = getSize() / 2
        return {
          width,
          left: Math.max(0, base.current.x * width - half),
          right: Math.max(0, (1 - base.current.x) * width - half),
        }
      }
      // Part of the rAF chain, so a walk glides even when no React state
      // changes; a re-render that stomps `left` is repainted next frame. The
      // percentage comes from the base placement, never from a read of
      // `offsetLeft`, which would bake the in-flight offset into the base.
      const paint = () => {
        const node = wrapper.current
        if (!node) return
        const bounds = room()
        const x = Math.max(-bounds.left, Math.min(bounds.right, offset))
        node.style.left = `calc(${base.current.x * 100}% + ${x}px)`
      }
      const stop = () => {
        if (frame !== 0) window.cancelAnimationFrame(frame)
        frame = 0
      }
      return {
        room,
        offset: () => offset,
        /** Walk to an absolute offset, then hand over to `arrive`. */
        walk(target, speed, arrive) {
          stop()
          const way = target > offset ? 1 : -1
          let last = performance.now()
          const step = (time) => {
            if (document.hidden) {
              last = time
            } else {
              const delta = Math.min(time - last, IDLE_STROLL_TICK_MS * 4)
              last = time
              offset += (way * speed * delta) / 1000
              if ((way > 0 && offset >= target) || (way < 0 && offset <= target)) {
                offset = target
                paint()
                arrive()
                return
              }
            }
            paint()
            frame = window.requestAnimationFrame(step)
          }
          frame = window.requestAnimationFrame(step)
        },
        /** Drop any walk in flight and return to the base placement at once. */
        reset() {
          stop()
          offset = 0
          paint()
        },
        stop,
      }
    }

    /**
     * Drive the working walk: real displacement while a session reports
     * `running`.
     *
     * The pet paces around its placement — a leg out, the same 400 ms `idle`
     * beat to turn, a leg back — for as long as the agent works. The visible
     * range is capped at `WORK_RANGE_CELLS` sprite widths each side of the
     * placement (and clipped by the room left before the overlay edge); a leg
     * is 1.5–3.5 sprite widths, clipped by that range. The working row is
     * authored facing right, so the leftward pass is its mirror; the turn beat
     * and the gesture poses are never mirrored.
     *
     * The placement itself never moves. When the work session ends away from
     * home, the pet keeps walking in the working row until the transient
     * offset is back to zero, so repeated work sessions cannot accumulate a
     * drift from where the user put it.
     * @param working - Whether a session reports `running`.
     * @param dragging - True while the user drags the pet.
     * @param gesturing - True while a click gesture plays.
     * @param size - Sprite width, for leg length, range, and speed.
     * @param wrapper - Ref on the positioned wrapper.
     * @param position - The current placement; every leg measures room from it.
     * @param stopRef - Filled with a synchronous stop, so a drag can halt the
     *   rAF chain inside its pointer event instead of one frame later.
     * @returns The facing, whether the turn beat plays, and whether the walk
     *   currently owns the pose (working, or walking home after work).
     */
    function useWorkWalk(working, dragging, gesturing, size, wrapper, position, stopRef) {
      const [walk, setWalk] = useState(() => ({
        facing: Math.random() < 0.5 ? 'left' : 'right',
        turning: false,
        walking: false,
      }))
      // Mirrored through refs instead of read while scheduling, so a drag
      // updating the placement or a flag change never restarts the walk from a
      // stale closure; the effect depends on the flags and the size alone.
      const base = useRef(position)
      useEffect(() => {
        base.current = position
      }, [position])
      const sizeRef = useRef(size)
      sizeRef.current = size
      const facingRef = useRef(walk.facing)
      facingRef.current = walk.facing
      // One driver for the whole life of the pet: the offset has to survive a
      // work session ending (the pet walks home), a click gesture pausing the
      // walk, and work resuming mid-way.
      const driver = useRef(null)
      if (driver.current === null) driver.current = createWalkDriver(wrapper, base, () => sizeRef.current)
      // A pointer event must freeze the walk before the passive-effect cleanup
      // runs, or the next frame would paint the offset back over the grab snap.
      stopRef.current = driver.current.stop
      const timer = useRef(0)

      useEffect(() => {
        const motion = driver.current
        const speed = () => WALK_SPEED * (sizeRef.current / 120)
        /** Drop the walking pose without moving the pet. */
        const restPose = () => setWalk((current) => (current.walking ? { ...current, turning: false, walking: false } : current))
        window.clearTimeout(timer.current)
        motion.stop()

        if (dragging) {
          // A grab snaps the pet onto its placement; the offset goes with it so
          // the drag starts from the saved spot, not the walked one.
          motion.reset()
          restPose()
          return undefined
        }
        if (gesturing) {
          // A click gesture only pauses the walk: the offset survives, so the
          // pet resumes from where it stopped instead of jumping home.
          restPose()
          return undefined
        }
        if (!working) {
          const offset = motion.offset()
          if (Math.abs(offset) < 1) {
            motion.reset()
            restPose()
            return undefined
          }
          // Work ended away from home: keep the working row and walk back.
          const side = offset > 0 ? 'left' : 'right'
          const start = () => {
            setWalk({ facing: side, turning: false, walking: true })
            motion.walk(0, speed(), () => {
              motion.reset()
              setWalk((current) => ({ ...current, turning: false, walking: false }))
            })
          }
          if (facingRef.current === side) {
            start()
          } else {
            // Reversing goes through the idle beat, so the mirror flip lands on
            // a step exactly like a pacing leg.
            setWalk((current) => ({ ...current, turning: true, walking: true }))
            timer.current = window.setTimeout(start, WORK_TURN_MS)
          }
          return () => {
            window.clearTimeout(timer.current)
            motion.stop()
          }
        }
        // Reduced motion freezes the sprite frames (see `Sprite`), so walking
        // the pet would read as sliding; keep the plain working loop instead.
        if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return undefined
        // Excursion allowed each side of the placement, shared by every leg.
        const limit = size * WORK_RANGE_CELLS
        let stopped = false
        /** Walk one leg to `side`, then turn behind the idle beat. */
        const leg = (side) => {
          if (stopped) return
          const bounds = motion.room()
          const at = motion.offset()
          const roomFor = (way) =>
            Math.max(0, way === 'right' ? Math.min(bounds.right, limit) - at : Math.min(bounds.left, limit) + at)
          // Turning into the only side with room keeps a pet parked by an edge
          // from walking against the clamp for a whole leg.
          if (roomFor(side) < size * 0.25) side = side === 'right' ? 'left' : 'right'
          if (roomFor(side) < 1) {
            // Wedged in a window narrower than the pet: keep the working loop
            // playing in place rather than pacing into the clamp forever.
            setWalk({ facing: side, turning: true, walking: true })
            timer.current = window.setTimeout(() => leg(side === 'right' ? 'left' : 'right'), WORK_TURN_MS)
            return
          }
          setWalk({ facing: side, turning: false, walking: true })
          const distance = Math.min(
            roomFor(side),
            (WORK_LEG_MIN_CELLS + Math.random() * (WORK_LEG_MAX_CELLS - WORK_LEG_MIN_CELLS)) * size,
          )
          const way = side === 'right' ? 1 : -1
          motion.walk(at + way * distance, speed(), () => {
            // Turn through the same idle beat the idle stroll uses, so the
            // reversal reads as a transition, not a mirrored jump cut.
            setWalk({ facing: side, turning: true, walking: true })
            timer.current = window.setTimeout(() => leg(side === 'right' ? 'left' : 'right'), WORK_TURN_MS)
          })
        }
        leg(Math.random() < 0.5 ? 'left' : 'right')
        return () => {
          stopped = true
          window.clearTimeout(timer.current)
          motion.stop()
        }
      }, [working, dragging, gesturing, size])

      return walk
    }

    /**
     * Idle quirks: occasional small actions while the agent reports nothing.
     *
     * A random 9–20 s timer picks one quirk — mostly a short stroll along the
     * bottom of the window, sometimes a jump, rarely a wave — plays it out,
     * and schedules the next one. The stroll measures the room to each overlay
     * edge from the saved position, picks a direction that actually has space
     * (degrading to a jump when pinned), walks out up to 1–2 sprite widths,
     * turns through a 400 ms idle beat, and walks back to its base, so it ends
     * exactly where it started. It uses the directional rows 1/2, so it never
     * needs the mirrored row 7. The chain self-suspends whenever the pet is
     * not idle — busy with a drag, a gesture, or real agent activity — and
     * any quirk in flight is dropped at once, so the idle loop stays dominant
     * and every real signal wins.
     *
     * The walk mechanics live in `createWalkDriver`, shared with the working
     * walk: the offset is painted straight onto the wrapper's `style.left`
     * inside the rAF chain, never through React state, so no render happens
     * during a stroll; it is transient and never persisted, which keeps the
     * placement the single source of truth.
     * @param busy - True while the pet is dragged, gesturing, or non-idle.
     * @param size - Current sprite width; stroll distance and speed scale with it.
     * @param wrapper - Ref on the positioned wrapper, for the `left` writes.
     * @param baseX - The saved normalized x; every write composes with it, so
     *   ending a stroll restores the saved placement exactly, and the room to
     *   stroll in each direction is measured from it.
     * @returns The quirk pose while one plays, otherwise null.
     */
    function useIdleQuirks(busy, size, wrapper, baseX) {
      const [quirk, setQuirk] = useState(null)
      // Mirrored through an effect instead of read during render, so a drag
      // updating the position never restarts the quirk timer mid-stroll.
      const base = useRef({ x: baseX })
      useEffect(() => {
        base.current = { x: baseX }
      }, [baseX])

      useEffect(() => {
        // A quirk in flight is dropped at once, not just unscheduled: the pose
        // derivation reads `quirk` until the state clears, and without this a
        // stroll's turn beat interrupted by real activity would hold the idle
        // quirk forever and mask the real pose.
        if (busy) {
          setQuirk(null)
          return undefined
        }
        // Reduced motion freezes the sprite frames (see `Sprite`), so moving
        // the pet for a stroll would read as sliding, not walking — skip quirks.
        if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return undefined
        const driver = createWalkDriver(wrapper, base, () => size)
        const speed = WALK_SPEED * (size / 120)
        let timer = 0
        /** Drop a quirk in flight and restart the countdown from zero. */
        const rest = () => {
          setQuirk(null)
          driver.reset()
          schedule()
        }
        const schedule = () => {
          timer = window.setTimeout(pick, IDLE_QUIRK_MIN_MS + Math.random() * (IDLE_QUIRK_MAX_MS - IDLE_QUIRK_MIN_MS))
        }
        /** Play one quirk out, then rest again; heavy on strolls, light on waves. */
        const pick = () => {
          const total = IDLE_STROLL_WEIGHT + IDLE_JUMP_WEIGHT + IDLE_WAVE_WEIGHT
          const roll = Math.random() * total
          if (roll < IDLE_STROLL_WEIGHT) {
            // Choose the direction first, from the room actually available:
            // a pet parked near one edge would otherwise walk in place against
            // the clamp for seconds. With no room on either side, degrade to
            // the jump quirk instead of a pinned walk.
            const bounds = driver.room()
            const at = driver.offset()
            const roomFor = (way) => (way > 0 ? bounds.right - at : bounds.left + at)
            const minimum = size * 0.25
            let direction = Math.random() < 0.5 ? 1 : -1
            if (roomFor(direction) < minimum) direction = -direction
            if (roomFor(direction) < minimum) {
              setQuirk('jumping')
              timer = window.setTimeout(rest, animationDuration('jumping'))
              return
            }
            /**
             * The stroll is two legs — out to the far point, turn, back to the
             * base — so the pet ends where it started instead of teleporting
             * home. `driver.walk` takes the target offset and hands over.
             */
            const span = Math.min(
              roomFor(direction),
              (IDLE_STROLL_MIN_CELLS + Math.random() * (IDLE_STROLL_MAX_CELLS - IDLE_STROLL_MIN_CELLS)) * size,
            )
            setQuirk(direction > 0 ? 'running-right' : 'running-left')
            driver.walk(at + direction * span, speed, () => {
              // Turn through a 400 ms idle beat so the reversal reads as a
              // transition, not a jump cut, exactly like the working walk.
              setQuirk('idle')
              timer = window.setTimeout(() => {
                // The return leg is a walk too: without its own pose the pet
                // would slide home holding the idle frame.
                setQuirk(direction > 0 ? 'running-left' : 'running-right')
                driver.walk(0, speed, rest)
              }, WORK_TURN_MS)
            })
          } else if (roll < IDLE_STROLL_WEIGHT + IDLE_JUMP_WEIGHT) {
            setQuirk('jumping')
            timer = window.setTimeout(rest, animationDuration('jumping'))
          } else {
            setQuirk('waving')
            timer = window.setTimeout(rest, animationDuration('waving'))
          }
        }
        schedule()
        return () => {
          window.clearTimeout(timer)
          // Clear a stroll's residual offset immediately: React would keep the
          // stale inline `left` (its own computed value did not change), and a
          // drag starting right then would inherit the shift.
          driver.reset()
        }
      }, [busy, size])

      return quirk
    }

    /**
     * The floating pet: draggable, clickable, and driven by agent activity.
     *
     * It is positioned in percentages of the overlay layer, so its placement
     * survives window resizing without a resize listener.
     */
    function Pet({ pet, config, activity, poem, fetchedAt, language, t, onSave, saveError }) {
      const wrapper = useRef(null)
      const [position, setPosition] = useState(config.position ?? DEFAULT_POSITION)
      const [action, setAction] = useState(null)
      const [dragging, setDragging] = useState(false)
      // Poem bubble view: null hidden, 'quote' the golden line, 'full' the
      // whole poem. Per-bubble UI state, so it stays in the component.
      const [poemView, setPoemView] = useState(null)
      // A manual refresh waits for the network, so the button reports that it
      // is working; a same-poem answer is still a new stamp to show.
      const [refreshing, setRefreshing] = useState(false)
      const drag = useRef(null)
      const actionTimer = useRef(0)
      const clickTimer = useRef(0)
      // Epoch time of the next poem appearance; a ref so a quirk interrupting
      // the wait neither consumes it nor restarts the random gap.
      const poemDeadline = useRef(0)
      // Filled by the working walk. A drag stops the rAF chain from inside the
      // pointer event: the passive-effect cleanup lands later, and a frame in
      // between would repaint the walked offset over the grab snap.
      const stopWalk = useRef(null)

      useEffect(() => {
        setPosition(config.position ?? DEFAULT_POSITION)
      }, [config.position])

      useEffect(
        () => () => {
          window.clearTimeout(actionTimer.current)
          window.clearTimeout(clickTimer.current)
        },
        [],
      )

      /** Play a one-shot pose before falling back to the activity pose. */
      const perform = useCallback((pose) => {
        setAction(pose)
        window.clearTimeout(actionTimer.current)
        // Hold the pose for its full animation. A fixed timeout would cut the
        // last frame off any animation longer than it, so the jump would end
        // mid-air; summing the frame durations keeps the whole cycle visible.
        const animation = ANIMATIONS[pose] ?? ANIMATIONS.idle
        const total = animation.durations.reduce((sum, duration) => sum + duration, 0)
        actionTimer.current = window.setTimeout(() => setAction(null), total)
      }, [])

      // position is read through a ref, so the handler stays referentially
      // stable; React state is the single source of truth for the percentage.
      const positionRef = useRef(position)
      positionRef.current = position
      const onPointerDown = useCallback((event) => {
        if (event.button !== 0) return
        // A wave deferred by a previous click must not fire in the middle of
        // this drag, where it would briefly override the walk pose.
        window.clearTimeout(clickTimer.current)
        // Freeze the working walk first: the effect cleanup that tears it down
        // is passive, so without this a frame could repaint the walked offset
        // between the snap below and the box measurement.
        stopWalk.current?.()
        const node = wrapper.current
        if (!node) return
        // A stroll's inline `calc` offset must not leak into the drag: React
        // only resets `left` in a passive effect, after this handler has
        // measured the box, so snapping back here keeps the grab offset exact.
        node.style.left = `${positionRef.current.x * 100}%`
        // The wrapper is sized to the sprite exactly, and `left`/`top` plus
        // `translate(-50%, -50%)` position its center, so the wrapper box is
        // the pet box and one rect is enough.
        const box = node.getBoundingClientRect()
        // Normalize against the frame-wide overlay layer, never against the
        // pet's own box: the box is a fraction of the frame, so dividing by its
        // width would scale the movement up and let the pet outrun the cursor.
        const layer = node.closest('[data-shell-overlay]') ?? node.offsetParent ?? document.documentElement
        const frame = layer.getBoundingClientRect()
        if (!frame.width || !frame.height) return
        drag.current = {
          id: event.pointerId,
          moved: false,
          startX: event.clientX,
          startY: event.clientY,
          frame,
          // Offset from the cursor to the pet center when the grab started,
          // held constant so the pet tracks the pointer one-to-one.
          grabX: box.left + box.width / 2 - event.clientX,
          grabY: box.top + box.height / 2 - event.clientY,
          halfWidth: box.width / 2,
          halfHeight: box.height / 2,
          // Previous x, used to pick the walk direction from each step.
          lastX: event.clientX,
          next: null,
        }
        setDragging(true)
        node.setPointerCapture?.(event.pointerId)
      }, [])

      const onPointerMove = useCallback((event) => {
        const active = drag.current
        if (!active || active.id !== event.pointerId) return
        if (!active.moved && Math.hypot(event.clientX - active.startX, event.clientY - active.startY) < 4) return
        active.moved = true
        // Walk toward the direction the pointer is heading, as the Codex pet
        // does, so the sprite faces the way it is being dragged.
        const stepX = event.clientX - active.lastX
        if (stepX !== 0) setAction(stepX < 0 ? 'running-left' : 'running-right')
        active.lastX = event.clientX
        const { frame, halfWidth, halfHeight } = active
        const clamp = (value, min, max) => (max < min ? (min + max) / 2 : Math.min(max, Math.max(min, value)))
        const centerX = clamp(
          event.clientX + active.grabX - frame.left,
          halfWidth,
          Math.max(halfWidth, frame.width - halfWidth),
        )
        const centerY = clamp(
          event.clientY + active.grabY - frame.top,
          halfHeight,
          Math.max(halfHeight, frame.height - halfHeight),
        )
        const next = { x: centerX / frame.width, y: centerY / frame.height }
        active.next = next
        setPosition(next)
      }, [])

      const onPointerUp = useCallback(
        (event) => {
          const active = drag.current
          if (!active || active.id !== event.pointerId) return
          drag.current = null
          setDragging(false)
          setAction(null)
          wrapper.current?.releasePointerCapture?.(event.pointerId)
          if (!active.moved) {
            // Defer the wave: a second click may follow within the double-click
            // interval, and firing immediately would make the first click of a
            // double click visible as a wave, so both gestures would look alike.
            window.clearTimeout(clickTimer.current)
            clickTimer.current = window.setTimeout(() => perform('waving'), DOUBLE_CLICK_MS)
            return
          }
          if (active.next) void onSave({ position: active.next }).catch(() => {})
        },
        [onSave, perform],
      )

      /** A cancelled drag must not save or wave. */
      const onPointerCancel = useCallback((event) => {
        const active = drag.current
        if (!active || active.id !== event.pointerId) return
        drag.current = null
        setDragging(false)
        setAction(null)
        window.clearTimeout(clickTimer.current)
        wrapper.current?.releasePointerCapture?.(event.pointerId)
      }, [])

      /** Double click jumps and cancels the wave the first click scheduled. */
      const onDoubleClick = useCallback(() => {
        window.clearTimeout(clickTimer.current)
        perform('jumping')
      }, [perform])

      // The working walk is the only one with displacement. It owns the pose
      // both while the session reports `running` and while it walks back home
      // after the work ends, so the pet never covers ground showing a
      // stationary pose.
      const working = activity.pose === 'running'
      const gesturing = dragging || action !== null
      const faceWalk = useWorkWalk(working, dragging, gesturing, config.size, wrapper, position, stopWalk)
      // Idle quirks pause while dragged, gesturing, reporting real agent
      // activity, or while the working walk is still heading home — a
      // self-chosen quirk must never outrank a real signal or an unfinished
      // motion. The poem bubble counts too, in either view: it holds its ground
      // for its whole display window, and the hook re-arms once it hides again.
      const busy = gesturing || activity.pose !== 'idle' || poemView !== null || faceWalk.walking
      const quirk = useIdleQuirks(busy, config.size, wrapper, position.x)
      // A stretch of genuine idleness: no drag, no gesture, no agent work.
      // The bubble renders only inside this stretch; a drag or gesture hides
      // it without dropping it, and it comes straight back afterwards.
      const idleStretch = activity.pose === 'idle' && !dragging && action === null
      useEffect(() => {
        if (!poem) {
          // Nothing to show, so never leave a stale view behind wedging the
          // quirks behind `busy` forever.
          setPoemView((view) => (view === null ? view : null))
          return undefined
        }
        if (activity.pose !== 'idle') {
          // Real agent work: retract fully and re-arm the random gap.
          setPoemView((view) => (view === null ? view : null))
          poemDeadline.current = 0
          return undefined
        }
        if (dragging || action !== null) {
          // Drag or click gesture: freeze the bubble clock. The view
          // survives, so the bubble returns as-is once the hand is off.
          return undefined
        }
        if (poemView === 'full') return undefined
        if (poemView === 'quote') {
          // Hold the golden line for a random while — always well past the
          // 10 s floor — then hide again; quirks stay paused throughout. The
          // poem re-read rides the same expiry, so the next gap already has
          // the host's latest content without delaying the appearance.
          const timer = window.setTimeout(() => {
            void store.refreshPoem()
            setPoemView(null)
          }, POEM_HOLD_MIN_MS + Math.random() * (POEM_HOLD_MAX_MS - POEM_HOLD_MIN_MS))
          return () => window.clearTimeout(timer)
        }
        if (quirk !== null) {
          // A quirk owns the moment; the armed deadline survives it.
          return undefined
        }
        if (poemDeadline.current === 0) {
          poemDeadline.current = Date.now() + POEM_APPEAR_MIN_MS + Math.random() * (POEM_APPEAR_MAX_MS - POEM_APPEAR_MIN_MS)
        }
        const timer = window.setTimeout(() => {
          poemDeadline.current = 0
          // Re-read on the way in: the host serves its cache at once and
          // refreshes it behind this response once the TTL has passed.
          void store.refreshPoem()
          setPoemView('quote')
        }, Math.max(0, poemDeadline.current - Date.now()))
        return () => window.clearTimeout(timer)
      }, [activity.pose, action, dragging, poem, poemView, quirk])
      const stamp = formatStamp(fetchedAt, language)
      /** Ask the host for a fresh poem and show it in place of this copy. */
      const refresh = useCallback(async () => {
        setRefreshing(true)
        try {
          await store.refreshPoem(true)
        } finally {
          setRefreshing(false)
        }
      }, [])
      // Precedence: drag or gesture, then real agent activity (with its turn
      // beat), then a self-chosen quirk, then the bare idle loop.
      const pose = action ?? (faceWalk.walking ? (faceWalk.turning ? 'idle' : 'running') : (quirk ?? activity.pose))
      // Mirror only the working walking row itself. The `idle` turn beat, the
      // gesture poses, and the stroll's directional rows are authored
      // front-facing or directionally correct, so flipping them would be wrong.
      const flip = pose === 'running' && faceWalk.facing === 'left'
      const statusText = t(activity.text || 'status.idle')
      const label = t('pet.label', { name: pet.name, status: statusText })

      return h(
        'div',
        {
          ref: wrapper,
          onPointerDown,
          onPointerMove,
          onPointerUp,
          onPointerCancel,
          // The double-click handler must sit on the element that owns the
          // pointer capture: capture retargets `pointerup`/`click`/`dblclick`
          // to the capturing element, so a handler on the inner button never
          // runs and a double click would be indistinguishable from a click.
          onDoubleClick: onDoubleClick,
          style: {
            position: 'absolute',
            left: `${position.x * 100}%`,
            top: `${position.y * 100}%`,
            transform: 'translate(-50%, -50%)',
            // The box must be exactly the sprite: the saved position is the
            // sprite center, so anything that changes this box (such as the
            // status bubble) would shift the pet and skew the drag clamping.
            width: config.size,
            height: Math.round((config.size * 208) / 192),
            touchAction: 'none',
            cursor: dragging ? 'grabbing' : 'grab',
          },
        },
        activity.text && !action
          ? h(
              'div',
              {
                style: {
                  // Taken out of flow and pinned above the sprite, so showing
                  // or hiding it never moves the pet.
                  position: 'absolute',
                  bottom: '100%',
                  left: '50%',
                  transform: 'translateX(-50%)',
                  marginBottom: 6,
                  padding: '3px 10px',
                  borderRadius: 999,
                  fontSize: 12,
                  lineHeight: '18px',
                  whiteSpace: 'nowrap',
                  background: 'var(--dsw-alias-toast-bg)',
                  color: 'var(--dsw-alias-toast-label)',
                  boxShadow: '0 2px 8px rgba(0, 0, 0, 0.18)',
                },
              },
              statusText,
            )
          : null,
        poem && poemView && idleStretch
          ? h(
              'div',
              {
                className: 'dsh-totoro-poem',
                // The wrapper owns pointer capture for dragging; a pointer
                // down on the bubble must neither start a drag nor retarget
                // the click away from the bubble, so it stops at the source.
                onPointerDown: (event) => event.stopPropagation(),
                // Click cycles quote -> full poem -> quote. A double click on
                // the bubble must not also jump the pet, so it stops there too.
                onDoubleClick: (event) => event.stopPropagation(),
                onClick: (event) => {
                  event.stopPropagation()
                  setPoemView((view) => (view === 'quote' ? 'full' : 'quote'))
                },
                style: {
                  position: 'absolute',
                  bottom: '100%',
                  left: '50%',
                  transform: 'translateX(-50%)',
                  marginBottom: 6,
                  // Status-bubble tokens, but a fixed box of 1.8x the pet's
                  // on-screen width. A shrink-to-fit bubble inside this
                  // wrapper is capped at half the sprite width (available =
                  // 100% - left 50%), so the width must be set outright — a
                  // maxWidth alone can never take effect here. Height is
                  // capped at three quarters of that width; longer poems
                  // scroll inside instead of sprawling.
                  boxSizing: 'border-box',
                  width: Math.round(config.size * 1.8),
                  maxHeight: Math.round((config.size * 1.8 * 3) / 4),
                  overflowY: 'auto',
                  // Scrolling stays available, but no scrollbar is drawn.
                  scrollbarWidth: 'none',
                  // The expanded view's footer owns the bottom padding, so the
                  // sticky strip can reach the bubble's edge when it pins.
                  padding: poemView === 'full' ? '6px 12px 0' : '3px 10px',
                  // macOS-style window corner, not a full pill.
                  borderRadius: 10,
                  fontSize: 12,
                  lineHeight: '18px',
                  whiteSpace: 'normal',
                  textAlign: 'center',
                  background: 'var(--dsw-alias-toast-bg)',
                  color: 'var(--dsw-alias-toast-label)',
                  boxShadow: '0 2px 8px rgba(0, 0, 0, 0.18)',
                  cursor: 'pointer',
                  userSelect: 'none',
                  WebkitUserSelect: 'none',
                },
              },
              [
                // The hidden-scrollbar rule cannot be expressed in inline
                // styles (pseudo-element), so it ships as a tiny stylesheet
                // tag beside the content and unmounts with the bubble.
                h('style', { key: 'poem-scrollbar' }, '.dsh-totoro-poem::-webkit-scrollbar{display:none;width:0;height:0}'),
                poemView === 'full'
                  ? [
                      // Title two steps larger and bold, author two steps
                      // smaller; both stay centered, body sits flush left.
                      h('div', { key: 'title', style: { fontSize: 14, lineHeight: '21px', fontWeight: 700 } }, poem.title),
                      h('div', { key: 'by', style: { fontSize: 10, lineHeight: '14px', opacity: 0.7, marginBottom: 2 } }, `${poem.author}（${poem.dynasty}）`),
                      ...poem.lines.map((line, index) => h('div', { key: index, style: { textAlign: 'left' } }, line)),
                      // Footer of the expanded view only: when this copy was
                      // fetched, and a control that asks the host for a fresh
                      // one. The click must stop here — the bubble cycles its
                      // view on click and would collapse the poem instead.
                      // A long poem fills the capped box and scrolls, so the
                      // footer sticks to the bottom edge: the time and the
                      // control stay reachable without scrolling to the end.
                      // Its own background hides the lines passing underneath,
                      // and the negative side margins bleed it over the
                      // bubble's horizontal padding.
                      h(
                        'div',
                        {
                          key: 'stamp',
                          style: {
                            position: 'sticky',
                            bottom: 0,
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'center',
                            gap: 6,
                            margin: '0 -12px',
                            // Its bottom padding stands in for the bubble's
                            // own, which the sticky box covers.
                            padding: '4px 12px 6px',
                            background: 'var(--dsw-alias-toast-bg)',
                            fontSize: 10,
                            lineHeight: '14px',
                          },
                        },
                        [
                          h('span', { key: 'time', style: { opacity: 0.7 } }, stamp ? t('poem.updated', { time: stamp }) : t('poem.updatedUnknown')),
                          // A bare inline control, deliberately not the host
                          // `Button`: the bubble footer is a 12px line inside
                          // its own toast tokens, and the native button's
                          // fixed height and hover fill would break it.
                          h(
                            'button',
                            {
                              key: 'refresh',
                              type: 'button',
                              'aria-label': t('poem.refresh'),
                              title: t('poem.refresh'),
                              disabled: refreshing,
                              onPointerDown: (event) => event.stopPropagation(),
                              onDoubleClick: (event) => event.stopPropagation(),
                              onClick: (event) => {
                                event.stopPropagation()
                                void refresh()
                              },
                              style: {
                                padding: 0,
                                border: 'none',
                                background: 'transparent',
                                color: 'inherit',
                                font: 'inherit',
                                fontSize: 12,
                                lineHeight: 1,
                                cursor: refreshing ? 'default' : 'pointer',
                                opacity: refreshing ? 0.4 : 0.7,
                              },
                            },
                            '↻',
                          ),
                        ],
                      ),
                    ]
                  : poem.quote,
              ],
            )
          : null,
        h(
          'button',
          {
            type: 'button',
            'aria-label': label,
            title: saveError ? t('settings.saveError', { message: saveError }) : label,
            style: {
              display: 'block',
              width: '100%',
              height: '100%',
              padding: 0,
              border: 'none',
              background: 'transparent',
              cursor: 'inherit',
              touchAction: 'none',
              userSelect: 'none',
              WebkitUserSelect: 'none',
              filter: 'drop-shadow(0 6px 12px rgba(0, 0, 0, 0.28))',
            },
          },
          h(Sprite, { url: pet.url, size: config.size, pose, animate: true, flip }),
        ),
      )
    }

    /** The `shell.overlay` entry: the pet itself. */
    function OverlayEntry({ ctx }) {
      const state = usePetState()
      const language = useLanguage(ctx)
      const t = useMemo(() => translator(language), [language])

      if (state.status !== 'ready' || !state.config.visible) return null
      return h(Pet, {
        pet: state.pet,
        config: state.config,
        activity: state.activity,
        poem: state.poem,
        fetchedAt: state.fetchedAt,
        language,
        t,
        onSave: (patch) => store.save(patch),
        saveError: state.saveError,
      })
    }

    /** The Settings section: visibility, size, and position reset. */
    function SettingsEntry({ ctx }) {
      const state = usePetState()
      const language = useLanguage(ctx)
      const t = useMemo(() => translator(language), [language])
      const [saving, setSaving] = useState(false)
      const [notice, setNotice] = useState('')

      const act = useCallback(
        async (patch, message) => {
          setSaving(true)
          setNotice('')
          try {
            await store.save(patch)
            if (message) setNotice(message)
          } catch (error) {
            setNotice(t('settings.saveError', { message: error instanceof Error ? error.message : String(error) }))
          } finally {
            setSaving(false)
          }
        },
        [t],
      )

      if (state.status !== 'ready') {
        return h(
          'div',
          { style: { padding: 16, color: 'var(--dsw-alias-label-secondary)' } },
          state.status === 'error' ? t('settings.error', { message: state.error }) : t('settings.loading'),
        )
      }

      const { pet, config } = state
      const card = {
        border: '1px solid var(--dsw-alias-settings-card-stroke)',
        background: 'var(--dsw-alias-settings-card-fill)',
        borderRadius: 12,
        padding: 16,
      }
      const row = { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 16, padding: '10px 0' }
      const hint = { color: 'var(--dsw-alias-label-tertiary)', fontSize: 12, marginTop: 2 }

      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: 12 } },
        h(
          'header',
          null,
          h(
            'div',
            { style: { fontSize: 15, fontWeight: 600, color: 'var(--dsw-alias-label-primary)' } },
            t('settings.heading'),
          ),
          h('div', { style: { ...hint, marginTop: 4 } }, t('settings.description')),
        ),
        h(
          'div',
          { style: card },
          h(
            'div',
            { style: { ...row, borderBottom: '1px solid var(--dsw-alias-separator-primary)' } },
            h(
              'div',
              { style: { display: 'flex', alignItems: 'center', gap: 12 } },
              h(Sprite, { url: pet.url, size: 56, pose: 'idle', animate: true }),
              h(
                'div',
                null,
                h('div', { style: { color: 'var(--dsw-alias-label-primary)' } }, pet.name),
                h('div', { style: hint }, pet.description || `${pet.width}×${pet.height}`),
              ),
            ),
          ),
          h(
            'div',
            { style: { ...row, borderBottom: '1px solid var(--dsw-alias-separator-primary)' } },
            h(
              'div',
              null,
              h('div', { style: { color: 'var(--dsw-alias-label-primary)' } }, t('settings.visible')),
              h('div', { style: hint }, t('settings.visibleHint')),
            ),
            h(
              Switch,
              {
                checked: config.visible,
                label: t('settings.visible'),
                disabled: saving,
                onChange: (next) => void act({ visible: next }),
              },
            ),
          ),
          h(
            'div',
            { style: { ...row, borderBottom: '1px solid var(--dsw-alias-separator-primary)' } },
            h(
              'div',
              null,
              h('div', { style: { color: 'var(--dsw-alias-label-primary)' } }, t('settings.size')),
              h('div', { style: hint }, t('settings.sizeHint')),
            ),
            h('input', {
              type: 'range',
              min: 64,
              max: 224,
              step: 4,
              value: config.size,
              'aria-label': t('settings.size'),
              disabled: saving,
              onChange: (event) => void act({ size: Number(event.target.value) }),
              style: { width: 160, accentColor: 'var(--dsw-alias-brand-primary)' },
            }),
          ),
          h(
            'div',
            { style: { ...row, paddingBottom: 0 } },
            h(
              'div',
              null,
              h('div', { style: { color: 'var(--dsw-alias-label-primary)' } }, t('settings.position')),
              h('div', { style: hint }, t('settings.positionHint')),
            ),
            h(
              Button,
              {
                variant: 'outline',
                size: 'sm',
                disabled: saving,
                onClick: () => void act({ position: null }, t('settings.resetDone')),
              },
              t('settings.reset'),
            ),
          ),
          notice
            ? h('div', { style: { marginTop: 10, fontSize: 12, color: 'var(--dsw-alias-state-warn-label)' } }, notice)
            : null,
        ),
      )
    }

    /** Mount the floating pet and the Settings section. */
    function apply(ctx) {
      store.ensure()

      ctx.effect(() => {
        const service = ctx.uiSession?.sessionStatus
        if (!service) return
        // The pose must also re-derive when the session list changes: the
        // list decides which status rows the sidebar can actually show, and
        // its ready-phase sweep is what clears rows for dropped sessions.
        const readList = () => ctx.sessions?.list?.getSnapshot?.()
        const readArchived = () => ctx.workspaces?.list?.getSnapshot?.()?.archivedSessionIds
        const update = () => store.setActivity(reduceActivity(service.getSnapshot?.(), readList(), readArchived()))
        update()
        const stops = [service.subscribe(update)]
        const list = ctx.sessions?.list
        if (list) stops.push(list.subscribe(update))
        const workspaces = ctx.workspaces?.list
        if (workspaces) stops.push(workspaces.subscribe(update))
        return () => stops.forEach((stop) => stop?.())
      }, 'dsh-pet-totoro: session activity')

      ctx.slots.inject('shell.overlay', () =>
        ctx.slots.register({ name: 'shell.overlay', id: NS, order: 90 }, () => h(OverlayEntry, { ctx })),
      )
      ctx.slots.inject('settings.section', () =>
        ctx.slots.register(
          { name: 'settings.section', id: NS, order: 30, label: () => translator(languageOf(ctx))('settings.title') },
          () => h(SettingsEntry, { ctx }),
        ),
      )
    }

    // Every service read through `ctx` must be declared here. The context proxy
    // throws on an undeclared read before optional chaining can help, and that
    // rejection aborts `apply`, taking both slot entries down with it.
    return { name: NS, inject: ['slots', 'uiSession', 'uiSession.sessionStatus', 'sessions', 'workspaces', 'locale'], apply }
  },
})