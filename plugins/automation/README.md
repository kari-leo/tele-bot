# Telebot Automation

先装 core，复用官方 schedule 唯一时钟，支持 remind/auto/confirm、时区和补跑；任务在独立会话执行。

创建或修改 `auto` 任务时，预览同时展示执行授权。本人确认一次后，到期按该版本保存的工作目录、执行器、正文和时间规则运行。可信原生完整权限可直接授权，`confirm` 到期逐次确认。旧待授权任务仍可用 `/schedule authorize <任务编号>`。`research` 限于研究工具，`codex_inspect` 使用强制只读的 Codex 沙箱，`codex_apply` 使用入口允许的写权限。任务正文直接写需求，工作目录来自创建或修改任务的会话。数据在 DSH_HOME/plugins/telebot-automation。

## 模型工具参数

`telebot_schedule` 使用结构化 `task`、`task_id` 和 `mutations`。创建任务的 `task` 必须包含 `title`、`prompt`、`mode`、`executor`、`catchUp`、`rule`；时间放在 `rule.kind/first/timeZone/interval`，不用 `at` 或 `cron`。`first` 必须带时区偏移。修改使用 `task_id` 加完整替换 `task`，删除及申请执行授权只传 `task_id`。批量使用 `mutations: [{action, task_id?, task?}]`。

旧 `input_json` 兼容原有结构，但不能与结构化参数混用。授权绑定任务版本，修改后由新预览授权，投递失败单独恢复。结果未知时保留回执供核对。
