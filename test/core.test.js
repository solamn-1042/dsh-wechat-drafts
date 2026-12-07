import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { draftArticle, renderArticle } from '../lib/article.js'
import { parseFeed, validateArticles, collect } from '../lib/news.js'
import { launchPanel } from '../lib/panel.js'
import { defaults, modelEndpoint, normalizeSettings, publicSettings } from '../lib/settings.js'
import { testWechat } from '../lib/wechat.js'
import { localTime, Workflow } from '../lib/workflow.js'

const article = {
  title: '一项技术发布及其影响', body: '第一段说明公开发布的新内容。\n\n第二段为读者介绍实际影响。',
  url: 'https://news.example.org/new', published: new Date().toISOString(), provider: 'Example',
}

test('feeds retain first-published timestamps and canonical links', async () => {
  const url = new URL('https://news.example.org/feed')
  const rss = `<rss version="2.0"><channel><title>Example</title><item><title>Launch</title><link>/new?utm_medium=rss&amp;x=1</link><pubDate>Wed, 02 Dec 2026 00:00:00 GMT</pubDate><description><![CDATA[<p>Public release details here.</p>]]></description></item><item><title>No date</title><link>/old</link></item></channel></rss>`
  assert.deepEqual(parseFeed(rss, url), [{ title: 'Launch', source: 'Example', url: 'https://news.example.org/new?x=1',
    timestamp: Date.UTC(2026, 11, 2), published: 'Wed, 02 Dec 2026 00:00:00 GMT', content: 'Public release details here.' }])
  const atom = `<feed xmlns="http://www.w3.org/2005/Atom"><title>Example</title><entry><title>Old</title><link href="/old"/><updated>2026-12-03T00:00:00Z</updated></entry><entry><title>New</title><link href="/new"/><published>2026-12-02T00:00:00Z</published></entry></feed>`
  assert.deepEqual(parseFeed(atom, url).map(item => item.title), ['New'])
  assert.throws(() => parseFeed('<!DOCTYPE rss><rss/>', url), /XML/)
  const blocked = await collect({ feeds: 'http://127.0.0.1/private', hours: 48 })
  assert.equal(blocked.working, 0)
})

test('title and citation checks reject invalid output and retain original source', () => {
  const candidate = { id: 1, source: 'Example', published: article.published, url: article.url }
  const raw = { ...article, sourceId: 1, url: 'https://ignored.example.org' }
  const response = articles => JSON.stringify({ articles })
  assert.deepEqual(validateArticles(response([raw]), [candidate], 1), [article])
  assert.throws(() => validateArticles(response([raw, { ...raw, title: '另一篇' }]), [candidate], 2), /重复/)
  for (const title of ['这条标题被截断…', '超'.repeat(61)]) {
    assert.throws(() => validateArticles(response([{ ...raw, title }]), [candidate], 2), /标题/)
  }
})

test('import preserves Markdown structure, permits dates and escapes raw HTML', () => {
  const imported = draftArticle({ body: '# 12月工作坊\n\n## 集合\n\n- **地点**\n\n<img src="https://example.org/pixel">\n\n[Unsafe](javascript:alert(1))' })
  assert.equal(imported.title, '12月工作坊')
  assert.equal(imported.url, '')
  const output = renderArticle(imported, 'Asia/Shanghai')
  assert.match(output, /<h2>集合<\/h2>/)
  assert.match(output, /<strong>地点<\/strong>/)
  assert.doesNotMatch(output, /<img|href="javascript:/)
})

test('direct writing sends only the brief to the model and imports without any model or feeds', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'wechat-drafts-direct-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const workflow = new Workflow(directory, { collect: async () => assert.fail('Unexpected RSS collection') })
  const calls = []
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push(url.pathname)
    if (url.pathname.endsWith('/chat/completions')) {
      const brief = JSON.parse(JSON.parse(options.body).messages[1].content)
      assert.equal(brief.topic, '写一份活动指南')
      assert.equal(brief.materials, '现场提供签到服务')
      assert.equal(Object.hasOwn(brief, 'candidates'), false)
      return Response.json({ choices: [{ message: { content: JSON.stringify({ title: '活动指南', body: '## 签到\n\n到场后办理签到。' }) } }] })
    }
    if (url.pathname.endsWith('/stable_token')) return Response.json({ access_token: 'token' })
    if (url.pathname.endsWith('/add')) {
      const payload = JSON.parse(options.body).articles[0]
      assert.equal(payload.title, '导入稿')
      assert.match(payload.content, /<strong>审核<\/strong>/)
      assert.equal(Object.hasOwn(payload, 'content_source_url'), false)
      return Response.json({ media_id: 'draft' })
    }
    if (url.pathname.endsWith('/get')) return Response.json({ news_item: [{ title: '导入稿' }] })
    assert.fail(`Unexpected network path: ${url.pathname}`)
  })
  await workflow.save({ ...defaults, topic: '写一份活动指南', materials: '现场提供签到服务',
    models: [{ id: 'one', label: '', name: 'model', base: 'https://example.org', key: 'test-token' }] })
  assert.equal((await workflow.start('preview')).status, 'success')
  assert.match((await workflow.status()).preview.articles[0].html, /<h2>签到<\/h2>/)
  await workflow.save({ ...defaults, appId: 'wx12345', appSecret: 'test-secret', coverMediaId: 'test-cover' })
  await workflow.importDraft({ body: '# 导入稿\n\n仅供 **审核**。' })
  assert.equal((await workflow.start('send')).status, 'success')
  assert.equal((await workflow.status()).lastDraft.verified, true)
  assert.deepEqual(calls, ['/chat/completions', '/cgi-bin/stable_token', '/cgi-bin/draft/add', '/cgi-bin/draft/get'])
})

