import { createHash } from 'node:crypto'
import { open, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { draftArticle, renderArticle } from './article.js'
import { askModel, collect, writeArticle, writeIssue } from './news.js'
import { defaults, normalizeSettings, prepareDirectory, publicSettings, readJson, UserError, writeJson } from './settings.js'
import { submitDraft, testWechat } from './wechat.js'

const emptyState = () => ({ job: null, preview: null, pending: null, lastDraft: null, covers: {}, history: [], lastSchedule: '' })
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const fingerprint = settings => hash([
  settings.mode, settings.topic, settings.audience, settings.guidance, settings.materials, settings.timezone,
  ...(settings.mode === 'feed' ? [settings.feeds, settings.hours, settings.articles] : []),
  settings.models.find(item => item.id === settings.active)?.base, settings.models.find(item => item.id === settings.active)?.name,
])
const articleKey = article => article.published && article.url ? article.url : hash([article.title, article.body])

export function userMessage(error) {
  return error instanceof UserError ? error.message : '操作失败。请检查运行目录权限和配置文件。'
}

export function localTime(now, timezone) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(now).map(part => [part.type, part.value]))
  return { day: `${parts.year}-${parts.month}-${parts.day}`, time: `${parts.hour}:${parts.minute}` }
}

export class Workflow {
  constructor(directory, providers = {}) {
    this.directory = directory
    this.settingsPath = join(directory, 'settings.json')
    this.statePath = join(directory, 'state.json')
    this.lockPath = join(directory, 'run.lock')
    this.controller = new AbortController()
    this.collect = providers.collect || collect
    this.writeArticle = providers.writeArticle || writeArticle
    this.writeIssue = providers.writeIssue || writeIssue
  }

  async settings() { return { ...defaults, ...await readJson(this.settingsPath, {}) } }
  async state() { return { ...emptyState(), ...await readJson(this.statePath, {}) } }
  async saveState(state) { await writeJson(this.statePath, state) }

  async exclusive(operation) {
    await prepareDirectory(this.directory)
    let handle
    try { handle = await open(this.lockPath, 'wx', 0o600) }
    catch (error) {
      if (error.code === 'EEXIST') throw new UserError('另一个设置或草稿任务正在运行。请稍后再试。')
      throw error
    }
    try { return await operation() }
    finally {
      await handle.close()
      await rm(this.lockPath, { force: true })
    }
  }

  async save(input) {
    return this.exclusive(async () => {
      const value = normalizeSettings(input, await this.settings())
      await writeJson(this.settingsPath, value)
      return publicSettings(value)
    })
  }

  async status() {
    const [settings, state] = await Promise.all([this.settings(), this.state()])
    return {
      busy: Boolean(this.running), job: state.job, preview: state.preview ? {
        created: state.preview.created,
        articles: state.preview.articles.map(article => ({ ...article, html: renderArticle(article, settings.timezone) })),
      } : null,
      pending: state.pending ? { appId: state.pending.appId, titles: state.pending.titles } : null,
      lastDraft: state.lastDraft, model: settings.models.find(item => item.id === settings.active)?.name || '',
      schedule: settings.scheduled ? `${settings.time} (${settings.timezone})` : '',
    }
  }

  async test(kind) {
    const settings = await this.settings()
    const signal = this.controller.signal
    if (kind === 'wechat') return `已读取微信草稿箱，当前共 ${await testWechat(settings, signal)} 份草稿。`
    if (kind === 'model') {
      await askModel(settings.models.find(item => item.id === settings.active), [{ role: 'user', content: '请回复 OK，确认连接。' }], signal)
      return '当前模型已返回内容。'
    }
    const result = await this.collect(settings, { signal })
    return `成功读取 ${result.working} 个订阅，时效窗口内有 ${result.candidates.length} 条候选。${result.failures.length ? `读取失败：${result.failures.join('、')}。` : ''}`
  }

  async importDraft(input) {
    return this.exclusive(async () => {
      const article = draftArticle(input)
      const state = await this.state()
      const created = new Date().toISOString()
      state.preview = { kind: 'import', articles: [article], created }
      state.job = { mode: 'import', status: 'success', time: created, message: '已导入文稿，可预览并送到微信草稿箱。' }
      await this.saveState(state)
      return state.job
    })
  }

