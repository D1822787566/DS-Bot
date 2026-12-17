# Windows 测试基线修复

- 开发事项：WTB — Windows 测试基线修复
- 所属项目模块：ds-bot/
- 涉及项目模块：无
- 关联方案：[基线修复方案](../../development/items/windows-test-baseline.md)
- 关联事项：[MLM-D36—D37](moss-live-shared-memory.md)

## 当前摘要

- 当前进展：WTB-D12 重新核对 MLM 开发期间的 app 全量门禁：1771 项中 1739 通过、20 跳过、12 失败；失败混合既有测试与本轮 MLM 导入的边界/预算/翻译门禁，不能沿用 D11 的“全量基线完成”结论。
- 停止点：既有基线修复授权仍有效；proxy-bridge 的 TLS 正例失败已缩小为同进程前置失败握手后的自定义 TLS socket 交互，尚未证明产品缺陷，updater 失败可隔离复现但单独复跑通过。未提交。
- 下一步：分别收口 app 既有失败与 MLM 新增失败；保留原断言，完成隔离 TLS 对照后再更新全量状态，不把选择性通过冒充门禁完成。

## 事项目标

修复 MLM 隔离开发时发现的 Windows 既有测试基线失败，不改变已确认功能或安全边界，不以放宽断言、提高超时、跳过失败或修改 DSH 制造通过。独立验收目标是本项涉及文件和所属仓库必需检查通过；真实 MOSS、设备和正式用户数据不在范围内。

## 规划基线

| ID | 内容 | 状态 |
|---|---|---|
| WTB-01 | 运行时/环境对照与 12 项失败定位 | 完成（静态与隔离复现） |
| WTB-02 | 确定性时钟、网络及环境键修复 | 完成（原断言保留，隔离验证通过） |
| WTB-03 | 测试资源关闭与本机 CLI mock 隔离 | 完成（隔离验证通过） |
| WTB-04 | 定向、MLM 兼容和仓库完整门禁 | 完成（D11完整门禁与mock smoke通过） |

## 决策记录

### WTB-D01 — 2026-12-16 独立基线修复授权

- [用户确认] 用户在 MLM-D37 明确选择“授权单独修复基线问题，再继续 MLM”。这是独立于实时语音功能的验证基线目标，复用同一工作树，不另建 MLM 方案。
- [代码证据] 原全量在 Node 24.15 下 10629 项中 41 失败、3 取消；正确 PATH、低并发及官方校验的隔离 Node 22.24 对照后仍有 8 文件 12 失败。原始结果与根因尚未确定的范围保留在 MLM-D35—D36，不能全部称为环境问题。
- [用户确认] 不提交/推送/发布、不改或绕过 DSH、不访问正式数据、不启用真实服务或设备的边界继续有效。
- [代码证据] 分工：root 负责 delivery 时间断言、workspace 分页及集成；专项负责审批计时、网络/平台假设、Windows 清理，互不并行编辑同一文件。相关产品行为正确时只修不成立的测试前提，不改业务规则。

### WTB-D02 — 2026-12-16 测试根因修复与集成验证

- [代码证据] 原 8 文件失败归因为测试前提/生命周期，未发现需要改变产品规则的证据。修复只涉及原 8 个测试文件：阶段预算隔离 pair-book I/O、单调 TTL 虚拟时间、审批预算虚拟时间（保留真实 guard）、搜索分页受控时钟、DNS 显式 ENOTFOUND、Windows 环境键真实枚举、重启 host 幂等停止、关闭 engine/ctx 后删除临时目录，以及 profile 探测注入 fake-codex。
- [代码证据] 完整文件验证额外发现同类测试缺口并修正：同审批文件第 14 项也受权限 guard 文件开销影响；group R3 固定 settle(30) 早于真实磁盘提交，改用原 3000ms 预算等待已存在的落盘错误状态；group R6 直接等待 unref 重试所触发的 Promise，在无存活句柄时被 runner 取消，改用同文件既有 waitFor 与原 3000ms 预算等待第二次 page 调用，保留原 gate 和业务断言。
- [代码证据] CLI profile 原失败日志与路径证明其会启动本机真实 CLI；没有为补造 RED 再启动真实 CLI，而是注入已有 fake-codex 并断言实际命令/参数，保留窗口更新和删除全部原行为断言。
- [代码证据] root 用隔离 Node 22.24 运行 8 文件完整测试，241 项：240 通过、0 失败、0 取消、1 原有 POSIX shell fixture 跳过，退出 0；日志系统临时目录 `wtb-eight-files.log`。这不是选择性重跑原 12 条。
- [代码证据] MLM/原语音/共享边界 117/117，退出 0（`wtb-mlm-regression.log`）；构建、生成物 `--check`、完整 lint 退出 0，lint 仍有原路径告警，不称零告警。期间未改 client.js 生成内容或产品源码。
- [代码证据] 以上输入冻结后启动 `node scripts/run-tests-shard.mjs --shard 1/1 --concurrency 8`（Node 22.24，测试进程 PATH 加已有 Git Bash），日志 `wtb-all-node22.log`，当前执行中。该 1/1 枚举 npm test 的全部顶层测试；不得据 8 文件通过写成全量通过。

