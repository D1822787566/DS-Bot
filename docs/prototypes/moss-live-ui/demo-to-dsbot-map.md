# MOSS-Live Demo → DS Bot 交互映射表

- 主题：MOSS-Live 独立右侧侧边栏与语音球体
- 状态：交互讨论材料，未授权产品实现
- 参考源：官方 `@mossai/mosslive@0.1.0` browser-demo；DS Bot `docs/design/ui-standard.md`；`.agents/skills/ui-interaction-audit/SKILL.md`
- 约束：不再从 Huashu Design 自行发明交互；Huashu 只用于后续原型截图和视觉检查。

## 权威分层

| 层 | 负责什么 | 不负责什么 |
|---|---|---|
| MOSS-Live 官方 demo | orb 状态表达、通话连续性、侧边栏/工作台收缩、orb 停靠、转写显示 | DS Bot 的组件名、token 和宿主布局实现 |
| DS Bot UI 标准与 UI interaction audit | canonical 载体、布局让位、可访问性、motion token、窄窗和门禁 | 改写 MOSS-Live 的通话语义 |
| Huashu Design | 原型制作、截图、视觉体检、记录实验结果 | 再造一套与 demo 不同的交互模型 |

## 行为映射

| 官方 demo 行为 | DS Bot 现有落点 | 适配结论 | 状态 |
|---|---|---|---|
| 点击开始通话进入 live surface | `ComposerVoice` 的独立 `.bt-voice` / `Start voice chat` | 保持在聊天输入框位置；不加入 `ComposerPlus` | [用户确认] |
| 通话 surface 是 orb + 状态文字 + live caption | `BotMark`/avatar 现有身份表达；需新增 MOSS 专用 orb 状态视觉原语 | 复用 Bot 身份与主题色；orb 动画必须读真实通话状态和音量 | [候选建议] |
| transcript 可在右侧显示 | 桌面已有统一 `BotPanel` / Side App 右侧体系 | MOSS 作为 Side App 承载，不新造全局浮层 | [用户确认宿主] |
| workbench 打开时主内容收缩、连接不重建 | `app/ui/src/app.js` 已有 right panel 让 `.dsb-main` 让位的布局路径 | MOSS 侧栏走统一 `BotPanel` / Side App 让位机制，不用透明浮层盖住主内容 | [用户确认宿主] |
| workbench 关闭时 orb 飞向 dock | 当前 right panel 关闭不会保留语音 dock | 补充“侧栏收起但通话继续”的状态；不能复用结束通话 | [用户确认行为；实现待定] |
| orb 停靠后可唤回完整 surface | 当前没有 MOSS orb dock | 右下角球体只保留状态与重新展开入口，不承载完整转写 | [用户确认行为；实现待定] |
| speaking / listening / processing / idle 驱动 orb | `voice.js` 有 phase；官方 orb renderer 还读 audio energy | 建立 `voice phase + audio energy` 的单一投影，避免 CSS 自行猜测“正在说话” | [候选建议] |
| 转写默认可见 | 官方 demo 的 transcript panel；本轮用户确认 | 侧栏展开时默认显示双方实时转写；用户可主动收起 | [用户确认] |
| 没有通话时不显示 voice surface | 当前 `openVoice` 从 composer 打开 VoiceMode | 无通话时右侧 MOSS 侧栏和 orb 均关闭 | [用户确认] |

## 目标状态机

```text
无通话
  └─ 点击输入框“开始语音”
       └─ 右侧 MOSS 侧栏展开，主内容让位
            ├─ 连接中 / 模型未准备：显示明确准备状态，orb 不伪装成 live
            └─ ready：orb + 控制 + 默认转写
                 ├─ 收起侧栏：主内容恢复，orb 停靠右下角，通话继续
                 ├─ 点击 orb：右侧侧栏恢复，转写状态按用户上次操作保留
                 └─ 结束通话：侧栏和 orb 一起退出
```

## 必须先解决的兼容问题

1. **Canonical carrier**：已选用现有统一 `BotPanel` / Side App 体系；明确排除左侧 `SidebarMainPanel`，不能平行创建第三套 drawer。
2. **Persistent orb 合规**：右下角 orb 是持续状态入口，不能偷偷变成输入框上方的新 dock；实现前要对照 `ui-architecture-guard` 和 `composer-slot-guard`，明确它的合法宿主。
3. **关闭语义**：已确认侧栏的 close/collapse 只改变展示；结束按钮才结束语音会话。实现时必须有不同的 accessible label 和状态转移。
4. **窄窗**：桌面侧栏固定右侧是当前确认；移动端是否改成 bottom sheet 或全屏仍未确认，不提前扩展。

## 本轮不做

- 不做新的 A/B/C 视觉方向；
- 不修改 `ds-bot/` 或 `app/` 产品代码；
- 不把 Huashu 风格库当作 MOSS 交互来源；
- 不把模拟下载、球体动画或截图当成真实 MOSS-Live 设备验收。
