# BBDK 仓库 · Workspace 桌面客户端与语音服务

在 Windows 上打开 [Workspace](workspace/README.md)，可以管理多个远程 Codex 终端，切换到待处理的会话，并在左下角回看正在说的话。按住 Alt + X 说话，松键后 BBDK 把定稿发给固定的 Codex 会话。切换窗格只改变键盘焦点。

## 产品方向与代码位置

长期目标是让用户在桌面和 iPhone 上接续同一批会话。Workspace 提供桌面入口，BBDK 负责语音，agent-done 管理会话和任务状态，并通过远程服务连接手机。各组件可以独立运行和升级。**产品最终名称待定**，BBDK 目前沿用作仓库名和语音组件名。

| 组件 | 当前代码与用法 |
| --- | --- |
| Workspace 桌面客户端 | 本仓库的 [workspace/](workspace/README.md) 包含 Windows 宿主、内嵌终端、WSL 连接管理、语音预览和测试。从这里开始[构建桌面程序](workspace/README.md#构建与启动)。 |
| BBDK 语音服务 | 仓库根目录的 [src/](src/)、[asr/](asr/)、[tts/](tts/)、[chat/](chat/) 和 [Codex 插件](plugins/bbdk/) 提供听写、处理、投递与播报。可[单独运行语音聊天](#在当前-codex-会话做语音聊天)。 |
| agent-done、远程服务和 iPhone 客户端 | 现有代码仍在 [agent-done](https://github.com/OmniBBFB/agent-done)。Workspace 目前通过 SSH 使用其命令行接口，直连服务的聊天视图留待后续。 |

## 开发和验收记录

- [2026-12-22 Workspace 与 BBDK 开发和验收记录](docs/testing/2026-12-22.md)（分屏、固定会话、实时草稿与中文后处理）
- [2026-12-21 Windows 语音聊天联调记录](docs/testing/2026-12-21.md)（录音取消、显卡加速、模型对比与播报）
- [2026-12-08 Windows 语音聊天验收记录](docs/testing/2026-12-08.md)

## 运行文件转写

在 Windows 原生 PowerShell 中使用 Rust 工具链及 64 位 Python 3.11。以下命令从项目目录运行，首次需联网安装依赖和缓存模型。

```powershell
py -3.11 -m venv .venv
$env:BBDK_PYTHON = (Resolve-Path .\.venv\Scripts\python.exe).Path
& $env:BBDK_PYTHON -m pip install -r asr/requirements.txt
& $env:BBDK_PYTHON -c "from faster_whisper.utils import download_model; download_model('small')"
cargo build --release
.\target\release\bbdk.exe transcribe ".\录音.wav"
```

可以在命令末尾追加多个文件，标准输出按顺序每段一行，静音返回空行，错误写入标准错误并以非零状态退出。推理仅使用本机已缓存的多语言 small 权重。Rust 客户端通过标准输入输出调用本机 Python 子进程，同一进程内复用模型。当前基线使用 CPU INT8、自动语言识别和语音活动检测。工作机开发时可将 `BBDK_PYTHON` 设为对应环境的 Python 可执行文件，再运行 `cargo run -- transcribe 录音.wav`。

### 用 NVIDIA 显卡加速转写

从源码启动时，默认使用 CPU INT8。`BBDK_ASR_DEVICE=auto` 让聊天、听写、文件转写和 Whatever Talk 在启动时优先尝试 CUDA FP16。程序用一秒合成静音预热 Whisper small，确认能完成解码后再显示就绪。没有 CUDA 设备或初始化失败时，终端显示原因并改用 CPU。模型、语言检测、语音活动检测和正式录音的解码参数保持不变。

家中 Windows 的 `bbdk.cmd chat` 已启用自动选择。在其他 Windows 环境复现时，先按上节安装并缓存模型。以下命令使用本次验证过的 CTranslate2 4.9.2 和独立的 cuBLAS 目录，只修改当前 PowerShell 会话的环境变量。

```powershell
& $env:BBDK_PYTHON -m pip install ctranslate2==4.9.2
$libs = "$env:LOCALAPPDATA\bbdk\asr-cuda"
& $env:BBDK_PYTHON -m pip install --target $libs --no-deps nvidia-cublas-cu12==12.9.1.4
$env:PATH = "$libs\nvidia\cublas\bin;$env:PATH"
$env:BBDK_ASR_DEVICE = "auto"
.\target\release\bbdk.exe dictate
```

看到“ASR 使用 CUDA FP16”表示预热成功。显卡版会在进程运行期间占用显存。`tts off` 只关闭播报模型。要让识别也释放显存，退出当前听写或聊天进程，设置 `$env:BBDK_ASR_DEVICE = "cpu"` 后重新启动。运行中发生的转写错误会直接报告，程序不会自动重发。

## Workspace 语音预览

启动 `bbdk chat` 前设置 `$env:BBDK_CHAT_PREVIEW = "1"`，Workspace 会在左侧会话栏底部显示当前绑定会话的录音状态和转写。更改设置后需要重启聊天进程。未启用预览时，聊天仍按原流程在松键后转写。

**分屏切换只移动键盘焦点。** Alt + H/J/K/L 分别切到左、下、上、右侧窗格，Alt + N 跳到下一条待处理会话。Alt + X 始终发往底栏标出的固定会话。点击底栏的 BBDK 可返回该会话。

按住 **Alt + X** 说话。录音期间，Whisper 使用滚动窗口生成草稿，早期文字可能随上下文修正。向上滚动可以停在前文，点击「回到最新」继续跟随。录音时按 **C** 取消，草稿随即清空。松开热键后，同一个模型重新识别整段录音，只有非空定稿会交给会话。看到「发送未确认」时先核对会话，程序不会自动重发。

预览通过 Windows 本地共享内存传递，按会话 UUID 区分。侧栏保留本段，下一次录音或退出聊天进程时清空。Workspace 不保存转写历史。底栏的「输入已连接」只表示 WSL 接收通道可用。

## Windows 热键听写

在已部署 BBDK 的 Windows 登录桌面中打开 PowerShell，运行以下命令。也可以先按上节从源码安装并构建，然后运行 `.\target\release\bbdk.exe dictate`。两种方式均可用 `--config <路径>` 指定与文件转写相同的术语和语言配置。

```powershell
& "$env:LOCALAPPDATA\bbdk\bbdk.cmd" dictate
```

看到“听写就绪”后，按住 **Alt + X**，看到“录音中”后对 Windows 默认输入设备说话。松开任一键结束本段录音，本机 Whisper small 识别整段语音，并在启动命令的终端显示一行文字。看到下一次“听写就绪”即可继续。识别期间的按键会被忽略，每段录音处理后删除。回到该终端按 **Ctrl+C** 退出。

**取消本段**。使用 `chat` 或 `dictate` 时，看到“录音中”后，保持 **Alt + X** 按住，轻按一下 **C**。看到“已取消”就可以松开全部按键。程序会丢弃音频、清空预览草稿，不生成定稿、不发送，也不写入剪贴板。下一段照常按住 Alt + X 开始。若先松开 Alt 或 X，程序就会开始整段识别，此时按 C 无法撤回消息。

程序只在录音时临时注册 Alt + C。如果其他应用已占用这个组合键，程序会提示冲突并跳过本段录音，以免误发。

### Whatever Talk 长段实时转写

在 Windows PowerShell 中运行新版可执行文件。若 `chat` 或 `dictate` 正在占用 Alt + X，先在对应终端按 Ctrl+C 退出。

```powershell
.\target\release\bbdk.exe whatever-talk
```

看到“Whatever Talk 就绪”后，**按一下 Alt + X 开始，再按一下结束**。松开按键即可继续说话，中途停顿仍算同一段。终端会更新当前草稿，已识别的片段会陆续另起一行。第二次按键停止收音，程序处理完尾音后输出整段定稿。再次看到就绪提示即可开始下一段。

每段非空定稿写入标准输出，实时字幕和状态写入标准错误。可用 `--config <路径>` 指定识别语言、术语和纠错规则。例如，在 PowerShell 中运行以下命令即可边看字幕边保存定稿。

```powershell
cmd /d /c ".\target\release\bbdk.exe whatever-talk --config asr/dev-terms.example.json > talk.txt"
```

### 在当前 Codex 会话做语音聊天

Windows 上运行 `bbdk chat`，按住 **Alt + X** 说话，松开后本机 Whisper small 识别整段录音，BBDK 将非空定稿发送给绑定的 Codex 会话。可停留在任意窗口。工作机让 Codex 接续同一会话，已有任务时按会话队列处理。Agent 可以另写一句话交给 CosyVoice 3，在本轮结束时播放。没有提交短句就保持安静。聊天模式不获取文字插入点，不操作系统剪贴板，也不需要按回车。

在已部署的 Windows 上重新启动聊天：

```powershell
& "$env:LOCALAPPDATA\bbdk\bbdk.cmd" chat
```

录音中若想放弃本段，按住 **Alt + X** 不放，再按一下 **C**。等“已取消”提示出现后松开全部按键。

启动脚本用 `BBDK_CHAT_THREAD` 指定默认会话，也可在命令末尾显式传入完整会话 UUID。Windows 听写终端显示识别文字与入队回执。通道失联时会提示核对会话，程序不会自动重发状态未确认的消息。Ctrl+C 退出。热键由当前运行模式独占。

需要在其他应用使用转写时，退出聊天后可以单独选用以下入口：

| Windows 命令 | 松开 Alt + X 后的行为 |
| --- | --- |
| `bbdk.cmd dictate` | 只在听写终端显示转写。 |
| `bbdk.cmd dictate --clipboard` | 将非空转写复制到系统剪贴板。 |
| `bbdk.cmd dictate --draft` | 核对前台窗口、焦点控件和文字插入点后键入单行草稿。目标变化或无法核对时复制到剪贴板。由用户决定何时发送。 |

### 在工作机安装 BBDK 插件

在 Linux 工作机的仓库根目录运行以下命令。需要 Python 3.11 以上、支持本地 app-server 结构化队列的 Codex CLI（已验证 0.179.0）和现有 Windows 语音服务。确保启动 Codex 的进程能在 PATH 中找到 `~/.local/bin`。插件不安装 Windows 模型，也不改变其他听写模式。

```sh
python3 -m venv .venv
.venv/bin/python -m pip install -r chat/requirements.txt
install -Dm755 plugins/bbdk/scripts/speak.py "$HOME/.local/bin/bbdk-speak"
codex plugin marketplace add "$PWD"
codex plugin add bbdk@bbdk-local
codex plugin list --marketplace bbdk-local --json
```

安装后应显示 `bbdk@bbdk-local` 已启用。更新代码后重新安装命令和插件。从 0.1.0 升级时，请在两轮对话之间停掉旧服务，按下一节用虚拟环境重新启动输入服务。已使用虚拟环境的服务可通过 `systemctl --user restart bbdk-chat bbdk-chat-input` 加载新版脚本。

- 语音消息正文只有本机生成的转写定稿。工作机通过独立的 `skill` 输入选择 `bbdk:voice`，通过 `clientUserMessageId` 关联请求。无需手动输入技能名或授权钩子。模型直接理解听写结果，识别明确的改口，遇到影响操作的重要歧义再问。键盘输入不会自动加载这套规则。
- 模型可选择不说话，也可以在最终回答前调用一次 `speak(text)`。工具未加载时，可由 Agent 用 `bbdk-speak --current` 从标准输入接收口播。两种方式均由后台按会话匹配。短句通常只说结论、完成事项或一个待确认的问题。上限为单行 120 字，不接受表格、链接或代码块。完整文字照常显示。工具参数可能在 Codex 的调用记录中可见。
- 播报器只在对应会话的顶层任务完成后读取本次短句。取消、没有短句、播放失败或重复完成事件都不会触发全文朗读。短句暂存于工作机的 `~/.cache/bbdk-chat/replies/` 私有请求目录，消费后删除。同一会话下次投递时清理超过 24 小时的残留请求。

### 启动工作机服务

直发和播报分别运行，使用同一个会话 UUID。在工作机的仓库根目录运行以下 Bash 命令。将 `THREAD_ID` 换成目标 Codex 会话 UUID，将 `WINDOWS_USER` 换成 Windows 用户目录名，并按实际设置调整 WSL 登录名和 SSH 控制套接字。切换绑定时同步更新 Windows 启动参数。Windows 使用默认 WSL 发行版及同一 WSL 用户。

```sh
thread=THREAD_ID
wsl_user="$USER"
repo="$PWD"
ssh_args=(-o BatchMode=yes -o ConnectTimeout=5 -o ServerAliveInterval=10 -o ServerAliveCountMax=2 -S "$HOME/.ssh/wsl-dev-2222.sock" -p 2222 "$wsl_user@127.0.0.1")
systemd-run --user --unit=bbdk-chat-input --collect -p Restart=on-failure -p RestartSec=3 \
  "$repo/.venv/bin/python" -u "$repo/chat/input.py" serve "$thread" -- /usr/bin/ssh "${ssh_args[@]}"
systemd-run --user --unit=bbdk-chat --collect \
  /usr/bin/python3 -u "$repo/chat/watch.py" "$thread" -- /usr/bin/ssh "${ssh_args[@]}" \
  'cd "/mnt/c/Users/WINDOWS_USER/AppData/Local/bbdk" && /mnt/c/Windows/System32/cmd.exe /d /c bbdk.cmd speak --engine cosyvoice3 -'
```

输入服务在 WSL 建立当前用户专用的会话套接字，经现有 SSH 通道接收转写，通过本机 Codex 控制套接字调用 `thread/queue/add` 排队。语音技能被禁用时只投递转写定稿，该轮不播报。输出服务从会话日志当前位置开始，按请求号与会话配对，每轮最多播放一次独立短句。工作机上用 `systemctl --user stop bbdk-chat` 单独停播，用 `systemctl --user stop bbdk-chat-input` 单独停止直发。恢复时重新运行对应服务的启动命令。

### 可选的文本后处理

在 Windows 上设置 `$env:BBDK_CHAT_POSTPROCESS = "1"` 后启动 `bbdk chat`，即可在发送给 Codex 之前处理文字。家中 Windows 的 `bbdk.cmd chat` 已默认启用。设为 `"0"` 并重启聊天进程可恢复原始转写。从源码直接启动时默认关闭。此开关与 `BBDK_CHAT_PREVIEW` 相互独立。

录音时，草稿会转为简体、规范已有标点，并应用配置中的词典。松键后，BBDK 对整段录音重新识别，处理一次完整文字，按中文句式补充部分逗号、句号和问号。比如「你好能聽到嗎」会显示为「你好，能听到吗？」。长句可能漏断或误断。命令、路径和代码片段会尽量跳过补标点。侧栏已发送的内容与送给 Codex 的定稿一致。

聊天配置显式指定 `"postprocess": false` 时会跳过处理。没有安装 OpenCC 或处理失败时，聊天会提示并回退到原始转写。`language`、`terms` 和词典目标词仍可作为识别参数或提示。

`transcribe`、`dictate`（包括剪贴板和草稿）及 `whatever-talk` 可以使用同一份配置。首次启用完整处理时，在 BBDK 使用的 Python 环境中安装 OpenCC。未启用时不需要这个依赖。

```powershell
& $env:BBDK_PYTHON -m pip install opencc==1.4.2
.\target\release\bbdk.exe transcribe --config asr/postprocess.example.json 录音.wav
.\target\release\bbdk.exe dictate --clipboard --config asr/postprocess.example.json
```

`postprocess` 设为 `true` 后，先用 OpenCC 转简体，再把中文语境下已有的 `, . ! ?` 转成全角，最后执行 `replacements`。例如「減反轉換,書與糾錯?」会变成「简繁转换，术语纠错？」。词典的匹配项按转换后的文本填写。包含斜杠或反斜杠的非空白连续片段跳过简繁和标点转换。只有启用后处理的聊天定稿会额外补标点。整个流程在本机完成，不调用语言模型。

设为 `false` 会跳过全部文本处理。省略此项时，普通听写沿用旧行为，只执行已有词典替换。

### 开发术语与错词纠正

`bbdk transcribe --config asr/dev-terms.example.json 录音.wav` 使用项目附带的示例。复制后可自行调整。省略 `--config` 时沿用自动语言识别和原有输出。

| 配置项 | 用途 |
| --- | --- |
| `language` | `auto` 自动检测，`zh` 适合中文为主的混合指令，`en` 指定英语。 |
| `terms` | 填入希望保留的项目名、标识符等标准拼写。转写前去重，作为 Whisper 的初始提示。 |
| `replacements` | 将明确的错词映射到指定写法，如 `{"打磨院": "达摩院"}`。目标写法也进入术语提示。按字面区分大小写，同一位置先匹配长词，只替换一遍。在中文连续文本中也可匹配；紧邻 ASCII 标识符字符或常见路径分隔符时跳过，减少误改。 |
| `timings` | 启用后，在标准错误输出进程内初始化耗时，以及每个文件的读取、识别和纠错总耗时、音频时长、使用的语言。标准输出仍然每段一行。 |

## 独立 TTS 朗读

聊天播报使用 `bbdk speak --engine cosyvoice3 -`，从标准输入读取独立短句。独立运行 `speak` 时默认仍使用 Piper。CosyVoice 3 运行时需要 `runtime/cosyvoice-server.exe` 和对应 DLL，模型目录需要 `models/CosyVoice3-2512_F16.gguf` 和 `models/public-prompt.gguf`。默认根目录为 `%LOCALAPPDATA%\bbdk\cosyvoice3`，也可通过 `BBDK_COSY_HOME` 指向已有部署。当前 Windows 启动脚本指向之前试听 C 使用的本地模型及音色。启动聊天或首次播报时加载模型，空闲时继续驻留显存。本轮有播报请求时，任务结束后由 Windows 按句合成口播。第一段就绪即开始播放，播放时预先合成下一段。引号跟随原句，较长的句子优先在自然停顿处分段。

Windows PowerShell 可随时控制聊天播报：

```powershell
& "$env:LOCALAPPDATA\bbdk\bbdk.cmd" tts status
& "$env:LOCALAPPDATA\bbdk\bbdk.cmd" tts off
& "$env:LOCALAPPDATA\bbdk\bbdk.cmd" tts on
```

`off` 会停止当前 CosyVoice 播放和合成、退出模型进程。关闭状态跨命令和聊天重启保留。`on` 加载模型，等待服务就绪；再次开启会复用同一进程。独立 Piper、ASR 和 Codex 文字回复可以继续使用。

Windows 安装的播报语速默认设为 1.15 倍，可通过 `BBDK_TTS_SPEED` 调整。单次朗读或导出时可用 `--speed 1.0` 恢复原速，命令行参数优先。CosyVoice 和 Piper 均支持此倍率。

默认的 `bbdk speak` 从命令行文本或标准输入读取一段话，使用本机 Piper 普通话 Huayan medium 模型逐句合成，默认通过系统输出设备播放，也可直接导出单声道 PCM WAV。此入口可独立安装和使用。

在 Windows 原生 PowerShell 里，使用已建好的 Python 3.11 虚拟环境；仅使用 TTS 时也可以先用 `py -3.11 -m venv .venv` 建立空环境。首次安装和下载模型后即可离线合成。

```powershell
$env:BBDK_TTS_PYTHON = (Resolve-Path .\.venv\Scripts\python.exe).Path
& $env:BBDK_TTS_PYTHON -m pip install -r tts/requirements.txt
& $env:BBDK_TTS_PYTHON -m piper.download_voices --download-dir "$env:LOCALAPPDATA\bbdk\voices" zh_CN-huayan-medium
cargo build --release
.\target\release\bbdk.exe speak "你好，这是第一条本地语音。"
.\target\release\bbdk.exe speak --lexicon tts/pronunciation.example.json --output reply.wav "请检查 BBDK 的 ASR 配置。"
```

Ctrl+C 可中止命令。长文本可从 UTF-8 标准输入经 `bbdk speak -` 传入。Piper 每条命令加载一次音色，同一段内的各句复用模型，首块 PCM 的进程内生成时间记录在标准错误。发音词典仅改变朗读文本。通过 `--model 路径` 可指定本地 Piper 模型，其同目录需有对应的 `.onnx.json`。Linux 默认在 `~/.local/share/bbdk/voices` 下查找音色（支持 `XDG_DATA_HOME`）。选择 Python 的优先顺序为 `BBDK_TTS_PYTHON`、`BBDK_PYTHON`、系统 Python。

模型、词典与输入样例均独立于 ASR。可参考 [Huayan 模型卡](https://huggingface.co/rhasspy/piper-voices/blob/main/zh/zh_CN/huayan/medium/MODEL_CARD) 与 [VoiceStudio 分句交付设计](https://github.com/debpalash/VoiceStudio/blob/main/docs/agentic-voice.md)。

## 使用场景

面向家中使用的个人桌面工具。可以由 Workspace 管理 WSL 和 SSH 连接，也可以在现有终端独立使用 BBDK。后续考虑用同一个应用做语音模拟面试。

## 语音服务范围

语音服务在 Windows 登录桌面运行。命令行入口可独立使用，Workspace 通过本机共享内存展示语音状态和转写。

| 能力 | 已确认的首版要求 |
| --- | --- |
| 录音 | 使用现有外置耳机麦克风。按住热键录音，松键结束录音。 |
| 转写 | 应用和多语言 Whisper small 模型均在 Windows 原生环境运行。松键后对整段录音执行一次 ASR。 |
| 独立 TTS | 默认使用 Windows 本机的 CosyVoice 3 合成回复，可播放或导出 WAV。用户可独立启停 TTS 模型。 |
| 聊天 | 松键后将非空定稿送入绑定的 Codex 会话，可在 Windows 播报单独撰写的摘要或问题。 |
| 可选窗口键入的目标 | 按下热键时记录前台窗口、获得键盘焦点的控件和文字插入点。松键时核对，转写完成准备键入时再核对一次。 |
| 可选草稿与复制 | 可单独复制转写。草稿模式两次核对都能确认目标与按键时一致，才在原插入点键入单行结果。目标变化或任一次无法可靠判断，就将单行结果复制到 Windows 系统剪贴板，留给用户手动粘贴。回车由用户按。 |
| 转写准确度 | 优先识别中文夹英文的开发指令，保留项目名、代码标识符、路径和标点。可借鉴语言提示、用户词表和固定替换。AI 后处理以纠正错听为目标，写作润色暂缓。 |

### TTS 模型开关与显存

Codex 会话是交互界面。用户可以在会话中单独开启或关闭 TTS，ASR 语音键入与文字回复始终可用。首版按以下行为设计：

| 场景 | 用户可观察到的行为 |
| --- | --- |
| 首次请求播报 | 默认允许播报。启动聊天、手动开启或首次请求播报时加载模型，随后复用同一进程。 |
| 暂时没有播报任务 | 空闲时模型保持就绪。手动关闭可释放 TTS 显存。 |
| 玩游戏前手动关闭 | 停止当前合成和播放，清空待播队列，释放 TTS 占用的显存。之后的播报请求返回“播报已关闭”，保持模型关闭，直到用户手动开启。 |
| 手动开启 | 加载模型并报告就绪，随后接受新的播报请求。已下载的权重可以复用。 |

在 8 GB RTX 4070 Laptop 上，CosyVoice 3 FP16 加载后实测占用约 1.37 GiB 专用显存，合成后空闲时约 2.21 GiB。2026-12-08 在播报中手动关闭，整卡已用显存由 3448 MiB 降至 1620 MiB。关闭期间再次播报被跳过，Whisper 仍可转写；同时执行两次开启只启动了一个服务。用同一条谜面按 1.15 倍速测试，从工作机发出请求到 Windows 向输出设备提交第一段，两次分别为 1.25 秒、1.27 秒，原实现为 4.84～4.95 秒。

## 后续需求

| 能力 | 需求 |
| --- | --- |
| 会话语音路由 | 目前固定绑定一条会话，按需播报独立短句。后续验证多会话切换和录音中切窗时的投递目标。 |
| 模拟面试 | 能口头回答并听到下一问，保持多轮问答上下文。面试可独立启动，复用日常键入和播音使用的语音能力。 |

长录音保存优先级较低。录中会议摘要、更多宿主系统和复杂界面可在首版之后再评估。

## 已确认的决定

| 决策点 | 当前决定 |
| --- | --- |
| 应用形态 | 一个个人桌面应用，用户日常只需打开一个客户端。借鉴 Voquill 和 VoiceStudio 的能力设计。 |
| 首版平台 | 运行在家中的 Windows 登录桌面，WSL 和 SSH 沿用现有工作方式。 |
| Codex 回复播音 | 2026-12-08 在 Windows 耳机上重听纯中文和中英混读后，用户认为 CosyVoice 3 的语流更连贯，选为产品默认 TTS 引擎。具体音色继续试听。CosyVoice 3 已在 Windows 独立验证，聊天播报使用 CosyVoice 3，独立 speak 命令保留 Piper 默认值，模型默认保持加载，手动关闭后释放显存。 |
| 推理部署 | 语音键入使用多语言 Whisper small，回复播报使用 CosyVoice 3。两者在 Windows 本机独立运行，TTS 使用本机显卡。 |
| 仓库归属 | 自 2026-12-22 起，Workspace 与语音代码在 BBDK 仓库一起维护。保留现有组件名，统一产品名称待定。 |

## 待决策与验证

| 决策点 | 当前候选或验证依据 |
| --- | --- |
| ASR 进程边界与实现语言 | 当前文件转写基线使用 Rust 客户端和本机 faster-whisper 子进程。Windows 端性能与打包待验证。 |
| ASR 词表与纠错 | 使用已选定的 Whisper small。用实际开发语料测试术语准确率和松开热键到文本落地的耗时，再调整术语提示和精确替换词表。 |
| TTS 音色与播放 | 在 CosyVoice 3 上试听不同音色，比较中英混读和句间连贯性。用同一句回复比较首次加载与模型已就绪时的开播耗时。 |
| 热键和输入目标检测 | 初版使用 Alt + X，实测耳机和按键手感后再决定是否调整。在记事本和 Windows Terminal 实测能否获取前台窗口、焦点控件、活动文字插入点和鼠标指针屏幕位置。键入判定依据是输入目标与文字插入点；单纯移动鼠标仍可键入。 |
| 面试回合 | 确定模型调用位置、输入提交方式、问答流程和反馈形式。先验证一问一答能连续运行，再评估自动断句和打断。 |
| agent-done 接入 | Workspace 已通过 SSH 启动和查询终端会话。自研聊天视图直连服务、设备配对和授权流程待验证。 |
| 项目名 | 候选包括 DeskKite、Knock Once、Corner Seat、By Turns、Small Favor。 |

首版建议用同一组外置耳机录音对比原始转写、加入词表和应用替换规则后的输出，记录开发术语的完整拼写，以及松键到文字落地的冷启动和热启动耗时。用记事本及 Windows Terminal 内的 SSH 会话验证中文、英文标识符和路径，分别覆盖原地听写、只移动鼠标、在同一输入框移动插入点、切换终端标签页或窗格、推理期间切窗、应用无法提供插入点。核对直接键入与剪贴板两条路径，确认结果为单行且由用户按回车提交。三轮面试问答留作面试功能的验收。

## 实现参考

- Voquill 的本地转写提示、词表和 Windows 文本投递。 [Voquill 源码](https://github.com/voquill/voquill/tree/2a38947a34e17b30b07af7252474a26d79bd2284/apps/desktop)
- VoiceStudio 的文本到音频接口和流式播放。 [VoiceStudio 语音接口](https://github.com/debpalash/VoiceStudio/blob/main/docs/agentic-voice.md)
- Agent Done 的会话历史和状态变更通知。 [Agent Done 控制协议](https://github.com/OmniBBFB/agent-done/blob/main/protocol/control-v1.md)
