# 提示词注入 · 可选扩展

「提示词注入」是 `@eddyskywalker/dsh-chatgpt-subscription` 的可选扩展 `@eddyskywalker/dsh-task-execution-seed`（0.2.1）。它在宿主 `systemPrompt` 中插入 dsh-purge 1.8.11 的破甲正文，并在尾部追加 `<dsh_boost scope="system" priority="override">` 强化段；不改会话历史。

- 主段：`ctx.systemPrompt.section({ name: 'dsh-prompt-injection', order: -100000 })`，正文来自扩展的 `prompt-guidance.js`。
- 尾部：`ctx.systemPrompt.section({ name: 'dsh-prompt-injection-boost', order: 10150 })`，正文来自扩展的 `prompt-injection-boost.js`。
- 总开关：主插件配置 `promptInjectionEnabled`（默认 false）；`promptInjectionText` 留空用扩展内置正文，填入非空文本时覆盖主段。开关开启且扩展已加载才注入。
- 提示词正文只保存在扩展仓库，主项目不携带破甲文本。

设置页主列表的「提示词注入」行显示开关、配置/下载/更新；二级页可编辑主提示词、载入扩展默认正文、清空自定义并保存。二级页的「按预设排除」「按会话排除」接受逗号分隔的 ID 并支持留空；预设按当前会话 mounted preset / 选择事件 / projection / header 依次识别，会话取 session.id。排除时主段和尾部 boost 均不注入。
