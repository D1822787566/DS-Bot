# Windows 测试基线修复方案

- 开发事项：WTB — Windows 测试基线修复
- 所属项目模块：ds-bot/
- 涉及项目模块：无
- 方案类型：开发方案
- 确认状态：WTB-D01 / MLM-D37，用户授权单独修复非 MLM 基线失败，再继续 MLM；不改变已确认功能和安全边界。
- 关联决策：[WTB 决策记录](../../project-memory/items/windows-test-baseline.md)
- 文档角色与复用/新建依据：独立的跨模块测试基线修复目标；不是第二份 MLM 开发方案，MLM 需求仍由原方案唯一维护。
- 方案结构：固定四模块

## 当前摘要

- 当前进展：WTB-D12 重新核对 app 全量为1771项、1739通过、20跳过、12失败；失败混合既有测试与本轮 MLM 导入门禁，D11历史结果不被覆盖。
- 停止点：proxy trusted TLS 正例的同进程前置失败握手问题尚未证明为产品缺陷；updater 失败隔离复跑通过。原断言和诊断清理完成，未提交。
- 下一步：完成 TLS 进程隔离对照，分别修复已证实的基线问题与 MLM 新失败，再执行最终门禁。

## 问题与目标

MLM 隔离实现的 117 项定向检查通过，但 Windows 仓库门禁存在与本轮新功能没有导入关系的既有失败。必须先区分时钟/I/O耦合、真实网络假设、环境键大小写、资源清理顺序与产品缺陷，再按实际根因修复。不得通过真实 DSH/正式团队或本机 Agent 账号重现，不修改 DSH 依赖。

## 方案正文

### 时间与分页的可证伪性

- `delivery-bounded-dispatch-3759.test.js`：阶段超时必须实际触发 resolve/flush 并保留 SQLite 持久化、迟到失败收容与脱敏断言；不把与阶段无关的 pair-book 文件同步速度计入阶段预算。TTL 用受控单调时钟区分“真实过期”和“旧 promise 误删新条目”，不扩大 TTL。
- `full-access-approvals.test.js`：保留 80ms 前台预算和同会话兄弟脚本不暂停断言；当真实权限 guard 的同步开销耗尽预算时，使用受控时钟隔离该测试关注的审批暂停/恢复，不跳过 guard 或扩大暂停范围。
- `workspace-panel.test.js`：使用受控搜索时钟，保留 1500 个文件全量、无重复、至少两个批次及原页数保护，避免慢机器因每页过少而把测试自身 guard 当作产品丢失结果。

### 网络和平台环境

- `im-socket.test.js`：测试注入异步 `ENOTFOUND` resolver；严格断言直接连接使用 resolver、代理连接不调用目标 resolver，不以机器的 `.test` DNS 解析结果作前提。不放宽代理或 NO_PROXY 安全规则。
- `phone-transports.test.js`：校验环境拷贝按 process.env 实际枚举的 `PATH` / `Path` 键保留，不能把普通对象当成 Windows 的大小写不敏感环境代理；产品环境契约不变。
- WTB-D04—D05 的 `discord-gateway.test.js` 两条 fatal 4004/自身重连竞态：用真实回环 ws、客户端构造计数和 server sawUpgrade 证明协议层事实；裸 TCP accept 不代表该客户端的 WS dial/upgrade。保留 fatal 禁止重连、禁止 resume 和原 stall/观察时间；新增主动裸 TCP 干扰作为可证伪反例。事件证据未显示产品误重连，因此不改产品逻辑，也不套用 QQ 的 token-refresh 语义。
- WTB-D07 将同一计数原则用于 Discord/QQ 的其他拨号/升级断言；QQ 4004 的 token 更新与 4014 的永久 fatal 仍分别验证。原始 TCP 释放和 stalled-upgrade 的 index 契约不变。
- `connectors-engine.test.js` 的 Google 回调用限定 `http://127.0.0.1` 的原生 HTTP GET 完整消费响应，避开仅由测试客户端 Fetch 引入的禁用端口限制；不改变产品端口分配或浏览器安全规则。QQ 自有 HTTP fixture 将低段分配重绑到随机高段，冲突有界重试，不改系统动态端口范围。
- `connectors-gateway-egress.test.js` 的代理使用本轮随机 mock 认证归属：仅成功认证的 CONNECT 属于被测代理调用，仍统计所有目标，不过滤 loopback 目标；无认证本机干扰返回 407 并清理 socket。成功代理、loopback 直连及显式无认证干扰分别测试；不声称能区分被测进程任意手写无认证请求与外部探针。

