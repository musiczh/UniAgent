import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { AppSettingsStore, type AppSettingsStoreIo } from '../src/main/appSettingsStore'
import { resolveColorTheme } from '../src/shared/colorThemes'
import type { AppSettingsPatch } from '../src/shared/types'

// Settings are read several times for every streaming event in the main process
// (notification gate, Feishu/assistant bridges, settings UI). `get()` must not
// re-parse app-settings.json when the file has not changed, but a changed file —
// or our own save — must still be visible immediately.
const directory = mkdtempSync(join(tmpdir(), 'ua-settings-cache-'))
const settingsFile = join(directory, 'app-settings.json')
try {
  new AppSettingsStore(directory).set({ autoCheckUpdate: false, theme: 'graphite' } as AppSettingsPatch)
  assert.ok(statSync(settingsFile).size > 0, 'the store created a settings file')

  let reads = 0
  let stats = 0
  const counted: AppSettingsStoreIo = {
    readFileSync: (file, encoding) => { reads++; return readFileSync(file, encoding) },
    statSync: file => { stats++; return statSync(file) }
  }
  const store = new AppSettingsStore(directory, counted)
  const first = store.get()
  const before = reads
  for (let i = 0; i < 200; i++) store.get()
  assert.equal(reads, before, 'repeated reads reuse the cached parse instead of touching the disk')
  assert.ok(stats >= 201, 'every read still validates the file identity')
  assert.notEqual(store.get(), first, 'callers still receive an independent settings object')
  assert.deepEqual(store.get(), first, 'the cached parse is identical to a fresh parse')

  // External edit (another window/tool writing the file) is picked up.
  const raw = JSON.parse(readFileSync(settingsFile, 'utf8'))
  raw.theme = 'cx-porcelain'
  writeFileSync(settingsFile, JSON.stringify({ ...raw, preventSleep: true }, null, 2))
  const external = store.get()
  assert.equal(external.theme, 'cx-porcelain', 'an external file change invalidates the cached parse')
  assert.equal(external.preventSleep, true)
  assert.equal(reads, before + 1, 'exactly one re-read for the changed file')

  // Our own save invalidates immediately even when mtime/size could collide.
  store.set({ theme: 'ui-ink' } as AppSettingsPatch)
  assert.equal(store.get().theme, 'ui-ink', 'a saved value is visible on the next read')
  assert.ok(reads > before + 1, 'the save forced a fresh parse')

  // A same-size in-place rewrite with the original mtime restored is still caught
  // (inode and mtime both look unchanged; ctime is the write marker).
  store.set({ theme: 'ui-ink' } as AppSettingsPatch)
  const settled = readFileSync(settingsFile, 'utf8')
  const rewritten = settled.replace('"ui-ink"', '"ds-ink"')
  assert.notEqual(rewritten, settled, 'the fixture exposes an equal-length theme id to rewrite')
  const identity = statSync(settingsFile)
  writeFileSync(settingsFile, rewritten)
  utimesSync(settingsFile, identity.atime, identity.mtime)
  assert.equal(store.get().theme, 'ds-ink', 'an equal-size rewrite with a restored mtime is detected')
  assert.equal(new AppSettingsStore(directory).get().theme, 'ds-ink', 'a new instance sees the same rewrite')

  // A missing/corrupt file still falls back to defaults and recovers afterwards.
  writeFileSync(settingsFile, '{not json')
  assert.equal(resolveColorTheme(store.get().theme), 'graphite', 'corrupt settings fall back to defaults')
  writeFileSync(settingsFile, JSON.stringify({ ...raw, theme: 'cx-porcelain', autoUpdateAgentsOnLaunch: false }, null, 2))
  assert.equal(store.get().theme, 'cx-porcelain', 'a repaired file is read again')
} finally {
  rmSync(directory, { recursive: true, force: true })
}
console.log('app-settings-store-cache: cached parse, external invalidation and save invalidation passed')
