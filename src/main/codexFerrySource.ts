import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { projectModelCache } from './agents'
import { describeFerryFailure, ferryHome, readFerryPort } from './claudeFerrySource'
import { fetchSourceModelCatalog } from './codexSourceModels'
import { resolveUserDataHome } from './userData'
import { codexModelKey } from '../shared/codexModelIdentity'
import type { ModelDef } from '../shared/types'

const source = { kind: 'third-party' as const, sourceId: 'ferry' }

/** Catalog snapshots back running turns, so old ones are pruned only after they cannot be in use. */
export const FERRY_CATALOG_RETENTION_MS = 7 * 24 * 60 * 60 * 1000
export const FERRY_CATALOG_RETENTION_LIMIT = 128
/** Snapshots younger than this may belong to a turn that has not read them yet. */
export const FERRY_CATALOG_MIN_LIVE_MS = 24 * 60 * 60 * 1000
const FERRY_CATALOG_FILE = /^catalog-[0-9a-f]{64}\.json$/
const FERRY_CATALOG_TEMPORARY = /^catalog-[0-9a-f]{64}\.json\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp$/
const FERRY_TEMPORARY_RETENTION_MS = 60 * 60 * 1000

/** An external Ferry installation owns discovery and authentication. */
export class CodexFerrySource {
  models: ModelDef[] = []
  private baseUrl?: string
  private failure?: string
  private flight?: Promise<void>
  private catalog = ''
  private readonly directory = join(resolveUserDataHome(), 'codex-ferry')
  private catalogFile?: string
  /** Snapshots already written into Codex arguments must survive this process's own pruning. */
  private readonly handedOut = new Set<string>()

  constructor(private readonly home = ferryHome()) {}

  refresh(): Promise<void> {
    return this.flight ??= this.load().finally(() => { this.flight = undefined })
  }

  private async load(): Promise<void> {
    // Cleanup runs before Ferry is queried so a broken gateway cannot keep stale snapshots around.
    await this.pruneCatalogCache()
    try {
      const port = await readFerryPort(this.home)
      const baseUrl = `http://127.0.0.1:${port}/v1`
      // Ferry returns Claude's `data` catalog for all other User-Agents.
      const raw = await fetchSourceModelCatalog(baseUrl, 'ferry', 1500, 'uniagent_codex/1.0.0') as any
      if (!Array.isArray(raw?.models)) throw new Error('Ferry Codex 模型目录格式无效')
      const entries = new Map<string, any>()
      for (const entry of raw.models) {
        if (typeof entry?.slug !== 'string' || !/^ferry-[A-Za-z0-9._:-]+$/.test(entry.slug) || entry.slug.length > 120 ||
            entry.hidden === true || entry.visibility && entry.visibility !== 'list') continue
        entries.set(entry.slug, entry)
      }
      const catalog = JSON.stringify({ models: [...entries.values()] })
      const models = projectModelCache([...entries.values()]).map(model => ({
        ...model, id: codexModelKey(model.id, source),
        label: model.label.startsWith('Ferry ') ? model.label : `Ferry ${model.label}`,
        contextWindow: Number.isSafeInteger(model.contextWindow) && model.contextWindow! > 0 ? model.contextWindow : undefined,
        imageInput: entries.get(model.id).input_modalities?.includes('image') === true,
        supportsFast: false, supportsMax: false, maxContextWindow: undefined, modelSource: source
      }))
      this.catalogFile = await this.writeCatalog(catalog)
      this.catalog = catalog
      this.models = models
      this.baseUrl = baseUrl
      this.failure = undefined
    } catch (error) {
      // Preserve a saved selection during a transient failure, but never route
      // it through native Codex or another provider while Ferry is unavailable.
      this.baseUrl = undefined
      this.failure = describeFerryFailure(error)
    }
  }

