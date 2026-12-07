import { randomBytes, timingSafeEqual } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { publicSettings, UserError } from './settings.js'
import { userMessage } from './workflow.js'

const assets = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/style.css', ['style.css', 'text/css; charset=utf-8']],
])

function headers(type, embedded = false) {
  return { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer', 'X-Frame-Options': embedded ? 'SAMEORIGIN' : 'DENY',
    'Content-Security-Policy': `default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; base-uri 'none'; frame-ancestors ${embedded ? "'self'" : "'none'"}; form-action 'none'`,
  }
}

function respond(response, status, type, content) {
  response.writeHead(status, headers(type))
  response.end(content)
}

const json = (response, status, value) => respond(response, status, 'application/json; charset=utf-8', JSON.stringify(value))

async function readBody(body, type) {
  if (type?.split(';')[0] !== 'application/json' || !body) throw new UserError('请求需要 JSON。')
  const chunks = []
  let bytes = 0
  for await (const chunk of body) {
    bytes += chunk.length
    if (bytes > 120_000) throw new UserError('设置内容过长。')
    chunks.push(chunk)
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) }
  catch { throw new UserError('JSON 格式无效。') }
}

async function routeApi(workflow, method, path, getBody) {
  if (method === 'GET' && path === 'settings') return [200, publicSettings(await workflow.settings())]
  if (method === 'GET' && path === 'status') return [200, await workflow.status()]
  if (method === 'POST') {
    const input = await getBody()
    if (path === 'settings') return [200, await workflow.save(input)]
    if (path === 'import') return [200, { message: (await workflow.importDraft(input)).message }]
    if (path === 'test' && ['feeds', 'model', 'wechat'].includes(input?.kind)) return [200, { message: await workflow.test(input.kind) }]
    if (path === 'run' && ['preview', 'send', 'draft'].includes(input?.mode)) {
      const job = await workflow.start(input.mode)
      return [job.status === 'error' ? 422 : 200, { message: job.message, error: job.status === 'error' ? job.message : undefined }]
    }
    if (path === 'resolve' && typeof input?.found === 'boolean') {
      await workflow.resolvePending(input.found)
      return [200, { message: '已记录核对结果。' }]
    }
  }
  return [404, { error: '请求不存在。' }]
}

export function registerEmbeddedPanel(ctx, workflow) {
  const prefix = '/api/wechat-drafts'
  for (const [localPath, [file, type]] of assets) {
    ctx.connection.fetch.register({ path: `${prefix}${localPath === '/' ? '/panel' : localPath}`, methods: ['GET'], requestBody: 'buffered',
      async fetch() {
        try { return new Response(await readFile(new URL(`../panel/${file}`, import.meta.url)), { headers: headers(type, true) }) }
        catch { return new Response('设置页文件读取失败。', { status: 500, headers: headers('text/plain; charset=utf-8', true) }) }
      },
    })
  }
  for (const [path, methods] of Object.entries({ settings: ['GET', 'POST'], status: ['GET'], import: ['POST'], test: ['POST'], run: ['POST'], resolve: ['POST'] })) {
    ctx.connection.fetch.register({ path: `${prefix}/data/${path}`, methods, requestBody: 'buffered',
      async fetch(request) {
        const reply = (status, value) => new Response(JSON.stringify(value), { status, headers: headers('application/json; charset=utf-8', true) })
        if (request.headers.get('x-wechat-drafts-client') !== 'settings') return reply(403, { error: '请从 Harness 设置中打开微信草稿。' })
        try { return reply(...await routeApi(workflow, request.method, path, () => readBody(request.body, request.headers.get('content-type')))) }
        catch (error) { return reply(error instanceof UserError ? 400 : 500, { error: userMessage(error) }) }
      },
    })
  }
}

export async function launchPanel(workflow, port = 0) {
  const key = randomBytes(24).toString('hex')
  const expected = Buffer.from(key)
  let host
  const server = createServer(async (request, response) => {
    if (request.headers.host !== host || (request.headers.origin && request.headers.origin !== `http://${host}`)
      || (request.headers['sec-fetch-site'] && !['same-origin', 'none'].includes(request.headers['sec-fetch-site']))) {
      json(response, 403, { error: '请通过本机设置链接打开。' })
      return
    }
    const asset = assets.get(request.url)
    if (request.method === 'GET' && asset) {
      try { respond(response, 200, asset[1], await readFile(new URL(`../panel/${asset[0]}`, import.meta.url))) }
      catch { json(response, 500, { error: '设置页文件读取失败。' }) }
      return
    }
    const actual = Buffer.from(String(request.headers['x-wechat-drafts-key'] || ''))
    if (actual.length !== expected.length || !timingSafeEqual(expected, actual)) {
      json(response, 401, { error: '请在 Harness 重新执行 /wechat-draft settings，打开新的设置链接。' })
      return
    }
    try {
      const path = request.url.startsWith('/api/') ? request.url.slice(5) : ''
      json(response, ...await routeApi(workflow, request.method, path, () => readBody(request, request.headers['content-type'])))
    } catch (error) {
      if (!response.headersSent) json(response, error instanceof UserError ? 400 : 500, { error: userMessage(error) })
    }
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', resolve)
  })
  host = `127.0.0.1:${server.address().port}`
  return { url: `http://${host}/#${key}`, close: () => { server.close(); server.closeAllConnections() } }
}
