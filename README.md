# dsh-pet-totoro

A desktop pet for the DeepSeek Harness Web GUI, built from the Totoro spritesheet
of the Codex `totoro` pet. A Totoro floats above the app, animates with your
agent's live activity, can be dragged, clicked, and resized, and quotes a
daily poem while idle.

## What it does

- **Floats above the shell.** The pet is one `shell.overlay` entry, so it stays
  visible across sessions and panels instead of living inside one chat view.
- **Follows real agent state.** It reads the Client's `uiSession.sessionStatus`
  stream — filtered to sessions the sidebar can actually show — and picks a
  pose from states the harness publishes:

  | Session state | Pose | Row |
  |---|---|---|
  | pending interaction | `waiting` | 6 |
  | running | `running` | 7 |
  | unread completion, viewable | `review` | 8 |
  | otherwise | `idle` | 0 |

  An unread completion only drives the `review` pose when its session is a
  real, visible sidebar row. Status rows the sidebar never renders — subagent
  sessions (folded into a counter on their parent row), side conversations,
  ids the session list has already dropped, and archived sessions — are
  ignored, because viewing one of those rows can never clear its flag and the
  pet would sit in `review` forever. Both the 0.3 archive array and older
  `Set`-shaped snapshots are accepted.

  While the session is `running` the pet paces with real displacement: it
  walks one leg of 1.5–3.5 sprite widths, turns around behind a 400 ms `idle`
  beat, and walks the other way, for as long as the session works. The walk is
  bounded to `WORK_RANGE_CELLS` sprite widths (1.5 by default) on each side of
  the pet's placement — and further clipped by the room left before the
  overlay edge — so a busy session cannot carry the pet away from where the
  user put it. The leftward pass is the same row-7 art mirrored with
  `transform: scaleX(-1)`: row 7 is authored facing right and Totoro carries
  no prop, so mirroring is safe. Only the walking row is ever mirrored — the
  `idle` turn beat and the gesture poses are not. The placement itself never
  moves: when the session stops away from home, the pet keeps walking in the
  working row until it is back at the placement, so repeated work sessions
  cannot accumulate a drift from the user's spot.

  **Idle quirks.** When nothing is reported, the pet mostly holds the plain
  idle loop — but every 9–20 s it plays one small self-chosen action before
  resting again: a short stroll (6/10), a jump (3/10), or a wave (1/10). A
  stroll measures the room to each overlay edge from the pet's current
  placement and picks a direction that actually has space (degrading to a jump
  when pinned in a corner), walks out up to 1–2 sprite widths at ~26 px/s
  (scaled with the pet size), turns through the same 400 ms `idle` beat as the
  working walk, and walks back, so it always ends where it started. It uses
  the directional `running-right`/`running-left` rows 1/2 rather than the
  mirrored row 7, and its offset is written straight to
  the wrapper's `left` inside a `requestAnimationFrame` chain — never through
  React state or `Math.random()` during render. The offset is transient: it
  is never persisted and resets on any interruption. The walk mechanics live
  in one shared `createWalkDriver`, so the idle stroll and the working paces
  measure, paint, and clamp identically. Any drag, click/double-click gesture,
  or real agent activity (waiting/running/review) pauses the quirk timer and
  drops a quirk in flight, so idle art stays dominant and real signals always
  win.

- **Interacts.** Drag to move (the position is saved) and the pet walks in the
  direction of the drag (`running-left` row 2 / `running-right` row 1, matching
  the Codex plugin). These drag poses are separate from the activity-driven
  walk above and keep their authored direction. Click to wave (`waving`, row 3);
  double-click to jump (`jumping`, row 4).
- **Configurable in Settings → 桌宠 / Pet**: show or hide, resize from 64 to 224
  px, and reset the position.

### Click gestures

A single click waves and a double click jumps, and the two must not look alike.
The wave is therefore deferred by 260 ms: a second click inside that window
cancels the wave and jumps instead.