### WTB-D03 — 2026-12-16 选择稳定运行时与仓库 Windows 门禁

- [代码证据] 冻结输入的 Node 22 并发 8 全量出现多个既有文件 `testTimeoutFailure: test timed out after 120000ms`，不是新断言失败；未提高 timeout，核对本次根 PID 35808 与后代后停止，退出 -1，原日志 `wtb-all-node22.log` 保留。随后 Node 22 并发 2 尝试也因选择运行时对照而停止（根 PID 20324），不是通过。
- [代码证据] 本机已安装的工具运行时 `C:/Users/DFL/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/bin/node.exe` 为 Node 24.24.0；系统默认 `node` 仍 24.15.0，没有替换。仅修改测试进程 PATH，先验证原 libuv 崩溃相关 4 条 CLI 回归，4/4、退出 0（`wtb-node24-latest-cli.log`）。这只支持当前条件，不声称原 Node 24.15 崩溃根因已在项目内修复。
- [代码证据] 同一冻结源码在 Node 24.24 下对 8 个完整文件与 MLM/原语音/共享边界整体执行，358 项：357 通过、0 失败/取消、1 原有跳过，退出 0（`wtb-node24-latest-targeted.log`）。未改 guard、断言、DSH 或产品源码来适配。
- [代码证据] 在该运行时执行仓库原命令 `npm run test:windows`（并发 2、原 120000ms 超时），日志 `wtb-all-node24-latest.log`，全量仍执行中。不开新的产品/设备验证，不在全量期间修改其测试输入。

### WTB-D04 — 2026-12-16 Windows 全量完成与 Discord 剩余回归

- [代码证据] Node 24.24、仓库原命令 `npm run test:windows`（并发 2、原超时）完整结束，退出 1、耗时 4016221ms：10631 测试、57 suites，10545 通过、2 失败、84 跳过、0 取消。日志 `wtb-all-node24-latest.log`，没有以选择性复跑代替本次完整结果。
- [代码证据] 剩余两条均为 `test/discord-gateway.test.js` 的 production ws 回环场景：第 1053 行 fatal 4004 与自身重连 close 竞态（1093 行第二次 upgrade，2!==1）；第 1268 行 op7/4004 在 event-loop stall 下的竞态（1313 行第二次 upgrade，2!==1）。不能把它们记成 im-qq，QQ 对应 stall 回归在本轮通过。
- [代码证据] 只读追踪显示现产品已让可 terminate 的 ws 等 close 分类再重连；测试同时引入未 ACK 的 150ms 心跳、固定 30ms 触发、两次独立 TCP write 被注释误称同 flight，以及 server closeReceived 不能证明客户端已解析 fatal 的时序缺口。以上仅为调查线索，不独立证明本次失败原因。
- [代码证据] 已在完整输入结束后认领 Discord 定向调查，先复现 RED、记录有序事件，再区分真实产品竞态和 fixture 前提；不加 timeout、不放宽 fatal 安全断言、不改 DSH 或真实平台账号配置。原 8 文件及全部其他测试的通过证据保留，不因这两条失败否认已经完成的隔离修复。

### WTB-D05 — 2026-12-16 Discord 测试协议层证据纠正

