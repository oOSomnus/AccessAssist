# mac-voiceover-v2 分支说明

这个分支是 **Mac + VoiceOver + Chrome 上能正常使用的版本**，基于最新的 main（`8710fd2`，PR #15 合并后），包含 main 的全部功能，再加上下面这些 Mac 需要的改动。

**它不合并回 main。** main 是 Windows 上做评估用的版本，保持不变；这个分支只保证我们在 Mac 本地能跑通。

## 怎么用

```bash
git fetch origin
git switch mac-voiceover-v2
```

然后在 `chrome://extensions` 里点 AccessAssist 上的 ↻。API key 和 ChatGPT 登录在重新加载后会保留（PR #15）。

**main 更新后，同步这个分支：**

```bash
git switch mac-voiceover-v2
git rebase origin/main
git push --force-with-lease origin mac-voiceover-v2
```

除非 main 改了 `extension/speech.js`，否则一般不会有冲突。

## 和 main 相比改了什么

### 一、只在 macOS 上生效（Windows 和 Linux 上，代码走的分支和 main 完全一样）

1. **收音改用 Chrome 自带的回声消除**（`echoCancellation: true`），不用 macOS 的系统级回声消除（`'all'`）。
   - 原因：在 Mac 上，`'all'` 会让麦克风经过 macOS 的语音处理模块。它会把 VoiceOver 的声音压低，所以听不到 "Listening."；还会让 Chrome 的本机识别器收不到声音，或者卡在半句话上。
   - 证据：在测试用的 Mac（Chrome 156）上对比过。系统级回声消除的音轨，麦克风电平有 0.62（说明录到了声音），识别器却一个事件都没有；Chrome 自带的回声消除，识别器 0.2 秒内就开始出文字。
   - 代码：`speech.js` 的 `captureConstraints()` 和 `captureCancelsEcho()`。
2. **指定麦克风，避开 iPhone。** macOS 的连续互通会把默认麦克风切到附近的 iPhone 上：不在嘴边，听不清；手机一离开，音轨就断了。现在的做法是：如果默认麦克风是 iPhone 或 iPad，就改用 MacBook 自带的；否则锁定当前这个具体设备。锁定的设备不在了，就退回默认麦克风。
   - 代码：`speech.js` 的 `pickInputDevice()` 和 `preferredInput()`。
3. **等麦克风安静了再响提示音。** Chrome 的回声消除消不掉 VoiceOver 的声音，所以 VoiceOver 读焦点、读 "Listening."、读按钮操作提示时，会被识别进指令。现在麦克风打开后，先等输入连续安静 0.7 秒（最多等 8 秒），再响两声提示音。提示音之前录到的内容本来就会被丢掉。
   - 代码：`speech.js` 的 `waitForQuietInput()`。
4. **冷启动时推迟 "Listening."** 面板刚打开时，VoiceOver 会忽略马上写进提示区域的内容，所以在 Mac 上，等面板加载满 1 秒再说。
   - 代码：`sidepanel.js` 的 `listenOnce()`。
5. **AI 按 Ctrl/Cmd + A、Z、Y 时，明确告诉 Chrome 要做什么。** CDP 发出的按键不经过 macOS 的按键绑定，所以 Ctrl+A 不会全选。现在会明确指定：A 是 selectAll，Z 是 undo，Shift+Z 和 Y 是 redo。其他系统本身就会执行这些组合键，不加，免得执行两次。
   - 代码：`background.js` 的 `macEditCommand()`。修好了 main 在 Mac 上唯一失败的端到端测试（`interactions.spec.js` 里的 Control plus A）。

### 二、所有平台都适用，但目前只放在这个分支

6. **按数字键后不再有空白。** 问题被回答后，原来仍要占满它在播报区里的时间（最多 6 秒），"Selected option N" 只能排在后面。可按下 Control 的那一刻读屏软件已经停了，所以用户听到的是一段空白。现在问题一回答，就立即结束它占的时间（`speech.js` 的 `releaseShown()`，在 `sidepanel.js` 的 `finishChoice()` 里调用）。
7. **收听中途麦克风断开时，提示语改了。** 原来说 "No microphone is available. Connect one."，可麦克风明明在（在 Mac 上多半是 iPhone 麦克风断了）。现在改为 "The microphone stopped while listening."，语音保持就绪，可以直接再按一次。
8. **调试日志补充识别器事件**：麦克风打开时的设置（包括设备和回声消除方式）、识别器启动、检测到说话、中间和最终结果、错误、重启、结束原因、等安静的时间、收听被取消。之前日志看不出指令是在哪一步丢的。

这三项在 Windows 上应该也有帮助。如果 Yihang 觉得合适，可以单独挑进 main。

## 旧版分支里没有带过来的

旧的 `mac-voiceover` 基于 `cc383ee`，远端保持原样，不再更新。里面的新标签页跟随、标签页刷新竞态等修复，PR #10 已经用自己的方式实现了，所以这次没有带过来。旧分支在本地保留为 `backup/mac-voiceover-cc383ee`。

## 测试

- 单元测试 206/206 通过（main 原有 201 个，加 5 个新测试）。
- 端到端测试（在 Mac 上）：159 个通过，1 个跳过，1 个失败。
  - 跳过的是"没有系统级回声消除就拒绝录音"这一条，因为 Mac 已经不要求系统级回声消除；在其他平台上照常运行。
  - 失败的是 `chatgpt.spec.js:87`（ChatGPT 登录）。它在干净的 main（`8710fd2`）上同样失败：同一文件连续跑 3 遍，失败 2 次。原因是测试查找登录标签页时，标签页的地址还没更新完。和本分支无关。

## 推荐的 VoiceOver 设置

在 VoiceOver 实用工具里：
- **Verbosity → Hints**：建议关掉。不然每次按快捷键后，VoiceOver 会多读 5 秒左右的按钮操作提示，提示音要等它读完才会响。
- **Web → Automatically speak the webpage**：main 的 PR #10 已经在冷启动收听时把面板对读屏软件隐藏了，这一项可能不再需要关。如果按快捷键后 VoiceOver 还是把面板读一遍，再关掉它。

另外：
- 用 OpenCode Go 的话，组织的隐私地区要选 **Global**，否则 `deepseek-v4.1-flash` 每次都会返回 400。
- 录屏或做评估时，最好用只装了 AccessAssist 的 Chrome 用户配置，避免其他扩展的悬浮按钮被 AI 当成页面内容。

## 还没解决的问题

- **播报顺序：** 在旧分支上，按 Ctrl+Shift+Y 后是先说 "Listening."，接着 VoiceOver 播报，最后才响提示音。main 现在在冷启动收听时会把面板隐藏，这个问题可能已经好了，还需要在真机上确认。
- **本机识别的准确率一般。**
- **提示音之前就开始的一段话会被整段丢掉。** 识别器把连着的声音当成一段；只要这一段在提示音之前就开始了，扩展就整段丢弃（`speech.js` 的 `handleResult()`，`ignoredFloor`）。VoiceOver 自己读的内容（"Listening"、"Listen button, actions region"）也会被录进来，用户紧接着说的话会和它并成一段，整句指令就丢了，最后还提示 "No speech was heard."，这句话有误导性。等安静最多要 8 秒，用户常常等不及提示音就开口。第一次用户评估（R01）的两个任务里出现了 3 次，共浪费约 75 秒。可能的方向：保留提示音之后识别出的文字，或者这时提示"请在提示音之后再说一遍"。
