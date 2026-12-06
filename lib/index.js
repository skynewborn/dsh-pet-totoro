/**
 * Host half of the Totoro desktop pet.
 *
 * It owns everything the browser half must not do itself: reading the bundled
 * Codex-format spritesheet, validating it against the 8-column protocol, and
 * persisting the pet's position/size/visibility. The Client half only renders.
 *
 * Routes (all under `/dsh-pet-totoro`):
 *   GET  /api/state            pet metadata + saved config
 *   GET  /api/poem             a poem (jinrishici, disk-cached with a TTL;
 *                              `?fresh=1` skips the TTL and waits for the
 *                              network, and `fetchedAt` rides beside `poem`)
 *   GET  /asset/spritesheet.webp
 *   POST /api/config           persist config (same-origin, custom header)
 *
 * No third-party dependency is used, so the package installs without a build
 * step or a lockfile entry of its own.
 */
import { readFile, writeFile, mkdir, rename, unlink, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'

/** The Loader row id and the browser module id share this name. */
export const name = 'dsh-pet-totoro'

/** The web server is the only service this plugin needs. */
export const inject = ['webServer']

const BASE = '/dsh-pet-totoro'

/** Sprite protocol constants: 8 columns of 192x208 cells, 9 animation rows. */
const FRAME_WIDTH = 192
const FRAME_HEIGHT = 208
const COLUMNS = 8
const ROWS_V1 = 9
const ROWS_V2 = 11

const MAX_ASSET_BYTES = 8 * 1024 * 1024
const MAX_BODY_BYTES = 16 * 1024

/** The jinrishici endpoint the daily poem comes from. */
const POEM_API = 'https://v2.jinrishici.com/one.json'

/** Outbound fetch budget, so a hanging API cannot hold the route open. */
const POEM_TIMEOUT_MS = 8000

/**
 * How long a cached poem stays fresh. A read past this window triggers a
 * background refresh while still serving the cached copy; the next read picks
 * up whatever the refresh wrote. `DSH_TOTORO_POEM_TTL_HOURS` (fractional hours
 * allowed) overrides the 24 h default.
 */
const POEM_TTL_MS = (() => {
  const hours = Number(process.env.DSH_TOTORO_POEM_TTL_HOURS)
  return Number.isFinite(hours) && hours > 0 ? hours * 60 * 60 * 1000 : 24 * 60 * 60 * 1000
})()

const packageRoot = fileURLToPath(new URL('../', import.meta.url))
const spritesheetPath = join(packageRoot, 'assets', 'totoro', 'spritesheet.webp')
const manifestPath = join(packageRoot, 'assets', 'totoro', 'pet.json')

/** Defaults chosen to match the host's own floating affordances. */
const DEFAULT_CONFIG = {
  visible: true,
  size: 120,
  position: null,
}

/**
 * Read the intrinsic size of a WebP or PNG buffer without decoding pixels.
 * @param bytes - Encoded image bytes.
 * @returns The pixel dimensions, or undefined when the format is unrecognized.
 */
function imageSize(bytes) {
  if (bytes.length >= 30 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') {
    const kind = bytes.toString('ascii', 12, 16)
    if (kind === 'VP8X') return { width: 1 + bytes.readUIntLE(24, 3), height: 1 + bytes.readUIntLE(27, 3) }
    if (kind === 'VP8L' && bytes[20] === 0x2f) {
      const bits = bytes.readUInt32LE(21)
      return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 }
    }
    if (kind === 'VP8 ') return { width: bytes.readUInt16LE(26) & 0x3fff, height: bytes.readUInt16LE(28) & 0x3fff }
    return undefined
  }
  const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
  if (bytes.length >= 24 && bytes.subarray(0, 8).equals(PNG_SIGNATURE)) {
    return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) }
  }
  return undefined
}

/**
 * Validate the Codex spritesheet protocol and report its row count.
 * @param size - Decoded pixel dimensions.
 * @returns The protocol version (1 or 2).
 * @throws When the sheet is not the Codex 8-column shape.
 */
