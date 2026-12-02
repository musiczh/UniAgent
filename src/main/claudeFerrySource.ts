import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fetchSourceModelCatalog } from './codexSourceModels'
import { codexModelKey } from '../shared/codexModelIdentity'
import type { ModelDef, ReasoningEffort } from '../shared/types'
import type { ClaudeConnection } from './claudeSourceRuntime'

export function ferryHome(): string {
  if (process.env.FERRY_HOME) return process.env.FERRY_HOME
  if (process.platform === 'darwin') return join(homedir(), 'Library', 'Application Support', 'ferry')
  if (process.platform === 'win32') return join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'ferry')
  return join(process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share'), 'ferry')
}

/** Read the gateway port. Failures use fixed text so the control token is never echoed. */
export async function readFerryPort(home: string): Promise<number> {
  let text: string
  try {
    text = await readFile(join(home, 'runtime.json'), 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') throw error
    throw new Error('Ferry 运行状态文件无法读取')
  }
  if (text.length > 65536) throw new Error('Ferry 运行状态过大')
  let runtime: { port?: unknown } | undefined
  try {
    runtime = JSON.parse(text)
  } catch {
    throw new Error('Ferry 运行状态文件无法解析')
  }
  const port = runtime?.port
  if (!Number.isInteger(port) || (port as number) < 1 || (port as number) > 65535) throw new Error('Ferry 端口无效')
  return port as number
}

/** Discovery failure reason: tells whether Ferry is stopped, signed out or incompatible. */
export function describeFerryFailure(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error ?? '')
  if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return '本机 Ferry 未运行（找不到运行状态文件）'
  if (/运行状态过大|端口无效|运行状态文件无法解析|运行状态文件无法读取/.test(message)) {
    return 'Ferry 运行状态异常（端口或状态文件无效），请重启本机 Ferry'
  }
  if (/API Key 无法查询模型/.test(message)) return 'Ferry 未登录或登录已过期，请运行 ferry login 重新登录'
  if (/接口不支持模型查询/.test(message)) return '本机 Ferry 没有模型目录接口（Ferry 版本可能不兼容），请升级 Ferry 后重试'
  if (/模型查询过于频繁/.test(message)) return 'Ferry 模型查询过于频繁，请稍后刷新'
  if (/模型查询超时/.test(message)) return 'Ferry 未在预期时间内响应'
  if (/ECONNREFUSED|socket hang up|fetch failed/i.test(message)) return '无法连接本机 Ferry 网关，请确认它已启动'
  if (/模型接口返回无效数据|目录格式无效|响应过大/.test(message)) return '无法识别 Ferry 返回的模型目录（Ferry 版本可能不兼容）'
  if (/模型查询失败/.test(message)) return `Ferry 网关返回错误（${message}）`
  return '无法读取 Ferry 模型目录'
}

export function projectClaudeFerryModels(raw: any): ModelDef[] {
  if (!Array.isArray(raw?.data)) throw new Error('Ferry 模型目录格式无效')
  const models = new Map<string, ModelDef>()
  for (const entry of raw.data) {
    if (typeof entry?.id !== 'string' || !/^claude-[A-Za-z0-9._:-]+(?:\[1m\])?$/.test(entry.id) || entry.id.length > 120) continue
    const capabilities = entry.capabilities
    const efforts: ReasoningEffort[] = capabilities?.effort?.supported === true
      ? (['low', 'medium', 'high', 'xhigh', 'max'] as ReasoningEffort[]).filter(effort => capabilities.effort[effort]?.supported === true)
      : []
    const name = typeof entry.display_name === 'string' && entry.display_name.trim() ? entry.display_name.trim() : entry.id
    const source = { kind: 'third-party' as const, sourceId: 'ferry' }
    const id = codexModelKey(entry.id, source)
    models.set(id, {
      id, label: name.startsWith('Ferry ') ? name : `Ferry ${name}`, efforts,
      defaultEffort: efforts.includes('high') ? 'high' : efforts[0],
      contextWindow: Number.isSafeInteger(entry.max_input_tokens) && entry.max_input_tokens > 0 ? entry.max_input_tokens : undefined,
      imageInput: capabilities?.image_input?.supported === true,
      supportsFast: false, supportsMax: false, modelSource: source
    })
  }
  return [...models.values()]
}

/** Read the running gateway's catalog; never rewrites Claude's native settings or starts Ferry. */
export class ClaudeFerrySource {
  models: ModelDef[] = []
  private baseUrl?: string
  private failure?: string
  private flight?: Promise<void>

  constructor(private readonly home = ferryHome()) {}

  refresh(): Promise<void> {
    return this.flight ??= this.load().finally(() => { this.flight = undefined })
  }

  private async load(): Promise<void> {
    try {
      const port = await readFerryPort(this.home)
      const baseUrl = `http://127.0.0.1:${port}`
      const models = projectClaudeFerryModels(await fetchSourceModelCatalog(`${baseUrl}/v1`, 'ferry', 1500))
      this.models = models
      this.baseUrl = baseUrl
      this.failure = undefined
    } catch (error) {
      // Retain previously discovered rows so a transient failure does not erase a saved selection.
      this.baseUrl = undefined
      this.failure = describeFerryFailure(error)
    }
  }

  assertReady(model: string): void {
    if (!this.baseUrl) {
      throw new Error(`Ferry 模型不可用：${this.failure ?? '无法读取本机 Ferry 运行状态'}。请确认本机 Ferry 已启动并登录（ferry status），然后刷新 Claude 状态`)
    }
    if (!this.models.some(value => value.id === codexModelKey(model, { kind: 'third-party', sourceId: 'ferry' }))) {
      throw new Error(this.models.length
        ? `Ferry 模型 ${model} 不在当前 Ferry 目录中，可能已下线，请刷新 Claude 状态后重新选择`
        : 'Ferry 目录中没有可用模型，可能未登录或登录已过期，请运行 ferry status 检查后刷新 Claude 状态')
    }
  }

  async connection(model: string): Promise<ClaudeConnection> {
    await this.refresh()
    this.assertReady(model)
    const selected = this.models.find(value => value.id === codexModelKey(model, { kind: 'third-party', sourceId: 'ferry' }))!
    return { preset: 'ferry', baseUrl: this.baseUrl!, apiKey: 'ferry', model,
      efforts: selected.efforts, defaultEffort: selected.defaultEffort }
  }
}
