# 飞书配置

在 Harness“设置 → Telebot 插件 → 飞书配置”手动填写；这是官方原生设置页，没有独立 setup 网页、OAuth 回调或设置令牌。安装与启用见[安装](installation.md)。

## 应用与资源

1. 填 App ID、Secret、管理员 ID 和已存在的绝对工作目录。管理员为空时不接收业务请求。
2. 填 Verification Token；签名/加密事件另填 Encrypt Key。至少具备一种来源校验，两者配置时同时校验；密码框留空保留已有凭据。
3. provider/model 同时留空使用宿主默认模型；allowedChatIds 可限制接入群。
4. 在对话或「业务资源 → 飞书资源库与权限」中登记文档、指定的多维表格数据表或 Wiki 子树。
5. 日历与任务仍在业务资源中填入目标和能力。普通配置与秘密分开保存，应用 token 自动获取和更新。

只使用应用身份 tenant_access_token。API 权限、资源访问角色、插件管理员/白名单各自检查；平台 scope 不等于访问所有资源，也不会自动登记 Base。应用无法访问的个人接口明确不可用，不回退用户身份。

文档支持 docx/wiki/Drive/Sheets，Sheets 只读配置的精确 range；表格支持记录 CRUD，不编辑表结构；日历和任务须具备目标资源的对应权限。实际 scope 以后台与官方接口为准，不从逻辑能力字符串推断。

多维表格记录新增和修改直接执行并核验，删除仍需冻结预览和本人确认，最多 500 条。旧 confirmAll 字段仅为配置兼容保留，不再控制表格新增/修改的确认。其他资源写入继续确认。可用自然语言批量确认，也可在同一消息中继续对话；逐项返回富文本卡片，剩余内容携带实际确认结果回官方对话。原始入站消息独立保留，失效预览不自动重建或授权。补充字段不延长期限，目标或相关字段冲突须重新预览。日历明确时区、起止、通知及 single/all 范围，任务明确负责人、截止与清单。未知结果先对账，不重复创建/写入。

旧参考配置可通过 [load-feishu-reference.ps1](../examples/load-feishu-reference.ps1) 导入当前启动进程；不复制凭据到仓库、不导入旧模型/知识库/数据，也不是设置页导入功能。不要回显 env 或把密钥发进聊天。

## 飞书资源库

发给机器人「<飞书链接> 将这个内容加入我的文档数据库中」。默认只登记读取权限。Wiki 链接可选择单篇正文或整个子树。Base 链接未指定数据表时，先选择需要登记的一张表。同一数据表的独立链接和 Wiki 链接共用同一登记。

发送「查看这篇文档的权限」「允许机器人追加这篇文档的正文」或「撤销这篇文档的编辑权限」，可查看现有能力及来源，或者生成授权变更预览。只有发起人能在原卡片上确认或取消。可信桌面所有者通过官方对话的确认提示操作。移除登记只影响 Telebot 的访问。若 Wiki 子树仍提供访问，预览会列出剩余权限和来源。

普通和 Wiki Docx 的正文都可用 `feishu_documents` 读取或追加文本、表格、高亮块及图示。Wiki 子树中的现有文档可给出原始节点链接，或使用 Wiki 别名加原始节点标识。新建 Wiki 文档并填写正文仍可一次确认。

## 飞书 Wiki 节点