- [代码证据] 真实 ws 有序轨迹证明失败轮只有一个客户端构造/OPEN，依次 op7、conclude4004、terminate、close4004；随后 raw server 额外 accept 一个只发送 3 字节、无 HTTP WebSocket upgrade 的裸 TCP 连接，没有对应的客户端 dial。来源进程未知，不推断为杀软或其他具体软件。证据日志 `wtb-discord-net-trace-5.log`。
- [代码证据] `discord-gateway.test.js` 的 `connections.length` 统计所有 TCP accept，却被断言文案解释成 WebSocket upgrade，是本次两条失败的确定根因。现使用真实 `loadWs()` 子类记录所有客户端构造，严格要求仅一次 dial，同时要求 server 仅一次 sawUpgrade；保持 op7/4004、150ms 心跳、固定触发、1800ms event-loop stall、600ms观察、fatal 错误状态和禁止 resume 的断言，不改变生产代码或延时。
- [代码证据] 新增主动裸 TCP 干扰回归，先用旧计数确定性得到 2!==1，再修复通过；三条目标连续六轮 18/18，完整 gateway/im-discord/im-qq/im-socket 四文件 138/138、无失败/跳过，退出 0（`wtb-discord-related-green.log`）。Root 复核源码差异、实际轨迹和输出，未修改共享 fake-ws。
- [代码证据] 最终构建、生成物检查、lint 均退出 0，治理检查 2 items 通过、diff 检查通过。最终测试输入冻结，重新执行 Node 24.24 `npm run test:windows`，日志 `wtb-final-all.log`，尚在执行；前轮 10545 通过/2失败的完整结果仍保留，不覆盖失败历史。

### WTB-D06 — 2026-12-16 最终全量四条失败分流

- [代码证据] 冻结输入的 Node 24.24 `npm run test:windows` 已结束，退出 1，耗时 3328801ms：10632 项，10544 通过、4 失败、84 跳过、0 取消，日志为系统临时目录 `wtb-final-all.log`。旧定向和前轮结果不替代本次失败。
- [代码证据] Google sign-in retry 在首次 `fetch(callback)` 抛 `bad port`，尚未进入账户落盘断言；loopback gateway 返回 direct 成功，但代理记录额外 `127.0.0.1:1` CONNECT；Discord 生产 41.25s 心跳/4004 和 QQ 4014 两条均仅末尾 `connections.length` 为 2 而非 1。后两条仍需区分裸 TCP 与被测客户端拨号；CONNECT 不是裸 TCP，不能直接套用相同结论。
- [代码证据] 开始定向分工：专项分别认领 Google 单文件、Discord/QQ 两文件，root 调查 gateway；不并行修改同文件、不提高超时、不改产品或 DSH 来假造通过。

### WTB-D07 — 2026-12-16 连接归属和 Fetch 端口隔离修复

