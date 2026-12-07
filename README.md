# DSH 微信草稿

把 DeepSeek Harness（DSH）接到微信公众号草稿箱。在 DSH 设置里填写公众号开发凭据，就可以导入现成文稿、预览并送稿。需要 AI 写作时，配置你的模型、主题、风格和参考材料。RSS / Atom 整理是可选的写作方式。

## 安装到 DSH

需要 Node.js `24.9` 或更新版本。本版本对应 DeepSeek Harness `0.2.2-rc.5`。

```sh
npm install -g pnpm@10.26.0 @deepseek-ai/dsh@0.2.2-rc.5
git clone --branch v0.1.0 https://github.com/solamn-1042/dsh-wechat-drafts.git
cd dsh-wechat-drafts
npm ci
dsh plugin --profile web add .
dsh --profile web
```

在 DSH Web 的账号菜单打开 **设置 → 微信草稿**。源码安装会将克隆目录链接到 `web` profile，请保留该目录。已安装 Harness 的用户可以从克隆开始。命令 `/wechat-draft settings` 也能打开独立配置页。[Harness 插件安装文档](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/user/develop/basic/publish.md)

## 接入微信公众号

1. 登录微信公众平台，在 **设置与开发** 的开发配置中取得 **AppID** 和 **AppSecret**，确认账号具备草稿箱接口权限。平台要求 IP 白名单时，填入运行 DSH 的机器访问微信接口时使用的公网出口 IP。
2. 在 **设置 → 微信草稿 → 微信公众号** 填写 AppID 和 AppSecret。封面媒体 ID 可留空，首次送稿时会自动上传并复用通用封面。选择留言设置，点击 **保存全部设置** 和 **测试微信连接**。
3. 在工作台导入或生成一份预览，点击 **将预览送到草稿箱**。到微信公众平台的 **草稿箱** 审核，按平台要求发表。

[公众号注册、接口权限和 IP 白名单指引](docs/微信公众号接入.md) · [微信公众平台](https://mp.weixin.qq.com/)

## 选择你的写作方式

### 导入现成文稿

在 DSH 对话里写好文章，或者使用自己的编辑器。在工作台展开 **导入现成文稿**，填写标题、正文和可选原文地址，点击 **导入并预览**。Markdown 首行为 `# 文章标题` 时，标题栏可以留空。支持段落、标题、列表、引用和 HTTP(S) 链接。纯文本也可直接粘贴。此方式只需公众号接口配置，预览亦可在配置微信前使用。

### 直接用 AI 写作

在 **AI 写作** 选择 **直接写作**，填入任务、读者、风格和参考材料。例如，任务可写「根据活动流程写一篇参与指南」，要求可写「800 字以内，用小标题组织段落」。在 **AI 模型** 添加 Chat Completions 兼容服务并设为当前模型，保存后测试模型，再点 **AI 生成预览**。直接写作只使用填写的任务和材料，无需 RSS 或搜索服务。

例如 DeepSeek 官方可填基础地址 `https://api.deepseek.com`、模型名 `deepseek-flash` 和 API Key。自建或第三方兼容服务按其文档填写基础地址、模型 ID 和 Key。写作模型与 DSH 对话模型分别配置。[DeepSeek 创建 API Key](https://platform.deepseek.com/api_keys) · [DeepSeek API 文档](https://api-docs.deepseek.com/zh-cn/)

### 可选的订阅写作

选择 **基于订阅写作**，每行填写一个公开 RSS / Atom 地址。设置时效和每次最多篇数，点击 **测试订阅**。程序使用条目的首发日期筛选，并随草稿保留来源链接。适合用户自己设计的更新简报、博客摘录等场景。[GitHub Changelog 订阅示例](https://github.blog/changelog/feed/)

## 命令和定时

| DSH 命令 | 操作 |
| --- | --- |
| `/wechat-draft settings` | 打开独立配置页 |
| `/wechat-draft status` | 查看上次任务、当前模型和定时状态 |
| `/wechat-draft import` | 导入 Markdown 预览。命令后接正文，第一行写 `# 标题` |
| `/wechat-draft preview` | 按已保存的设置生成预览 |
| `/wechat-draft send` | 送出当前预览 |
| `/wechat-draft draft` | 按已保存的设置生成并送稿 |

**定时任务**可按时间和 IANA 时区每天生成并送稿。需要保持运行当前 DSH profile。当天错过计划时间后启动会补跑一次，失败任务可手动重试。

更多选项见[配置项速查](docs/配置项.md)。需要修改默认写作提示的用户可以在设置页填写写作要求，或者在自己的源码模板调整 [写作规则](rules/writing.md) 和 [订阅规则](rules/editorial.md)。

## 故障排查

| 现象 | 检查项 |
| --- | --- |
| 找不到「微信草稿」或命令 | 确认启动的是安装插件的 profile，重启 DSH 并刷新。用 `dsh --profile web --dump-config` 确认 `wechat-drafts` 已加载。 |
| 模型测试失败 | 核对基础地址、模型 ID、API Key 或服务端计费状态。 |
| 微信错误 `40164` 或 `48001` | 分别核对 IP 白名单和草稿接口权限。详见[微信接入指引](docs/微信公众号接入.md)。 |
| 草稿结果待确认 | 到微信草稿箱按标题核对，再回工作台标记是否收到。 |
| 进程异常退出后报告任务正运行 | 确认没有进程在使用同一数据目录。检查微信草稿箱，然后移除目录里的 `run.lock`，重启并处理待确认的记录。 |

## 开发验证

```sh
npm ci
npm test
npm pack --dry-run
```
