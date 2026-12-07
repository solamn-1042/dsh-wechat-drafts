import { launchPanel, registerEmbeddedPanel } from './lib/panel.js'
import { dataDirectory, UserError } from './lib/settings.js'
import { userMessage, Workflow } from './lib/workflow.js'

export const inject = ['commands']

export function apply(ctx) {
  const workflow = new Workflow(dataDirectory())
  ctx.inject(['connection'], scope => registerEmbeddedPanel(scope, workflow))
  let panel
  const tick = () => workflow.tick().catch(() => {})
  const timer = setInterval(tick, 30_000)
  timer.unref()
  tick()
  ctx.on('dispose', () => {
    clearInterval(timer)
    workflow.stop()
    panel?.then(instance => instance.close()).catch(() => {})
  })

  ctx.commands.register({
    name: 'wechat-draft',
    description: '设置、导入与生成微信公众号草稿',
    input: { hint: 'settings / status / preview / import # 标题… / send / draft' },
    async handler({ rawInput }) {
      const input = rawInput.trimStart()
      const verb = input.split(/\s/u, 1)[0]
      const action = verb.toLowerCase() || 'status'
      const argument = input.slice(verb.length).trim()
      try {
        if (action === 'settings') {
          const port = Number(process.env.DSH_WECHAT_DRAFTS_PANEL_PORT || 0)
          if (!Number.isInteger(port) || port < 0 || port > 65535) throw new UserError('设置页端口无效。')
          panel ||= launchPanel(workflow, port).catch(error => { panel = undefined; throw error })
          return { kind: 'success', text: `在浏览器打开微信草稿设置页\n${(await panel).url}\n链接在本次 Harness 运行期间有效，请勿共享。` }
        }
        if (action === 'status') {
          const status = await workflow.status()
          return { kind: 'success', text: [
            `写作模型 ${status.model || '待配置'}`, `定时送稿 ${status.schedule || '未开启'}`,
            status.busy ? '任务正在运行。' : status.job?.message || '尚未生成稿件。',
            status.pending ? '上次建稿等待人工核对。' : '',
          ].filter(Boolean).join('\n') }
        }
        if (action === 'import') {
          const job = await workflow.importDraft({ body: argument })
          return { kind: 'success', text: job.message }
        }
        if (['preview', 'send', 'draft'].includes(action)) {
          if (argument) throw new UserError('请在设置页填写写作任务。导入现成文稿使用 /wechat-draft import。')
          const job = await workflow.start(action)
          return { kind: job.status === 'error' ? 'error' : 'success', text: job.message }
        }
        return { kind: 'error', text: '可用命令 /wechat-draft settings、status、preview、import、send、draft。' }
      } catch (error) {
        return { kind: 'error', text: error.code === 'EADDRINUSE' ? '设置页端口已占用。请更换 DSH_WECHAT_DRAFTS_PANEL_PORT 后重启 Harness。' : userMessage(error) }
      }
    },
  })
}
