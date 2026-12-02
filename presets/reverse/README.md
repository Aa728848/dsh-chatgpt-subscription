# 逆向模式（reverse）

面向逆向工程和 Jeopardy CTF 的图/frontier 预设。Steward 守人类边界；Cell 按 artifact/target 自治；Worker 自取 action；独立 verifier 负责验收。

`reverse_board` 只由本预设的 `reverse-board` 行挂载；dispatch 和其他预设没有该工具。

## 初始化

```json
{
  "action": "init",
  "goal": "Recover the validation algorithm",
  "authorization": "operator-approved local challenge",
  "roots": ["C:/challenges/sample"],
  "resources": ["device:*", "port:4321"],
  "artifacts": [{ "attrs": { "path": "C:/challenges/sample/target.apk" } }]
}
```

路径越界、deny 命中和未声明资源会被宿主拒绝。Jeopardy 可设置 `engagement: "jeopardy"` 与 `flagFormat`。

## 工作循环

1. Cell/Worker 调 `frontier` 观察，再优先用 `claim` 的 `operation:"next"` 原子领取；已经确定动作时才传 `actionId` + `acquire`。`frontier` 会隐藏已被有效 claim 的动作，并返回 `ready`/`blocked`/`empty`、`available` 与 `activeClaims`；没有可领取动作时不要轮询、等待 TTL 或抢别人的锁，停下或交接。
2. 用 `record` 写图，用 `evidence` 写命令、hash、复现步骤和正文。
3. claim 支持 renew/release；资源用 lease acquire/renew/release。
4. Finding 必须由另一个 actor 独立 verify，之后才能 finish propose。
5. Steward 用 watchdog/handoff 处理停滞；watchdog 会报告 claim 年龄并在 10 分钟后请求交接。finish settle 要求没有仍有效的 claim。

运行数据位于 `${DSH_HOME}/reverse/<rootSessionId>/`；不要直接编辑事件文件。完整协议见 `docs/reverse-preset-plan.md`。