function spriteVersion(size) {
  const expectedWidth = FRAME_WIDTH * COLUMNS
  if (size.width !== expectedWidth) {
    throw new Error(`spritesheet width ${size.width} is not the Codex 8-column protocol (${expectedWidth})`)
  }
  if (size.height === FRAME_HEIGHT * ROWS_V1) return 1
  if (size.height === FRAME_HEIGHT * ROWS_V2) return 2
  throw new Error(
    `spritesheet height ${size.height} is not a Codex sheet (${FRAME_HEIGHT * ROWS_V1} or ${FRAME_HEIGHT * ROWS_V2})`,
  )
}

/**
 * Clamp a persisted config value back into its accepted range.
 * @param value - The candidate config.
 * @param previous - The config to fall back to per field.
 * @returns A fully populated, valid config.
 */
function normalizeConfig(value, previous = DEFAULT_CONFIG) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('config must be an object')
  const data = value
  if (data.visible !== undefined && typeof data.visible !== 'boolean') throw new Error('visible must be a boolean')
  if (data.size !== undefined && (!Number.isFinite(data.size) || data.size < 64 || data.size > 224)) {
    throw new Error('size must be between 64 and 224')
  }
  if (data.position !== undefined && data.position !== null) {
    const { x, y } = data.position
    if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || x > 1 || y < 0 || y > 1) {
      throw new Error('position must hold normalized coordinates')
    }
  }
  return {
    visible: data.visible ?? previous.visible,
    size: data.size ?? previous.size,
    position: data.position === undefined ? previous.position : data.position,
  }
}

/** Send a JSON response with the headers a local-only endpoint needs. */
function json(res, status, payload) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  res.end(JSON.stringify(payload))
}

/**
 * Reject a mutating request that did not come from this app's own page.
 * @param req - The incoming request.
 * @returns Whether the request may mutate persisted state.
 */
function trustedWrite(req) {
  if (req.headers['x-dsh-pet-totoro'] !== '1') return false
  if (!req.headers['content-type']?.startsWith('application/json')) return false
  if (req.headers['sec-fetch-site'] === 'cross-site') return false
  if (req.headers.origin) {
    try {
      if (new URL(req.headers.origin).host !== req.headers.host) return false
    } catch {
      return false
    }
  }
  return true
}

/** Read and parse a bounded JSON request body. */
async function readBody(req) {
  let size = 0
  const chunks = []
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY_BYTES) throw new Error('request body too large')
    chunks.push(Buffer.from(chunk))
  }
  const value = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('body must be a JSON object')
  return value
}

/**
 * Validate one line of poem text into a plain string.
 * @param value - The raw line from the API.
 * @returns The trimmed line, or null when it is not usable text.
 */
function poemLine(value) {
  if (typeof value !== 'string') return null
  const line = value.trim()
  return line === '' ? null : line
}

/**
 * Reduce the jinrishici response to the fields the bubble shows.
 * @param payload - The parsed API response.
 * @returns The poem, or null when the response is not a successful one.
 */
function parsePoem(payload) {
  if (payload?.status !== 'success') return null
  const data = payload.data
  const quote = poemLine(data?.content)
  const origin = data?.origin
  const title = poemLine(origin?.title)
  const author = poemLine(origin?.author)
  const dynasty = poemLine(origin?.dynasty)
  const lines = Array.isArray(origin?.content) ? origin.content.map(poemLine).filter((line) => line !== null) : []
  if (quote === null || lines.length === 0) return null
  return {
    quote,
    title: title ?? '',
    author: author ?? '',
    dynasty: dynasty ?? '',
    lines,
    fetchedAt: Date.now(),
  }
}

/**
 * Read the on-disk poem cache. The file was written by this module, so a
 * light shape check suffices; a stale or corrupt one is treated as absent
 * and refetched, healing itself.
 * @param poemPath - Where the cache lives, beside the config in the data root.
 * @returns The cached poem, or null when there is none (yet).
 */