Both the pointer handlers and `onDoubleClick` live on the same positioned
element. That is required, not stylistic: `setPointerCapture` retargets
`pointerup`/`click`/`dblclick` to the capturing element, so a `dblclick` handler
on the inner button would never fire and a double click would be
indistinguishable from a single click.

### Daily poem

While the session is idle the pet occasionally shows a poem bubble fed by
[jinrishici](https://v2.jinrishici.com/one.json). The host half caches the
latest poem, together with its fetch time, at `$DSH_HOME/totoro-pet/poem.json`
and keeps serving it until it is older than the TTL — 24 hours by default,
overridable with `DSH_TOTORO_POEM_TTL_HOURS` (fractional hours allowed). A
read past the TTL is answered from the cache at once while a refresh happens
in the background: the bubble that triggered it shows the previous poem and
the next one shows the fresh content, so the bubble never waits on the
network. A failed refresh keeps the existing cache, and any failure degrades
to no bubble, never to an error.

The bubble follows the same idle etiquette as the quirks:

- It appears only in the bare idle loop — no drag, no click gesture, no agent
  activity — at random 30–75 s intervals, and stays up 20–45 s before hiding
  itself again.
- Each appearance and each hide re-reads `/api/poem`; the host decides from
  the cache's age whether to refresh, so content updates never interrupt a
  bubble that is already showing.
- While the bubble is up — quote or full poem — idle quirks pause entirely:
  the golden line always holds its full 20–45 s window, well past a 10 s
  guaranteed floor, and a stroll or jump can never cut it short. Quirks resume
  once the bubble hides again.
- It first shows just the golden quote; clicking it expands the full poem
  (title larger and bold, `author（dynasty）` smaller, body rows flush left,
  the header rows centered), and clicking again collapses it back to the
  quote. The bubble uses the same styling as the status bubble in a fixed box
  of 1.8x the pet's displayed width, with macOS-style rounded corners; its
  height is capped at three quarters of that width, a longer poem scrolls
  inside, and the scrollbar is hidden.
- The expanded view ends with the copy's update time and a `↻` control. The
  footer sticks to the bubble's bottom edge, so it stays visible while a long
  poem scrolls behind it. The control reads `/api/poem?fresh=1`, which skips
  the TTL and waits for the network, so the new poem — and its new time —
  appear in place at once. A refresh that returns the same poem still updates
  the time without disturbing the visible lines.
- A drag or click gesture tucks the bubble out of the way while it lasts and
  brings it straight back afterwards. Only real agent activity retracts it
  fully and re-arms the random interval.

## Placement: inside the app window, not the desktop

The pet is a `shell.overlay` entry, so it is confined to the DeepSeek Harness
window. It can be dragged anywhere **within that window** and the position is
saved, but it cannot be placed outside it. This is a platform limit, not a
missing feature of this plugin:

- The plugin runs in the renderer, which has no window-management API. The host
  half runs under `ELECTRON_RUN_AS_NODE=1` as plain Node, where
  `require('electron')` fails, so it cannot create a `BrowserWindow` either.
- The desktop preload exposes only `browser`, `deviceInfo()`, `keyboard`,
  `shortcuts`, and `updates` — there is no window-creation channel.
- `setAlwaysOnTop` does not appear anywhere in the app bundle, and the app
  claims a single-instance lock, so a plugin cannot spawn its own always-on-top
  Electron window.
- Document Picture-in-Picture (`documentPictureInPicture`) would be the one
  renderer-only route, but Electron does not implement it. The API object
  exists, yet `requestWindow()` never produces a window; Electron issue
  [#39633](https://github.com/electron/electron/issues/39633) has tracked this
  since 2023 and is still open. It also requires user activation, so it could
  never open on its own at load time.

A true desktop-level pet needs a change in the harness itself: an
always-on-top, transparent, frameless window created by the main process, with
the pet's position persisted in screen coordinates. That is out of reach for a
bundle that only contributes a client half and a host route.

## Sprite format

The pet reuses the Codex 8-column spritesheet protocol, so any Codex pet's
`spritesheet.webp` works unchanged:

- canvas `1536 × 1872` (9 animation rows) or `1536 × 2288` (11 rows)
- cell `192 × 208`, 8 columns
- row 0 idle, 1 run right, 2 run left, 3 wave, 4 jump, 5 failed, 6 waiting,
  7 running, 8 review

The host half validates those dimensions at startup and logs a clear error
instead of rendering a broken sheet.

## Layout

```
package.json        bundle manifest: dsh.bundle.patch + dsh.client
cordis.patch.yml    inserts the loader row
lib/index.js        host half: serves the sheet, persists config, caches the daily poem
lib/client.js       browser half: renders the pet and the Settings section
assets/totoro/      spritesheet.webp + pet.json (from ~/.codex/pets/totoro)
locale/{zh,en}.json Plugin Manager display metadata
icon.svg            Plugin Manager card icon
```

The host half needs no third-party dependency, so installation has no build
step and no lockfile entry of its own.

### Host primitives

The Settings section reuses the native `Switch` and `Button` from
`@deepseek-ai/dsh-client-ui-primitives` instead of hand-styled controls. The
web shell seeds that package into its module table, and the lazy CJS `require`
handed to client factories resolves seed words first, so the plugin imports it
directly; the package.json declares it under `dsh.client.external`, which the
boot graph treats as a static-table request (no graph edge) and invalidates
correctly on HMR. Reusing the primitives keeps the section identical to the
built-in settings pages through theme changes. Deliberate exceptions stay
hand-styled: the pet hit-area button and the poem bubble's inline `↻` control
inherit their surroundings rather than impose the native fixed-size button
chrome, and the size slider has no primitives counterpart.

## Routes

The host half registers one prefix route, `/dsh-pet-totoro`:

- `GET /dsh-pet-totoro/api/state` — pet metadata and saved config
- `GET /dsh-pet-totoro/api/poem` — the current poem, served at once from the
  on-disk cache and refreshed in the background once its TTL has passed;
  answers `{ poem: null }` when nothing is cached and the upstream API is
  unreachable. `?fresh=1` skips the TTL and waits for the network, which is
  what the expanded view's `↻` control uses. The response states the fetch
  time as `fetchedAt` (epoch milliseconds, `null` when unknown) beside `poem`.
- `GET /dsh-pet-totoro/asset/spritesheet.webp` — the spritesheet
- `POST /dsh-pet-totoro/api/config` — persist config; same-origin only, and it
  requires the `x-dsh-pet-totoro: 1` header plus a JSON content type

Requests are accepted only from `localhost`, `127.0.0.1`, or `[::1]`. Routes
use the 0.3 web server's default required authentication, so an unauthenticated
`curl` receives `401`; the Web GUI's same-origin requests use its existing
session cookie. They are deliberately not anonymous routes.

## Requirements

For DSH 0.3, `engines.dsh` is `^0.3.0-rc.4` (including later stable 0.3.x
releases), and `engines.node` follows the harness runtime baseline:
`^24.22.3 || >=26.13.1`. The packaged Desktop app supplies a compatible Node
runtime. The Client also declares the session-status package in `dsh.client.inject`
and injects its independent `uiSession.sessionStatus` service.

## State

The pet's size, position, and visibility are stored at
`$DSH_HOME/totoro-pet/config.json` (default `~/.dsh/totoro-pet/config.json`),
outside the plugin directory so an upgrade keeps them. The cached poem sits
beside it as `poem.json`, carrying the `fetchedAt` epoch milliseconds the
TTL check reads.

## Install

```sh
dsh plugin --profile desktop add /absolute/path/to/dsh-pet-totoro
```

That installs the package and appends it to the profile's `dsh.profile.bundles`.
Installing a new bundle activates through HMR; if the Web page does not pick it
up, refresh the page or restart DeepSeek Harness.

## Uninstall

```sh
dsh plugin --profile desktop remove dsh-pet-totoro
```