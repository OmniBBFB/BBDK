# Workspace · 跨平台桌面客户端

在一个窗口里打开本地终端、SSH、远程 Codex 和直连聊天，最多可分成四个窗格。Workspace 使用 Tauri 2 和 Rust，默认用 xterm.js 6 显示终端。Windows 可在窗格里运行本机 WezTerm，Linux 可选 Kitty。macOS 使用 WKWebView，Windows 使用 WebView2，Linux 使用 WebKitGTK。直连聊天由同包的 Go 客户端处理。Windows 上还可以连接 [BBDK 语音服务](../README.md)。

## 安装与首次启动

| 平台 | 安装与运行 |
| --- | --- |
| macOS 12 及以上 · Apple Silicon | 解压 `Workspace-Mac-arm64.zip`，将 `Workspace.app` 放入 `~/Applications/` 后打开。自行构建的应用使用本机临时签名，未经 Apple 公证。 |
| Windows 10/11 x64 | 需要 ConPTY 和 WebView2 Runtime。退出旧版后运行 `Workspace-Setup-x64.exe`，打开桌面的「Workspace (Tauri)」。安装到 `%LOCALAPPDATA%\Programs\Workspace-Tauri`。免安装版请完整解压 `Workspace-win-x64.zip`，运行 `Workspace.exe`。 |
| Linux x86-64 | 需要 GTK 3、WebKitGTK 4.1 和图形会话。解压 `Workspace-linux-amd64.tar.gz`，执行 `./Workspace/Workspace`。 |

首次打开会启动本地登录 Shell，Windows 上启动 PowerShell。再次打开会恢复布局，点击面板上的 ↻ 重连。新应用使用独立的界面存储，不会自动导入旧 Windows 客户端或 Mac Preview 的窗口布局。Windows 版复用本机已配对的设备文件，不能与旧版同时运行。其他设备需分别配对。

## 配对工作站