async function readCachedPoem(poemPath) {
  try {
    const cached = JSON.parse(await readFile(poemPath, 'utf8'))
    if (
      typeof cached?.fetchedAt === 'number' &&
      typeof cached.quote === 'string' &&
      Array.isArray(cached.lines)
    ) return cached
  } catch (error) {
    if (error.code !== 'ENOENT') {
      console.warn('[dsh-pet-totoro] ignoring unreadable poem cache:', error.message)
    }
  }
  return null
}

/**
 * Fetch a fresh poem from jinrishici and overwrite the cache. The write only
 * happens after a successful parse, so a failed fetch can never destroy the
 * previous cached content.
 * @param poemPath - Where the cache lives, beside the config in the data root.
 * @returns The fresh poem.
 * @throws When the API is unreachable or unintelligible; the caller degrades.
 */
async function fetchPoem(poemPath) {
  const response = await fetch(POEM_API, {
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(POEM_TIMEOUT_MS),
  })
  if (!response.ok) throw new Error(`poem API responded HTTP ${response.status}`)
  const poem = parsePoem(await response.json())
  if (poem === null) throw new Error('poem API response could not be parsed')
  try {
    await mkdir(dirname(poemPath), { recursive: true })
    // A plain overwrite is fine here, unlike the config: a torn or half-written
    // cache fails the shape check on the next read and is refetched.
    await writeFile(poemPath, JSON.stringify(poem, null, 2), 'utf8')
  } catch (error) {
    console.warn('[dsh-pet-totoro] could not cache the poem:', error.message)
  }
  return poem
}

/**
 * Serve the pet's asset and configuration over the host web server.
 * @param ctx - The plugin context carrying the web server service.
 */
