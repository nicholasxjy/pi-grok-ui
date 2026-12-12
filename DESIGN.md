# pi-slate-ui 设计规范与架构

`pi-slate-ui` 是面向 [Pi](https://docs.pi.dev/latest/extensions) 的编辑式排版（Editorial Typography）展示层扩展。它不修改宿主的模型调度、工具执行、按键系统或会话持久化，而是从信息架构、视觉层级、色彩校准与状态栏密度控制出发，重塑 Pi 在全屏（fullscreen）与常规滚动（regular）模式下的阅读秩序与交互效率。

---

## 设计原则

### 1. 三级注意力层级（Attention Hierarchy）

终端里信息过载的根因是「所有状态争夺同一种亮度与版式空间」。`pi-slate-ui` 严格划分三级层级：

- **Tier 1 · 首要内容（Foreground）**
  - 用户输入与命令：全屏采用统一 2 列对齐的左置强调条 `  ▎ ` 与微弱 `userMessageBg` 背景带（右侧仅在首行放置轻量时间戳，不添加上下空行带宽），长提示超过 3 行自动折叠并支持点击或 `←`/`→` 展开；常规模式保持加粗提示符与完整滚动历史。
  - 模型正文与代码：完整保留终端自然留白（2 列统一左衬距），使用独立 `mdHeading`、`mdCode`、`mdLink` 与语义列表符号 `•`，移除多余装饰脚注。
  - 运行态与报错工具：运行中工具使用强调色 `▸` 脉冲与浅面板背景；失败工具以加粗 `┃` 轨与 `error` 语义色 `✗` 默认保持展开，错误退出状态直接可读。
- **Tier 2 · 结构与导航（Structural & Interactive）**
  - **开边细线编辑器（`SlateEditor`）**：采用上下双水平细线（`  ───...`）构建轻盈边界，取消封闭盒框，降低视觉束缚感；聚焦行使用 `❯`（Shell `!` / `!!` 模式切换为 `▎` 与底部 `shell` 标签），失焦空状态显示 `Ask anything…`；思考进行中在上细线右侧嵌入 `Thinking… Xs`，其余活跃阶段（单工具 `Reading` / `Editing` / `Running shell` 等或并行 `Running N tools`）以轻量旋转指示与耗时内联呈现，窄窗口自动退回纯细线；`/`、`/skill`、`@file` 补全菜单以 `▸ ` 标示选中项并附带对齐描述列与滚动指示条。
  - **编辑式欢迎页（`SessionHeader`）**：全屏首次启动展示居中 `▎ Pi` 版本头、当前工作区/Git 状态、分割线、`▸ ` 交互操作列表（Resume session / Select model / Changelog / Quit）及发行说明或快捷键提示；常规输入任意首字符即瞬时退场，退场后不再占据任何顶部高度。
  - **轻量 Sticky Prompt**：当长回复滚出视口时，顶部固定显示所属用户提示（超过 2 行时配合居中 `▲` 收起/跳转指示），点击即可回溯起点；无常驻顶部状态栏。
  - **思考块（Thinking）**：流式输出时在 `│` 细轨内实时预览最新 3 行（前附 `…`），结束后自动折叠为单行 `◇ Thought · X.Xs`，可通过 `Ctrl+E`、点击或 `←`/`→`（空输入选中时）独立展开完整 Markdown。
- **Tier 3 · 外围辅助（Chrome）**
  - 已完成工具调用自动折叠为单行安静摘要（`  │ ✓ Read path`、`  │ ✓ Edit file +N -M`、`  │ ✓ Code Mode · summary · N calls`），次要详情通过 `Ctrl+O` 或点击渐进披露（Progressive Disclosure）。
  - 全部辅助符号（如 `◇`、`✓`、`│`、`·`）与分割线刻意压缩对比度，避免抢占代码与回答的视线焦点。

---

## `agy` 风格底部状态栏（Adaptive Statusline）

为消除无谓的顶部常驻 chrome 并最大化垂直阅读空间，`pi-slate-ui` 将全部会话遥测与上下文快捷键整合至编辑器下方的自适应两行状态栏（无 topbar）：

- **第一行（Telemetry）**：纯 Unicode 字符与双栏分割线（` │ `），左对齐呈现会话核心坐标，右对齐在有空间时呈现扩展状态或启动版本号：
  - `目录路径 │ Git 分支 +新增 −删除 │ 模型 · Provider (思考等级) │ 上下文仪表盘 (pct% ▓▓░░░░ used/win)`
- **确定性缩退顺序（Deterministic Shrink）**：当终端变窄时，按信息保留价值由低到高依次降级或折叠：`dir`（全路径 → 目录名 → 隐藏） → `git`（分支+净增删 → `分支*` → 隐藏） → `ctx`（完整 `pct% ▓▓▓▓▓▓ used/win` → 紧凑 `pct% ▓▓▓` → 最小 `pct%`） → `model`（完整含 provider 与思考级别 → 仅模型名）。
- **上下文色温告警**：上下文用量 `< 75%` 保持静默 `muted`；`75%–89%` 切换 `warning`；`≥ 90%` 切换 `error`。
- **第二行（Contextual Hints）**：根据当前状态动态显示精简按键提示（以 ` · ` 分隔）：
  - 运行中：`Esc cancel · Ctrl+O tools · Ctrl+T think`
  - 有草稿：`Enter send · Shift+Enter newline · Ctrl+O tools · Ctrl+T think`
  - 空闲：`Ctrl+O tools · Ctrl+T think · /skills skills · /ui-theme theme · /hotkeys keys`
- **高度响应式**：当终端高度 `< 18` 行时自动折叠第二行提示，将固定底部预算压缩至最少行。

---

## OKLCH 色彩体系与原生背景继承

### 原生画布继承（Native Canvas Inheritance）

`pi-slate-ui` **默认继承用户终端模拟器的原生背景与透明度**，不再通过私密 ANSI 序列劫持或全屏铺底色块覆盖桌面背景；仅用户消息窄带、选中高亮与运行态/展开态工具输出面板使用克制的半透明感层次色，与任意终端配色自然融合。

### 双主题对比度与色觉工程（`slate-dark` / `slate-light`）

`themes/slate-dark.json` 与 `themes/slate-light.json` 在 OKLCH 感知均匀色彩空间中独立校准（浅色主题并非深色数值的简单反转）：

1. **APCA 感知对比度分级**：
   - 正文与标题（Tier 1 `text` / `userMessageText` / `mdHeading`）：`Lc ≥ 75`
   - 次级元信息与路径（Tier 2 `muted` / `toolTitle`）：`Lc ∈ [49, 72]`
   - 折叠/静默辅助内容（Tier 3 `dim`）：`Lc ∈ [30, 51]`
   - 结构分割线与边框（Chrome `borderMuted`）：`Lc < 31`，保证分隔清晰但不喧宾夺主
2. **256 色终端安全回退**：真彩 token 在 256 色映射下仍严格保持 `text > muted > dim` 的单调亮度序。
3. **色觉障碍（CVD）可区分度**：Diff 增删色（`toolDiffAdded` / `toolDiffRemoved`）以及运行/警告/报错语义色在红绿色盲（Deuteranopia / Protanopia）模拟矩阵下仍具备明确色距分离（`Δ >= 100`）。

---

## 统一布局网格与扩展边界

- **2 列左轨系统**：全屏正文、用户 `▎ ` 提示、思考 `│` 预览、工具 `│`/`┃` 轨以及第三方扩展记录（`PluginOutput` / `alignNotice` / `alignPluginRecord`）统一收敛到一致的水平基线，避免多层嵌套产生视觉锯齿。
- **第三方工具与历史会话**：所有工具经过 `resolveToolRenderer` 封装统一标题与状态轨，同时透传插件原生交互组件（鼠标点击/焦点/键盘输入）；断开原插件恢复旧会话时，仍可展示保存的原始参数与文本结果，没有耗时字段的旧思考记录也能正常折叠与展开。
- **渲染缓存与零拷贝流式架构**：全部截取、换行、对齐均通过 `@earendil-works/pi-tui` 的终端显示列宽（display width）完成；窄窗流式工具输出采用零中间拼接的环形下标缓存、预拆分头尾切片与宽符号快速路径（避免大字符串父缓冲滞留老年代），Codemode 采用对象身份与块级增量缓存，Thinking 动画与布局缓存解耦重绘，`formatStatuslineTelemetry` 采用 `O(1)` 预测量整数算术缩退。

---

## 验证体系

- `npm run check`：TypeScript 类型检查。
- `npm test`：组件状态、布局对齐、编辑器、思考、工具与别名行为单元测试。
- `npm run test:design`：静态 OKLCH / APCA / 256-color / 色觉障碍不变式检查 + 真实 Pi 1.8.0 PTY 下断点缩放（`120×40`、`80×40`、`60×24`、`38×24`、`38×14`）、原生背景继承、Chrome 行数预算（≤ 5 行）、深浅切换、错误 `┃` 轨自动验证。
- `npm run test:pty`：完整 `tmux` + 离线 fixture provider 端到端交互套件，覆盖欢迎页、键盘重映射、Slash/Skill 补全与内联着色、思考流与历史恢复、Git 净增删与离屏节流、插件工具交互及常规滚动模式。
- `npm run bench`：分别统计同宽缓存重绘、窄窗流式更新与展开 Codemode 渲染耗时，防性能回退。
