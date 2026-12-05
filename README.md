# pi-grok-ui

将 Grok Build 的终端交互用于 Pi。全屏欢迎页支持方向键和鼠标；开始输入后，画面切换到会话，命令补全显示在输入框上方，模型与提供商显示在下边框。

## 使用

需要 Pi 1.8.0 或同一主版本的更新版本，以及 Node.js 22.19 或更高版本。先从仓库目录试用。

```sh
pi -e ./src/index.ts --tui-mode fullscreen --tools +codemode
```

在本机安装整个包，Pi 会自动加载扩展和两套主题。

```sh
pi install "$PWD"
pi --tools +codemode
```

- `/grok-theme day` 或 `/grok-theme night` 切换主题。安装整个包后，两套主题也可在 `/settings` 中选择。已配置的 Pi 主题优先。
- `Ctrl+O`（默认）展开或收起工具输出。全屏模式也可点击工具行。状态栏显示 Pi 当前配置的展开键。
- `/model`、`/settings`、`/hotkeys`、`/new`、`/resume` 和 `/tree` 使用 Pi 原生界面和操作方式。
- 全屏欢迎页可用 ↑、↓ 选择恢复会话、模型、更新日志或退出，按 Enter 执行。输入第一个字符即进入会话，`/new` 重新显示欢迎页。宽屏并排显示标志、Pi 更新摘要和菜单，小窗口把空间优先留给输入。Pi 的 `quietStartup` 设置控制欢迎页下方的扩展加载清单。
- 输入 `/` 展开命令列表。横线右端显示候选总数，↑、↓ 切换选项，Tab 补全，Enter 确认，Esc 收起。页脚按窗口宽度显示当前绑定的发送、换行、工具展开等快捷键。
- `--tui-mode regular` 参考 Grok 的 `--minimal`。启动卡片进入终端滚动历史，草稿使用无边框提示符，页脚显示模型和上下文用量。

## 工具记录

每个执行步骤的标题概括动作和对象，例如 `Read src/index.ts · lines 1–40`。Shell 和 Codemode 支持用当前对话的语言说明本步目的：命令开头的 `# Summary: 检查工作区状态`、脚本开头的 `// Summary: 核对依赖版本` 都会成为标题。Codemode 使用 `// @options:` 时，把摘要放在下一行。展开步骤可以核对原始命令、脚本和已记录的子调用参数。旧会话也会按保存的参数生成子步骤摘要。

文件读取默认显示文件名和请求的范围，展开后按实际偏移显示行号。搜索显示查询和范围，编辑用带符号的差异行显示增删。Shell 显示命令、输出、失败状态和截断提示。Codemode 单独展示脚本、嵌套调用、状态、耗时和输出。普通扩展工具及 MCP 工具使用同一套布局，带专用交互渲染器的第三方工具继续使用自己的组件。

插件通过 Pi 的公开扩展接口呈现 UI。Grok Build 的工作区 Dashboard、账户、权限模式和语音属于 Grok 自身的功能。参考画面采自本机 Grok Build 1.0.104。 [Grok Build](https://github.com/xai-org/grok-build)

## 开发与验证

```sh
npm ci
npm run check
npm test
npm run test:pty
npm run bench
```

PTY 测试需要 Python 3、tmux 和 Pi 1.8.0。可通过 `PI_BIN` 指定 Pi 可执行文件。测试使用隔离目录和本地模拟模型，执行真实的 Pi 工具调用。基准单独测量同宽缓存命中，以及 38 列窗口下的大输出流式更新。 [设计术语和验收范围](./DESIGN.md)