1. 点击「新建」，选「Codex 会话」和「GUI 聊天」。也可以在「连接设置」里选择「配对与直连聊天」。
2. 点击「复制公钥」。通过可信渠道把完整的本机公钥交给工作站管理员，按[登记桌面设备](#登记桌面设备)获取配对码。
3. 核实配对码来自自己的工作站，粘贴到「工作站配对码」并点击「配对」。当 Workspace 收到已认证的工作站响应后，界面会显示工作站名和可用会话。
4. 选择「新建 Codex 会话」或列表中的现有会话。按 Enter 发送，Shift + Enter 换行。配对成功后，点「Codex 会话」会默认选中「GUI 聊天」。

每个系统用户有独立的设备密钥。Windows 用 DPAPI 保护私钥和中转凭据，保存在 `%LOCALAPPDATA%\Workspace\remote.dat`。macOS 使用 `~/Library/Application Support/Workspace/remote.json`，Linux 使用 `$XDG_CONFIG_HOME/Workspace/remote.json`，默认位于 `~/.config/Workspace/remote.json`。这两个系统以明文保存设备文件，仅限当前用户访问，目录权限为 `0700`，文件权限为 `0600`。请勿共享、同步或传送设备文件。

界面只保存布局、面板名称、会话标识和工作站标识等信息。聊天正文、输入草稿和配对码不会写入界面的本地存储。配对码包含工作站的公钥，首次信任依赖双方核对和可信渠道。

如需更换工作站或凭据，在「GUI 聊天」中点「查看公钥与重新配对」。验证新配对成功后才会替换旧配置。卸载程序会保留个人布局和设备信息。撤销授权时，从工作站的 `peers` 和 `control_peers` 移除设备，并从中转删除设备及对应路由，再分别重载。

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

[package.py](package.py) 调用 [restore.py](restore.py) 恢复固定版本的 xterm.js 6.0.0、Fit 0.11.0、Unicode11 0.9.0 和 markdown-it 15.2.1，并检验 SHA-256。用 `--cache 路径` 指定 npm 归档缓存。Rust 依赖由 `Cargo.lock` 固定。Tauri 只内嵌 [清单](tauri.conf.json) 选定的前端文件。开发时执行 `python3 restore.py`、`cargo run --locked` 即可测试终端。直连和 Windows 语音请使用完整包验证。

## 打开会话

已配对时，点左栏的「工作站会话」可以继续最近的会话。「新建」中也可选「继续最近会话」「新建聊天」「用终端打开」或「普通终端」。继续会先让你核对目标，目标消失后需要重新选择。

首次使用，左侧点「新建」，选「Codex 会话」或「普通终端」。点左上角的返回箭头可以重新选择。

| 要做什么 | 从哪里打开 | 下一步 |
| --- | --- | --- |
| 在聊天框中使用 Codex | Codex 会话 → GUI 聊天 | 首次使用先[配对工作站](#配对工作站)。新建聊天或打开现有会话。 |
| 在终端中使用 Codex | Codex 会话 → TUI 终端 | 填入 SSH 目标和工作目录，点「打开 Codex」。 |
| 自己运行命令 | 普通终端 | 选择「本地终端」或「远程终端」，再点「打开终端」。Windows 还可选「本地 WSL」。 |

「终端」默认使用内置 xterm.js。检测到 Windows 的 WezTerm 或 Linux 的 Kitty 后，可以改用本机配置。打开后，Workspace 会记住你的选择。已有窗格重连时仍用各自的终端。

TUI 和远程终端默认通过本机 SSH 连接。Windows 上使用 TUI 时，可在「高级选项」选择「托管与语音输入（WSL）」。托管模式使用内置终端，下次普通连接仍沿用你的终端偏好。

托管模式通过 WSL 登录工作站并运行 `agent-done codex`。要在同一会话里用聊天框，保留托管终端，再点「新建」→「Codex 会话」→「GUI 聊天」。在「工作站会话」中选刚启动的会话，点「打开聊天」。工作站须已配对并允许本机发送消息，且该会话只有一个活跃的托管连接。空闲时可发送，执行中可用的操作见输入框下方。

列表中标为「只读」的会话只能在这里查看。要继续输入，请回到原窗口。新建聊天会开始另一条会话。

### 在电脑和手机上管理直连聊天

配对后，点左栏的**工作站会话**查看活动列表。手机新建的会话也在这里。选中一条会话后可以打开，也可以直接结束。

| 操作 | 影响范围 |
| --- | --- |
| 在直连窗格点 × **从本机移除** | 只移除这台电脑上的面板。先保存未发送的文字。之后可从**工作站会话**重新打开。 |
| 在直连窗格或工作站列表点**结束会话** | 确认后，工作站释放该连接。电脑和手机同步移除这条活动会话。Codex 保留已有历史。 |

运行中的任务需要确认**中断并结束**。如果期间已切换回合，刷新列表后重新确认。待审批、待回答、仅可查看或由终端持有的会话不能在这里结束。旧版工作站没有结束入口。

工作站离线时保留本机面板。另一台设备结束会话时，含未发草稿或排队消息的窗格会保留，方便复制内容。排队消息不会自动发送。

### 识别和重命名会话

把鼠标移到左侧任意会话，点击铅笔即可改名，也可使用窗格标题栏的铅笔。手动名称只在本机生效，重启后保留。清空名称并确认即可恢复自动命名。

- 直连聊天跟随配对工作站返回的标题。支持自动命名的 Agent Done 会先显示「新会话」和短编号，收到第一条消息后再生成标题。WSL 托管 Codex 在确认当前会话后同步标题。
- 仍能联系配对工作站时，已断开的自动命名面板可取回本设备创建的托管会话标题。工作站只返回已有标题，不会重新打开会话。旧版或未授权工作站会保留本机名称或短编号。
- SSH 远程 Codex 使用本次启动时设置的终端标题。在 xterm.js 中，Codex 发出新标题后左栏会同步更新。
- 没有可用标题时，面板显示类型及可用的目录名或会话短标识。普通 SSH 不使用 Shell 命令作为会话名。

自动获取的标题仅在当前窗口内使用。重启后直连聊天自动同步，终端需要手动重连。

### 显示工作机的 Codex 额度

此功能默认关闭。先确认桌面系统的 OpenSSH 能免密连接工作机，且已核对过主机密钥。Windows 使用系统 OpenSSH。工作机需要提供 `timeout`、`python3` 和已登录的 `codex`。

在 Windows 的 `%LOCALAPPDATA%\Workspace\quota.json`、macOS 的 `~/Library/Application Support/Workspace/quota.json` 或 Linux 的 `$XDG_CONFIG_HOME/Workspace/quota.json`（默认 `~/.config/Workspace/quota.json`）中写入以下内容，将 `work` 换成 SSH 别名或 `用户名@主机`。

```json
{"host":"work"}
```

重启 Workspace 后，左下角每五分钟更新一次指定主机的额度。切换会话不会切换账号。把鼠标移到额度上可查看来源和可用的重置时间。周额度、小时额度和额外点数按账号实际返回的项目显示。查询失败时显示「Codex 额度暂不可用」。移走配置文件即可关闭查询。

### 切换会话模型和思考强度

在 GUI 聊天输入框旁查看当前会话的模型和思考强度。选择模型后，强度列表会按工作站返回的可用选项更新。选好范围后点**应用**，无需发送消息。

- 空闲时修改的是会话默认设置。任务执行中选择**下轮起**，从下一轮开始使用新设置。
- **仅本轮**从当前任务下一次请求模型时生效。已经发出的请求不受影响。下一轮恢复会话默认设置。若确认前回合已结束，刷新后重新选择。

工作站和客户端都需要支持模型设置。只读设备可以查看设置。中途切换还需要当前会话支持 Codex 的 `step_model_switching`。新版本 Agent Done 会为新接入的会话请求开启此功能，不修改全局配置。旧会话可以等任务结束后再恢复。

### GUI 聊天与 Markdown

你的消息显示在右侧气泡里。Codex 的回复靠左，正文和输入框对齐。宽窗格默认居中显示。点击窗格标题栏的 **↔ 铺满窗格** 可以展开内容，再点一次即可恢复。Workspace 会记住每个聊天窗格的选择。窄分屏会自动收紧两侧留白。

Workspace 在会话界面中用 Markdown 排版 Codex 的回复。新回复和历史回复都能显示标题、列表、引用、代码和表格。宽表格和代码块可以单独横向滚动。点击代码块右上角的 **复制代码** 可以复制整段代码。点击网页链接或工作站绝对路径链接即可复制地址。客户端只显示图片说明，不加载外部图片。

接管、刷新和重连时，Workspace 会自动读完同一条消息，再一次性排版。跨页代码块和链接保持完整。「加载更早的消息」只用于之前的独立消息。断线时自动重试当前分段，仍未取齐可点「重试加载正文」。本窗口保留已校验的新版分段与未发草稿，不会重新发送指令。如果工作站只有旧版截断结果，请先升级工作站，再从原始历史读取。

排版只影响显示。消息传输和历史记录保留原文。你发送的内容、输入草稿和终端输出按原样显示。

### 在 Windows 分屏里使用 WezTerm

1. 安装 [WezTerm](https://wezterm.org/install/windows.html)，然后重新打开 Workspace。也可以把官方便携版解压到 `Workspace.exe` 同级的 `WezTerm` 文件夹，确保里面有 `wezterm-gui.exe`。
2. 点击「新建」。在「普通终端」中选本地或远程终端，或在「Codex 会话」中选「TUI 终端」。在「终端」里选择「WezTerm · 本机配置」。
3. 点击「左右分屏」，可以让 WezTerm 和 xterm.js 并排运行。点击窗格或左栏会话切换焦点。在 WezTerm 内输入时，快捷键由 WezTerm 处理。

本地终端使用 WezTerm 配置里的默认程序和域。SSH 使用 Windows OpenSSH。本地 WSL 和托管 Codex 使用内置终端。Workspace 控制窗格位置和大小，隐藏标题栏与单标签栏。内嵌 WezTerm 使用 WebGPU 绘制，避免在 Windows 子窗口内出现空白。独立启动 WezTerm 时仍使用原有设置。字体、配色、输入法和键位由 WezTerm 处理，Workspace 不改写你的 Lua 配置。

每个 WezTerm 窗格启动一个独立进程。隐藏窗格会保留进程。移除窗格或退出 Workspace 会结束该进程及其中的其他标签页，先保存工作。重新连接会启动新进程。若原生终端不可用，可以在重连时确认改用 xterm.js。

如果没有显示 WezTerm 选项，检查 `wezterm-gui.exe` 的位置。依次查找 `%ProgramFiles%\WezTerm`、`%LOCALAPPDATA%\Programs\WezTerm`、`%USERPROFILE%\scoop\apps\wezterm\current`、`PATH` 和随包的 `WezTerm` 文件夹。开发者可在 Windows 图形桌面运行 `cargo test --locked -- --ignored embed_real_wezterm`，验证真实 WezTerm 的启动、嵌入与关闭。

### 在分屏里使用 Kitty

1. 在 Linux 安装支持 `--start-as=hidden` 的 Kitty（已验证 0.50.0），把 `kitty` 放在桌面会话的 `PATH` 或 `~/.local/bin/` 中。Workspace 和 Kitty 需要连接到同一台 X11 服务器。使用 Wayland 桌面时需要 XWayland。
2. 点「新建」。在「普通终端」中选本地或远程终端，或在「Codex 会话」中选「TUI 终端」。在「终端」里选择「Kitty · 本机配置」。
3. 点右上角的「左右分屏」。两个窗格可以分别使用 xterm.js 和 Kitty。Kitty 读取本机配置，字体、颜色、复制粘贴等快捷键由 Kitty 提供。Alt + H/J/K/L 和 Alt + N 用于 Workspace 的窗格和待处理任务导航。

内嵌时由 Workspace 控制窗口大小、启动会话和位置，忽略 Kitty 的启动会话文件和上次窗口大小。每个 Kitty 窗格有独立进程。隐藏窗格会保留进程，移除面板或退出 Workspace 会关闭对应终端。请先保存工作。切换终端类型需要新建会话。

Linux 有可执行的 Kitty 和 `DISPLAY` 时，Workspace 默认优先使用 X11。显式指定的 `GDK_BACKEND` 仍然生效。在纯 Wayland、强制 `GDK_BACKEND=wayland`或缺少 Kitty 时，新建终端使用 xterm.js。已保存的 Kitty 窗格若无法使用内嵌功能，点击重连时可以选择改用 xterm.js。

### 查看会话状态

底栏列出当前 Workspace 中已连接的 Codex 会话数、运行中和已完成的会话数。隐藏的窗格也计入。同一条会话同时用直连聊天和托管终端打开时只算一次。普通 Shell 和断开的窗格不计入。鼠标停在统计上可查看口径。

- 左栏标出「运行中」、失败、等待授权和等待回答等状态。底栏的「已完成」只统计最近一轮确认完成的会话，下一轮开始时会移出完成数。将鼠标悬停在左栏会话上可查看完成状态。
- 绿点表示已连接。黄点是待处理提醒，可能来自工作站、终端响铃、断开或手动标记。按 Alt + N 跳到下一条待处理会话。清除提醒不会清除完成状态。
- 直连聊天同步工作站返回的运行状态和最近一轮结果，区分成功、失败和中断。没有明确结果时只显示就绪。无需配置额度 SSH。
- 远程 Codex 使用终端标题区分运行中与就绪，适用于内置终端和 Windows WezTerm。「就绪」只说明可以继续输入。终端不提供运行状态时显示「未知」。需要确认完成或失败时，可使用托管 Codex 或已升级工作站的直连聊天。

### 会话类型

直连聊天和终端可以并排。在「普通终端」中选择「远程终端」，填写本机 OpenSSH 能访问的别名或 `user@host` 及工作目录。远程 Shell 需要远端提供兼容 POSIX 的 Shell。Codex 还需远端登录环境能找到 `codex`。Windows 的普通 SSH 使用 Windows OpenSSH，托管 Codex 使用默认 WSL 发行版中的 SSH 配置。

| 会话类型 | 退出与恢复 |
| --- | --- |
| 直连聊天 | 通过 agent-done 新建或打开工作站跟踪的会话，无需 SSH 或 WSL。移除面板后工作站保留会话。 |
| 本地终端、SSH 远程 Shell、SSH 远程 Codex | 关闭会断开终端，正在运行的命令可能中止。重新连接会启动新的进程。 |
| 本地 WSL、WSL 托管 Codex | 仅 Windows 提供。托管模式在远端运行 `agent-done codex`，可查询待处理状态并接收语音输入。 |

升级时，旧版「断线后保持运行」窗格保留名称、主机和工作目录，显示为已断开。点击 ↻ 并确认后，通过本机 SSH 启动新的 Shell 或 Codex。Workspace 不会接管或终止原进程。Windows 上请先确认本机的 SSH 配置包含该主机。

右上角可切换一至四窗。拖动分隔线调宽，双击均分。Alt + H/J/K/L 分别聚焦左、下、上、右侧窗格，Alt + N 跳到下一条待处理会话。Mac 上用 Option 代替 Alt。用 ⌘T 新建本地终端、⌘D 左右分屏，Windows 和 Linux 上对应 Ctrl + Shift + T/D。

可写的直连聊天按 Shift + Enter 换行。按 Enter 的效果取决于会话状态。

- 空闲时按 Enter 开始新一轮。
- 执行中出现「追加」时，按 Enter 或点击「追加」即可补充当前指令。工作站和会话代理须支持追加。如果提交时轮次已经变化，草稿会保留，核对后再发。
- 执行中按 Tab 将文字排到下一轮。每次会话空闲时依次发送一条。可在输入框上方取消，切到别的窗格后仍按原会话投递。断线后队列暂停，连接恢复后点击「继续排队」。
- 待审批与提问时，请先在工作站或手机处理。

发送或新建结果不确定时，点击「查询结果」或「查询新建结果」核实。移除面板或退出会清除对应的草稿、排队消息和待查的操作标识。更换工作站也会清除原工作站的排队消息。请先检查会话列表及历史，再决定是否重新提交。

## 从工作机回连 WSL（Windows）

在「连接设置 → WSL 反向连接」点击「开启」。Workspace 启动独立的 WSL 进程，把工作机的 `127.0.0.1:2222` 转发到 WSL 的 `127.0.0.1:22`。关闭终端窗格和退出 Workspace 后仍会保持连接。点「停止」可关闭这条转发。语音使用的 2223 端口单独管理。

默认 WSL 发行版需要 Python 3、OpenSSH 客户端和正在监听 22 端口的 SSH 服务。工作机要允许回环端口转发，且能使用自己的凭据登录 WSL。先在 WSL 核对工作机的 SSH 主机密钥。将以下两种配置之一保存到 WSL 用户的 `~/.config/workspace/tunnel.json`，把 `work` 换成实际 SSH 别名或 `用户名@主机`。

**复用已登录的连接**。适用于手动输入密码的环境。`host` 需与下方 `voice.json` 中的值一致。先通过 Workspace 的 WSL 托管会话登录该主机，再开启转发。

```json
{"host": "work", "reuseWorkspace": true}
```

转发进程意外退出时会自动重试。如果底层 SSH 登录也已失效，需要在 WSL 托管会话重新登录，后台才可以恢复转发。

**独立连接**。适用于已经配置非交互 SSH 认证的环境。可通过 `identityFile` 指定已有的密钥文件，省略该项则使用 WSL 中的 SSH 默认配置。该模式无需语音绑定。连接中断时后台会重新认证，重试间隔从 2 秒逐步增加到 15 秒。

```json
{"host": "work", "identityFile": "~/.ssh/workspace_tunnel"}
```

出现「已连接」后，在工作机执行 `ssh -p 2222 WSL用户名@127.0.0.1`。登录后可运行 `/mnt/c/Windows/System32/cmd.exe /d /c ver` 确认能访问 Windows。若端口被其他转发占用，界面会提示重试。更换配置后停止再开启。

**在 Windows 使用工作机的 Outtray 链接**

在同一个 `tunnel.json` 中加入 `"outtray": true`，保留原有字段。确保 Windows 的 OpenSSH 能用相同的 `host` 免交互登录工作机，并已核对主机密钥。此连接使用 Windows 的 SSH 配置，WSL 的 `identityFile` 只用于反向连接。

停止再开启反向连接。看到「Outtray 已连接」后，点击 Workspace 聊天里的 Outtray 链接，或在浏览器打开 `http://127.0.0.1:28766/diff`。按住 Shift 点击可复制原地址。为避开 Windows 的系统保留端口，Workspace 把工作机的 8766 链接转为 28766 打开。Windows 的回环端口 28766 和 28767 分别连到工作机的 8766 阅读器和 8767 文件预览。Windows 本机其他进程也能访问这两个端口。只有在信任该电脑时才启用。

Outtray 单独重试，端口占用时不会中断 WSL 的反向连接。点击「停止」同时关闭两条连接。省略 `outtray` 或设为 `false` 后，下次开启只连接 WSL。

锁屏期间电脑需要保持唤醒和联网。睡眠期间无法访问。注销、关机或执行 `wsl --shutdown` 后需要重新开启。程序不添加开机启动项，也不修改电源设置。卸载前请先停止转发。

## 连接语音服务（Windows）

**语音默认跟随当前窗格。** 首次点击底栏「连接 BBDK（WSL）」。连接成功后，底栏显示识别设备、语音状态和接收者。连接和重启都不会自动创建、打开或切换会话。按下 Alt + X 时确定本段目标，松开后只发送整段定稿。中途切窗只影响下一段。需要持续发给同一个会话时，点「固定」，再点「取消固定」恢复跟随。

**语音回复。** 直连聊天和 WSL 托管会话可以使用[工作机播报服务](../README.md#启动工作机服务)。直连需要同时升级 Agent Done。每次录音使用独立的语音标记。助手提交 `speak` 后即可播放，键盘输入不启用播报。Windows 主窗口忽略单按 Alt 或 F10 触发的空菜单，Alt + 空格仍可打开系统菜单。

旧配置中的 `autoOpen` 已失效。旧语音会话仍在列表中，可以点该窗格的「重新连接」继续使用。移除窗格不会断开语音服务。

在默认 WSL 发行版安装 Python 3 和 OpenSSH，确保能通过 `/mnt/<盘符>` 访问安装目录。在 `~/.config/workspace/voice.json` 中配置语音服务。`id` 是 12 位小写十六进制标识。`channel` 是采集端与工作机输入服务共用的通道 UUID，可用 `python3 -c "import uuid; print(uuid.uuid4())"` 生成，无需创建 Codex 会话。旧配置可继续使用 `thread` 作为通道标识，两者只填一个。

```json
{
  "id": "0123456789ab",
  "host": "work",
  "channel": "<填写语音通道 UUID>",
  "follow": true,
  "startCapture": false
}
```

1. 确保 WSL 的 SSH 能连接 `host` 指定的工作机。Workspace 会为该主机请求反向转发，将工作机的 `127.0.0.1:2223` 转到 WSL 的 SSH 端口 22。请在工作机的收发服务里使用对应的端口和控制套接字。
2. 按 [BBDK 启动说明](../README.md#启动工作机服务) 配置工作机的输入服务，使用相同的通道 UUID 和 `BBDK_CHAT_WORKSPACE=1`。本机已有 `%LOCALAPPDATA%\bbdk\bbdk.cmd` 时，可设 `startCapture` 为 `true`，由 Workspace 在没有其他听写进程时启动采集。手动启动时先设 `$env:BBDK_CHAT_WORKSPACE = "1"`，再运行 `bbdk.cmd chat <语音通道 UUID>`。
3. 点击「连接 BBDK（WSL）」。下次打开 Workspace 会自动恢复语音订阅。

开启 `startCapture` 后，Workspace 在语音连接期间监测 Windows 采集进程。发现进程退出后，首次等 3 秒再启动，连续失败时逐步延长到 60 秒。发现其他听写任务或收到 Ctrl+C 退出码时停止重试。可在 WSL 的 `~/.cache/bbdk-chat/capture.log` 查看启动时间、退出码、错误类别和重试间隔。该日志不保存音频或转写内容。

如需使用旧版固定投递流程，请将 `follow` 明确设为 `false`，用 `thread` 指定 Codex 会话 UUID，并重新启动采集和 Workspace。

- 与配置中 `host` 相同的 WSL 托管 Codex 需要能从 agent-done 确认当前会话。可写的直连聊天使用已配对工作站的消息通道发送文字，保留输入框里的草稿。执行中显示「追加」时，语音也会补充到录音开始时的那一轮。若录音期间轮次变化，语音会留作未发送草稿。
- 普通终端、只读聊天、目标已变化或无法确定按键时目标时，定稿只留在预览里。直连成功会显示「已开始新一轮」或「已追加本轮」。WSL 托管只确认「已排队」。
- 直连显示「发送未确认」时，可在原面板点「查询语音结果」。只用本段的回执查状态，保留键盘草稿，程序不会自动重发。多段语音可按录音时间分别核对。移除面板、重新配对到其他工作站或退出会清除本机回执。
- 左下角显示「未发送」时，点进要输入的 xterm.js 终端，在 Codex 输入框按 **Ctrl + Alt + V** 粘贴这段定稿。换行和控制字符会替换为空格。快捷键不改剪贴板，也不按回车。确认文字后按 Enter 发送。使用 WezTerm 时仍可选中转写复制。
- 左下角可展开本段转写，向上回看后点「回到最新」。按住 Alt + X 时加按 C 可取消。播报仍由工作机独立的会话监听服务管理。

### 查看语音服务监控

在 Windows 底栏点击 **GPU**、**CPU**、**CPU 回退** 或 **设备未知** 打开监控，按 Esc 返回原窗格。设备取自 Whisper 加载后的实际模型。**CPU 回退** 表示已开启显卡优先，但启动检查没有通过。监控页会显示原因类别。

如显示 **设备未知**，先保存未发送的草稿和终端工作，再重新打开 Workspace。旧窗口可能无法读出新模型的监控信息。若仍未恢复，请检查采集端是否已启动，并确认两端都已更新。

**管理 BBDK 聊天语音**

Windows 底栏点 **GPU** 或 **CPU** 打开「语音服务」。保持当前模型并点 **重启语音**，或选择 **Whisper small**、**Whisper Large V3 Turbo** 后点 **切换并重启**。等页面显示新进程就绪再使用 Alt + X。重启会清空本次语音历史，录音、识别和发送期间不可操作。若尚有草稿，请先复制保存，再确认是否清空。

安装管理脚本后，也可在 Windows 的 BBDK 管理快捷方式里按编号操作。需要 Workspace 保持连接、将 `startCapture` 设为 `true` 并安装所选离线模型。控制器只管理当前频道的聊天采集，保留终端、TTS 和独立听写进程。模型偏好保存在 `%LOCALAPPDATA%\bbdk\asr-model.txt`。

| 在哪里看 | 指标怎么读 |
| --- | --- |
| 最近一次定稿 | 计时从录音采集返回开始。草稿收尾包含等待正在进行的预览结束。整段识别包含写入音频、解码和文本处理。两段相加得到定稿耗时。 |
| 录音明细 | 投递单独计时，截止到返回发送状态。未发送也可能有投递耗时。录音时长、投递和助手回复都不计入定稿。中位数和 P95 仅统计有定稿的记录。少于 20 条时，按最近秩法计算的 P95 等于本组最大值。 |
| 整机负载 | 显示 Windows 的 CPU、物理内存，以及第一张 NVIDIA 显卡的利用率、显存和温度。其他应用也会占用整机资源。 |
| 语音进程 | 按采集端报告的 PID 显示 Whisper，另列本机检测到的 CosyVoice 服务。CPU 占用按整机容量折算。内存为工作集。首个采样间隔尚未完成或无法读取的指标显示「—」。 |

监控页可见时约每 2 秒采样一次，最多显示 30 个负载采样点。关闭或隐藏页面后停止采样。采集进程在内存中保留最近 20 次录音的耗时和结果状态，进程重启后清空。监控历史不含音频、转写正文、会话标识或原始异常。

指标口径参考 [Microsoft Speech 识别延迟](https://learn.microsoft.com/en-us/dotnet/api/microsoft.cognitiveservices.speech.propertyid?view=azure-dotnet)、[NVIDIA Triton 分阶段指标](https://docs.nvidia.com/deeplearning/triton-inference-server/user-guide/docs/user_guide/metrics.html) 和 [OpenTelemetry 进程指标](https://opentelemetry.io/docs/specs/semconv/system/process-metrics/)。资源采样使用 [Windows 系统和进程接口](https://learn.microsoft.com/en-us/windows/win32/perfctrs/about-performance-counters) 和本机可选的 NVML。

## 回归测试

GUI 聊天以 [Codex Windows 深色界面](https://developers.openai.com/images/codex/windows/codex-windows-dark.webp) 和 [分屏会话截图](https://www.techspot.com/images2/downloads/bigimage/2026/2026-04-24-image.png) 为视觉参考。调整样式时，用同一段中文对话对照单窗、宽屏和左右分屏。检查短句气泡是否靠右收缩、回复是否与输入框左侧对齐，以及长代码和宽表格能否单独滚动。保留系统滚动条运行 `node tests/verify-chat.cjs`，再检查窗口缩放后能否继续阅读末条消息或回看历史。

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
python3 tests/verify-remote.py /path/to/agent-done/dist --models
python3 tests/verify-remote.py /path/to/agent-done/dist --browser
```

验证桌面包时，首次打开本地终端并运行 `stty size`（PowerShell 用 `$Host.UI.RawUI.WindowSize`）。分屏、拖动分隔线，再运行一次确认列数跟随窗格变化。关闭程序重开，确认布局保留且终端等候重连。Windows 上再单独检查 WSL、语音绑定和预览。

相关实现见 [桌面宿主](src/main.rs)、[终端命令](src/target.rs)、[子进程通信](src/helpers.rs)、[Windows 语音预览](src/win.rs)、[直连客户端](remote/)、[聊天面板](app/chat.js)、[终端界面](app/ui.js) 和 [WSL 桥接](app/bridge.py)。功能变更见 [更新日志](../CHANGELOG.md)。
