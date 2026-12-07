import { lookup } from 'node:dns'
import * as http from 'node:http'
import * as https from 'node:https'
import { readFile } from 'node:fs/promises'
import { DOMParser } from '@xmldom/xmldom'
import ipaddr from 'ipaddr.js'
import { draftArticle, parseModelJson } from './article.js'
import { feedUrls, modelEndpoint, UserError, webUrl } from './settings.js'

const maxFeedBytes = 2 * 1024 * 1024
const publicAddress = value => ipaddr.isValid(value) && ipaddr.process(value).range() === 'unicast'
const cleanText = value => value.replace(/<[^>]{0,1000}>/g, ' ').replace(/\s+/g, ' ').trim()

function publicLookup(host, options, callback) {
  lookup(host, { all: true }, (error, addresses) => {
    if (error || !addresses.length || addresses.some(entry => !publicAddress(entry.address))) {
      callback(new Error('订阅需要可公开访问的网络地址。'))
    } else if (options.all) callback(null, addresses)
    else callback(null, addresses[0].address, addresses[0].family)
  })
}

async function fetchFeed(url, signal, redirects = 0) {
  const host = url.hostname.replace(/^\[|\]$/g, '')
  if ((ipaddr.isValid(host) && !publicAddress(host)) || (url.port && !['80', '443'].includes(url.port))) {
    throw new UserError('只允许访问公开订阅。')
  }
  const transport = url.protocol === 'https:' ? https : http
  const response = await new Promise((resolve, reject) => {
    const request = transport.get(url, {
      signal, lookup: publicLookup, agent: false,
      headers: { 'User-Agent': 'dsh-wechat-drafts', Accept: 'application/rss+xml, application/atom+xml, text/xml, application/xml' },
    }, incoming => {
      if ([301, 302, 303, 307, 308].includes(incoming.statusCode) && incoming.headers.location) {
        incoming.destroy()
        resolve({ location: incoming.headers.location })
        return
      }
      if (incoming.statusCode !== 200) {
        incoming.destroy()
        reject(new UserError(`订阅返回 HTTP ${incoming.statusCode}。`))
        return
      }
      const chunks = []
      let bytes = 0
      incoming.on('data', chunk => {
        bytes += chunk.length
        if (bytes > maxFeedBytes) incoming.destroy(new Error('订阅超过 2 MB。'))
        else chunks.push(chunk)
      })
      incoming.on('error', reject)
      incoming.on('end', () => resolve({ xml: Buffer.concat(chunks).toString('utf8') }))
    })
    request.on('error', reject)
  })
  if (response.xml !== undefined) return { xml: response.xml, url }
  if (redirects >= 3) throw new UserError('订阅重定向次数过多。')
  return fetchFeed(webUrl(new URL(response.location, url).href, '订阅地址'), signal, redirects + 1)
}

const children = (node, name) => Array.from(node?.childNodes || []).filter(child => child.nodeType === 1 && child.localName === name)
const elementText = (node, name) => children(node, name)[0]?.textContent?.trim() || ''

export function parseFeed(xml, url) {
  // An RSS or Atom feed does not need a DTD, external entities or HTML parsing.
  if (/<!DOCTYPE|<!ENTITY/i.test(xml)) throw new UserError('订阅存在不支持的 XML 声明。')
  const root = new DOMParser({ onError: () => {} }).parseFromString(xml, 'text/xml').documentElement
  const atom = root.localName === 'feed'
  const channel = atom ? root : children(root, 'channel')[0]
  if (!channel) throw new UserError('地址没有返回可识别的 RSS 或 Atom。')
  const items = children(atom || root.localName === 'RDF' ? root : channel, atom ? 'entry' : 'item')
  const source = cleanText(elementText(channel, 'title')).slice(0, 100) || url.hostname
  return items.slice(0, 250).flatMap(item => {
    const alternate = children(item, 'link').find(link => ['', 'alternate'].includes(link.getAttribute('rel') || ''))
    const href = atom ? alternate?.getAttribute('href') : elementText(item, 'link')
    const title = cleanText(elementText(item, 'title')).slice(0, 250)
    const published = atom ? elementText(item, 'published') : elementText(item, 'pubDate') || elementText(item, 'date')
    if (!href || !title || !published || !/\b\d{4}\b|^\d{4}-\d{2}-\d{2}T/.test(published)) return []
    const timestamp = Date.parse(published)
    if (!Number.isFinite(timestamp)) return []
    let link
    try {
      link = webUrl(new URL(href, url).href, '原文地址')
      link.hash = ''
      for (const key of [...link.searchParams.keys()]) {
        if (/^utm_|^(?:fbclid|gclid)$/i.test(key)) link.searchParams.delete(key)
      }
    } catch { return [] }
    return [{ title, source, url: link.href, timestamp, published,
      content: cleanText(elementText(item, 'encoded') || elementText(item, 'content') || elementText(item, 'description') || elementText(item, 'summary')).slice(0, 2500) }]
  })
}

