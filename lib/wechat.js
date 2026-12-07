import { readFile } from 'node:fs/promises'
import { articleDigest, renderArticle } from './article.js'
import { combinedSignal, jsonReply } from './news.js'
import { UserError } from './settings.js'

export const validMediaId = id => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,220}$/.test(id)

function wechatError(result, action) {
  if (!Number.isInteger(result?.errcode) || result.errcode === 0) return
  const next = { 40013: '核对 AppID', 40125: '核对 AppSecret', 40164: '检查运行 Harness 的机器出口 IP 是否在白名单',
    48001: '检查公众号接口权限', 40007: '检查封面是否为该公众号的永久图片素材', 45009: '请求达到微信频率限制' }[result.errcode]
  throw new UserError(`微信${action}失败（${result.errcode}）。${next ? `请${next}。` : ''}`)
}

async function post(path, data, signal, token) {
  const url = new URL(`/cgi-bin/${path}`, 'https://api.weixin.qq.com')
  if (token) url.searchParams.set('access_token', token)
  if (path === 'material/add_material') url.searchParams.set('type', 'image')
  return jsonReply(url, {
    method: data === undefined ? 'GET' : 'POST', signal: combinedSignal(signal, 25_000),
    ...(data === undefined ? {} : data instanceof FormData ? { body: data } : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) }),
  }, '微信接口')
}

async function accessToken(settings, signal) {
  if (!settings.appId || !settings.appSecret) throw new UserError('请先填写微信公众号 AppID 和 AppSecret。')
  const result = await post('stable_token', { grant_type: 'client_credential', appid: settings.appId, secret: settings.appSecret, force_refresh: false }, signal)
  wechatError(result, '授权')
  if (typeof result?.access_token !== 'string' || !result.access_token || result.access_token.length > 4096) throw new UserError('微信缺少 access_token。')
  return result.access_token
}

export async function testWechat(settings, signal) {
  const token = await accessToken(settings, signal)
  const response = await post('draft/count', undefined, signal, token)
  wechatError(response, '草稿权限查询')
  if (!Number.isInteger(response?.total_count)) throw new UserError('微信没有返回草稿数量。')
  return response.total_count
}

export class DraftUncertain extends UserError {}

export async function submitDraft(settings, articles, { signal, cachedCover, saveCover, prepare, rejected, accepted }) {
  const token = await accessToken(settings, signal)
  let cover = settings.coverMediaId || cachedCover
  if (!cover) {
    const form = new FormData()
    const image = await readFile(new URL('../panel/cover.jpg', import.meta.url))
    form.set('media', new Blob([image], { type: 'image/jpeg' }), 'article-cover.jpg')
    const uploaded = await post('material/add_material', form, signal, token)
    wechatError(uploaded, '封面上传')
    cover = uploaded?.media_id
    if (!validMediaId(cover)) throw new UserError('微信缺少封面媒体 ID。')
    await saveCover(cover)
  }
  const payload = { articles: articles.map(article => ({
    title: article.title, thumb_media_id: cover, content: renderArticle(article, settings.timezone),
    digest: articleDigest(article), ...(article.url ? { content_source_url: article.url } : {}),
    need_open_comment: Number(settings.comments !== 'off'), only_fans_can_comment: Number(settings.comments === 'fans'),
  })) }
  if (payload.articles.some(article => Buffer.byteLength(article.content) > 20_000)) throw new UserError('部分文章的排版内容过长。请缩短篇幅后再试。')
  signal?.throwIfAborted()
  await prepare()
  let result
  try { result = await post('draft/add', payload, signal, token) }
  catch { throw new DraftUncertain('微信未返回明确的创建结果。请先到公众号草稿箱确认。') }
  if (Number.isInteger(result?.errcode) && result.errcode !== 0) {
    await rejected(result.errcode === 40007 && !settings.coverMediaId)
    wechatError(result, '建稿')
  }
  const id = result?.media_id
  if (!validMediaId(id)) throw new DraftUncertain('微信未返回草稿媒体 ID。请先到公众号草稿箱确认。')
  await accepted(id)
  let verified = false
  try {
    const response = await post('draft/get', { media_id: id }, signal, token)
    verified = Array.isArray(response?.news_item) && response.news_item.length === articles.length && response.news_item.every((item, i) => item.title === articles[i].title)
  } catch { /* The successful draft ID is already persisted. */ }
  return { id, verified }
}
