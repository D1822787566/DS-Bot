# MOSS-Live Side App 交互契约

- 主题：MOSS-Live 独立右侧侧边栏、语音 orb 与通话连续性
- 状态：讨论基线，未授权产品实现
- 关联决策：[MLM 决策记录](../../project-memory/items/moss-live-shared-memory.md)
- 关联方案：[MOSS-Live 语音界面交互实验](../../development/items/moss-live-ui-interaction.md)
- 行为参考：[官方 Demo → DS Bot 映射表](./demo-to-dsbot-map.md)

## 规则来源

1. **官方 MOSS-Live Demo**：定义 orb、侧栏收缩、右下角停靠、转写和通话连续性的行为。
2. **DS Bot UI 标准与 `ui-interaction-audit`**：定义 `BotPanel` / Side App 宿主、布局让位、可访问性、motion token 和门禁。
3. **Huashu Design**：只用于后续原型截图与评审，不改变上述交互语义。

## 双状态模型

面板和通话必须是两个正交状态，不能把“收起侧栏”实现成“结束通话”。

### 面板状态

```text
closed → opening → expanded ⇄ collapsed
                         └────→ closing → closed
```

- `closed`：没有活动通话时的默认状态；没有 MOSS 侧栏和 orb。
- `opening`：用户从聊天输入框点击“开始语音”后的展开过渡。
- `expanded`：右侧 Side App 可见；主内容向左让位；转写默认展示。
- `collapsed`：主内容恢复；orb 停靠右下角；通话继续。
- `closing`：结束通话后的退出过渡；完成后移除侧栏和 orb。

### 通话状态

```text
none → connecting → connected/unready → preparing → ready
ready → listening ⇄ thinking ⇄ speaking
ready / listening / thinking / speaking → paused
任意活动状态 → error
error → preparing 或 connected/unready
任意活动状态 → ended → none
```

- `none`：没有通话会话。
- `connecting`：实时连接建立中。
- `connected/unready`：连接已建立，但语音模型不可用；不能显示成正在收听或播报。
- `preparing`：模型准备或下载中；切换面板状态不重启准备。
- `ready`：模型可用，可以进入收听、思考和播报。
- `paused`：用户暂停通话；orb 静态或使用明确的暂停表现。
- `error`：准备、连接或通话出现错误；侧栏保留重试和回到文字聊天的出口。
- `ended`：通话已结束；清理 orb 和面板。

## 事件规则

| 事件 | 面板变化 | 通话变化 | 其他结果 |
|---|---|---|---|
| 点击输入框“开始语音” | `closed → opening → expanded` | `none → connecting` | 不从加号菜单进入；不另开窗口 |
| 连接完成但模型未准备 | 保持 `expanded` | `connected/unready` | 侧栏立即说明准备条件；orb 不伪装成 live |
| 开始准备模型 | 保持 `expanded` | `connected/unready → preparing` | 显示进度、取消/失败出口；不隐藏主上下文 |
| 模型准备完成 | 保持 `expanded` | `preparing → ready` | orb 才可进入真实收听/播报动画；转写默认可见 |
| 收起侧栏 | `expanded → collapsed` | 不变 | 主内容恢复；orb 停靠右下角 |
| 点击右下角 orb | `collapsed → expanded` | 不变 | 恢复侧栏和转写；不创建新会话 |
| 收起转写 | 仍为 `expanded` | 不变 | 只隐藏记录，不隐藏 orb、状态和控制 |
| 结束通话 | `expanded/collapsed → closing → closed` | `* → ended → none` | 移除 orb；结束按钮不能与收起混用 |
| 准备失败 | 保持 `expanded` | `preparing → error` | 提供重试和回到文字聊天；不显示说话动画 |
| 回到文字聊天 | `expanded → closing → closed` | `error/unready → none` | 保留原聊天上下文；不声称通话已完成 |

## 视觉状态与 orb 动画

orb 的动画只读真实通话状态和音量能量：

| 状态 | 允许表现 | 禁止表现 |
|---|---|---|
| `connected/unready` | 静态准备态、明确文案 | 看起来正在收听或说话 |
| `preparing` | 静态或轻微准备进度 | 用播报脉动伪装模型已可用 |
| `ready/listening` | 轻微呼吸、音量响应 | 无依据的快速讲话动画 |
| `thinking` | 慢节奏变化 | 和 speaking 使用同一节奏 |
| `speaking` | 随真实音量能量脉动、形变 | 只靠循环 CSS 假造音量 |
| `paused/error` | 静态、暂停或错误状态 | 继续保持 live 动画 |

## 默认界面组成

展开侧栏时默认显示：

1. Bot 身份与当前连接状态；
2. orb；
3. live caption / 当前阶段说明；
4. 通话控制；
5. 双方实时转写记录。

收起后只保留：

- 右下角 orb；
- 当前状态的可访问名称；
- 重新展开侧栏的动作。

收起态不承载完整转写，也不替代结束通话。

## 验收路径

| 场景 | 输入 | 预期 |
|---|---|---|
| 无通话 | 查看聊天 | 没有 MOSS 侧栏，也没有 orb |
| 开始语音 | 点击输入框语音按钮 | 右侧侧栏打开，主内容让位 |
| 模型未准备 | 进入侧栏 | 明确显示准备状态；不出现 fake speaking |
| 准备完成 | 完成模型准备 | 进入 ready；orb、caption、转写和控制可用 |
| 收起 | 点击侧栏收起 | 主内容恢复；orb 到右下角；通话和转写状态保留 |
| 恢复 | 点击 orb | 侧栏恢复；同一通话继续；转写没有重置 |
| 失败 | 中断或模拟准备失败 | 侧栏显示错误、重试和回文字入口 |
| 结束 | 点击结束通话 | 侧栏和 orb 退出；不留下活动通话状态 |

## 已确认的默认值

- Side App 初始宽度约 `400px`，最小 `360px`；最大宽度沿用现有右侧面板规则；主聊天至少保留 `420px`。
- 沉浸式只由用户明确展开，复用同一 Side App / 通话，不创建第二个通话。
- 点击“开始语音”先打开侧栏；模型未准备时由用户明确点击准备，不静默下载。
- 首轮只做桌面右侧侧栏；移动端后续采用全屏或 bottom sheet，暂不强行复用右侧栏。

## 后续仍待确认

- 移动端最终选择 bottom sheet 还是全屏；
- 真实模型准备的下载进度、取消和失败文案；
- `BotPanel` 收起 orb 在架构门禁中的最终挂载点。

本契约确认前不修改产品代码；它只冻结交互语义和验收边界。