  /** Separate discoveries share application data: unique temporary files avoid rename races. */
  private async writeCatalog(catalog: string): Promise<string> {
    const catalogFile = join(this.directory, `catalog-${createHash('sha256').update(catalog).digest('hex')}.json`)
    try {
      if ((await stat(catalogFile)).isFile()) return catalogFile
    } catch { /* a snapshot removed by another discovery is rewritten below */ }
    const temporary = `${catalogFile}.${randomUUID()}.tmp`
    await mkdir(this.directory, { recursive: true, mode: 0o700 })
    try {
      await writeFile(temporary, catalog, { mode: 0o600, flag: 'wx' })
      await rename(temporary, catalogFile)
    } finally { await rm(temporary, { force: true }) }
    return catalogFile
  }

  /**
   * Immutable snapshots are shared with other discoveries and may still be read by a turn,
   * so only snapshots this process never handed out and that are old enough are removed.
   */
  private async pruneCatalogCache(): Promise<void> {
    try {
      const names = await readdir(this.directory)
      const now = Date.now()
      const catalogs: { path: string; at: number }[] = []
      for (const name of names) {
        const path = join(this.directory, name)
        try {
          const info = await stat(path)
          if (!info.isFile()) continue
          if (FERRY_CATALOG_FILE.test(name)) catalogs.push({ path, at: info.mtimeMs })
          else if (FERRY_CATALOG_TEMPORARY.test(name) && now - info.mtimeMs > FERRY_TEMPORARY_RETENTION_MS) await rm(path, { force: true })
        } catch { /* another discovery may be replacing this file */ }
      }
      catalogs.sort((left, right) => right.at - left.at)
      await Promise.all(catalogs.map(async (catalog, index) => {
        if (catalog.path === this.catalogFile || this.handedOut.has(catalog.path)) return
        if (now - catalog.at <= FERRY_CATALOG_MIN_LIVE_MS) return
        if (now - catalog.at <= FERRY_CATALOG_RETENTION_MS && index < FERRY_CATALOG_RETENTION_LIMIT) return
        await rm(catalog.path, { force: true }).catch(() => {})
      }))
    } catch { /* pruning must never fail discovery */ }
  }

  assertReady(model: string): void {
    if (!this.baseUrl) {
      throw new Error(`Ferry 模型不可用：${this.failure ?? '无法读取本机 Ferry 运行状态'}。请确认本机 Ferry 已启动并登录（ferry status），然后刷新 Codex 状态`)
    }
    if (!this.catalogFile || !this.models.some(value => value.id === codexModelKey(model, source))) {
      throw new Error(this.models.length
        ? `Ferry 模型 ${model} 不在当前 Ferry 目录中，可能已下线，请刷新 Codex 状态后重新选择`
        : 'Ferry 目录中没有可用模型，可能未登录或登录已过期，请运行 ferry status 检查后刷新 Codex 状态')
    }
  }

  runtimeArgs(model: string): string[] {
    this.assertReady(model)
    this.handedOut.add(this.catalogFile!)
    const provider = 'uniagent-ferry'
    return [
      '-c', `model=${JSON.stringify(model)}`,
      '-c', `review_model=${JSON.stringify(model)}`,
      '-c', `model_provider=${JSON.stringify(provider)}`,
      '-c', `model_providers.${provider}.name="Ferry"`,
      '-c', `model_providers.${provider}.base_url=${JSON.stringify(this.baseUrl)}`,
      '-c', `model_providers.${provider}.wire_api="responses"`,
      '-c', `model_providers.${provider}.requires_openai_auth=false`,
      '-c', `model_providers.${provider}.experimental_bearer_token="ferry"`,
      '-c', `model_providers.${provider}.supports_websockets=false`,
      '-c', `model_providers.${provider}.supports_standalone_web_search=true`,
      '-c', `model_providers.${provider}.http_headers.x-openai-actor-authorization="ferry"`,
      '-c', `model_catalog_json=${JSON.stringify(this.catalogFile)}`,
      '-c', 'features.enable_request_compression=false'
    ]
  }
}
