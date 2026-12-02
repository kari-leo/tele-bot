# 安装与配置

使用独立安装的官方 Harness，精确兼容版本见 [compatibility.json](../tooling/compatibility.json)。本分支针对本机官方内核 0.2.1-rc.2。安装和更新使用官方插件管理器。

## 本机启动与目录

本机官方桌面为 `C:/tools/DSH Desktop/DSH Desktop.exe`。管理 desktop profile 使用随附的桌面 CLI `resources/app/lib/desktop-cli.js`。正式配置、凭据、会话和业务数据使用原 DSH_HOME。部署记录见[状态](status.md)。

有 D 盘的工作站使用环境脚本的默认目录，保留已有的完整 profile 联接。当前设备只有 C 盘，隔离验证通过 `-RuntimeRoot` 将依赖缓存和临时目录放在工作区的 `.runtime/compatibility`。该目录随时可独立重建。

## 从归档安装或更新

先退出对应 profile，备份配置、凭据和业务数据。桌面首次使用时先启动一次完成 desktop profile 初始化。

```powershell
$root = 'C:/tools/DSH Desktop/resources'
$node = "$root/runtime/x64/primary-runtime/dependencies/node/bin/node.exe"
$dsh = "$root/app/lib/desktop-cli.js"
. ./examples/use-d-drive-runtime.ps1 -RuntimeRoot "$PWD/.runtime/compatibility"
& $node $dsh --version
$release = (Resolve-Path './dist').Path
foreach ($name in @('core','desktop','codex','publishing','automation')) {
  & $node $dsh plugin --profile desktop add ('file:' + ($release + '/telebot-' + $name + '-0.1.0.tgz').Replace('\','/'))
  if ($LASTEXITCODE -ne 0) { throw ('安装失败：' + $name) }
}
```

示例安装桌面入口及常用业务包。core 先装，adviser 和 feishu 按需添加。归档版本、顺序和 SHA-256 以 dist/install-manifest.json 为准，diagnostics 供测试使用。首次解析可能需要包源，已有依赖可复用缓存。

图形界面安装若报 `ERR_PNPM_UNEXPECTED_STORE`，退出 DSH 后，在加载过上述环境脚本的同一个 PowerShell 窗口中使用官方桌面 CLI 安装。用 `pnpm store path` 核对返回目录与报错中当前 profile 已使用的 store 一致。

| 使用方式 | 最小组合 |
|---|---|
| 原生 Codex / 顾问 / 发布 / 自动化 | core + desktop + 对应业务包 |
| 飞书对话与飞书资源 | core + feishu |
| 飞书调用其他业务 | core + feishu + 对应业务包 |
| 双入口 | core + desktop + feishu + 所需业务包 |
| 知识库 | 独立 dsh-knowledge |

官方 UI 也可添加同一 `file:D:/...tgz`；完整解压 package 目录可用 file: 安装，须长期保留。不要指向仓库根或源码 workspace。自有包尚未提供 npm/市场/Git 发布入口。

通过官方插件页启用对应行；patch 示例见 [desktop](../examples/desktop.patch.example.yml)、[feishu](../examples/feishu.patch.example.yml)。合并已有条目，不能整体覆盖用户 profile 或丢失 row.config 必要字段。停机更新后重启，不提供不停机远程更新。

## 配置入口

在 Harness“设置 → Telebot 插件”选择插件、保存并应用；未启用插件没有配置页。默认目录为 `$DSH_HOME/plugins/telebot-名称/config/`，非秘密配置和凭据引用存 config.json，秘密由官方 credentials 管理。首次保存后文件优先于启动 patch；无客户端时可停机编辑同一文件。

| 插件 | 主要配置 |
|---|---|
| feishu | 应用、管理员、目录、来源校验和资源，见[飞书配置](feishu.md) |
| desktop | 默认完整权限，可切为受限模式并配置允许目录 |
| codex | 既有 CLI 绝对路径；飞书另配管理员、允许目录及本人历史 ID。本机允许 `D:/files_data` 及按真实路径位于其下的子目录。 |
| publishing | 文章目录、Git 仓库/分支；飞书另配管理员和允许目录 |
| automation | 时区、模型、执行限额与管理员，执行授权见[使用与维护](operations.md) |
| adviser | 可选既有 OpenCLI 路径、管理员与脱敏项 |
| core | 能力诊断，无需另配聊天模型 |

Codex 复用已登录的本机 0.160.0。Windows DSH Desktop 的 Codex CLI 路径填写官方原生 `codex.exe`；JavaScript 入口由宿主的 `process.execPath` 执行，在 Electron 桌面可能报 `invalid_codex_protocol`。飞书 provider/model 同时留空时沿用宿主默认模型；知识库 embedding 是独立配置。

## 外部知识库与卸载

dsh-knowledge 由上游单独维护，其已验证的宿主版本见 [external-plugins.json](../tooling/external-plugins.json)。需要时可使用官方插件管理器安装与宿主匹配的版本。

默认 embeddingProvider=none 可关键词检索；向量、重排或 OCR 在上游按需配置，不自动下载权重。web 与 desktop 是独立 profile。旧知识库迁移和飞书知识空间绑定已取消，原数据保留。

卸载按依赖逆序执行官方 `plugin --profile desktop remove '@telebot/名称'`，并移除对应启用项；数据按[维护说明](operations.md#备份与恢复)处理。
