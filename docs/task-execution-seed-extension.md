# 任务执行示范 · 可选扩展

「任务执行示范」拆为独立可选扩展 `@eddyskywalker/dsh-task-execution-seed`：未安装时，主插件设置页的任务执行示范一级分组右侧只显示「下载」；点击后由宿主 `pluginManager.installBundle` 自动从 GitHub（https://github.com/Aa728848/dsh-task-execution-seed）的 latest release 下载并安装。

安装并加载扩展后，同一入口变为「配置」，进入独立二级页；页内按供应商展开并勾选要应用任务执行示范的模型路线，底部提供「卸载扩展」。扩展源码独立发布于 https://github.com/Aa728848/dsh-task-execution-seed 。

主插件通过公开导出 `@eddyskywalker/dsh-chatgpt-subscription/task-execution-seed-extension` 的 `activateTaskExecutionSeedExtension()` 激活运行时任务执行示范，`registerReasoningSeedVariant(id, exchanges)` 让扩展注册自己的示范变体。提示词正文与示例只保存在扩展仓库，主仓库不携带。未激活时任务执行路线会被门控清空，不影响精简思考示范。
