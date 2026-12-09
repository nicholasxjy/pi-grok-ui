# Grok Build 风格的 Pi 界面

需求中「Pi 中有的功能如 codemode」指向 **展示层扩展**。用户仍在 Pi 里输入提示词、运行工具和恢复历史，区别体现在终端呈现。单做 **主题** 也能解决颜色问题，验证信号是更换 JSON 即可，但它无法挪动输入框内的模型标签或折叠 Codemode 的子调用。若在 Grok 自己的 Dashboard 里调度 Pi，问题会变成 **客户端适配**，信号是操作者始终留在 Grok 进程里。这里采用展示层扩展，并以真实 Grok Build 1.0.106 的欢迎页、`/` 与 `@` 补全面板、`!` Shell 模式、Markdown（含首行时间戳与 `◇ lang` 代码块）、读文件、Edit 差异轨、Bash 报错面板、Thinking 与底部动态快捷键为参考。 [Pi 扩展](https://docs.pi.dev/latest/extensions) · [Grok Build](https://github.com/xai-org/grok-build)

## 按实现影响排序的术语

| 顺位 | 术语 | 含义及它命名的需求 | 可以直接交给 agent 的任务 | 采用这个术语的系统 |
| --- | --- | --- | --- | --- |
| 1 | 展示层扩展 | 通过宿主的公开接口替换交互组件与输出呈现。它命名了「给 Pi 做一套 Grok 界面」。 | 用 Pi 扩展接口改造编辑器、页首、页脚和工具记录，并沿用宿主操作。 | [Pi Extensions](https://docs.pi.dev/latest/extensions) |
| 2 | 工具渲染器解析器（tool renderer resolver） | 它根据工具名决定谁渲染调用和结果。它命名了内置工具、历史 MCP 工具和第三方工具如何共用布局。 | 通过 `registerToolRenderer` 统一工具记录的标题、状态和输出布局，在公共布局内组合插件组件，并为无渲染器的历史调用呈现保存的参数和结果。 | [Pi `registerToolRenderer`](https://docs.pi.dev/latest/extensions#piregistertoolrendererresolver) |
| 3 | 逐步披露（progressive disclosure） | 默认给最重要的信息，用户主动展开时提供细节。它命名了「像 Grok 那样显示工具输出」。 | 默认压缩读取和长结果，保留展开键、错误与截断提示。 | [Nielsen Norman Group](https://www.nngroup.com/articles/progressive-disclosure/) |
| 4 | 父子 Span | 每个 Span 是一次带时间和状态的操作，子 Span 让读者看出它归属于哪个操作。它命名了 Codemode 脚本与嵌套调用的关系。 | 在脚本下呈现子调用、状态、耗时、错误和输出，并在恢复会话时重建。 | [OpenTelemetry Traces](https://opentelemetry.io/docs/concepts/signals/traces/) |
| 5 | 状态栏（status line） | 在固定位置显示当前会话信息。它命名了路径、分支、上下文使用和模型标签。 | 输入框下边框显示模型、provider 与思考级别，全屏顶部在空一行的边距下固定显示目录、分支、净增删行数与统一主色上下文用量，下方再留一行呼吸空行；顶部消息固定时居中显示 `▲` 收起提示。 | [Grok Build Status Line](https://raw.githubusercontent.com/xai-org/grok-build/main/crates/codegen/xai-grok-pager/docs/user-guide/25-status-line.md) |
| 6 | 主题令牌（theme tokens） | 按语义角色分配颜色，让同一种状态在不同组件中用同一颜色。它命名了「沿用 Grok 的设计规范」中的配色规则。 | 用 `toolDiffAdded` 等 Pi 令牌定义深浅两套主题，并一起验证菜单、Markdown、差异和提示。 | [Pi Themes](https://docs.pi.dev/latest/themes) |
| 7 | 局部结果（partial results） | 工具结束前提供仍会更新的结果。它命名了运行中的 Shell 输出和 Codemode 状态。 | 用同一个结果组件处理连续更新，再替换成最终结果，并对流式预览设上限。 | [Pi Terminal UI](https://docs.pi.dev/latest/tui) |
| 8 | 差分渲染（differential rendering） | 比较前后画面，只把改变的终端单元写回屏幕。它命名了「性能极致」里避免无效重绘的部分。 | 复用 Pi 的渲染器，对插件的行布局按内容和宽度缓存，分开测缓存命中和真实更新。 | [Ratatui Buffer](https://docs.rs/ratatui/latest/ratatui/buffer/struct.Buffer.html#method.diff) |
| 9 | 显示列宽（display width） | 用终端占用的列数计算中日韩字符、组合字符和 emoji 的宽度。它命名了窄窗下的边框、对齐、换行和光标。 | 用终端列宽工具换行和截断，并用中文、emoji 和调整窗口宽度测试。 | [wcwidth](https://wcwidth.readthedocs.io/en/stable/intro.html) |
| 10 | 伪终端端到端测试（PTY end-to-end testing） | 通过真实伪终端启动应用并对解析后的终端画面断言。它命名了「自己测试，再逐个对齐」的可复验做法。 | 用隔离的 Pi 会话和可重复的模型回复驱动按键、工具和窗口缩放，并断言画面。 | [tuiwright](https://pandelisz.github.io/tuiwright/) |

## 相邻领域

- **网页无障碍**采用 Disclosure 模式，明确折叠与展开状态，并提供键盘操作。它的键盘可达性适用于 Pi 工具行。网页可通过 `aria-expanded` 传达状态，终端输出没有对应的 DOM，状态需要通过文字、符号和宿主快捷键传达。带回 **逐步披露** 和 **键盘可达性**。 [W3C Disclosure Pattern](https://www.w3.org/WAI/ARIA/apg/patterns/disclosure/)
- **分布式可观测性**使用父子 Span 串起跨服务的操作。Codemode 同样需要从脚本钻取子调用的状态、时长和错误。Pi 已提供本地调用数据，展示层可以直接使用它，分布式跟踪的跨服务传播和采样没有对应要求。带回 **父子 Span** 和 **按调用钻取**。 [OpenTelemetry Traces](https://opentelemetry.io/docs/concepts/signals/traces/)

## 原描述里缺少的验收条件

- **交互边界**。验证原生模型选择、输入法光标、编辑历史、斜杠补全、会话恢复和快捷键重映射。全屏与普通模式由 Pi 和终端分别处理滚动。
- **工具异常和旧会话**。覆盖工具出错、取消、结果截断、没有耗时的新旧记录、图像回退和 MCP 服务暂未连接。
- **性能口径**。分别测量同宽缓存命中和长输出流式更新。真实终端交互另做 PTY 测试，端到端响应时间还包含 Pi、模型、工具和终端耗时。

## 改写后的需求

实现并打包一个 Pi 交互终端的展示层扩展，以实测 Grok Build 1.0.106 的全屏与常规模式交互为逐格（cell-by-cell）视觉参照。使用 Pi 的主题令牌、编辑器、顶部固定栏、Sticky Prompt（含 `▲` 指示）和状态栏接口对齐欢迎区（含 Changelog 与窄高叠放布局）、圆角输入框、`/` 与 `@` 补全面板、`!` Shell 模式、模型状态、Markdown（含非粗体首行时间戳、段落链接配色、均匀 `dim` 的 `◇ lang` / `◇ quote` / `◇ table` 落款与表格边框着墨）以及工具记录（无左轨 `Edit` 差异、统一 `width - 4` 输出面板、`! (user)` 直接执行、`Write` 行数增量、`Search` 高亮、Shell 重定向着色与 `bash` 主色输出）。通过工具渲染器解析器，把文件、搜索、差异和 Shell 结果做成可展开的记录，并用同一套逐步披露规则呈现 Codemode 的脚本、父子调用、运行状态、耗时和输出。沿用 Pi 的快捷键、会话恢复、模型选择和第三方交互组件，并保持非 Grok 主题完整回退到宿主令牌。用显示列宽处理窄窗和中文，复用宿主的差分渲染，为同宽重绘和流式预览设置可测的工作范围。用真实伪终端与双终端逐格比对验证全屏、常规模式、主题切换、工具完成及会话恢复。