### 生命周期和真实 CLI 隔离

- `group-part-rollover-deadlock-3770.test.js`、`local-agent-context.test.js`、`local-agents-secrets-3755.test.js`：先关闭测试创建的 engine、ctx、SQLite 及同目录重启 host，再删除其独立临时目录；不依赖加大文件删除 retry。不能在旧 host 的 after 中删除仍由重启 host 打开的共享测试根。
- CLI profile 测试显式注入已有 fake-codex fixture，保持原 profile/window 行为断言；不为重现 RED 探测本机实际 Codex CLI 或账号。

### 账本读者的文件身份

WTB-D09—D10：`ledger.js` 的同步/异步只读缓存与增量读取，只能在文件身份可精确比较时认为是同一文件。用公开 stat/fstat/FileHandle.stat 的 `{ bigint: true }` 在同一次观察保留精确 inode/dev，size 独立安全归一；不安全 Number 或缺失身份才回退完整读取，防止重命名 prepend 的头部被漏读或等大小替换复用旧缓存。不得用路径二次查询冒充已打开 fd 的身份，不用 mtime 猜测身份；不改变账本格式或消息规则。用精度碰撞、大整数身份和原增量并发测试验证，保留 Windows 增量路径，并运行相关完整测试、host mock smoke 与最终门禁。

### Windows mock smoke 的隔离和载荷

复用 MLM 的 `dev/bench-windows.mjs` 编排与原 `dev/smoke.mjs` 验收。临时项目所在 scratch 必须独立于受保护 DSH_HOME，不能为测试移除保护器。首次实测 51 步通过、4 步失败：三个因临时项目错误放入 DSH_HOME，另一项因最新长回复全文保留后压缩仍高于检查线，按既定规则换段。仅校准“工作未完”的模拟回复至 24k，保留 checkRatio 0.45 与所有真实行为断言；需实际证明 compact、不换段、历史可检索、收尾 switch 都通过，不以配置组合或启动健康代替 smoke。

### 安全与范围

只有证据证明产品实现不符既定规则时才修改产品源码，并补对应回归。测试修复不增加权限、不解除 Bot 浏览器媒体限制、不改任何真实配置、数据或全局运行时。Node 22 仅在临时测试目录使用；Git Bash PATH 仅作用于测试进程。

## 实施与完成标准

1. 保留原失败日志和失败断言；每组先复现或用既有失败加调用路径证据定位，再最小修复。真实 CLI 不允许作为补造 RED 的手段。
2. 运行所涉 8 文件完整测试及新增隔离断言，保持原约束不减少。运行 MLM/原语音/共享边界 117 项回归。
3. 输入冻结后执行 `npm run build`、生成物 `--check`、lint 及仓库完整测试；区分 Node 24 的原失败、Node 22 的对照结果和最终完整门禁，不把选择性复跑当成全量通过。
4. 更新原决策、方案及索引，并运行治理检查器；未授权不提交/推送/发布。通过后按 MLM 原方案继续，不据测试基线修复宣布真实语音或设备验收通过。

实际证据（WTB-D02）：8 文件 241 项中 240 通过、1 原有跳过、0 失败/取消；MLM 相关 117/117；构建、生成物检查与 lint 退出 0。另将 group R3 的固定等待替换为原预算内的真实落盘条件，R6 使用原有有界等待保证 unref 重试测试存活；未调高预算或跳过业务断言。完整门禁和日志入口见关联决策，仍待结果。

### WTB-D12 复核记录

正确 Git usr/bin PATH、低并发和隔离 Node 22 对照下，app 全量为 1771 项：1739 通过、20 跳过、12 失败、0 取消。失败涉及 host/tray/proxy/updater 既有测试，以及 MLM 新增 cross-package、前端预算和 message-parity 门禁；必须按归属拆分，不能把 D11 的历史全绿结论延伸到当前工作树。`updater-channel-provider.test.mjs` 原失败在隔离及组合运行通过；proxy trusted IP TLS 单独运行通过，但在同进程前置 self-signed/mismatch 失败后由 child 使用自定义 pre-dial TLS socket 会 ECONNRESET。原生 Node HTTPS child 在相同前置握手后仍通过，尚未有产品缺陷证据。