- [代码证据] Google 首次回调的 `bad port` 与落盘无关；本机 `netsh int ipv4 show dynamicport tcp` 显示起始 1024、数量 58977，临时端口池包含 Fetch 禁用端口。受控 6667 的真实回环 HTTP 在 Fetch 下拒绝、原生 GET 下 200；测试只替换三处 loopback 回调访问，保留 state、正文和账户断言，完整文件 77/77。
- [代码证据] Gateway 重复诊断捕获原断言 RED：代理收到源端口 7500 的 `CONNECT 127.0.0.1:1`，而隔离子进程的公开 net/undici 诊断仅有本次 upstream 的 POST 和源端口 7550 至 7476 的直连，无该代理 dial。来源进程未知，不推断具体软件。日志 `wtb-gateway-trace.log`；临时诊断代码已移除，fixture 无残留差异。
- [代码证据] 代理 fixture 加随机 mock Basic 认证归属，保留对本客户端所有 CONNECT 目标的计数；显式无认证干扰回归验证 407 和零归属计数，成功代理用例证明真实库发送认证。独立审查发现的 407 socket 清理缺口已修复，所有 CONNECT socket 都跟踪、收容 error 并在结束时 destroy。完整文件 17/17；root 将其与 Google 和 117 项 MLM 回归组合执行，211/211、退出 0（`wtb-d06-targeted.log`）。
- [代码证据] Discord 41.25s/4004、QQ 4014 及 QQ fresh-token 4004 主动裸 TCP 干扰均先观察旧计数 RED，再用真实客户端构造与 server upgrade 双证据修复；审计同两文件其他拨号计数，保留原时间、fatal、token 恰好刷新一次及运输回收约束。未改生产 socket 或共享 fake-ws。
- [代码证据] 网络四文件早期一轮 137/138，未改的 QQ ASR 在发送前无 socket，单独复跑通过；当时端口未记录，不能宣称已证明根因。另用受控 6667 证明 token fetch 可因 bad port 无法建立 socket；QQ 专有 HTTP fixture 低段分配重绑高段，增加普通/受控分配断言与 ASR 前置断言。最新完整四文件 140/140、0 跳过，退出 0（`wtb-gateway-audit-final.log`）。
- [代码证据] 最新改动仍只有测试与隔离验证基础设施，无产品、DSH、正式数据、系统端口策略或权限改动；完整门禁尚待最终输入冻结。未授权提交/推送/发布。
- [代码证据] root 在 Node 24.24 运行全部本轮基线文件、Google/gateway、网络四文件、Windows 编排和 MLM/原语音/共享边界的完整组合，575 项：574 通过、1 原有跳过、0 失败/取消，退出 0，耗时 203224ms（`wtb-d07-final-targeted.log`）。构建、生成物检查、完整 lint 退出 0（有原有告警），治理和差异检查通过。随后冻结输入，执行仓库原 `npm run test:windows`，日志 `wtb-d07-all.log`；不得在其运行时修改同批输入。
- [代码证据] 该首轮在 doctor 暴露四条失败；root 证实自己只前置 Git `bin`，漏了包含 `true.exe` 的 `usr/bin`，与先前正确环境不一致。没有修改 doctor；核对 npm 根 PID 10492（父 26376、命令为本次 `test:windows`）后停止该树，退出 1、无完整计数，不算通过。仅修正进程 PATH 后 doctor 完整 10 通过、1 原跳过、退出 0（`wtb-d07-doctor-env.log`）。随后同一冻结代码重新完整运行，日志 `wtb-d07-all-corrected.log`；不把这次人为启动缺口归为产品 bug。

### WTB-D08 — 2026-12-16 正确环境完整复验的唯一剩余失败

- [代码证据] 正确 Git usr/bin PATH、Node 24.24 的仓库原 `npm run test:windows` 完整结束，退出 1、3318973ms：10649 项、57 suites，10564 通过、1 失败、84 跳过、0 取消。日志 `wtb-d07-all-corrected.log`；与 `wtb-d07-frozen.json` 逐文件 SHA256 对照，已冻结 ds-bot/app/link 源码零变化。
- [代码证据] 唯一失败在未改的 `test/perf-host-core.test.js:1750`：ledger prepend/flush 后读者期望 `[5,10,11,12,13]`，实际 `[10,11,12,13]`。D06 四条与本轮新增隔离回归均已通过；完整门禁仍未通过。
- [代码证据] 专项只认领该测试文件先查真实写入与读者路径；prepend 同步返回数量并挂入队列，已有 flush，不预设是漏 await。不提升超时、不吞掉失败或直接改产品；若证明产品缺陷，先按既定设计和授权范围审查。

### WTB-D09 — 2026-12-16 文件身份精度的产品缺陷修复范围

