const form = document.querySelector('#settings')
const fields = document.querySelector('#fields')
const notice = document.querySelector('#notice')
const models = document.querySelector('#model-list')
const saveButton = document.querySelector('#save')
const refreshButton = document.querySelector('#refresh')
const importButton = document.querySelector('#import-draft')
const actions = [...document.querySelectorAll('[data-run]')]
const names = ['mode', 'topic', 'audience', 'guidance', 'materials', 'feeds', 'hours', 'articles', 'appId', 'appSecret', 'clearAppSecret', 'coverMediaId', 'comments', 'scheduled', 'time', 'timezone']
const hash = location.hash.slice(1)
if (/^[a-f0-9]{48}$/.test(hash)) {
  sessionStorage.setItem('wechat-drafts-panel-key', hash)
  history.replaceState(null, '', location.pathname)
}
const key = sessionStorage.getItem('wechat-drafts-panel-key') || ''
const embedded = /\/api\/wechat-drafts\/panel$/.test(location.pathname)
if (embedded) document.documentElement.dataset.embedded = 'true'
let dirty = false
let operating = false

function announce(message, error = false, focus = false) {
  notice.textContent = message
  notice.hidden = false
  notice.classList.toggle('error', error)
  if (focus) notice.scrollIntoView({ block: 'nearest' })
}

async function request(path, payload) {
  const response = await fetch(new URL(embedded ? `data/${path}` : `api/${path}`, location.href), { method: payload ? 'POST' : 'GET', headers: {
    'X-Wechat-Drafts-Client': 'settings', ...(embedded ? {} : { 'X-Wechat-Drafts-Key': key }), ...(payload ? { 'Content-Type': 'application/json' } : {}),
  }, body: payload ? JSON.stringify(payload) : undefined })
  const result = await response.json()
  if (!response.ok) throw new Error(result.error)
  return result
}

function updateButtons() {
  saveButton.disabled = !dirty || operating
  actions.forEach(button => { button.disabled = dirty || operating })
  importButton.disabled = operating
}

function showFeedSettings() { document.querySelector('#feed-settings').hidden = form.elements.mode.value !== 'feed' }

function changed() { dirty = true; showFeedSettings(); updateButtons() }

function addModel(model, active) {
  const row = document.querySelector('#model-template').content.firstElementChild.cloneNode(true)
  row.dataset.id = model.id
  const radio = row.querySelector('input[type=radio]')
  radio.value = model.id
  radio.checked = active
  row.querySelectorAll('[data-field]').forEach(input => {
    if (input.dataset.field === 'key') input.placeholder = model.hasKey ? '已保存，留空保留' : '本机模型可留空'
    else if (input.type !== 'checkbox') input.value = model[input.dataset.field] || ''
  })
  row.querySelector('.remove').addEventListener('click', () => {
    row.remove()
    const next = models.querySelector('input[type=radio]')
    if (radio.checked && next) next.checked = true
    changed()
  })
  models.append(row)
}

function populate(value) {
  names.forEach(name => {
    const input = form.elements.namedItem(name)
    if (input.type === 'checkbox') input.checked = Boolean(value[name])
    else input.value = value[name] ?? ''
  })
  form.elements.appSecret.placeholder = value.hasAppSecret ? '已保存，留空保留' : '输入开发者密钥'
  models.replaceChildren()
  value.models.forEach(model => addModel(model, model.id === value.active))
  dirty = false
  showFeedSettings()
  updateButtons()
}

function formValue() {
  const read = input => input.type === 'checkbox' ? input.checked : input.value
  return {
    ...Object.fromEntries(names.map(name => [name, read(form.elements.namedItem(name))])),
    models: [...models.children].map(row => ({ id: row.dataset.id, ...Object.fromEntries([...row.querySelectorAll('[data-field]')].map(input => [input.dataset.field, read(input)])) })),
    active: models.querySelector('input[type=radio]:checked')?.value || '',
  }
}

