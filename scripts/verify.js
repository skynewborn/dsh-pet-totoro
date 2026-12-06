#!/usr/bin/env node
/**
 * Bundle verification, shared by GitHub Actions CI and local use:
 *
 *   node scripts/verify.js
 *
 * No dependency, plain Node. Checks what AGENTS.md asks to keep in step:
 *   1. package.json manifest fields and the existence of every bundle file
 *   2. the loader row id in cordis.patch.yml matches the package name
 *   3. the client half's module id and route prefix match the package name
 *   4. locale/zh.json and locale/en.json expose identical key sets
 *   5. the spritesheet follows the Codex 8-column protocol (192x208 cells)
 */
import { readFileSync, existsSync } from 'node:fs'
import assert from 'node:assert/strict'

const pkg = JSON.parse(readFileSync('package.json', 'utf8'))
assert.equal(pkg.name, 'dsh-pet-totoro', 'package name must be dsh-pet-totoro')
assert.equal(pkg.license, 'MIT')
assert.equal(pkg.type, 'module')

for (const rel of [
  'lib/index.js',
  'lib/client.js',
  'icon.svg',
  'cordis.patch.yml',
  'README.md',
  'assets/totoro/spritesheet.webp',
  'assets/totoro/pet.json',
  'locale/zh.json',
  'locale/en.json',
]) {
  assert.ok(existsSync(rel), `missing bundle file: ${rel}`)
}

const patch = readFileSync('cordis.patch.yml', 'utf8')
assert.ok(patch.includes(`id: ${pkg.name}`), 'cordis.patch.yml loader row id must match the package name')

const client = readFileSync('lib/client.js', 'utf8')
assert.ok(client.includes(`id: '${pkg.name}'`), 'client module id must match the package name')
assert.ok(client.includes(`const BASE = '/${pkg.name}'`), 'client route prefix must match the package name')

JSON.parse(readFileSync('assets/totoro/pet.json', 'utf8'))

const keysOf = (node, prefix = '') =>
  Object.entries(node).flatMap(([key, value]) =>
    value && typeof value === 'object' ? keysOf(value, `${prefix}${key}.`) : [`${prefix}${key}`])
const zhKeys = keysOf(JSON.parse(readFileSync('locale/zh.json', 'utf8'))).sort()
const enKeys = keysOf(JSON.parse(readFileSync('locale/en.json', 'utf8'))).sort()
assert.deepEqual(zhKeys, enKeys, 'locale/zh.json and locale/en.json must expose identical key sets')

// Codex sprite protocol: a RIFF/WEBP canvas of 8 columns x 9 or 11 rows of
// 192x208 cells. The canvas size lives in the VP8X header when present, or
// directly behind the lossless VP8L signature.
const sheet = readFileSync('assets/totoro/spritesheet.webp')
assert.equal(sheet.toString('latin1', 0, 4), 'RIFF', 'spritesheet must be a RIFF file')
assert.equal(sheet.toString('latin1', 8, 12), 'WEBP', 'spritesheet must be a WebP image')
let width
let height
const chunk = sheet.toString('latin1', 12, 16)
if (chunk === 'VP8X') {
  width = sheet.readUIntLE(24, 3) + 1
  height = sheet.readUIntLE(27, 3) + 1
} else if (chunk === 'VP8L') {
  assert.equal(sheet[20], 0x2f, 'malformed VP8L payload')
  const bits = sheet.readUInt32LE(21)
  width = (bits & 0x3fff) + 1
  height = ((bits >>> 14) & 0x3fff) + 1
} else {
  assert.fail(`unsupported WebP chunk ${chunk}; expected VP8X or VP8L`)
}
assert.equal(width, 192 * 8, `spritesheet width ${width} must be 8 columns of 192px`)
assert.ok(height === 208 * 9 || height === 208 * 11, `spritesheet height ${height} must be 9 or 11 rows of 208px`)

console.log(`verify: OK — manifest, locale parity (${zhKeys.length} keys), spritesheet ${width}x${height} (${height / 208} rows)`)
