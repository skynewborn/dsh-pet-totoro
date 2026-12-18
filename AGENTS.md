# AGENTS.md

Totoro pet plugin for the DeepSeek Harness Web GUI. Two halves in one bundle:
`lib/index.js` (host, Node) and `lib/client.js` (browser). No build step.

## Rules

- **Every `ctx` service read must be declared in `inject`.** The context proxy
  throws on an undeclared service, and a throw inside `apply` takes *both* slot
  entries down with it. `lib/client.js` exports `inject: ['slots', 'uiSession',
  'uiSession.sessionStatus', 'sessions', 'workspaces', 'locale']`;
  `lib/index.js` exports `inject: ['webServer']`. Module-table requires (React,
  host primitives) are not ctx services — they go through `factory(require)` and
  `dsh.client.external`, never through `inject`.
- **Do not `Math.random()` during render.** Both walks drive their motion from
  timers inside `useWorkWalk` / `useIdleQuirks`; render must stay a pure
  function of the hook state, or every re-render would restart the animation
  cycle. The `useState` initializer (a one-shot initial value) is the only
  accepted exception.
- **The walk offset is transient.** `createWalkDriver` writes
  `base + offset` straight onto the wrapper's `left`; nothing about it runs
  through React state or is persisted. A drag must call the `stopWalk` ref
  *synchronously* before snapping `left` back, or the next frame repaints the
  offset over the grab.
- **The working driver outlives the working effect.** `useWorkWalk` creates one
  driver for the life of the pet, so the offset survives a work session ending,
  a click gesture, and work resuming. A work session that ends away from home
  must keep the working row until the offset is zero — never settle the walked
  spot into `position`, or repeated sessions drift the user's placement. The
  visible range each side is capped by `WORK_RANGE_CELLS`.
- **The driver only moves; the caller owns the pose.** Every leg of every walk
  must set its own walking pose before `driver.walk(...)` starts — including
  the idle stroll's return leg. Otherwise the pet slides along holding the
  idle frame (exactly the 2026-11-06 regression).
- **Client state lives in one module-level store** (`useSyncExternalStore`), not
  per-component state, because `shell.overlay` and `settings.section` are
  separate React trees and must stay in sync.
- **Pointer and `dblclick` handlers stay on the same positioned element.**
  `setPointerCapture` retargets `pointerup`/`click`/`dblclick` to the capturing
  element, so a `dblclick` handler on the inner button would never fire.
- **Single click defers the wave by `DOUBLE_CLICK_MS`** so a double click jumps
  instead of looking like a wave. Clear that timer on pointer down.
- **Animation frames are sliced by `background-position`, not by DOM nodes.**
  Keep `FRAME_WIDTH`/`FRAME_HEIGHT`/`COLUMNS`/`ROWS` in step with the sheet and
  with the host's validation in `lib/index.js`.
- **No third-party dependency in the host half.** It must install without a
  build step or its own lockfile entry.
- **Row 7 (`running`) is authored facing right.** A leftward working pass is
  that row mirrored with `scaleX(-1)`; mirror only the walking row, never the
  `idle` turn beat or gesture poses.

## Gotchas

- The plugin must be installed from an absolute path
  (`dsh plugin --profile desktop add <abs path>`). The profile stores that path,
  so **moving the plugin directory leaves a dangling symlink** under
  `$DSH_PROFILE_DIR/node_modules/`. The host half caches the spritesheet in
  memory at startup, so a stale server can keep answering the API while the
  real files are gone — re-install after moving or renaming the directory.
- **HMR watches the path the running host resolved at startup, not the one in
  the profile.** Re-running `dsh plugin add` from a new location fixes the
  profile and the symlink, but the live host keeps polling the old directory:
  edits then produce no `rebuilt` frame and the page keeps serving the old
  bundle. Symptom: the graph's `rev` for the plugin never changes. Restart the
  host, or make the old path resolve again, to restore live rebuilds.
- User state (`size`, `position`, `visible`) lives at
  `$DSH_HOME/totoro-pet/config.json`, deliberately outside the plugin directory
  so upgrades keep it. Never write it into the package.
- `GET /api/state` is served from the cached assets; the `POST /api/config`
  route additionally requires the `x-dsh-pet-totoro: 1` header, a JSON content
  type, and a loopback `Host`.

## Verify

```sh
node --check lib/index.js && node --check lib/client.js
curl -s "$DSH_WEB_URL/dsh-pet-totoro/api/state"   # port from the `dsh web` URL
```

Restart or refresh after host-half changes; the client half is picked up by HMR
only while the Web dev watcher is running. After editing `locale/*.json`, keep
the key sets in `zh` and `en` identical.
