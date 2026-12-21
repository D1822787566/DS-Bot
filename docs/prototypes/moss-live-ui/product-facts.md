# MOSS-Live 语音界面实验事实卡

- 资料来源：用户提供的两张界面截图；MOSS-Live 官方公开文档（[实时接口](https://platform.moss.cn/docs/reference/moss-live/)、[接入指南](https://platform.moss.cn/docs/scenarios/moss-live/)）；仓库当前代码 `ds-bot/src/client/voice.js`、`ds-bot/src/client/speech.js`。
- 核对日期：2026-12-19。
- 范围：只记录本次交互实验需要的事实，不代表产品已经完成 MOSS-Live 端到端接入。

## 已核对事实

1. 当前语音 UI 存在独立的 `VoiceMode` 舞台；它按 listening / thinking / speaking / setup / preparing 等阶段显示内容。
2. 语音输入的本地 provider 可能需要先准备语音模型；下载准备中会有进度，失败或取消后可回到 setup 状态。
3. 当前聊天输入框在桌面端发现没有可用的 host speech Remote 时，会在用户点麦克风后提示“语音输入还没有语音模型”，而不是启动不可用的浏览器识别器。
4. 当前语音舞台在 setup 状态提供“设置语音输入”动作；这与首次连接状态不是同一个生命周期。
5. 官方协议文本中可见 `session.update`、`response.create`、`change_voice`、`input.transcript.revised` 等事件/动作；本实验不把协议能力当作已完成产品行为。
6. 官方 `@mossai/mosslive@0.1.0` browser-demo 包含 `orb-zone` / `orb-canvas`、状态文本和实时 caption；`orb-renderer.js` 明确按 idle / listening / processing / speaking 与音量能量驱动 orb 的形变。
7. 该 demo 在桌面端使用右侧转写面板；其 workbench 过渡说明会让会话内容收缩到 orb、再将 orb 停靠，以保持当前连接、麦克风和播报生命周期。

## 未核对 / 不作承诺

- MOSS-Live 在真实桌面环境中的模型下载时延、断线恢复、麦克风授权和跨窗口状态同步。
- “聊天 / 悬浮 / 沉浸式”是否已经由 MOSS-Live 官方定义为三种不同布局；截图只证明当前产品将它们作为可选入口。
- 任何真实账号、密钥、计费、数据保留和屏幕采集行为。
