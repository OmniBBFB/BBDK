param(
    [string]$Channel, [string]$Model, [uint32]$ExpectedPid, [long]$StartedAt,
    [switch]$AllowDraft
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$menu = $PSBoundParameters.Count -eq 0 -and $args.Count -eq 0
if (!$menu) { [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false) }
$root = Join-Path $env:LOCALAPPDATA 'bbdk'
$preference = Join-Path $root 'asr-model.txt'
$session = [Diagnostics.Process]::GetCurrentProcess().SessionId
$names = @{small='Whisper Small'; 'large-v3-turbo'='Whisper Large V3 Turbo'}
$phases = @{
    idle='就绪'; sent='已发送'; empty='未识别到语音'; cancelled='已取消'; error='输入失败'
    draft='未发送'; unconfirmed='发送未确认'; recording='录音中'; recognizing='识别中'; sending='发送中'
}

function Stop-Request([string]$message) { throw "BBDK: $message" }

function Get-Chat {
    $clients = @(Get-CimInstance Win32_Process -Filter "SessionId=$session AND Name='bbdk.exe'" |
        Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith("$root\", [StringComparison]::OrdinalIgnoreCase) -and
                       $_.CommandLine -match '\s"?(chat|dictate|whatever-talk)"?(\s|$)' })
    if ($clients.Count -ne 1 -or $clients[0].CommandLine -notmatch '\s"?chat"?\s+"?([0-9a-f-]{36})"?(\s|$)') {
        Stop-Request '未找到唯一的 BBDK 聊天采集端。请在 Workspace 连接语音服务。'
    }
    [pscustomobject]@{Id=$clients[0].ProcessId; Channel=([guid]$Matches[1]).ToString()}
}

function Read-Recorder {
    $mapping = $null
    $view = $null
    try {
        $mapping = [IO.MemoryMappedFiles.MemoryMappedFile]::OpenExisting(
            "Local\BBDK.Voice.$Channel", [IO.MemoryMappedFiles.MemoryMappedFileRights]::Read)
        $view = $mapping.CreateViewAccessor(0, 1048576, [IO.MemoryMappedFiles.MemoryMappedFileAccess]::Read)
        $seq = $view.ReadUInt32(0)
        $length = $view.ReadUInt32(4)
        if (!$seq -or ($seq % 2) -or !$length -or $length -gt 1048568) { return }
        $bytes = New-Object byte[] $length
        [void]$view.ReadArray(8, $bytes, 0, $length)
        if ($seq -ne $view.ReadUInt32(0)) { return }
        $frame = [Text.Encoding]::UTF8.GetString($bytes) | ConvertFrom-Json
        $m = $frame.metrics
        if ($frame.thread -ne $Channel -or $m.v -ne 1 -or !$m.pid -or !$m.readyAt -or
            $null -eq $frame.startedAt -or !$names.ContainsKey($m.model) -or !$phases.ContainsKey($frame.phase)) { return }
        [pscustomobject]@{
            Id=[uint32]$m.pid; Ready=[long]$m.readyAt; Model=$m.model; Phase=$frame.phase; Started=[long]$frame.startedAt
            Device=if ($m.device -eq 'cuda') {'GPU'} elseif ($m.device -eq 'cpu') {'CPU'} else {'设备未知'}
            Precision=if ($m.compute -eq 'float16') {'FP16'} elseif ($m.compute -eq 'int8') {'INT8'} else {''}
        }
    } catch { return }
    finally {
        if ($view) { $view.Dispose() }
        if ($mapping) { $mapping.Dispose() }
    }
}

function Test-Request($state) {
    if (!$state -or $state.Id -ne $ExpectedPid -or $state.Started -ne $StartedAt) {
        Stop-Request '采集状态已变化，请核对当前录音后重试。'
    }
    if ($state.Phase -in 'recording','recognizing','sending') {
        Stop-Request '正在录音、识别或发送，请待本段结束后重试。'
    }
    if ($state.Phase -in 'draft','unconfirmed' -and !$AllowDraft) {
        Stop-Request '仍有未发送或未确认的语音，请先保存并确认后再重启。'
    }
}

function Assert-Owner {
    $chat = Get-Chat
    $processes = Get-CimInstance Win32_Process -Filter "SessionId=$session AND (Name='python.exe' OR Name='Workspace.exe' OR Name='wsl.exe' OR Name='powershell.exe')"
    $leaf = $processes | Where-Object ProcessId -eq $ExpectedPid
    $parent = $processes | Where-Object ProcessId -eq $leaf.ParentProcessId
    if ($chat.Channel -ne $Channel -or $leaf.Name -ne 'python.exe' -or
        $leaf.CommandLine -notlike '*BBDK.Voice*' -or $leaf.CommandLine -notlike "*$Channel*" -or
        $parent.ExecutablePath -ne "$root\.venv\Scripts\python.exe" -or $parent.ParentProcessId -ne $chat.Id) {
        Stop-Request '未能确认采集进程的归属，已取消重启。'
    }
    $watchers = $processes | Where-Object { $_.Name -eq 'powershell.exe' -and
        $_.CommandLine -like '*function Watch-Capture*' -and $_.CommandLine -like "*$Channel*" }
    # A watcher can survive the window that subscribed to it.
    foreach ($watcher in $watchers) {
        $node = $watcher
        for ($depth = 0; $depth -lt 5; $depth++) {
            $owner = $processes | Where-Object ProcessId -eq $node.ParentProcessId
            if (!$owner -or $owner.CreationDate -gt $node.CreationDate) { break }
            if ($owner.Name -eq 'Workspace.exe') { return }
            if ($owner.Name -ne 'wsl.exe') { break }
            $node = $owner
        }
    }
    Stop-Request '请在当前 Workspace 窗口连接语音并启用自动采集，再重试。'
}

function Restart-Recorder {
    $before = Read-Recorder
    Test-Request $before
    if (!(Select-String -LiteralPath "$root\bbdk.cmd" -Pattern '^rem BBDK managed model v1$' -Quiet)) {
        Stop-Request '请先更新 BBDK 启动器。'
    }
    $weights = if ($Model -eq 'small') { "$root\asr-cache\models--Systran--faster-whisper-small\snapshots\*\model.bin" }
               else { "$root\models\large-v3-turbo\model.bin" }
    if (!(Test-Path -Path $weights -PathType Leaf)) { Stop-Request '本机缺少所选模型，请先安装。' }

    $target = Get-Process -Id $ExpectedPid
    [void]$target.Handle
    Assert-Owner
    $tmp = "$preference.$([guid]::NewGuid()).tmp"
    $backup = "$tmp.bak"
    $written = $false
    $verified = $false
    try {
        [IO.File]::WriteAllText($tmp, "$Model" + [Environment]::NewLine, [Text.Encoding]::ASCII)
        if ([IO.File]::Exists($preference)) { [IO.File]::Replace($tmp, $preference, $backup) }
        else { [IO.File]::Move($tmp, $preference) }
        $written = $true
        $last = Read-Recorder
        Test-Request $last
        if ($target.HasExited -or $last.Ready -ne $before.Ready -or $last.Phase -ne $before.Phase) {
            Stop-Request '采集端已变化，请刷新后重试。'
        }
        $target.Kill()
        $timer = [Diagnostics.Stopwatch]::StartNew()
        while ($timer.Elapsed.TotalSeconds -lt 80) {
            Start-Sleep -Milliseconds 500
            $current = Read-Recorder
            if (!$current -or $current.Id -eq $ExpectedPid -or $current.Ready -eq $before.Ready) { continue }
            if ($current.Model -ne $Model) { Stop-Request '新采集端加载了其他模型，已撤销设置。请核对运行状态。' }
            $verified = $true
            return "已重启，当前为 $($names[$current.Model]) · $($current.Device) $($current.Precision)"
        }
        Stop-Request '未等到新采集端就绪，已撤销设置。请查看语音状态。'
    } finally {
        $target.Dispose()
        if ($written -and !$verified) {
            if ([IO.File]::Exists($backup)) { [IO.File]::Replace($backup, $preference, $tmp) }
            else { [IO.File]::Delete($preference) }
        }
        [IO.File]::Delete($tmp)
        if ($verified) { [IO.File]::Delete($backup) }
    }
}

$owned = $false
$mutex = $null
$ok = $false
try {
    if ($menu) {
        $Channel = (Get-Chat).Channel
        $state = Read-Recorder
        if (!$state) { Stop-Request '没有可用的监控数据，请检查 Workspace 和 BBDK 版本或等待采集端就绪。' }
        $ExpectedPid = $state.Id
        $StartedAt = $state.Started
        Write-Host "BBDK 语音服务 · $($phases[$state.Phase])"
        Write-Host "$($names[$state.Model]) · $($state.Device) $($state.Precision)"
        Write-Host '1  重启语音采集'
        Write-Host '2  切换到 Whisper Small 并重启'
        Write-Host '3  切换到 Whisper Large V3 Turbo 并重启'
        Write-Host '0  退出'
        switch (Read-Host '请输入编号') {
            '0' { return }
            '1' { $Model = $state.Model }
            '2' { $Model = 'small' }
            '3' { $Model = 'large-v3-turbo' }
            default { Stop-Request '编号无效，未更改设置。' }
        }
        if ($state.Phase -in 'draft','unconfirmed') {
            if ((Read-Host '重启将清空未发送或未确认的语音。确认已保存并继续？输入 Y 确认') -ne 'Y') { return }
            $AllowDraft = $true
        }
        Write-Host '正在检查采集端。请等到重启完成再说话。'
    } elseif (!$PSBoundParameters.ContainsKey('StartedAt') -or !$ExpectedPid -or
              $Model -cnotin 'small','large-v3-turbo' -or $Channel -notmatch '^[0-9a-f-]{36}$' -or $args.Count) {
        Stop-Request '管理参数无效，请重新打开语音服务。'
    }
    $Channel = ([guid]$Channel).ToString()
    $mutex = [Threading.Mutex]::new($false, 'Local\BBDK.ManageCapture')
    try { $owned = $mutex.WaitOne(0) } catch [Threading.AbandonedMutexException] { $owned = $true }
    if (!$owned) { Stop-Request '另一个重启操作尚未完成，请稍候。' }
    $message = Restart-Recorder
    $ok = $true
} catch {
    $message = '无法完成操作，请检查 BBDK 安装和 Workspace 连接。'
    if ($_.Exception.Message.StartsWith('BBDK: ')) { $message = $_.Exception.Message.Substring(6) }
} finally {
    if ($owned) { $mutex.ReleaseMutex() }
    if ($mutex) { $mutex.Dispose() }
}
if ($menu) { Write-Host $message; [void](Read-Host '按回车关闭') }
else { [pscustomobject]@{ok=$ok; message=$message} | ConvertTo-Json -Compress }
