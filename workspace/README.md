# Workspace · 跨平台桌面客户端

在一个窗口里打开本地终端、SSH、远程 Codex 和直连聊天，最多可分成四个窗格。Workspace 使用 Tauri 2 和 Rust，默认用 xterm.js 6 显示终端。Linux 还可以在窗格里运行本机 Kitty。macOS 使用 WKWebView，Windows 使用 WebView2，Linux 使用 WebKitGTK。直连聊天由同包的 Go 客户端处理。Windows 上还可以连接 [BBDK 语音服务](../README.md)。

## 安装与首次启动

| 平台 | 安装与运行 |
| --- | --- |
| macOS 12 及以上 · Apple Silicon | 解压 `Workspace-Mac-arm64.zip`，将 `Workspace.app` 放入 `~/Applications/` 后打开。自行构建的应用使用本机临时签名，未经 Apple 公证。 |
| Windows 10/11 x64 | 需要 ConPTY 和 WebView2 Runtime。退出旧版后运行 `Workspace-Setup-x64.exe`，打开桌面的「Workspace (Tauri)」。安装到 `%LOCALAPPDATA%\Programs\Workspace-Tauri`。免安装版请完整解压 `Workspace-win-x64.zip`，运行 `Workspace.exe`。 |
| Linux x86-64 | 需要 GTK 3、WebKitGTK 4.1 和图形会话。解压 `Workspace-linux-amd64.tar.gz`，执行 `./Workspace/Workspace`。 |

首次打开会启动本地登录 Shell，Windows 上启动 PowerShell。再次打开会恢复布局，点击面板上的 ↻ 重连。新应用使用独立的界面存储，不会自动导入旧 Windows 客户端或 Mac Preview 的窗口布局。Windows 版复用本机已配对的设备文件，不能与旧版同时运行。其他设备需分别配对。

## 配对工作站