function element(tag, value) {
  const item = document.createElement(tag)
  if (value) item.textContent = value
  return item
}

async function status() {
  const result = await request('status')
  document.querySelector('#job').textContent = result.busy ? '任务正在处理稿件。' : result.job?.message || '尚未生成稿件。'
  const last = document.querySelector('#last-draft')
  last.hidden = !result.lastDraft
  if (!last.hidden) last.textContent = `最近一次微信建稿 · ${result.lastDraft.count} 篇 · ${new Date(result.lastDraft.time).toLocaleString()} · ${result.lastDraft.verified ? '已核对标题与篇数' : '待核对标题与篇数'}`
  document.querySelector('#pending').hidden = !result.pending
  if (result.pending) document.querySelector('#pending-text').textContent = `请在公众号 ${result.pending.appId} 的草稿箱核对上一次提交：${result.pending.titles.join('、')}。`
  const preview = document.querySelector('#preview')
  preview.hidden = !result.preview?.articles.length
  preview.replaceChildren()
  if (preview.hidden) return
  preview.append(element('h3', `稿件预览 · ${result.preview.articles.length} 篇`))
  result.preview.articles.forEach((article, i) => {
    const details = element('details')
    details.open = i === 0
    details.append(element('summary', article.title))
    const body = element('div')
    body.className = 'draft-body'
    // The Host renders Markdown with raw HTML disabled and HTTP(S)-only links.
    body.innerHTML = article.html
    body.querySelectorAll('a').forEach(link => { link.target = '_blank'; link.rel = 'noreferrer noopener' })
    details.append(body)
    preview.append(details)
  })
}

async function report(action) {
  try { await action() } catch (error) { announce(error.message, true, true) }
}

form.addEventListener('input', changed)
form.addEventListener('submit', event => event.preventDefault())
document.querySelector('#add-model').addEventListener('click', () => report(async () => {
  if (models.children.length >= 10) throw new Error('最多配置 10 个模型。')
  addModel({ id: crypto.randomUUID() }, !models.children.length)
  changed()
}))
saveButton.addEventListener('click', () => report(async () => {
  if (!form.reportValidity()) return
  operating = true
  updateButtons()
  try {
    populate(await request('settings', formValue()))
    announce('设置已保存。')
  } finally { operating = false; updateButtons() }
}))
refreshButton.addEventListener('click', () => report(status))
importButton.addEventListener('click', () => report(async () => {
  const title = document.querySelector('#import-title')
  const body = document.querySelector('#import-body')
  const url = document.querySelector('#import-url')
  if (!url.reportValidity()) return
  operating = true
  updateButtons()
  try {
    announce((await request('import', { title: title.value, body: body.value, url: url.value })).message, false, true)
    document.querySelector('#import-editor').open = false
    await status()
  } finally { operating = false; updateButtons() }
}))
document.querySelectorAll('[data-test]').forEach(button => button.addEventListener('click', () => report(async () => {
  if (dirty) throw new Error('请先保存设置，再测试连接。')
  button.disabled = true
  try { announce('正在测试连接…', false, true); announce((await request('test', { kind: button.dataset.test })).message, false, true) }
  finally { button.disabled = false }
})))
actions.forEach(button => button.addEventListener('click', () => report(async () => {
  operating = true
  updateButtons()
  announce('任务运行中…', false, true)
  try { announce((await request('run', { mode: button.dataset.run })).message, false, true) }
  finally { operating = false; updateButtons(); await status() }
})))
document.querySelectorAll('[data-found]').forEach(button => button.addEventListener('click', () => report(async () => {
  announce((await request('resolve', { found: button.dataset.found === 'true' })).message, false, true)
  await status()
})))

await report(async () => {
  populate(await request('settings'))
  await status()
  fields.disabled = false
  refreshButton.disabled = false
  updateButtons()
})
