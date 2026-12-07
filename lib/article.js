import MarkdownIt from 'markdown-it'
import { UserError, webUrl } from './settings.js'

const markdown = new MarkdownIt({ html: false, linkify: false, breaks: true })
markdown.validateLink = value => /^https?:\/\//i.test(value)
markdown.renderer.rules.image = (tokens, index) => markdown.utils.escapeHtml(tokens[index].content)

export const validTitle = title => typeof title === 'string' && title.trim().length > 0 && [...title.trim()].length <= 60
  && !/[\r\n\x00-\x1f<>]|(?:\.{2,}|…|[、，：,:;；·])$/u.test(title.trim())

export function parseModelJson(reply) {
  try { return JSON.parse(reply.replace(/^```(?:json)?\s*\n([\s\S]*?)\n```$/i, '$1')) }
  catch { throw new UserError('模型未按要求返回图文 JSON。') }
}

export function draftArticle(input) {
  let title = typeof input?.title === 'string' ? input.title.trim() : ''
  let body = typeof input?.body === 'string' ? input.body.trim() : ''
  const heading = /^#\s+([^\r\n]+)(?:\r?\n|$)/u.exec(body)
  if (heading && (!title || title === heading[1].trim())) {
    title ||= heading[1].trim()
    body = body.slice(heading[0].length).trim()
  }
  if (!validTitle(title)) throw new UserError('请输入完整文章标题，最多 60 个字。')
  if (!body || body.length > 16_000) throw new UserError('请输入正文，最多 16,000 个字符。')
  const url = input.url ? webUrl(input.url, '原文地址').href : ''
  return { title, body, url }
}

export function renderArticle(article, timezone) {
  const escape = markdown.utils.escapeHtml
  const date = article.published && (/^\d{4}-\d{2}-\d{2}$/.test(article.published) ? article.published : new Intl.DateTimeFormat('zh-CN', {
    dateStyle: 'long', timeZone: timezone,
  }).format(new Date(article.published)))
  const credit = [article.provider, date].filter(Boolean).map(escape).join(' · ')
  const source = article.url || credit ? `<p style="margin-top:24px;font-size:13px;color:#5d6576;line-height:1.7;">${credit ? `${credit}<br/>` : ''}${article.url ? `<a href="${escape(article.url)}" style="color:#2859a5;">原文链接</a>` : ''}</p>` : ''
  const body = markdown.render(article.body).replaceAll('<p>', '<p style="margin:0 0 16px;line-height:1.85;">')
  return `<section style="padding:6px 3px;color:#272935;font-size:16px;line-height:1.85;overflow-wrap:anywhere;">${body}${source}</section>`
}

export function articleDigest(article) {
  const plain = markdown.parse(article.body, {}).find(token => token.type === 'inline')?.children
    ?.filter(token => ['text', 'code_inline'].includes(token.type)).map(token => token.content).join('') || article.title
  return [...plain].slice(0, 100).join('')
}