export function apply(ctx) {
  ctx.effect(() => {
    const dataRoot = join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'totoro-pet')
    const statePath = join(dataRoot, 'config.json')
    /** Path of the single-file poem cache, beside the config. */
    const poemPath = join(dataRoot, 'poem.json')

    let disposed = false
    let remove
    /** Serializes config writes so two clicks cannot interleave. */
    let writeQueue = Promise.resolve()

    /** Load the bundled pet manifest and spritesheet once. */
    const loadAssets = async () => {
      const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
      const info = await stat(spritesheetPath)
      if (info.size > MAX_ASSET_BYTES) throw new Error('spritesheet exceeds the served size limit')
      const bytes = await readFile(spritesheetPath)
      const size = imageSize(bytes)
      if (size === undefined) throw new Error('spritesheet is not a recognizable WebP or PNG')
      const version = spriteVersion(size)
      return {
        bytes,
        pet: {
          id: String(manifest.id ?? 'totoro'),
          name: String(manifest.displayName ?? 'Totoro'),
          description: String(manifest.description ?? ''),
          kind: String(manifest.kind ?? 'animal'),
          version,
          width: size.width,
          height: size.height,
          url: `${BASE}/asset/spritesheet.webp`,
        },
      }
    }

    /**
     * Stale-while-revalidate serving: every read answers the cache at once
     * (fresh or stale) so the bubble never waits on the network; a stale
     * cache only arms a background refresh whose result the *next* read
     * picks up. Overlapping refreshes share one flight, and a failed one
     * just leaves the previous cache in place.
     *
     * A forced read (the bubble's refresh control) is the one exception: it
     * blocks on that shared flight so the caller can show the result right
     * away, and falls back to the cache it already had if the flight fails.
     */
    let poemRefresh = null
    const refreshPoem = () => {
      if (poemRefresh === null) {
        poemRefresh = fetchPoem(poemPath)
          .catch((error) => {
            console.warn('[dsh-pet-totoro] poem refresh failed:', error.message)
            return null
          })
          .finally(() => {
            poemRefresh = null
          })
      }
      return poemRefresh
    }

    const readPoem = async (force = false) => {
      const cached = await readCachedPoem(poemPath)
      if (force) return (await refreshPoem()) ?? cached
      if (cached !== null && Date.now() - cached.fetchedAt < POEM_TTL_MS) return cached
      if (cached === null) {
        // Nothing cached yet: this one read may block so the very first
        // bubble has something to show, sharing any in-flight refresh.
        return (await refreshPoem()) ?? null
      }
      // Stale: serve it now; the refresh lands for the next read.
      void refreshPoem()
      return cached
    }

    /** Read the persisted config, falling back to defaults on any failure. */
    const loadConfig = async () => {
      try {
        return normalizeConfig(JSON.parse(await readFile(statePath, 'utf8')))
      } catch (error) {
        if (error.code !== 'ENOENT') {
          console.warn('[dsh-pet-totoro] ignoring unreadable config:', error.message)
        }
        return DEFAULT_CONFIG
      }
    }

    /** Persist a config atomically, keeping the previous value on failure. */
    const saveConfig = (value, previous) => {
      const operation = writeQueue.then(async () => {
        const config = normalizeConfig(value, previous)
        await mkdir(dirname(statePath), { recursive: true })
        const temp = `${statePath}.${randomUUID()}.tmp`
        try {
          await writeFile(temp, JSON.stringify(config, null, 2), { encoding: 'utf8', flag: 'wx' })
          await rename(temp, statePath)
        } finally {
          await unlink(temp).catch((error) => {
            if (error.code !== 'ENOENT') throw error
          })
        }
        return config
      })
      writeQueue = operation.catch(() => undefined)
      return operation
    }

    void (async () => {
      let assets
      try {
        assets = await loadAssets()
      } catch (error) {
        console.error('[dsh-pet-totoro] cannot load the bundled spritesheet:', error.message)
        return
      }
      if (disposed) return

      let config = await loadConfig()
      if (disposed) return

      const handler = async (req, res) => {
        try {
          const authority = new URL(`http://${req.headers.host ?? ''}`)
          if (!['localhost', '127.0.0.1', '[::1]'].includes(authority.hostname)) {
            json(res, 403, { error: 'untrusted host' })
            return
          }
          const request = new URL(req.url ?? '/', authority)
          const path = request.pathname

          if (req.method === 'GET' && path === `${BASE}/api/state`) {
            json(res, 200, { pet: assets.pet, config })
            return
          }
          if (req.method === 'GET' && path === `${BASE}/api/poem`) {
            // `?fresh=1` is the bubble's refresh control: skip the TTL and
            // wait for the network so the new poem can be shown at once.
            const force = request.searchParams.get('fresh') === '1'
            try {
              const poem = await readPoem(force)
              json(res, 200, { poem, fetchedAt: poem?.fetchedAt ?? null })
            } catch (poemError) {
              console.warn('[dsh-pet-totoro] poem unavailable:', poemError.message)
              // The pet keeps working; the bubble simply stays quiet for now.
              json(res, 200, { poem: null, fetchedAt: null })
            }
            return
          }
          if (req.method === 'GET' && path === assets.pet.url) {
            res.writeHead(200, {
              'content-type': 'image/webp',
              'cache-control': 'no-cache',
              'x-content-type-options': 'nosniff',
            })
            res.end(assets.bytes)
            return
          }
          if (path !== `${BASE}/api/config`) {
            json(res, 404, { error: 'not found' })
            return
          }
          if (req.method !== 'POST') {
            json(res, 405, { error: 'method not allowed' })
            return
          }
          if (!trustedWrite(req)) {
            json(res, 403, { error: 'request origin rejected' })
            return
          }
          const body = await readBody(req)
          config = await saveConfig(body, config)
          json(res, 200, { config })
        } catch (error) {
          json(res, 400, { error: error instanceof Error ? error.message : 'request failed' })
        }
      }

      remove = ctx.webServer.register({ kind: 'prefix', path: BASE, handler })
    })()

    return () => {
      disposed = true
      remove?.()
    }
  }, 'dsh-pet-totoro: asset and config routes')
}