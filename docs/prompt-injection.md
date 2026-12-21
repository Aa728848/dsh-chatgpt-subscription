# 提示词注入

「提示词注入」直接内置在 `@eddyskywalker/dsh-chatgpt-subscription` 主插件中，不再依赖独立扩展。它只把用户自行准备的提示词加入宿主的系统提示词，不写入会话正文，也不内置任何默认提示词。

- 主插件在宿主 `systemPrompt` 服务上注册 `dsh-chatgpt-subscription:prompt-injection` 分节，顺序为 `-100000`，关闭模板插值。
- `promptInjectionEnabled` 默认关闭；`promptInjectionText` 留空或只含空白时不注入。两者均为 volatile 配置，系统提示词每次组装时读取最新值。
- 提示词由用户填写；仓库与安装包不携带提示词正文。
- `promptInjectionExcludePresets` 按预设 ID 排除，大小写不敏感。设置页从宿主当前 profile 的预设目录读取可选项，以勾选列表呈现并即时保存；不在当前目录中的旧配置 ID 仍显示为已排除，可直接取消。
- `promptInjectionExcludeSessions` 按会话 ID 精确排除，设置页以逗号分隔输入并即时保存。
- 当前会话预设依次从已挂载预设、预设选择事件、会话投影与会话头识别；配置了预设排除但无法识别当前预设时，保守地不注入。

## 升级兼容

旧的可选扩展子路径仍随包导出，但只保留无操作的兼容接口；旧扩展即使仍被加载，也不会再注册正文，唯一生效的分节由主插件提供。建议在 DSH 的插件管理页卸载旧的可选扩展，卸载它不影响主插件内的提示词注入设置。
