# 提示词注入 · 可选扩展

「提示词注入」是 `@eddyskywalker/dsh-chatgpt-subscription` 的可选扩展 `@eddyskywalker/dsh-task-execution-seed`（0.3.0）。它只向宿主 `systemPrompt` 注册一个 section；不内置任何提示词正文，提示词由用户自行准备，并在主插件设置页的输入框中填写。

- 主段：`ctx.systemPrompt.section({ name: 'dsh-prompt-injection', order: -100000 })`，正文来自主插件的 `promptInjectionText`。
- 总开关：主插件配置 `promptInjectionEnabled`（默认 false）；`promptInjectionText` 由用户填写，留空不注入。开关开启且扩展已加载才注入。
- 提示词正文只来自用户设置；扩展仓库与安装包不携带任何提示词正文。

设置页「运行增强 → 提示词注入」在主列表只显示配置入口，总开关位于二级页首行；二级页可填写并保存提示词、清空提示词，扩展未安装时可下载，有新版时可更新，底部可卸载。二级页的「按预设排除」「按会话排除」接受逗号分隔的 ID 并支持留空；预设按当前会话 mounted preset / 选择事件 / projection / header 依次识别，会话取 session.id。排除时不注入。