- [代码证据] `prepend()` 同步入队，原测试的 `flush()` 已等待重写；不是漏 await。独立 NTFS 临时文件探针观察到不同 BigInt file ID `33776997206638886` 与 `33776997206638889` 转为 `stat.ino` Number 后均为 `33776997206638890`，该值不满足安全整数。ledger 读者仅比较 Number ino/dev，可能把重命名替换当成原文件增长，跳过新前缀。
- [代码证据] 原失败没有保存实际 inode，因此不声称已直接证明当时文件 ID；代码路径与受控碰撞构成可证伪机制，需确定性回归验证。原定向与完整 perf 41/41 复跑通过，不算缺陷修复。
- [用户确认] 复用 D01 的“单独修复基线问题”授权。此处涉及真实账本读者正确性，允许最小修改 `src/host/ledger.js`，不改消息规则、DSH、正式数据或权限；在 identity 不安全时回退全读，保持安全身份的原增量性能路径，并增加同步/异步与等大小缓存覆盖。
- [代码证据] 已启动全新隔离 Windows mock smoke（`.dsh-test-mlm-smoke-20261216-a`、53196/58896），仅公开 CLI 和无 Key mock；结果待结束，不视为 host 修复后验收。修改后另需 smoke 与完整门禁，不能复用修改前二进制结果。
- [代码证据] 新增确定性回归覆盖同步/异步 × 不安全 inode/device、零 inode、缺 device × 等大小替换/增长；旧实现有 12 个子例断言失败（父例也失败），修复后通过。精确身份正例保留同缓存对象与 append 增量。完整 perf/ledger/ledger-durability 124 项：97 通过、27 原有平台跳过、0 失败，退出 0（`wtb-ledger-all-green.log`）。独立审查未发现新增阻断问题；保留原异步 dropGen/缓存引用/写状态保护，但新测试不冒称覆盖所有异步替换竞态。
- [代码证据] 取舍：保守修复不切换身份字段类型或改写入路径；Windows 常见不安全 inode 会增加只读全量重读、解析及索引重建，不能声称增量性能未变。公开 BigInt stat 可作为后续精确身份优化，但须覆盖大小归一与并发，不用 mtime 替代身份。构建、生成物检查、完整 lint 退出 0，有现存告警。
- [代码证据] 首次 mock smoke 已完整结束，退出 1，51 步通过、4 步失败；本次记录的进程全部结束，53196/58896 无监听。三项为编排将临时项目放在受保护 DSH_HOME 内引起的拒绝及继发错误，正修隔离 scratch；另一项是 Writer 在应就地压缩阶段新增 part，尚待因果调查，不降低原 smoke 断言。该旧 host 实例早于本节点产品改动加载，不能视为修复后 smoke。
- [代码证据] scratch 修复：TEMP/TMP 改为该 bench 的专有兄弟目录，home/scratch 均拒绝已有目录及 junction、独占创建并核验真实路径；原数据保护器不改。编排完整 17/17，含真实假子进程的 tmpdir 项目落点检查。
- [代码证据] 独立读取首次 mock 轨迹：三轮 steward 均 compact 并生成 checkpoint，随后压缩后仍为 41587 tokens，高于不变的 check line `0.45×(100000−8000)=41400`，生产按既定设计转 switch，并非 steward 误判。只将 `dev/smoke.mjs` “阶段未完”的三轮模拟回答从 30k 调至 24k 字符，为最新回答全文保留留出余量；比例、开场/收尾载荷及全部原断言不变。24k 为待实测校准，不提前宣称通过；已用全新 bench b 启动修改后 ledger 的 mock smoke。
- [代码证据] smoke b 完整结束，54 步通过、1 步失败，退出 1；compact、不换段、历史检索与收尾 switch 全部通过，24k 校准已被实际验证。最后一项为编排自设 `DS_BOT_WORKSPACE=home/workspace` 不同于原 smoke 验证的默认 `home/bot/workspace`；去除该非必要覆盖，不改产品默认或原断言，环境测试新增禁止继承该变量，17/17。b 的所属进程和53196/58896已回收。
- [代码证据] 当前用全新 bench c 复跑修改后 host 的完整原 smoke，同时冻结最终源码，正确 PATH/Node 24.24 执行仓库 `npm run test:windows`（`wtb-d09-all.log`）。本轮不再修改冻结输入；两个检查均必须观察最终结果。

### WTB-D10 — 2026-12-16 完整复验纠正保守回退方案

- [代码证据] 修改后 mock smoke c 完整 55/55、退出 0，原检查比例和全部行为断言保留，53196/58896 无监听，本次全部归属进程已退出。它证明当前版本的本机 mock API 流程，不等同真实 MOSS、媒体设备或正式 Desktop 验收。
- [代码证据] 同一冻结输入 Node 24.24 `npm run test:windows` 完整结束，退出 1、3369636ms：10670 项，10585 通过、0 断言失败、1 超时取消、84 跳过。日志 `wtb-d09-all.log`；唯一取消为 `startup-async-io.test.js:579` 原 ledger tail-vs-tail/full-read 竞态，120000ms gate 未到。
- [代码证据] 该测试依赖真实文件的增量读路径，D09 对 Windows 常见大 inode 的全面回退改变了路径，不能归为无关基线或只注入假安全身份来跳过实际平台退化。D09 保守方案的“安全身份才能增量”原则保留，技术实现由本节点改为 Node 公开 `{ bigint: true }` 的同次 stat/fstat 精确身份；文件大小独立安全归一为 Number，不以路径二次查询替代 fd 身份。
- [代码证据] 专项认领 ledger/perf 实现与回归，独立审查核对身份所有读写点及外部序列化；原 unsafe Number 回退仍测试，另补精确大整数缓存/增量/替换并完整复核 startup/perf/ledger/durability。后续改动需要新的 host smoke 和完整门禁，c 的旧结果不冒充新版本通过。
- [代码证据] 最终实现统一十处账本身份 stats 的同次 BigInt 观察与安全 size 归一，保留六处同文件/并发比较，锁时间和 repair 路径未改；BigInt 只进内存 entry 身份，不写入记录/锁 JSON。精确大 ID 缓存/增量正例先 RED 后 GREEN，保留原不安全 Number 碰撞回归，加入等大小/增长替换和 EFBIG 拒绝。
- [代码证据] 原 startup 竞态测试未修改，真实 Windows tail/full gate 恢复并在完整四文件中通过：144 项、117 通过、27 原平台跳过、0 失败/取消、退出 0（`wtb-ledger-bigint-four.log`）。独立最终审查无阻断；root 补正 ino/dev 类型注释为 number|bigint。构建、生成物和完整 lint 退出 0；随后冻结最终输入，同时启动全新 mock smoke d 和 `npm run test:windows`（`wtb-d10-all.log`）。