1. 点击左侧「直连聊天」，也可以在「连接设置」里选择「配对与直连聊天」。
2. 点击「复制公钥」。通过可信渠道把完整的本机公钥交给工作站管理员，按[登记桌面设备](#登记桌面设备)获取配对码。
3. 核实配对码来自自己的工作站，粘贴到「工作站配对码」并点击「配对」。当 Workspace 收到已认证的工作站响应后，界面会显示工作站名和可用会话。
4. 选择「新建 Codex 会话」或列表中的现有会话。按 Enter 发送，Shift + Enter 换行。配对成功后，「新建会话」默认打开直连聊天。

每个系统用户有独立的设备密钥。Windows 用 DPAPI 保护私钥和中转凭据，保存在 `%LOCALAPPDATA%\Workspace\remote.dat`。macOS 使用 `~/Library/Application Support/Workspace/remote.json`，Linux 使用 `$XDG_CONFIG_HOME/Workspace/remote.json`，默认位于 `~/.config/Workspace/remote.json`。这两个系统以明文保存设备文件，仅限当前用户访问，目录权限为 `0700`，文件权限为 `0600`。请勿共享、同步或传送设备文件。

界面只保存布局、面板名称、会话标识和工作站标识等信息。聊天正文、输入草稿和配对码不会写入界面的本地存储。配对码包含工作站的公钥，首次信任依赖双方核对和可信渠道。

如需更换工作站或凭据，在「直连聊天」中点「查看公钥与重新配对」。验证新配对成功后才会替换旧配置。卸载程序会保留个人布局和设备信息。撤销授权时，从工作站的 `peers` 和 `control_peers` 移除设备，并从中转删除设备及对应路由，再分别重载。

## 登记桌面设备

以下步骤供管理已运行的 [agent-done 工作站和中转](https://github.com/OmniBBFB/agent-done/blob/main/docs/remote-relay.md)的用户操作。为新设备选择未被占用的设备 ID。请保留手机的凭据和授权。

在 Linux 工作站的 `workspace/` 下运行以下命令，需要 Python 3 和 Go 1.25 或更高版本。

```sh
python3 pair.py --device-id windows-1 --public-key '替换为刚才复制的完整公钥'
```

[pair.py](pair.py) 读取工作站的 `~/.config/agent-done/remote.json`，支持 `XDG_CONFIG_HOME` 和 `--config`。它只打印登记材料，不会写入配置或重启服务。每次运行生成独立凭据，以下各步骤须使用同一次输出。

1. 在中转的 `relay.json` 中，把输出的 `relay_device` 对象追加到 `devices`。在工作站条目的 `allow` 中追加新设备 ID。当前协议将控制端角色命名为 `phone`。原子替换配置后向中转进程发送 SIGHUP，确认重载成功。
2. 把输出的 `peer` 键值合并到工作站配置的 `peers`。只读设备可以查看会话和历史。需要新建和发送时，把新设备 ID 也加入 `control_peers`。这会授予 agent-done 的控制端权限，包括协议支持的交互操作。保持文件权限为 `0600`。
3. 重启工作站服务会结束由它托管的现有 Codex 连接。待这些任务结束后，用 `systemctl --user restart agent-done.service` 加载配置。
4. 通过可信渠道把 `code` 的值交给对应用户。此配对码只能由生成该公钥的设备解开。不要分享工作站配置文件。

## 构建与启动

从仓库根目录进入 `workspace/`，准备稳定版 Rust、Go 1.25+ 和 Python 3.10+。macOS 需要 Xcode 命令行工具，Linux 需要 GTK 3、WebKitGTK 4.1 等 Tauri 开发依赖，Windows 需要 MSVC 构建工具和 WebView2。生成 Windows 安装程序还需将 NSIS 3 的 `makensis` 加入 PATH。

```sh
cd workspace
python3 package.py
```

Windows 可用 `build.cmd`，仅生成免安装 ZIP 用 `build.cmd --portable-only`。在 `dist/` 下找到对应平台的包，按上方步骤启动。请保留同包中的 `Workspace.Remote`、许可文件及各平台附带的其他文件。不要单独移动主程序。

[package.py](package.py) 调用 [restore.py](restore.py) 恢复固定版本的 xterm.js 6.0.0、Fit 0.11.0 和 Unicode11 0.9.0，并检验 SHA-256。用 `--cache 路径` 指定 npm 归档缓存。Rust 依赖由 `Cargo.lock` 固定。Tauri 只内嵌 [清单](tauri.conf.json) 选定的前端文件。开发时执行 `python3 restore.py`、`cargo run --locked` 即可测试终端。直连和 Windows 语音请使用完整包验证。

## 打开会话

### 在分屏里使用 Kitty

1. 在 Linux 安装支持 `--start-as=hidden` 的 Kitty（已验证 0.50.0），把 `kitty` 放在桌面会话的 `PATH` 或 `~/.local/bin/` 中。Workspace 和 Kitty 需要连接到同一台 X11 服务器。使用 Wayland 桌面时需要 XWayland。
2. 点「新建会话」，选择本地终端、SSH 远程 Shell 或 SSH 远程 Codex，在「窗格终端」里选择「Kitty · 使用本机配置」。新建终端默认使用 xterm.js。已有面板重连时保留各自的选择。
3. 点右上角的「左右分屏」。两个窗格可以分别使用 xterm.js 和 Kitty。Kitty 读取本机配置，字体、颜色、复制粘贴等快捷键由 Kitty 提供。Alt + H/J/K/L 和 Alt + N 用于 Workspace 的窗格和待处理任务导航。

内嵌时由 Workspace 控制窗口大小、启动会话和位置，忽略 Kitty 的启动会话文件和上次窗口大小。每个 Kitty 窗格有独立进程。隐藏窗格会保留进程，移除面板或退出 Workspace 会关闭对应终端。请先保存工作。切换终端类型需要新建会话。直连聊天、Screen 和 Windows 的 WSL 入口沿用原来的处理方式。

Linux 有可执行的 Kitty 和 `DISPLAY` 时，Workspace 默认优先使用 X11。显式指定的 `GDK_BACKEND` 仍然生效。在纯 Wayland、强制 `GDK_BACKEND=wayland`、缺少 Kitty、macOS 或 Windows 环境下，新建终端使用 xterm.js。已保存的 Kitty 窗格若无法使用内嵌功能，点击重连时可以选择改用 xterm.js。

### 会话类型

直连聊天和终端可以并排。选择「SSH 连接」，填写本机 OpenSSH 能访问的别名或 `user@host` 及工作目录。远程 Shell 需要远端提供兼容 POSIX 的 Shell。Codex 还需远端登录环境能找到 `codex`。Windows 的普通 SSH 使用 Windows OpenSSH，WSL 和兼容会话使用默认 WSL 发行版中的配置。

| 会话类型 | 退出与恢复 |
| --- | --- |
| 直连聊天 | 通过 agent-done 新建或打开工作站跟踪的会话，无需 SSH 或 WSL。移除面板后工作站保留会话。 |
| 本地终端、SSH 远程 Shell、SSH 远程 Codex | 关闭会断开终端，正在运行的命令可能中止。重新连接会启动新的进程。 |
| Screen 远程 Shell、Screen 远程 Codex | 远端需有 GNU Screen。保留面板后可重连对应的远端会话。Windows 上还需 WSL。 |
| 本地 WSL、WSL 托管 Codex | 仅 Windows 提供。托管模式在远端运行 `agent-done codex`，可查询待处理状态及使用已绑定的语音会话。 |

右上角可切换一至四窗。拖动分隔线调宽，双击均分。Alt + H/J/K/L 分别聚焦左、下、上、右侧窗格，Alt + N 跳到下一条待处理会话。Mac 上用 Option 代替 Alt。用 ⌘T 新建本地终端、⌘D 左右分屏，Windows 和 Linux 上对应 Ctrl + Shift + T/D。

直连聊天仅在会话空闲且允许发送时接受新消息。发送或新建结果不确定时，点击「查询结果」或「查询新建结果」核实。退出程序会清除草稿和待查的操作标识，请先检查会话列表及历史，再决定是否重新提交。审批与提问请在工作站或手机处理。

## 可选的语音绑定（Windows）

WSL 兼容会话和语音需要默认发行版安装 Python 3、OpenSSH，并能通过 `/mnt/<盘符>` 访问安装目录。需要固定语音面板时，在默认 WSL 用户的 `~/.config/workspace/voice.json` 填写自己的配置。下例中的 `id` 是面板的 12 位小写十六进制标识，需保持稳定且与已有面板不同。`thread` 要替换为实际的 Codex 会话 UUID。

```json
{
  "id": "0123456789ab",
  "name": "语音会话",
  "host": "work",
  "cwd": "~/app/BBDK",
  "thread": "<填写完整的 Codex 会话 UUID>",
  "autoOpen": true,
  "startCapture": false
}
```

1. 确保 WSL 的 SSH 能连接 `host` 指定的工作机。Workspace 会为该主机请求反向转发，将工作机的 `127.0.0.1:2223` 转到 WSL 的 SSH 端口 22。请在工作机的收发服务里使用对应的端口和控制套接字。
2. 按 [BBDK 启动说明](../README.md#启动工作机服务) 配置输入、播报服务和 Windows 聊天入口，三者使用同一个 `thread`。启动聊天前设 `$env:BBDK_CHAT_PREVIEW = "1"`。本机已有 `%LOCALAPPDATA%\bbdk\bbdk.cmd` 时，可设 `startCapture` 为 `true`，让客户端在没有其他听写进程时尝试启动聊天。
3. 打开 Workspace 并点击底栏「连接 BBDK（WSL）」。启用 `autoOpen` 后，固定面板会通过 `agent-done codex resume` 接回原会话。点击底栏 BBDK 也能返回该面板。「输入已连接」表示 WSL 接收套接字正在监听。

**Alt + X 始终发往绑定会话。** 按住说话时可以展开左下角的实时草稿，向上回看后点「回到最新」。保持 Alt + X 按住并按 C 取消本段。直接松键只发送整段定稿。切换窗格不会改绑。

## 回归测试

在 `workspace/` 下完成依赖恢复后，可在 Linux 或 WSL 运行以下检查。桥接测试只检查命令和路由。界面测试使用模拟宿主，需要 Node.js 18 及以上和 Chromium。已有浏览器时可设置 `CHROME` 指向可执行文件，跳过安装 Chromium 的步骤。

```sh
python3 restore.py
cargo test --locked
python3 -m unittest discover -s tests -v
npm ci --prefix tests
node tests/node_modules/playwright-core/cli.js install chromium
npm test --prefix tests
```

在 Linux 上可用装有 `codex`、OpenSSL 和 agent-done 二进制的环境验证完整链路。把参数换成含 `agent-done` 和 `agent-done-relay` 的目录。测试会创建临时工作站和本地 TLS 中转，运行独立 Codex app-server，用固定的本地模型回复验证历史。浏览器模式用 Chromium 模拟桌面 WebView，直接接入同一套 Go 客户端。

```sh
go -C remote test -race ./...
python3 tests/verify-remote.py /path/to/agent-done/dist
python3 tests/verify-remote.py /path/to/agent-done/dist --browser
```

验证桌面包时，首次打开本地终端并运行 `stty size`（PowerShell 用 `$Host.UI.RawUI.WindowSize`）。分屏、拖动分隔线，再运行一次确认列数跟随窗格变化。关闭程序重开，确认布局保留且终端等候重连。Windows 上再单独检查 WSL、语音绑定和预览。

相关实现见 [桌面宿主](src/main.rs)、[终端命令](src/target.rs)、[子进程通信](src/helpers.rs)、[Windows 语音预览](src/win.rs)、[直连客户端](remote/)、[聊天面板](app/chat.js)、[终端界面](app/ui.js) 和 [WSL 桥接](app/bridge.py)。功能变更见 [更新日志](../CHANGELOG.md)。