test('credentials are write-only and not reused across providers or accounts', () => {
  const model = { id: 'one', label: '', name: 'model', base: 'https://example.org/v1', key: 'test-token' }
  const previous = { ...defaults, models: [model], appId: 'wx12345', appSecret: 'test-secret' }
  assert.equal(modelEndpoint(model.base).pathname, '/v1/chat/completions')
  assert.equal(modelEndpoint('https://example.org/chat/completions').pathname, '/chat/completions')
  assert.throws(() => modelEndpoint('http://example.org'), /HTTPS/)
  const setting = normalizeSettings({ ...previous, appId: 'wx54321', appSecret: '', models: [{ ...model, base: 'https://other.example.org', key: '' }] }, previous)
  assert.equal(setting.appSecret, '')
  assert.equal(setting.models[0].key, '')
  assert.equal(JSON.stringify(publicSettings(previous)).includes('test-'), false)
  assert.deepEqual(localTime(new Date('2026-12-06T22:30:00Z'), 'Asia/Shanghai'), { day: '2026-12-07', time: '06:30' })
})

test('workflow creates and reads back a draft, and blocks duplicate submission', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'wechat-drafts-workflow-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const workflow = new Workflow(directory, { collect: async () => ({ candidates: [{}], working: 1, failures: [] }), writeIssue: async () => [article] })
  const settings = { ...defaults, mode: 'feed', topic: 'technology', feeds: 'https://news.example.org/feed', appId: 'wx12345', appSecret: 'test-secret',
    models: [{ id: 'one', label: '', name: 'model', base: 'https://example.org', key: 'test-token' }] }
  await workflow.save(settings)
  const calls = []
  let uncertain = false
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const path = url.pathname
    calls.push(path)
    if (path.endsWith('/stable_token')) return Response.json({ access_token: 'token' })
    if (path.endsWith('/count')) { assert.equal(options.method, 'GET'); return Response.json({ total_count: 2 }) }
    if (path.endsWith('/add_material')) {
      assert.equal(options.body.get('media').type, 'image/jpeg')
      return Response.json({ media_id: 'cover' })
    }
    if (path.endsWith('/add')) {
      if (uncertain) throw new Error('interrupted')
      const payload = JSON.parse(options.body).articles[0]
      assert.equal(payload.title, article.title)
      assert.equal(payload.content_source_url, article.url)
      assert.match(payload.content, /原文链接/)
      return Response.json({ media_id: 'draft' })
    }
    if (path.endsWith('/get')) return Response.json({ news_item: [{ title: article.title }] })
    assert.fail(`Unexpected network path: ${path}`)
  })
  assert.equal(await testWechat(settings), 2)
  assert.equal((await workflow.start('preview')).status, 'success')
  assert.equal((await workflow.start('send')).status, 'success')
  assert.equal((await workflow.status()).lastDraft.verified, true)
  assert.equal((await workflow.start('send')).status, 'error')
  assert.equal(calls.filter(path => path === '/cgi-bin/draft/add').length, 1)
  workflow.writeIssue = async () => [{ ...article, url: `${article.url}/two` }]
  uncertain = true
  assert.equal((await workflow.start('draft')).status, 'error')
  assert.deepEqual((await workflow.status()).pending.titles, [article.title])
  assert.match((await workflow.start('draft')).message, /待确认/)
  await workflow.resolvePending(false)
  assert.equal((await workflow.status()).pending, null)
})

test('local panel guards settings and rejects foreign origins', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'wechat-drafts-panel-'))
  const panel = await launchPanel(new Workflow(directory))
  t.after(async () => { panel.close(); await rm(directory, { recursive: true, force: true }) })
  const url = new URL(panel.url)
  const headers = { 'X-Wechat-Drafts-Key': url.hash.slice(1) }
  const settings = new URL('/api/settings', url)
  assert.equal((await fetch(settings)).status, 401)
  assert.equal((await fetch(settings, { headers: { ...headers, Origin: 'https://example.org' } })).status, 403)
  await fetch(settings, { headers: { ...headers, 'Content-Type': 'application/json' }, method: 'POST', body: JSON.stringify({ ...defaults, topic: 'Climate' }) })
  assert.equal((await (await fetch(settings, { headers })).json()).topic, 'Climate')
})
