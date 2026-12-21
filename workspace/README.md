# Workspace · Windows 桌面客户端

Workspace 在一个桌面窗口中管理本地 WSL、SSH 终端和远程 Codex 会话。连接 BBDK 后，左下角可以查看当前口述的草稿。客户端源码与 [BBDK 语音服务](../README.md) 在同一仓库维护，两者可分别启动。

## 构建与启动

使用 Windows x64、.NET Framework 4.8、WebView2 Runtime 和 Windows 版 Python 3。将仓库检出到 Windows 本地磁盘。默认 WSL 发行版需安装 Python 3 和 OpenSSH，并能通过 `/mnt/<盘符>` 访问该磁盘。

从仓库根目录打开 PowerShell，依次运行以下命令。

```powershell
cd workspace
py -3 restore.py
.\build.cmd
.\Workspace.exe
```

[restore.py](restore.py) 从 NuGet 和 npm 下载固定版本的依赖并校验 SHA-256。需要复用下载时，可以运行 `py -3 restore.py --cache "$env:LOCALAPPDATA\Workspace\packages"`。缓存完整时可离线恢复。构建使用 .NET Framework 自带的 C# 编译器。移动程序时要一起保留同目录的 DLL、`app/` 和 `licenses/`。

| 依赖 | 版本 | 用途 |
| --- | --- | --- |
| Microsoft.Web.WebView2 | 1.0.3537.50 | 桌面界面宿主 |
| CI.Microsoft.Terminal.Wpf | 1.25.260303002 | 第三方重新打包的 Windows Terminal 内嵌控件 |
| @xterm/xterm 和 @xterm/addon-fit | 6.0.0 和 0.11.0 | WSL、远程 Shell 和 Screen 兼容终端 |

## 打开会话

首次使用可直接选择「本地 WSL」。远程连接的默认目标为空。在「连接设置」中填写 WSL 能访问的 SSH 别名或 `user@host`，再填写远程工作目录。连接信息和分屏布局保存在本机 WebView2 用户配置中。

| 新建类型 | 用途及生命周期 |
| --- | --- |
| Codex · Windows Terminal | 通过 SSH 在工作机启动 `agent-done codex`。工作机需有 Codex、Python 3 和 `~/.local/bin/agent-done`。普通原生面板关闭后 SSH 交互结束，重开入口会启动新会话。 |
| 远程 Codex · Screen 兼容模式 | 使用 GNU Screen 托管远程 Codex，可以接回保留的会话。 |
| 远程 Shell | 使用 SSH 和 GNU Screen 启动工作机 Shell。 |
| 本地 WSL | 打开默认发行版的本地 Shell。 |

右上角可以选择一至四窗。分屏时按 Alt + H/J/K/L 分别切到左、下、上、右侧窗格，在边缘停住。Alt + N 跳到下一条待处理会话。两个 Codex 入口目前都使用终端。自研聊天视图和直连远程服务仍在规划中。

## 可选的语音绑定

只用终端时无需配置语音。需要固定语音面板时，在默认 WSL 用户的 `~/.config/workspace/voice.json` 填写自己的配置。下例中的 `id` 是面板的 12 位小写十六进制标识，需保持稳定且与已有面板不同。`thread` 要替换为实际的 Codex 会话 UUID。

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
3. 打开 Workspace。启用 `autoOpen` 后，固定面板会通过 `agent-done codex resume` 接回原会话。点击底栏 BBDK 也能返回该面板。「输入已连接」表示 WSL 接收套接字正在监听。

**Alt + X 始终发往绑定会话。** 按住说话时可以展开左下角的实时草稿，向上回看后点「回到最新」。保持 Alt + X 按住并按 C 取消本段。直接松键只发送整段定稿。切换窗格不会改绑。

## 回归测试

在 `workspace/` 下完成依赖恢复后，可在 Linux 或 WSL 运行以下检查。桥接测试只检查命令和路由。界面测试使用模拟宿主，需要 Node.js 18 及以上和 Chromium。已有浏览器时可设置 `CHROME` 指向可执行文件，跳过安装 Chromium 的步骤。

```sh
python3 -m unittest discover -s tests -v
npm ci --prefix tests
node tests/node_modules/playwright-core/cli.js install chromium
npm test --prefix tests
```

在 Windows 的 `workspace/` 目录用 PowerShell 运行实机自检。自检建立临时用户配置，只打开本地 WSL，不接管日常语音会话。两次检查分别验证原生双窗输入和缩放，以及兼容终端回显。

```powershell
foreach ($mode in '--check-panes', '--smoke') {
    $p = Start-Process .\Workspace.exe -ArgumentList $mode -PassThru -Wait
    Get-Content .\smoke.txt
    if ($p.ExitCode -ne 0) { throw "$mode failed" }
}
```

相关实现见 [Windows 宿主](src/Workspace.cs)、[内嵌终端](src/Embedded.cs)、[语音预览](src/VoicePreview.cs)、[界面](app/ui.js) 和 [WSL 桥接](app/bridge.py)。开发取舍与实机结果见 [12 月 22 日联调记录](../docs/testing/2026-12-22.md)。
