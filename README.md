# pi-grok-ui

将 Grok Build 的交互终端样式用于 Pi。启动卡片、圆角输入框、上方命令补全、模型状态、终端配色和工具记录采用同一套视觉样式。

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
- `--tui-mode regular` 使用终端自己的滚动历史。全屏模式支持 Pi 的鼠标事件和会话内滚动。

## 工具记录

文件读取默认显示文件名和请求的范围，展开后查看内容。编辑标出新增和删除行，Shell 显示命令、输出、失败状态和截断提示。Codemode 单独展示脚本、嵌套调用、状态、耗时和输出。普通扩展工具及 MCP 工具使用同一套布局，带专用交互渲染器的第三方工具继续使用自己的组件。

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