### WTB-D11 — 2026-12-16 基线完整门禁收口

- [代码证据] 冻结最终输入 Node24.24、正确 Git usr/bin PATH 的 `npm run test:windows` 完整结束，退出0、3268875ms：10670项、57 suites，10586通过、84原有跳过、0失败、0取消（`wtb-d10-all.log`）。完整运行后与 `wtb-d10-frozen.json` 逐文件 SHA256 对照，冻结的 ds-bot/app/link 源码零变化；没有以选择性复跑代替此结果。
- [代码证据] 精确BigInt版本的全新隔离 mock smoke d55/55、退出0；所有本次mock/Web/smoke归属进程已结束、53196/58896无监听，保留测试目录证据。构建、生成物检查、完整lint和治理检查退出0，lint有现存告警。未修改DSH、正式数据、系统默认Node或端口策略，未调用真实服务设备。
- [代码证据] 独立基线目标完成，回到MLM第二阶段；保留全部失败历史、保守回退被替代原因及验证边界。用户随后授权“继续开发，完成后提交，推送到远程主分支”，版本保存由root在后续开发和最终验证后统一执行，不据本节点提前推送未完成MLM。

### WTB-D12 — 2026-12-17 app 全量事实纠正与范围重开

- [代码证据] 在当前 MLM 工作树以正确 Git usr/bin PATH、低并发和隔离 Node 22 对照复核 app 全量：1771 项、1739 通过、20 跳过、12 失败、0 取消。失败涉及既有 host/tray/proxy/updater 文件，也涉及本轮 MLM 新增 cross-package、前端预算和 message-parity 门禁；D11 的历史基线结果仍保留，不将新失败倒灌为既有基线。
- [代码证据] `updater-channel-provider.test.mjs` 的原失败用例在隔离精确运行及与 proxy 文件组合运行均通过，尚无产品根因证据，暂不修改源码。`proxy-bridge.test.mjs` 的 trusted IP TLS 正例单独运行通过；同进程先执行 self-signed rejection（及 mismatch）再从 child 使用自定义 pre-dial TLS socket 时稳定出现 ECONNRESET。原生 Node HTTPS child 在相同前置握手后仍成功，当前证据指向测试进程/自定义 socket 交互，尚不足以修改产品。
- [代码证据] 诊断期间保留并随后移除 skip 开关、socket 追踪和临时探针；原 proxy 断言已恢复无条件执行。暂无提交或推送，继续入口为隔离 trusted TLS fixture 或将完整 TLS 负例放入独立 child 后重跑受影响 app 门禁。

## 推进状态

WTB-D11 的历史基线结果保持有效；WTB-D12 已重新标记当前 app 门禁的混合失败和未决 TLS 根因。当前没有提交或推送，MLM 与基线修复继续分层推进。

## 继续入口

按当前摘要返回MLM；最终成功日志为系统临时目录 `wtb-d10-all.log`，冻结指纹为`wtb-d10-frozen.json`，mock smoke为工作树`.dsh-test-mlm-smoke-20261216-d/smoke.out`。运行时仅前置既有工具Node24.24与Git usr/bin、bin，不改系统默认；早期Node22与失败日志保留供查证，不作为当前推荐入口。