export async function collect(settings, { signal, now = Date.now(), excluded = new Set() } = {}) {
  const cutoff = now - settings.hours * 3600_000
  const feeds = feedUrls(settings.feeds)
  const results = await Promise.allSettled(feeds.map(async url => {
    const fetched = await fetchFeed(url, combinedSignal(signal, 12_000))
    return parseFeed(fetched.xml, fetched.url)
      .filter(item => item.timestamp >= cutoff && item.timestamp <= now && !excluded.has(item.url) && item.content.length >= 24)
      .sort((a, b) => b.timestamp - a.timestamp).slice(0, 12)
  }))
  signal?.throwIfAborted()
  const working = results.filter(result => result.status === 'fulfilled')
  const failures = feeds.filter((_, i) => results[i].status === 'rejected').map(url => url.hostname)
  const unique = new Map()
  for (const item of working.flatMap(result => result.value).sort((a, b) => b.timestamp - a.timestamp)) {
    if (!unique.has(item.url)) unique.set(item.url, item)
  }
  return { candidates: [...unique.values()].slice(0, 30).map((item, i) => ({ id: i + 1, ...item })), working: working.length, failures }
}

export function combinedSignal(signal, timeout) {
  const deadline = AbortSignal.timeout(timeout)
  return signal ? AbortSignal.any([signal, deadline]) : deadline
}

export async function jsonReply(endpoint, options, service) {
  let response
  try { response = await fetch(endpoint, { ...options, credentials: 'omit', redirect: 'error' }) }
  catch { throw new UserError(`${service}连接失败或超时。`) }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {})
    throw new UserError(`${service}返回 HTTP ${response.status}。`)
  }
  let size = 0
  const chunks = []
  try {
    for await (const chunk of response.body) {
      size += chunk.length
      if (size > 2 * 1024 * 1024) throw new Error('limit')
      chunks.push(chunk)
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch { throw new UserError(`${service}回执无法读取为 JSON。`) }
}

export async function askModel(model, messages, signal) {
  if (!model) throw new UserError('请先选择用于写作的模型。')
  const endpoint = modelEndpoint(model.base)
  if (!model.key && !['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname)) throw new UserError('请先填写当前模型的 API Key。')
  const answer = await jsonReply(endpoint, {
    method: 'POST', signal: combinedSignal(signal, 120_000),
    headers: { 'Content-Type': 'application/json', ...(model.key ? { Authorization: `Bearer ${model.key}` } : {}) },
    body: JSON.stringify({ model: model.name, messages, stream: false }),
  }, '模型服务')
  const text = answer?.choices?.[0]?.message?.content
  if (typeof text !== 'string' || !text.trim()) throw new UserError('模型服务没有返回可用正文。')
  return text.trim()
}

export function validateArticles(reply, candidates, max) {
  const parsed = parseModelJson(reply)
  if (!Array.isArray(parsed?.articles) || parsed.articles.length > max) throw new UserError('模型返回的文章数量无效。')
  const sources = new Map(candidates.map(item => [item.id, item]))
  const used = new Set()
  const titles = new Set()
  return parsed.articles.map(article => {
    const itemId = article?.sourceId
    const source = sources.get(typeof itemId === 'string' && /^\d+$/.test(itemId) ? Number(itemId) : itemId)
    if (!source || used.has(source.id)) throw new UserError('模型返回了重复或缺失的来源编号 sourceId。')
    const { url, published, source: provider } = source
    const draft = draftArticle({ title: article.title, body: article.body, url })
    if (titles.has(draft.title)) throw new UserError('模型返回了重复标题。')
    used.add(source.id)
    titles.add(draft.title)
    return { ...draft, published, provider }
  })
}

async function generate(settings, system, payload, validate, signal) {
  const model = settings.models.find(item => item.id === settings.active)
  const messages = [{ role: 'system', content: system }, { role: 'user', content: JSON.stringify(payload) }]
  const first = await askModel(model, messages, signal)
  try { return validate(first) }
  catch (error) {
    const second = await askModel(model, [...messages, { role: 'assistant', content: first.slice(0, 30_000) },
      { role: 'user', content: `${error.message}请依据格式要求重新生成完整 JSON。` }], signal)
    return validate(second)
  }
}

const brief = settings => ({ topic: settings.topic, audience: settings.audience, guidance: settings.guidance, materials: settings.materials, timezone: settings.timezone })
const rule = filename => readFile(new URL(`../rules/${filename}`, import.meta.url), 'utf8')

export async function writeArticle(settings, signal) {
  return generate(settings, await rule('writing.md'), brief(settings), reply => {
    const result = parseModelJson(reply)
    return draftArticle({ title: result?.title, body: result?.body })
  }, signal)
}

export async function writeIssue(settings, candidates, signal) {
  const [editorial, format] = await Promise.all(['editorial.md', 'format.md'].map(rule))
  return generate(settings, `${editorial}\n\n${format}`, {
    ...brief(settings), maximumArticles: settings.articles,
    candidates: candidates.map(({ id, timestamp, ...candidate }) => ({ sourceId: id, ...candidate })),
  }, reply => validateArticles(reply, candidates, settings.articles), signal)
}