  async generate(settings, previous, signal) {
    if (!settings.topic || !settings.active) throw new UserError('请先填写写作任务并选用 AI 模型。')
    if (settings.mode === 'write') return { articles: [await this.writeArticle(settings, signal)], note: '' }
    if (!settings.feeds) throw new UserError('订阅写作需要填写 RSS 或 Atom 来源。')
    const found = await this.collect(settings, { signal, excluded: previous })
    const note = found.failures.length ? ` ${found.failures.length} 个订阅读取失败。` : ''
    if (!found.working) throw new UserError(`没有可读取的订阅。${note}`)
    return { articles: found.candidates.length ? await this.writeIssue(settings, found.candidates, signal) : [], note }
  }

  async start(mode, scheduledDay = '') {
    if (this.running) throw new UserError('已有任务正在生成稿件。')
    const task = this.exclusive(async () => {
      const state = await this.state()
      const settings = await this.settings()
      if (scheduledDay && (!settings.scheduled || state.lastSchedule === scheduledDay)) return null
      if (scheduledDay) state.lastSchedule = scheduledDay
      state.job = { mode, status: 'running', time: new Date().toISOString(), message: '正在处理稿件。' }
      await this.saveState(state)
      try {
        state.job.message = await this.run(settings, state, mode)
        state.job.status = 'success'
      } catch (error) {
        state.job.message = userMessage(error)
        state.job.status = 'error'
      }
      await this.saveState(state)
      return state.job
    })
    this.running = task
    try { return await task } finally { this.running = null }
  }

  async run(settings, state, mode) {
    const signal = this.controller.signal
    if (mode !== 'preview') {
      if (state.pending) throw new UserError('上次建稿结果待确认。请先在设置页处理。')
      if (!settings.appId || !settings.appSecret) throw new UserError('请先完成公众号配置。')
    }
    const previous = new Set(state.history.filter(item => item.appId === settings.appId).flatMap(item => item.keys))
    let note = ''
    if (mode !== 'send') {
      const result = await this.generate(settings, previous, signal)
      const { articles } = result
      note = result.note
      state.preview = { kind: settings.mode, articles, created: new Date().toISOString(), fingerprint: fingerprint(settings) }
      if (!articles.length) return `本次没有符合主题和时效的订阅内容。${note}`
      await this.saveState(state)
      if (mode === 'preview') return `已生成 ${articles.length} 篇预览。${note}`
    }
    const preview = state.preview
    if (!preview?.articles.length) throw new UserError('请先生成或导入一篇文稿。')
    if (preview.kind !== 'import' && preview.fingerprint !== fingerprint(settings)) throw new UserError('写作设置已改变，请重新生成预览。')
    if (preview.kind === 'feed' && preview.articles.some(item => Date.parse(item.published) < Date.now() - settings.hours * 3600_000)) throw new UserError('预览中的内容已超出设置的时效。请重新生成。')
    if (preview.articles.some(item => previous.has(articleKey(item)))) throw new UserError('这份预览包含已送到本公众号的内容。')
    const { id, verified } = await submitDraft(settings, preview.articles, {
      signal, cachedCover: state.covers[settings.appId],
      saveCover: async cover => { state.covers[settings.appId] = cover; await this.saveState(state) },
      prepare: async () => {
        state.pending = { appId: settings.appId, keys: preview.articles.map(articleKey), titles: preview.articles.map(item => item.title) }
        await this.saveState(state)
      },
      rejected: async clearCover => {
        state.pending = null
        if (clearCover) delete state.covers[settings.appId]
        await this.saveState(state)
      },
      accepted: async draftId => {
        this.remember(state)
        state.lastDraft = { id: draftId, count: preview.articles.length, time: new Date().toISOString(), verified: false }
        await this.saveState(state)
      },
    })
    state.lastDraft.verified = verified
    return `微信已接收 ${preview.articles.length} 篇草稿。${verified ? '已回读并核对标题与篇数。' : '请在草稿箱核对篇数和标题。'}${note} 草稿 ID ${id}`
  }

  remember(state) {
    state.history = [...state.history, { appId: state.pending.appId, keys: state.pending.keys }].slice(-1000)
    state.pending = null
  }

  async resolvePending(found) {
    await this.exclusive(async () => {
      const state = await this.state()
      if (!state.pending) throw new UserError('当前没有待确认的建稿。')
      if (found) this.remember(state)
      else state.pending = null
      await this.saveState(state)
    })
  }

  async tick() {
    if (this.running) return
    const settings = await this.settings()
    if (!settings.scheduled) return
    const { day, time } = localTime(new Date(), settings.timezone)
    if (time < settings.time || (await this.state()).lastSchedule === day) return
    await this.start('draft', day)
  }

  stop() { this.controller.abort() }
}
