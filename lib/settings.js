import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

export class UserError extends Error {}

export const defaults = {
  mode: 'write', topic: '', audience: '', guidance: '', materials: '', feeds: '', hours: 48, articles: 4,
  models: [], active: '', appId: '', appSecret: '', coverMediaId: '', comments: 'off',
  scheduled: false, time: '09:00', timezone: 'Asia/Shanghai',
}

export function dataDirectory() {
  return resolve(process.env.DSH_WECHAT_DRAFTS_HOME || join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'extensions', 'wechat-drafts'))
}

export async function readJson(file, fallback) {
  try {
    return JSON.parse(await readFile(file, 'utf8'))
  } catch (error) {
    if (error.code === 'ENOENT') return fallback
    throw error
  }
}

export async function writeJson(file, value) {
  const temporary = `${file}.${randomUUID()}.tmp`
  try {
    await writeFile(temporary, JSON.stringify(value), { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    await rename(temporary, file)
  } finally {
    await rm(temporary, { force: true })
  }
}

export async function prepareDirectory(directory) {
  await mkdir(directory, { recursive: true, mode: 0o700 })
}

export function webUrl(value, label) {
  let url
  try { url = new URL(value) } catch { throw new UserError(`${label}需为有效的 URL。`) }
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) {
    throw new UserError(`${label}需为不含登录信息的 HTTP 或 HTTPS URL。`)
  }
  return url
}

export function modelEndpoint(base) {
  const url = webUrl(base, '模型地址')
  if (url.search || url.hash || (url.protocol === 'http:' && !['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname))) {
    throw new UserError('模型地址需使用 HTTPS，或使用本机 HTTP 地址，且不能带参数或片段。')
  }
  const path = url.pathname.replace(/\/+$/, '')
  url.pathname = path.endsWith('/chat/completions') ? path : `${path}/chat/completions`
  return url
}

export function feedUrls(value) {
  const lines = [...new Set(value.split(/\r?\n/).map(line => line.trim()).filter(Boolean))]
  if (lines.length > 12) throw new UserError('最多配置 12 个新闻订阅。')
  return lines.map(line => {
    const url = webUrl(line, '订阅地址')
    if (url.port && !['80', '443'].includes(url.port)) throw new UserError('订阅地址需使用标准 HTTP 或 HTTPS 端口。')
    url.hash = ''
    return url
  })
}

function boundedText(value, max, label) {
  if (typeof value !== 'string' || value.length > max) throw new UserError(`${label}最多 ${max} 个字符。`)
  return value.trim()
}

export function normalizeSettings(input, old) {
  const value = { ...defaults }
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new UserError('设置格式无效。')
  for (const [key, length, label] of [
    ['topic', 2000, '写作任务'], ['audience', 300, '目标读者'], ['guidance', 4000, '写作要求'], ['materials', 18000, '参考材料'],
    ['feeds', 6000, '新闻订阅'], ['appId', 100, 'AppID'], ['coverMediaId', 200, '封面媒体 ID'],
    ['timezone', 80, '时区'], ['time', 5, '运行时间'],
  ]) value[key] = boundedText(input[key] ?? defaults[key], length, label)
  value.mode = input.mode === 'feed' ? 'feed' : 'write'
  value.appSecret = input.clearAppSecret ? '' : boundedText(input.appSecret || '', 500, 'AppSecret') || (value.appId === old.appId ? old.appSecret : '')
  if (value.appId && !/^wx[a-zA-Z0-9_-]{4,98}$/.test(value.appId)) throw new UserError('请输入公众号的 AppID。')
  if (value.coverMediaId && !/^[A-Za-z0-9_-]+$/.test(value.coverMediaId)) throw new UserError('封面媒体 ID 格式无效。')
  value.feeds = feedUrls(value.feeds).join('\n')
  value.hours = Number(input.hours)
  value.articles = Number(input.articles)
  if (!Number.isInteger(value.hours) || value.hours < 6 || value.hours > 168) throw new UserError('新闻时效范围为 6 至 168 小时。')
  if (!Number.isInteger(value.articles) || value.articles < 1 || value.articles > 8) throw new UserError('每期最多 1 至 8 篇。')
  if (!Array.isArray(input.models) || input.models.length > 10) throw new UserError('最多配置 10 个模型。')
  const previous = new Map(old.models.map(model => [model.id, model]))
  value.models = input.models.map(model => {
    if (!model || typeof model !== 'object' || !/^[a-zA-Z0-9-]{1,60}$/.test(model.id)) throw new UserError('模型条目无效。')
    const name = boundedText(model.name, 120, '模型名称')
    const base = boundedText(model.base, 600, '模型地址')
    const label = boundedText(model.label, 80, '模型备注')
    if (!name || !base) throw new UserError('请填写模型名称和地址。')
    modelEndpoint(base)
    const existing = previous.get(model.id)
    const keep = existing && modelEndpoint(existing.base).origin === modelEndpoint(base).origin
    const key = model.clearKey ? '' : boundedText(model.key || '', 2000, '模型 API Key') || (keep ? existing.key : '')
    if (/\s/.test(key)) throw new UserError('模型 API Key 不能包含空白字符。')
    return { id: model.id, label, base, name, key }
  })
  if (new Set(value.models.map(model => model.id)).size !== value.models.length) throw new UserError('存在重复的模型条目。')
  value.active = value.models.some(model => model.id === input.active) ? input.active : value.models[0]?.id || ''
  value.comments = ['all', 'fans', 'off'].includes(input.comments) ? input.comments : defaults.comments
  value.scheduled = input.scheduled === true
  if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value.time)) throw new UserError('请输入有效的运行时间。')
  try { new Intl.DateTimeFormat('zh-CN', { timeZone: value.timezone }) } catch { throw new UserError('请输入有效的 IANA 时区，如 Asia/Shanghai。') }
  if (value.scheduled && (!value.topic || (value.mode === 'feed' && !value.feeds) || !value.active || !value.appId || !value.appSecret)) {
    throw new UserError('启用定时送稿前请先完成写作、模型和微信配置。订阅模式还需填写来源。')
  }
  return value
}

export function publicSettings(settings) {
  const { appSecret, models, ...visible } = settings
  return { ...visible, hasAppSecret: Boolean(appSecret), models: models.map(({ key, ...model }) => ({ ...model, hasKey: Boolean(key) })) }
}