1. 在[飞书开放平台](https://open.feishu.cn/app)打开现有应用，在「权限管理」开通应用身份权限 `wiki:wiki`（查看、编辑和管理知识库）。在「版本管理与发布」发布新版本，按企业流程完成审批。
2. 在目标 Wiki 中给应用授予资源权限。可由知识空间管理员将应用加入空间并授予相应角色，也可在授权的页面通过「⋯ → 更多 → 添加文档应用」授权。列出子节点需要能访问父节点及相应子节点。创建需要父节点「可编辑此页面及子页面」权限。改标题需要可编辑目标节点。移动需要可编辑源节点以及源、目标父节点的容器编辑权限。参考[知识库权限说明](https://open.feishu.cn/document/server-docs/docs/wiki-v2/wiki-overview)和[云文档权限说明](https://open.feishu.cn/document/server-docs/docs/docs-overview?lang=zh-CN)。
3. 在对话中明确选择登记子树，或在 DSH 的「业务资源 → 飞书资源库与权限」中加入配置。`id` 填链接 `https://…/wiki/xxx` 中的 `xxx`，截掉后续查询参数。可先用 `wiki.read` 验证访问，再按需加入写能力。

```json
{
  "alias": "项目知识库",
  "kind": "wiki",
  "id": "xxx",
  "identity": "tenant",
  "tokenRef": "FEISHU_APP_TENANT",
  "expiresAt": 0,
  "capabilities": ["wiki.read", "wiki.create", "wiki.rename", "wiki.append", "wiki.move"]
}
```

保存后，可在飞书私聊机器人发送「列出项目知识库的直接子节点」。机器人以此节点为根，可分页列出子节点、新建节点、改标题、在同一子树内移动节点。首批结果为空且没有后续页时，机器人会说明应用在该节点下未看到直接子节点。新建默认是新版文档。

在飞书发起新建、追加正文、改标题或移动时，机器人发布「知识库操作确认」卡片。发起人在 15 分钟内点击「确认执行」或「取消」，收到同一会话中的结果卡片。旧文字预览请重新发起。按钮使用现有 `card.action.trigger` 回调。 [飞书回调说明](https://open.feishu.cn/document/event-subscription-guide/callback-subscription/receive-and-handle-callbacks)

「在归档下新建测试文档，写入一段正文、一张表格、一个高亮块和一个流程图」可以一次确认。插件创建节点后自动解析实际 Docx 文档，再追加所批准的正文。已创建的节点可沿用同一 Wiki 子树的权限。追加正文使用 `wiki.append`，新建同时写正文还需 `wiki.create`。旧 `wiki.update` 继续包含改标题和追加正文。飞书应用身份还需 `docx:document`，画板另外需要 `board:whiteboard:node:create`，并需拥有目标文档的编辑权。 [新版文档 API](https://open.feishu.cn/document/ukTMukTMukTM/uUDN04SN0QjL1QDN/docs) [画板 API](https://open.feishu.cn/document/ukTMukTMukTM/uUDN04SN0QjL1QDN/board-v1/whiteboard-node/create_plantuml)

正文只能写到配置子树内的原始新版文档。结果卡片分别报告已创建的节点和正文或画板未完成的情况，可以对已创建节点继续追加。状态待核实时先检查目标文档。

原有 `kind: "documents", format: "wiki"` 条目可用另一个别名继续读写文档正文，其权限与 Wiki 节点能力独立。

## 主动消息与桌面入口的当前边界

模型可通过 feishu_messages 工具列出已接入会话、立即发送文本/Markdown、查询回执和重试明确失败的投递。原生桌面需启用 core、desktop、feishu，使用可信所有者的完整权限；飞书入口只能向当前 chat/thread 发送。目标来自通过当前管理员及接入范围检查的入站会话，不扫描租户或猜测 chat_id。没有目标时，先在飞书给机器人发一条消息；多目标时须选择会话和话题，只有一个目标时可省略目标。

例如在桌面对话说“向飞书推送‘你好’”，模型应先发现目标并调用发送工具，无须创建定时任务。同一可信用户请求内重复调用相同目标/正文只入队一次。已排队不等于已送达，须查询回执并取得飞书消息编号才报告送达；结果未知时先对账，不重发。投递、去重、限流和重启恢复复用现有 outbox 与 worker，配置切换期间拒绝新增发送。

自动化按创建者的可信入口投递：飞书来源任务回飞书，原生桌面来源任务回原生桌面。当前没有跨入口目标选择，不能用“在桌面创建定时任务”代替直接向飞书发消息。

飞书资源工具识别可信桌面完整权限，无须伪装成飞书管理员；桌面写入通过内部授权完成冻结、执行和核验。重复请求保留账本，不重做已完成或未知的写入。飞书入口继续检查管理员、能力和资源范围；多维表格新增/修改直接执行，删除及其他资源写入保留本人确认。两端都只使用应用身份及已登记资源，实际 API scope、远端 ACL 和不支持的操作仍受平台限制。actor_not_authorized 是插件本地授权错误，不能据此推断远端文档权限。

## 公网回调

本机保留 `127.0.0.1:3000/feishu/webhook`；desktop 使用独立官方 webServer，与根设置页面临时端口不同。配置 dedicatedIngress=true、deploymentPort=3000；改端口时同步隧道上游并重启。

本机部署的公网地址为 `https://humanoid-feishu.windborne.cc/feishu/webhook`。`humanoid-feishu` 隧道使用独立的 `humanoid-feishu.yml`，只代理 webhook，其他路径返回 404。Cloudflare 转发规则如下：

```yaml
ingress:
  - hostname: humanoid-feishu.windborne.cc
    path: ^/feishu/webhook$
    service: http://127.0.0.1:3000
  - service: http_status:404
```

后台配置同一 HTTPS 地址及来源校验，完成 challenge，订阅 `im.message.receive_v1`，卡片交互 `card.action.trigger` 使用同一 webhook，按后台要求发布。不配 OAuth 重定向地址。

切换前停旧消费者，保证唯一回调写者。身份只取验证过的 sender/operator，不信正文或按钮自报身份。普通群按 chat 共享会话，话题按 thread 隔离，附件和确认继续绑定本人。

## 真实验收

当前真实入站/回复及部分表格操作已有日志证据，监听 3000 已启用；旧的 502、未配置和无监听记录不代表当前状态。隔离 mock 通过不代表下列场景均已实测：

| 范围 | 核对内容 |
|---|---|
| 入站/身份 | challenge、签名/AES、管理员拒绝、群/话题、重投去重 |
| 展示/控制 | 富文本与卡片、停止、询问/审批、确认/取消、他人操作、过期与重启 |
| 附件/投递 | 真实格式和大小、归属与引用、哈希、限流/断网、逐文件回执 |
| 资源 | 表格多页/批次/冲突/unknown，文档范围，日历重复/通知，任务负责人/截止/完成 |
| 业务/维护 | Codex 线程与权限、发布/Git、auto/confirm、失败投递恢复及备份恢复 |

使用专用 chat、明确资源和清理范围；新获授权后才发送测试消息、邀请、改数据或推送 Git。命令统一走 [pnpm verify --live](../tests/README.md#真实服务检查)，不保存秘密、原始敏感事件或文件正文。
