# Telebot Desktop

官方原生对话入口，按需安装 core + desktop + 业务包。认证所有者默认完整权限，inspect/plan 仍只读，可在原生设置切为受限模式。

该入口要求官方 HTTP 服务实际绑定到本机环回地址。

飞书、ACP、后台回执及模型参数不能取得原生所有者权限。核验结果和附件返回原会话，投递失败不重做业务。数据默认在 DSH_HOME/plugins/telebot-desktop。
