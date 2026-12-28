[CmdletBinding()]
param(
    [switch]$Arm,
    [Parameter(Mandatory = $true)][int]$MainPid,
    [Parameter(Mandatory = $true)][long]$MainStartFileTimeUtc,
    [Parameter(Mandatory = $true)][string]$ExePath,
    [string]$DshHome = '',
    [ValidateRange(0, 600)][int]$RelaunchDelaySeconds = 2,
    [ValidateRange(5, 600)][int]$VerifyTimeoutSeconds = 90,
    [ValidateRange(1, 86400)][int]$WaitTimeoutSeconds = 1800,
    [ValidateSet(0)][int]$ForceAfterSeconds = 0,
    [ValidateRange(0, 86400)][int]$CooldownSeconds = 300,
    [ValidateRange(1, 2)][int]$MaxRelaunchAttempts = 2,
    [ValidateRange(1, 60)][int]$RetryDelaySeconds = 5,
    [string]$LogDirectory = (Join-Path $env:LOCALAPPDATA 'DSH-PluginAutoRestart'),
    [switch]$NoNotification,
    [string]$RunId = '',
    [string]$CancelFile = '',
    [switch]$ForceAfterIdle,
    [string]$GoFile = '',
    [string]$AbortFile = ''
)

# 默认 wait-only：只等待用户通过官方入口退出 DSH，不结束任何进程。
# -ForceAfterIdle 是单独 opt-in 的受控强制路径：只在有效一次性 go 信号到达、
# Host/身份/树快照最终复核通过后，按子进程到根的顺序结束本实例树；任何不确定
# 或失败都不拉起、不循环。旧 ForceAfterSeconds 仅为兼容保留并固定为 0。
# 自动拉起最多尝试 MaxRelaunchAttempts（默认 2 = 首次 + 一次重试），绝不循环。
# 两次尝试都失败后必须由用户手动打开 DSH；冷却状态会阻止立即重新挂 watchdog。
# dsh-supervisor-lite 插件副本：默认 wait-only；仅显式 -ForceAfterIdle
# 才进入受控强杀路径（占位符 ForceAfterSeconds 仍固定为 0）。支持可选 -RunId
# （事件/状态关联）和 -CancelFile（等待循环与每次拉起前检查，存在标记时静默
# 退出）。就绪事件在互斥量、冷却、目标身份检查通过之后发布。

if (-not $Arm) {
    Write-Output '未带 -Arm，未执行任何操作。请先由 Start-DshRelaunchWatchdog.ps1 装配。'
    exit 2
}

$ErrorActionPreference = 'Stop'
if ($ForceAfterSeconds -ne 0) { throw 'ForceAfterSeconds 必须为 0；受控强杀仅由 -ForceAfterIdle 路径启用。' }
if ($WaitTimeoutSeconds -le 0) { throw 'WaitTimeoutSeconds 必须为正数。' }
if (-not [string]::IsNullOrWhiteSpace($RunId) -and $RunId -notmatch '^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$') { throw 'RunId 格式无效。' }
if (-not [string]::IsNullOrWhiteSpace($CancelFile)) {
    if (-not [IO.Path]::IsPathRooted($CancelFile)) { throw 'CancelFile 必须是绝对路径。' }
    $CancelFile = [IO.Path]::GetFullPath($CancelFile)
}
if ($ForceAfterIdle) {
    if ([string]::IsNullOrWhiteSpace($RunId)) { throw 'ForceAfterIdle 需要显式 RunId。' }
    if ([string]::IsNullOrWhiteSpace($GoFile) -or -not [IO.Path]::IsPathRooted($GoFile)) { throw 'GoFile 必须是绝对路径。' }
    if ([string]::IsNullOrWhiteSpace($AbortFile) -or -not [IO.Path]::IsPathRooted($AbortFile)) { throw 'AbortFile 必须是绝对路径。' }
    $GoFile = [IO.Path]::GetFullPath($GoFile)
    $AbortFile = [IO.Path]::GetFullPath($AbortFile)
    if ([string]::Equals($GoFile, $AbortFile, [StringComparison]::OrdinalIgnoreCase)) { throw 'GoFile 与 AbortFile 不能相同。' }
} else {
    if (-not [string]::IsNullOrWhiteSpace($GoFile) -or -not [string]::IsNullOrWhiteSpace($AbortFile)) {
        throw 'GoFile/AbortFile 只能在 ForceAfterIdle 下提供。'
    }
}
$WatchdogMode = if ($ForceAfterIdle) { 'controlled-idle-force' } else { 'wait-only' }
$script:ForceActionStarted = $false
$script:ForceSignalAccepted = $false
$script:ForceDisabledReason = ''
$ExePath = [IO.Path]::GetFullPath($ExePath)
$LogDirectory = [IO.Path]::GetFullPath($LogDirectory).TrimEnd('\')
$installDirectory = Split-Path -Parent $ExePath
if (-not (Test-Path -LiteralPath $ExePath -PathType Leaf)) {
    throw "DSH 可执行文件不存在：$ExePath"
}
if (-not (Test-Path -LiteralPath $LogDirectory)) {
    New-Item -ItemType Directory -Path $LogDirectory -Force | Out-Null
}
$logFile = Join-Path $LogDirectory 'watchdog.jsonl'
$stateFile = Join-Path $LogDirectory 'state.json'
$diagnosticsDirectory = Join-Path $LogDirectory 'diagnostics'
$lockFilePath = Join-Path $env:APPDATA '@deepseek-ai\dsh-desktop\lockfile'
$defaultDshHome = [IO.Path]::GetFullPath((Join-Path $HOME '.dsh')).TrimEnd('\')

function Write-WatchdogEvent {
    param(
        [Parameter(Mandatory = $true)][string]$Event,
        [System.Collections.IDictionary]$Data = @{}
    )
    $record = [ordered]@{
        utc = [DateTime]::UtcNow.ToString('o')
        pid = $PID
        event = $Event
        mainPid = $MainPid
    }
    if (-not [string]::IsNullOrWhiteSpace($RunId)) { $record['runId'] = $RunId }
    foreach ($key in $Data.Keys) { $record[$key] = $Data[$key] }
    Add-Content -LiteralPath $logFile -Value ($record | ConvertTo-Json -Compress -Depth 6) -Encoding utf8
}

function Test-CancelRequested {
    if ([string]::IsNullOrWhiteSpace($CancelFile)) { return $false }
    return Test-Path -LiteralPath $CancelFile
}

function Exit-IfCancelled {
    # 受控强杀一方写下 termination_started 后，取消/中止不再生效，避免强杀到
    # 一半的 DSH 既不继续也不重开。终止失败走独立的无重试失败路径。
    if ($script:ForceActionStarted) { return }
    if (Test-CancelRequested) {
        Write-WatchdogEvent 'cancelled_by_request'
        exit 7
    }
}

function Read-WatchdogState {
    if (-not (Test-Path -LiteralPath $stateFile -PathType Leaf)) { return $null }
    try {
        return Get-Content -LiteralPath $stateFile -Raw -Encoding utf8 | ConvertFrom-Json
    } catch {
        Write-WatchdogEvent 'state_read_failed' @{ error = $_.Exception.Message }
        return $null
    }
}

function Write-WatchdogState {
    param([Parameter(Mandatory = $true)][System.Collections.IDictionary]$State)
    $temporary = Join-Path $LogDirectory ("state.{0}.tmp" -f $PID)
    [IO.File]::WriteAllText($temporary, ($State | ConvertTo-Json -Depth 6), [Text.UTF8Encoding]::new($false))
    Move-Item -LiteralPath $temporary -Destination $stateFile -Force
}

function Remove-ProcessEnvVar {
    param([Parameter(Mandatory = $true)][string]$Name)
    if ($null -eq [Environment]::GetEnvironmentVariable($Name, 'Process')) { return $true }
    # PowerShell 会把传给 .NET string 参数的 $null 绑定成空字符串；那只是把变量设成 ""，不是删除。
    # 真正删除要传 [NullString]::Value；若仍未删除，再用 PowerShell 的 Env provider 兜底。
    [Environment]::SetEnvironmentVariable($Name, [NullString]::Value, 'Process')
    if ($null -ne [Environment]::GetEnvironmentVariable($Name, 'Process')) {
        try { Remove-Item -LiteralPath ("Env:\" + $Name) -ErrorAction Stop } catch {}
    }
    return $null -eq [Environment]::GetEnvironmentVariable($Name, 'Process')
}

function Show-FailureNotice {
    param(
        [Parameter(Mandatory = $true)][string]$Message,
        [string]$Reason = ''
    )
    $willNotify = (-not $NoNotification) -and [Environment]::UserInteractive
    Write-WatchdogEvent 'failure_notice_attempted' @{
        reason = $Reason
        interactive = [Environment]::UserInteractive
        notify = $willNotify
        message = $Message
    }
    if (-not $willNotify) {
        Write-WatchdogEvent 'failure_notice_skipped'
        return
    }
    try {
        Add-Type -AssemblyName System.Windows.Forms
        $text = "$Message`n`nDSH 自动重启日志：$logFile"
        [System.Windows.Forms.MessageBox]::Show(
            $text,
            'DSH 自动重启失败',
            [System.Windows.Forms.MessageBoxButtons]::OK,
            [System.Windows.Forms.MessageBoxIcon]::Warning
        ) | Out-Null
        Write-WatchdogEvent 'failure_notice_closed'
    } catch {
        Write-WatchdogEvent 'failure_notice_failed' @{ error = $_.Exception.Message }
    }
}

function Test-DshExePath {
    param($Process)
    return [string]::Equals([string]$Process.Path, $ExePath, [StringComparison]::OrdinalIgnoreCase)
}

function Test-TargetIdentity {
    param([System.Diagnostics.Process]$Process)
    try {
        if ($Process.HasExited) { return $false }
        if (-not (Test-DshExePath $Process)) { return $false }
        return $Process.StartTime.ToFileTimeUtc() -eq $MainStartFileTimeUtc
    } catch {
        return $false
    }
}

function Get-DshProcesses {
    $leaf = Split-Path -Leaf $ExePath
    $wqlName = $leaf.Replace("'", "''")
    @(Get-CimInstance Win32_Process -Filter "Name='$wqlName'" -ErrorAction SilentlyContinue |
        Where-Object {
            $_.ExecutablePath -and
            [string]::Equals([string]$_.ExecutablePath, $ExePath, [StringComparison]::OrdinalIgnoreCase)
        })
}

function Get-DshSnapshot {
    $snapshot = @{}
    foreach ($item in Get-DshProcesses) {
        try {
            $process = Get-Process -Id ([int]$item.ProcessId) -ErrorAction Stop
            $snapshot[[string]$item.ProcessId] = $process.StartTime.ToFileTimeUtc()
        } catch {
            # 进程可能在枚举与读取启动时间之间退出，无需保留。
        }
    }
    return $snapshot
}

function Test-SnapshotProcessAlive {
    param([string]$Id, [long]$StartFileTimeUtc)
    try {
        $process = Get-Process -Id ([int]$Id) -ErrorAction Stop
        return (-not $process.HasExited) -and
            (Test-DshExePath $process) -and
            ($process.StartTime.ToFileTimeUtc() -eq $StartFileTimeUtc)
    } catch {
        return $false
    }
}

function Get-DshRootCandidates {
    @(Get-DshProcesses | Where-Object {
        $line = [string]$_.CommandLine
        ($line -notmatch '--type=|--expose-internals|\\runner\.js|--inspect=')
    })
}

function Get-LockfileSnapshot {
    try {
        $item = Get-Item -LiteralPath $lockFilePath -ErrorAction Stop
        return [ordered]@{
            path = $lockFilePath
            exists = $true
            length = $item.Length
            lastWriteUtc = $item.LastWriteTimeUtc.ToString('o')
        }
    } catch {
        return [ordered]@{ path = $lockFilePath; exists = $false }
    }
}

function Test-Cooldown {
    if ($CooldownSeconds -le 0) { return $false }
    $state = Read-WatchdogState
    if ($null -eq $state -or [string]::IsNullOrWhiteSpace([string]$state.lastAttemptUtc)) { return $false }
    try {
        $last = [DateTimeOffset]::Parse([string]$state.lastAttemptUtc).UtcDateTime
        return ([DateTime]::UtcNow - $last).TotalSeconds -lt $CooldownSeconds
    } catch {
        Write-WatchdogEvent 'cooldown_parse_failed' @{ raw = [string]$state.lastAttemptUtc }
        return $false
    }
}

function Enter-ProcessMutex {
    $mutex = [Threading.Mutex]::new($false, 'Local\DSH-PluginAutoRestart-Watchdog')
    try {
        $owned = $mutex.WaitOne(0)
    } catch [Threading.AbandonedMutexException] {
        $owned = $true
    }
    return @{ Mutex = $mutex; Owned = $owned }
}

function Save-RelaunchState {
    param(
        [Parameter(Mandatory = $true)][DateTime]$StartedUtc,
        [Parameter(Mandatory = $true)][string]$Outcome,
        $Attempts = @(),
        [switch]$Finished
    )
    $list = @($Attempts)
    $state = [ordered]@{
        lastExePath = $ExePath
        lastWatchdogPid = $PID
        lastMainPid = $MainPid
        lastAttemptUtc = $StartedUtc.ToString('o')
        lastOutcome = $Outcome
        attempts = $list
    }
    if (-not [string]::IsNullOrWhiteSpace($RunId)) { $state['runId'] = $RunId }
    if ($Finished) { $state['lastFinishedUtc'] = [DateTime]::UtcNow.ToString('o') }
    if ($list.Count -gt 0) {
        $last = $list[$list.Count - 1]
        if ($last.Contains('pid')) { $state['lastNewPid'] = $last['pid'] }
        if ($last.Contains('exitCode')) { $state['lastExitCode'] = $last['exitCode'] }
    }
    Write-WatchdogState $state
}

function Get-AttemptSummary {
    param([Parameter(Mandatory = $true)][System.Collections.IDictionary]$Attempt)
    $number = $Attempt['attempt']
    $kindText = if ($Attempt['kind'] -eq 'explorer') { 'Explorer 重试（模拟手动启动）' } else { '直接拉起（重定向 stdout/stderr）' }
    $pidText = if ($null -ne $Attempt['pid']) { "PID $($Attempt['pid'])" } else { '未取得 PID' }
    $diagnostic = $Attempt['diagnosticFile']
    switch ($Attempt['outcome']) {
        'new_process_exited' {
            $suffix = if ($null -ne $Attempt['exitCode']) { "退出码 $($Attempt['exitCode'])" } else { '未取得退出码' }
            $text = "第 $number 次（$kindText）：$pidText 在窗口出现前退出（$suffix）"
            if ($diagnostic) { $text += "；DSH 诊断文件：$diagnostic" }
            if ($Attempt['stderrLog']) { $text += "；stderr：$($Attempt['stderrLog'])" }
            $text += "；事件日志：$logFile"
            return $text
        }
        'exited_after_window' {
            $suffix = if ($null -ne $Attempt['exitCode']) { "退出码 $($Attempt['exitCode'])" } else { '未取得退出码' }
            return "第 $number 次（$kindText）：$pidText 的主窗口出现后 2 秒内又退出（$suffix）；事件日志：$logFile"
        }
        'window_not_seen' {
            return "第 $number 次（$kindText）：$pidText 在 $VerifyTimeoutSeconds 秒内没有出现带标题的主窗口，进程仍在运行（未强杀）；事件日志：$logFile"
        }
        'explorer_retry_no_process' {
            return "第 $number 次（Explorer 重试）：提交后没有发现新的 DSH 主进程；事件日志：$logFile"
        }
        'start_failed' {
            return "第 $number 次（$kindText）：未能创建进程（$($Attempt['error'])）；事件日志：$logFile"
        }
        'attempt_error' {
            return "第 $number 次（$kindText）：拉起后的观测过程出错（$($Attempt['error'])）；事件日志：$logFile"
        }
        default {
            return "第 $number 次（$kindText）：结果 $($Attempt['outcome'])；事件日志：$logFile"
        }
    }
}

function Invoke-CapturedAttempt {
    param(
        [Parameter(Mandatory = $true)][int]$AttemptNumber,
        [Parameter(Mandatory = $true)][string]$FileStamp
    )
    $stdoutFile = Join-Path $diagnosticsDirectory ("attempt-$AttemptNumber-$FileStamp.stdout.log")
    $stderrFile = Join-Path $diagnosticsDirectory ("attempt-$AttemptNumber-$FileStamp.stderr.log")
    $diagnosticFile = Join-Path $diagnosticsDirectory ("attempt-$AttemptNumber-$FileStamp.dsh-main-diagnostic.log")
    $attempt = [ordered]@{
        attempt = $AttemptNumber
        kind = 'captured'
        startedUtc = [DateTime]::UtcNow.ToString('o')
        pid = $null
        outcome = 'start_failed'
        exitCode = $null
        stillAlive = $false
        windowSeen = $false
        stdoutLog = $stdoutFile
        stderrLog = $stderrFile
        diagnosticFile = $diagnosticFile
    }
    $env:DSH_DESKTOP_DIAGNOSTIC_FILE = $diagnosticFile
    $process = $null
    try {
        try {
            $process = Start-Process -FilePath $ExePath -WorkingDirectory $installDirectory `
                -RedirectStandardOutput $stdoutFile -RedirectStandardError $stderrFile -PassThru -ErrorAction Stop
        } catch {
            $attempt['error'] = $_.Exception.Message
            $attempt['finishedUtc'] = [DateTime]::UtcNow.ToString('o')
            return $attempt
        }
        try { $null = $process.Handle } catch {}
        $attempt['pid'] = $process.Id
        Write-WatchdogEvent 'relaunch_attempt_started' @{
            attempt = $AttemptNumber; kind = 'captured'; newPid = $process.Id
            stdoutLog = $stdoutFile; stderrLog = $stderrFile; diagnosticFile = $diagnosticFile
            lockfile = (Get-LockfileSnapshot)
        }
        $verifyDeadline = [DateTime]::UtcNow.AddSeconds($VerifyTimeoutSeconds)
        $timedOut = $false
        $windowSeen = $false
        try {
            while ($true) {
                if ($process.WaitForExit(200)) { break }
                $process.Refresh()
                if ($process.MainWindowHandle -ne [IntPtr]::Zero -and -not [string]::IsNullOrWhiteSpace($process.MainWindowTitle)) {
                    $windowSeen = $true
                    break
                }
                if ([DateTime]::UtcNow -ge $verifyDeadline) {
                    $timedOut = $true
                    break
                }
            }
            $attempt['windowSeen'] = $windowSeen
            if ($windowSeen) {
                Start-Sleep -Seconds 2
                $process.Refresh()
                if (-not $process.HasExited) {
                    $attempt['outcome'] = 'verified'
                    $attempt['stillAlive'] = $true
                } else {
                    $attempt['outcome'] = 'exited_after_window'
                }
            } elseif ($timedOut) {
                $process.Refresh()
                if ($process.HasExited) { $attempt['outcome'] = 'new_process_exited' } else { $attempt['outcome'] = 'window_not_seen' }
            } else {
                $attempt['outcome'] = 'new_process_exited'
            }
            if ($process.HasExited) {
                try {
                    $process.WaitForExit()
                    $attempt['exitCode'] = $process.ExitCode
                } catch {
                    $attempt['exitCodeError'] = $_.Exception.Message
                }
            }
            $process.Refresh()
            $attempt['stillAlive'] = -not $process.HasExited
        } catch {
            $attempt['error'] = $_.Exception.Message
            $attempt['outcome'] = 'attempt_error'
        } finally {
            try { $process.Dispose() } catch {}
        }
    } finally {
        foreach ($key in @('stdoutLog', 'stderrLog', 'diagnosticFile')) {
            $pathValue = $attempt[$key]
            $bytes = $null
            if ($pathValue -and (Test-Path -LiteralPath $pathValue -PathType Leaf)) {
                try { $bytes = (Get-Item -LiteralPath $pathValue -ErrorAction Stop).Length } catch {}
            }
            $attempt[[string]$key + 'Bytes'] = $bytes
        }
        $attempt['finishedUtc'] = [DateTime]::UtcNow.ToString('o')
        Write-WatchdogEvent 'relaunch_attempt_finished' @{
            attempt = $AttemptNumber; kind = 'captured'; newPid = $attempt['pid']; outcome = $attempt['outcome']
            exitCode = $attempt['exitCode']; stillAlive = $attempt['stillAlive']; windowSeen = $attempt['windowSeen']
            stdoutBytes = $attempt['stdoutLogBytes']; stderrBytes = $attempt['stderrLogBytes']
            diagnosticBytes = $attempt['diagnosticFileBytes']
            stdoutLog = $stdoutFile; stderrLog = $stderrFile; diagnosticFile = $diagnosticFile
            error = if ($attempt.Contains('error')) { $attempt['error'] } else { $null }
        }
    }
    return $attempt
}

function Invoke-ExplorerAttempt {
    param([Parameter(Mandatory = $true)][int]$AttemptNumber)
    $attempt = [ordered]@{
        attempt = $AttemptNumber
        kind = 'explorer'
        startedUtc = [DateTime]::UtcNow.ToString('o')
        pid = $null
        outcome = 'explorer_retry_no_process'
        exitCode = $null
        stillAlive = $false
        windowSeen = $false
    }
    $beforeRootPids = @(Get-DshRootCandidates | ForEach-Object { [int]$_.ProcessId })
    Write-WatchdogEvent 'relaunch_attempt_started' @{
        attempt = $AttemptNumber; kind = 'explorer'; beforeRootPids = $beforeRootPids; lockfile = (Get-LockfileSnapshot)
    }
    try {
        $explorerExe = Join-Path $env:SystemRoot 'explorer.exe'
        $null = Start-Process -FilePath $explorerExe -ArgumentList ('"' + $ExePath + '"') -PassThru -ErrorAction Stop
    } catch {
        $attempt['outcome'] = 'start_failed'
        $attempt['error'] = $_.Exception.Message
        $attempt['finishedUtc'] = [DateTime]::UtcNow.ToString('o')
        Write-WatchdogEvent 'relaunch_attempt_finished' @{ attempt = $AttemptNumber; kind = 'explorer'; outcome = 'start_failed'; error = $_.Exception.Message }
        return $attempt
    }

    $rootDeadline = [DateTime]::UtcNow.AddSeconds([Math]::Min(30, $VerifyTimeoutSeconds))
    $newRoot = $null
    while ([DateTime]::UtcNow -lt $rootDeadline) {
        try {
            foreach ($candidate in @(Get-DshRootCandidates)) {
                if ($beforeRootPids -notcontains [int]$candidate.ProcessId) { $newRoot = $candidate; break }
            }
        } catch {
            $newRoot = $null
        }
        if ($null -ne $newRoot) { break }
        Start-Sleep -Milliseconds 300
    }
    if ($null -eq $newRoot) {
        $attempt['finishedUtc'] = [DateTime]::UtcNow.ToString('o')
        Write-WatchdogEvent 'relaunch_attempt_finished' @{ attempt = $AttemptNumber; kind = 'explorer'; outcome = 'explorer_retry_no_process'; lockfile = (Get-LockfileSnapshot) }
        return $attempt
    }

    $observedPid = [int]$newRoot.ProcessId
    $attempt['pid'] = $observedPid
    Write-WatchdogEvent 'explorer_retry_root_observed' @{ attempt = $AttemptNumber; newPid = $observedPid }
    $verifyDeadline = [DateTime]::UtcNow.AddSeconds($VerifyTimeoutSeconds)
    $timedOut = $false
    $windowSeen = $false
    while ($true) {
        $process = Get-Process -Id $observedPid -ErrorAction SilentlyContinue
        if ($null -eq $process) { break }
        $process.Refresh()
        if ($process.MainWindowHandle -ne [IntPtr]::Zero -and -not [string]::IsNullOrWhiteSpace($process.MainWindowTitle)) {
            $windowSeen = $true
            break
        }
        if ([DateTime]::UtcNow -ge $verifyDeadline) {
            $timedOut = $true
            break
        }
        Start-Sleep -Milliseconds 500
    }
    $attempt['windowSeen'] = $windowSeen
    if ($windowSeen) {
        Start-Sleep -Seconds 2
        $alive = Get-Process -Id $observedPid -ErrorAction SilentlyContinue
        if ($null -ne $alive) {
            $attempt['outcome'] = 'verified'
            $attempt['stillAlive'] = $true
        } else {
            $attempt['outcome'] = 'exited_after_window'
        }
    } elseif ($timedOut) {
        $alive = Get-Process -Id $observedPid -ErrorAction SilentlyContinue
        $attempt['outcome'] = if ($null -ne $alive) { 'window_not_seen' } else { 'new_process_exited' }
    } else {
        $attempt['outcome'] = 'new_process_exited'
    }
    $alive = Get-Process -Id $observedPid -ErrorAction SilentlyContinue
    $attempt['stillAlive'] = $null -ne $alive
    $attempt['finishedUtc'] = [DateTime]::UtcNow.ToString('o')
    Write-WatchdogEvent 'relaunch_attempt_finished' @{
        attempt = $AttemptNumber; kind = 'explorer'; newPid = $observedPid; outcome = $attempt['outcome']
        stillAlive = $attempt['stillAlive']; windowSeen = $windowSeen
    }
    return $attempt
}

function Get-UnixTimeMs {
    return [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
}

function ConvertTo-StrictInt64 {
    param($Value, [Parameter(Mandatory = $true)][string]$Field)
    if ($null -eq $Value -or $Value -is [string] -or $Value -is [bool]) { throw "force_go_${Field}_invalid" }
    if ($Value -is [double] -or $Value -is [single] -or $Value -is [decimal]) {
        if ([Math]::Floor([double]$Value) -ne [double]$Value) { throw "force_go_${Field}_invalid" }
    }
    try { return [long]$Value } catch { throw "force_go_${Field}_invalid" }
}

function Test-ForceAbortRequested {
    if (-not $ForceAfterIdle -or [string]::IsNullOrWhiteSpace($AbortFile)) { return $false }
    return Test-Path -LiteralPath $AbortFile
}

function Disable-ControlledForce {
    param(
        [Parameter(Mandatory = $true)][string]$Reason,
        [string]$Detail = ''
    )
    if (-not $ForceAfterIdle -or -not [string]::IsNullOrWhiteSpace($script:ForceDisabledReason)) { return }
    $script:ForceDisabledReason = $Reason
    Write-WatchdogEvent 'force_aborted' @{
        reason = $Reason
        detail = if ([string]::IsNullOrWhiteSpace($Detail)) { $null } else { $Detail }
        mode = 'controlled-idle-force'
        fallback = 'wait-only'
    }
}

function Read-StrictForceGo {
    param([Parameter(Mandatory = $true)][string]$Path)
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { throw 'force_go_missing' }
    try { $item = Get-Item -LiteralPath $Path -ErrorAction Stop } catch { throw 'force_go_unreadable' }
    if ($item.Length -le 0 -or $item.Length -gt 4096) { throw 'force_go_size_invalid' }
    try { $raw = Get-Content -LiteralPath $Path -Raw -Encoding utf8 -ErrorAction Stop | ConvertFrom-Json -Depth 8 -ErrorAction Stop } catch {
        throw 'force_go_json_invalid'
    }
    if ($null -eq $raw -or $raw -is [array] -or $raw -is [string] -or $raw -is [ValueType]) { throw 'force_go_object_invalid' }
    $allowed = @('version','runId','requestId','mainPid','mainStartFileTimeUtc','sourceHostPid','createdAt','notBefore','expiresAt')
    $names = @($raw.PSObject.Properties.Name)
    foreach ($name in $names) {
        if ($allowed -notcontains $name) { throw 'force_go_unknown_field' }
    }
    foreach ($required in @('version','runId','requestId','mainPid','mainStartFileTimeUtc','createdAt','notBefore','expiresAt')) {
        if ($names -notcontains $required) { throw "force_go_missing_${required}" }
    }
    $version = ConvertTo-StrictInt64 -Value $raw.version -Field 'version'
    if ($version -ne 1) { throw 'force_go_version_invalid' }
    if ($raw.runId -isnot [string] -or $raw.runId -notmatch '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$') { throw 'force_go_runid_invalid' }
    if ($raw.runId -cne $RunId) { throw 'force_go_runid_mismatch' }
    if ($raw.requestId -isnot [string] -or $raw.requestId -cne ("dsh-restart-wake:" + $RunId)) { throw 'force_go_requestid_mismatch' }
    $mainPidValue = ConvertTo-StrictInt64 -Value $raw.mainPid -Field 'mainpid'
    if ($mainPidValue -ne [long]$MainPid) { throw 'force_go_mainpid_mismatch' }
    if ($raw.mainStartFileTimeUtc -isnot [string] -or $raw.mainStartFileTimeUtc -cne [string]$MainStartFileTimeUtc) { throw 'force_go_start_mismatch' }
    $sourceHostPidValue = $null
    if ($names -contains 'sourceHostPid' -and $null -ne $raw.sourceHostPid) {
        $sourceHostPidValue = ConvertTo-StrictInt64 -Value $raw.sourceHostPid -Field 'sourcehostpid'
        if ($sourceHostPidValue -le 0 -or $sourceHostPidValue -gt 2147483647) { throw 'force_go_sourcehostpid_invalid' }
    }
    $createdAt = ConvertTo-StrictInt64 -Value $raw.createdAt -Field 'createdat'
    $notBefore = ConvertTo-StrictInt64 -Value $raw.notBefore -Field 'notbefore'
    $expiresAt = ConvertTo-StrictInt64 -Value $raw.expiresAt -Field 'expiresat'
    if ($createdAt -le 0 -or $notBefore -le 0 -or $expiresAt -le 0) { throw 'force_go_timestamp_invalid' }
    if (-not ($createdAt -le $notBefore -and $notBefore -lt $expiresAt)) { throw 'force_go_timestamp_order_invalid' }
    if (($notBefore - $createdAt) -gt 30000) { throw 'force_go_settle_too_long' }
    if (($expiresAt - $notBefore) -gt 60000) { throw 'force_go_ttl_too_long' }
    $nowMs = Get-UnixTimeMs
    if ($createdAt -gt ($nowMs + 5000)) { throw 'force_go_created_in_future' }
    return [pscustomobject]@{
        runId = $raw.runId
        requestId = $raw.requestId
        mainPid = [int]$mainPidValue
        mainStartFileTimeUtc = $raw.mainStartFileTimeUtc
        sourceHostPid = if ($null -eq $sourceHostPidValue) { $null } else { [int]$sourceHostPidValue }
        createdAt = $createdAt
        notBefore = $notBefore
        expiresAt = $expiresAt
    }
}

function Get-TargetTreeSnapshot {
    param([Parameter(Mandatory = $true)][System.Diagnostics.Process]$RootProcess)
    $rootPid = [int]$RootProcess.Id
    $all = @(Get-CimInstance Win32_Process -ErrorAction Stop)
    $byParent = @{}
    $byId = @{}
    foreach ($entry in $all) {
        $entryPid = [int]$entry.ProcessId
        $entryParent = [int]$entry.ParentProcessId
        $byId[$entryPid] = $entry
        if (-not $byParent.ContainsKey($entryParent)) {
            $byParent[$entryParent] = [System.Collections.ArrayList]::new()
        }
        [void]$byParent[$entryParent].Add($entry)
    }
    if (-not $byId.ContainsKey($rootPid)) { throw 'tree_root_missing' }

    # The watchdog, its ancestors, and process entries that look like watchdog
    # wrappers are never part of the target tree and their branches are skipped.
    $protected = [System.Collections.Generic.HashSet[int]]::new()
    $walkPid = $PID
    for ($depth = 0; $depth -lt 32 -and $walkPid -gt 0; $depth++) {
        if (-not $protected.Add($walkPid)) { break }
        if (-not $byId.ContainsKey($walkPid)) { break }
        $walkPid = [int]$byId[$walkPid].ParentProcessId
    }
    [void]$protected.Add([int]$PID)

    $items = [System.Collections.ArrayList]::new()
    $seen = [System.Collections.Generic.HashSet[int]]::new()
    $queue = [System.Collections.ArrayList]::new()
    [void]$queue.Add(@{ cim = $byId[$rootPid]; depth = 0 })
    while ($queue.Count -gt 0) {
        $front = $queue[0]
        $queue.RemoveAt(0)
        $cim = $front.cim
        $itemPid = [int]$cim.ProcessId
        if ($protected.Contains($itemPid)) { continue }
        if (-not $seen.Add($itemPid)) { continue }
        $commandLine = [string]$cim.CommandLine
        if ($itemPid -ne $rootPid -and $commandLine -match 'DshRelaunchWatchdog\.ps1|Start-DshRelaunchWatchdog\.ps1') { continue }
        try { $process = Get-Process -Id $itemPid -ErrorAction Stop } catch { throw 'tree_process_vanished' }
        if ($process.HasExited) { throw 'tree_process_vanished' }
        try {
            $exe = [string]$process.Path
            $startFileTime = [string]$process.StartTime.ToFileTimeUtc()
        } catch {
            throw 'tree_process_identity_unavailable'
        }
        if ([string]::IsNullOrWhiteSpace($exe)) { throw 'tree_process_identity_unavailable' }
        if ($itemPid -eq $rootPid) {
            if (-not [string]::Equals($exe, $ExePath, [StringComparison]::OrdinalIgnoreCase) -or
                $startFileTime -cne [string]$MainStartFileTimeUtc) {
                throw 'tree_root_identity_mismatch'
            }
        }
        [void]$items.Add([pscustomobject]@{
            pid = $itemPid
            ppid = [int]$cim.ParentProcessId
            name = [string]$cim.Name
            exePath = $exe
            startFileTimeUtc = $startFileTime
            depth = [int]$front.depth
        })
        if ($byParent.ContainsKey($itemPid)) {
            foreach ($child in $byParent[$itemPid]) {
                # Child PIDs are mapped again when dequeued, which revalidates
                # both current path and current start time.
                [void]$queue.Add(@{ cim = $child; depth = ([int]$front.depth + 1) })
            }
        }
    }
    if ($items.Count -eq 0) { throw 'tree_empty' }
    return @($items.ToArray())
}

function Get-TreeSignature {
    param([Parameter(Mandatory = $true)][object[]]$Snapshot)
    return (@($Snapshot | Sort-Object pid | ForEach-Object {
        "$($_.pid)|$($_.ppid)|$($_.startFileTimeUtc)|$($_.exePath)"
    }) -join "`n")
}

function Get-StableTargetTree {
    param([Parameter(Mandatory = $true)][System.Diagnostics.Process]$RootProcess)
    for ($attempt = 0; $attempt -lt 3; $attempt++) {
        $first = @(Get-TargetTreeSnapshot -RootProcess $RootProcess)
        Start-Sleep -Milliseconds 150
        $second = @(Get-TargetTreeSnapshot -RootProcess $RootProcess)
        if ((Get-TreeSignature -Snapshot $first) -ceq (Get-TreeSignature -Snapshot $second)) {
            return $second
        }
    }
    throw 'tree_unstable'
}

function Test-ForceTargetAlive {
    $target = Get-Process -Id $MainPid -ErrorAction SilentlyContinue
    if ($null -eq $target) { return $null }
    if (-not (Test-TargetIdentity $target)) { return $null }
    return $target
}

function Get-ForceGoForAction {
    if (-not (Test-Path -LiteralPath $GoFile -PathType Leaf)) { return $null }
    $go = Read-StrictForceGo -Path $GoFile
    $nowMs = Get-UnixTimeMs
    if ($nowMs -gt $go.expiresAt) { throw 'force_go_expired' }
    if ($nowMs -lt $go.notBefore) { return 'not-before' }
    return $go
}

function Invoke-ControlledTermination {
    param([Parameter(Mandatory = $true)]$Go)

    # Final preflight immediately before publishing the start boundary. Any
    # cancel/abort/newer go/identity/host/tree uncertainty disables force and
    # leaves the wait-only fallback running without ending any process.
    if (Test-CancelRequested) { return @{ kind = 'cancelled' } }
    if (Test-ForceAbortRequested) { return @{ kind = 'aborted'; reason = 'abort-marker' } }
    $confirmedGo = Get-ForceGoForAction
    if ($null -eq $confirmedGo) { return @{ kind = 'waiting' } }
    if ($confirmedGo -eq 'not-before') { return @{ kind = 'waiting' } }
    $target = Test-ForceTargetAlive
    if ($null -eq $target) { return @{ kind = 'target-exited' } }
    if ($null -ne $confirmedGo.sourceHostPid) {
        $hostProcess = Get-Process -Id ([int]$confirmedGo.sourceHostPid) -ErrorAction SilentlyContinue
        if ($null -eq $hostProcess -or $hostProcess.HasExited) { return @{ kind = 'aborted'; reason = 'host-not-alive' } }
    }

    try { $snapshot = @(Get-StableTargetTree -RootProcess $target) } catch {
        return @{ kind = 'aborted'; reason = 'tree-unstable'; detail = $_.Exception.Message }
    }
    if ($null -ne $confirmedGo.sourceHostPid) {
        $hostInTree = @($snapshot | Where-Object { $_.pid -eq [int]$confirmedGo.sourceHostPid })
        if ($hostInTree.Count -eq 0) { return @{ kind = 'aborted'; reason = 'host-not-in-target-tree' } }
    }
    $rootInTree = @($snapshot | Where-Object { $_.pid -eq $MainPid })
    if ($rootInTree.Count -ne 1) { return @{ kind = 'aborted'; reason = 'root-not-in-target-tree' } }
    $signature = Get-TreeSignature -Snapshot $snapshot

    # Last check after snapshot construction, still before ForceActionStarted.
    if (Test-CancelRequested) { return @{ kind = 'cancelled' } }
    if (Test-ForceAbortRequested) { return @{ kind = 'aborted'; reason = 'abort-marker' } }
    $finalGo = Get-ForceGoForAction
    if ($null -eq $finalGo) { return @{ kind = 'waiting' } }
    if ($finalGo -eq 'not-before') { return @{ kind = 'waiting' } }
    $finalTarget = Test-ForceTargetAlive
    if ($null -eq $finalTarget) { return @{ kind = 'target-exited' } }
    if ($null -ne $finalGo.sourceHostPid) {
        $finalHost = Get-Process -Id ([int]$finalGo.sourceHostPid) -ErrorAction SilentlyContinue
        if ($null -eq $finalHost -or $finalHost.HasExited) { return @{ kind = 'aborted'; reason = 'host-not-alive' } }
    }
    try { $lastSnapshot = @(Get-TargetTreeSnapshot -RootProcess $finalTarget) } catch { return @{ kind = 'aborted'; reason = 'tree-changed-before-start' } }
    if ((Get-TreeSignature -Snapshot $lastSnapshot) -cne $signature) { return @{ kind = 'aborted'; reason = 'tree-changed-before-start' } }

    # From here on cancellation is ineffective by design. Publish the boundary
    # before the first kill; every failure below records termination_failed and
    # returns without relaunch.
    $script:ForceActionStarted = $true
    $ordered = @($snapshot | Sort-Object @{ Expression = { [int]$_.depth }; Descending = $true }, @{ Expression = { [int]$_.pid }; Descending = $true })
    $startedUtc = [DateTime]::UtcNow
    try {
        Write-WatchdogEvent 'termination_started' @{
            mode = 'controlled-idle-force'
            rootPid = $MainPid
            rootStartFileTimeUtc = [string]$MainStartFileTimeUtc
            sourceHostPid = $finalGo.sourceHostPid
            goCreatedAt = $finalGo.createdAt
            goNotBefore = $finalGo.notBefore
            goExpiresAt = $finalGo.expiresAt
            processCount = $ordered.Count
            processes = @($ordered | ForEach-Object {
                [ordered]@{
                    pid = [int]$_.pid; ppid = [int]$_.ppid; name = [string]$_.name
                    exePath = [string]$_.exePath; startFileTimeUtc = [string]$_.startFileTimeUtc
                    depth = [int]$_.depth
                }
            })
        }
    } catch {
        $script:ForceActionStarted = $false
        throw
    }

    $killed = [System.Collections.ArrayList]::new()
    $alreadyExited = [System.Collections.ArrayList]::new()
    $failure = $null
    foreach ($item in $ordered) {
        $process = Get-Process -Id ([int]$item.pid) -ErrorAction SilentlyContinue
        if ($null -eq $process) {
            [void]$alreadyExited.Add([int]$item.pid)
            continue
        }
        try {
            $process.Refresh()
            if ($process.HasExited) {
                [void]$alreadyExited.Add([int]$item.pid)
                continue
            }
            $actualExe = [string]$process.Path
            $actualStart = [string]$process.StartTime.ToFileTimeUtc()
        } catch {
            $failure = @{ reason = 'identity_check_unavailable'; pid = [int]$item.pid; error = $_.Exception.Message }
            break
        }
        if (-not [string]::Equals($actualExe, [string]$item.exePath, [StringComparison]::OrdinalIgnoreCase) -or
            $actualStart -cne [string]$item.startFileTimeUtc) {
            $failure = @{ reason = 'identity_mismatch'; pid = [int]$item.pid }
            break
        }
        try {
            $process.Kill()
            [void]$killed.Add([int]$item.pid)
        } catch {
            $failure = @{ reason = 'kill_failed'; pid = [int]$item.pid; error = $_.Exception.Message }
            break
        }
    }

    if ($null -eq $failure) {
        $exitDeadline = [DateTime]::UtcNow.AddSeconds(10)
        while ($true) {
            $stillAlive = @($ordered | Where-Object {
                Test-SnapshotProcessAlive -Id ([string]$_.pid) -StartFileTimeUtc ([long]$_.startFileTimeUtc)
            } | ForEach-Object { [int]$_.pid })
            if ($stillAlive.Count -eq 0) { break }
            if ([DateTime]::UtcNow -ge $exitDeadline) {
                $failure = @{ reason = 'process_lingered'; pids = $stillAlive }
                break
            }
            Start-Sleep -Milliseconds 100
        }
    }

    if ($null -ne $failure) {
        $failedData = [ordered]@{
            mode = 'controlled-idle-force'
            reason = [string]$failure.reason
            killedPids = @($killed.ToArray())
            alreadyExitedPids = @($alreadyExited.ToArray())
            requiredPids = @($ordered | ForEach-Object { [int]$_.pid })
        }
        if ($failure.ContainsKey('pid')) { $failedData['failedPid'] = [int]$failure.pid }
        if ($failure.ContainsKey('pids')) { $failedData['failedPids'] = @($failure.pids) }
        if ($failure.ContainsKey('error')) { $failedData['error'] = [string]$failure.error }
        Write-WatchdogEvent 'termination_failed' $failedData
        return @{ kind = 'failed'; reason = [string]$failure.reason }
    }

    Write-WatchdogEvent 'termination_completed' @{
        mode = 'controlled-idle-force'
        killedPids = @($killed.ToArray())
        alreadyExitedPids = @($alreadyExited.ToArray())
        processCount = $ordered.Count
        elapsedMs = [int](([DateTime]::UtcNow - $startedUtc).TotalMilliseconds)
    }
    return @{ kind = 'terminated' }
}

function Invoke-ForceLoopStep {
    if (-not $ForceAfterIdle -or -not [string]::IsNullOrWhiteSpace($script:ForceDisabledReason)) { return @{ kind = 'none' } }
    if (Test-ForceAbortRequested) {
        Disable-ControlledForce -Reason 'abort-marker'
        return @{ kind = 'aborted' }
    }
    if (-not (Test-Path -LiteralPath $GoFile -PathType Leaf)) { return @{ kind = 'waiting' } }
    try { $go = Read-StrictForceGo -Path $GoFile } catch {
        Disable-ControlledForce -Reason 'go-invalid' -Detail $_.Exception.Message
        return @{ kind = 'aborted' }
    }
    $nowMs = Get-UnixTimeMs
    if ($nowMs -gt $go.expiresAt) {
        Disable-ControlledForce -Reason 'go-expired'
        return @{ kind = 'aborted' }
    }
    if (-not $script:ForceSignalAccepted) {
        $script:ForceSignalAccepted = $true
        Write-WatchdogEvent 'force_signal_received' @{
            mode = 'controlled-idle-force'
            sourceHostPid = $go.sourceHostPid
            goCreatedAt = $go.createdAt
            goNotBefore = $go.notBefore
            goExpiresAt = $go.expiresAt
        }
    }
    if ($nowMs -lt $go.notBefore) { return @{ kind = 'waiting' } }
    try {
        $result = Invoke-ControlledTermination -Go $go
        if ($result.kind -eq 'aborted') {
            Disable-ControlledForce -Reason ([string]$result.reason) -Detail ([string]$result.detail)
            return @{ kind = 'aborted'; reason = [string]$result.reason }
        }
        if ($result.kind -eq 'target-exited') { return @{ kind = 'waiting' } }
        return $result
    } catch {
        Disable-ControlledForce -Reason 'preflight-error' -Detail $_.Exception.Message
        return @{ kind = 'aborted'; reason = 'preflight-error' }
    }
}

# 同一登录会话只允许一个 watchdog。用文件状态保留冷却时间，防止反复触发。
$mutexState = Enter-ProcessMutex
$exitCode = 0
try {
    if (-not $mutexState.Owned) {
        Write-WatchdogEvent 'watchdog_already_armed'
        $exitCode = 3
        exit $exitCode
    }

    $userDshHome = [Environment]::GetEnvironmentVariable('DSH_HOME', 'User')
    $machineDshHome = [Environment]::GetEnvironmentVariable('DSH_HOME', 'Machine')
    $userElectron = [Environment]::GetEnvironmentVariable('ELECTRON_RUN_AS_NODE', 'User')
    $machineElectron = [Environment]::GetEnvironmentVariable('ELECTRON_RUN_AS_NODE', 'Machine')
    $useExplorerRetry = [string]::IsNullOrWhiteSpace($DshHome) -or
        [string]::Equals([IO.Path]::GetFullPath($DshHome).TrimEnd('\'), $defaultDshHome, [StringComparison]::OrdinalIgnoreCase)
    if (-not [string]::IsNullOrWhiteSpace($userDshHome) -or -not [string]::IsNullOrWhiteSpace($machineDshHome)) {
        # Explorer 会用自己持有的用户环境；存在持久 DSH_HOME 时改成捕获拉起，保住调用方的 DSH_HOME。
        $useExplorerRetry = $false
    }
    if (-not [string]::IsNullOrWhiteSpace($userElectron) -or -not [string]::IsNullOrWhiteSpace($machineElectron)) {
        # Explorer 不会继承本进程已清理的环境；存在持久 ELECTRON_RUN_AS_NODE 时不能走 Explorer 重试。
        $useExplorerRetry = $false
    }

    if (Test-Cooldown) {
        Write-WatchdogEvent 'cooldown_blocked'
        $exitCode = 4
        exit $exitCode
    }

    $target = Get-Process -Id $MainPid -ErrorAction SilentlyContinue
    if ($null -ne $target -and -not (Test-TargetIdentity $target)) {
        Write-WatchdogEvent 'target_identity_mismatch'
        $exitCode = 2
        exit $exitCode
    }

    Exit-IfCancelled
    if ($null -eq $target) {
        Write-WatchdogEvent 'target_already_exited_at_arm'
        $exitCode = 2
        exit $exitCode
    }

    # 只有互斥量、冷却和目标身份检查全部通过后才发布 armed/ready。
    # 插件只把 ready 当作“watchdog 已就绪等待用户退出”的证据。
    Write-WatchdogEvent 'armed' @{
        exe = $ExePath
        startFileTimeUtc = [string]$MainStartFileTimeUtc
        mode = $WatchdogMode
        forceAfterIdle = [bool]$ForceAfterIdle
        forceAfterSeconds = 0
        maxRelaunchAttempts = $MaxRelaunchAttempts
        retryDelaySeconds = $RetryDelaySeconds
        useExplorerRetry = $useExplorerRetry
    }
    Write-WatchdogEvent 'ready' @{
        startFileTimeUtc = [string]$MainStartFileTimeUtc
        waitTimeoutSeconds = $WaitTimeoutSeconds
        maxRelaunchAttempts = $MaxRelaunchAttempts
        retryDelaySeconds = $RetryDelaySeconds
        useExplorerRetry = $useExplorerRetry
        forceAfterSeconds = 0
        mode = $WatchdogMode
        forceAfterIdle = [bool]$ForceAfterIdle
    }
    Exit-IfCancelled

    $oldProcesses = Get-DshSnapshot
    $runStartedAtUtc = $null
    $deadline = [DateTime]::UtcNow.AddSeconds($WaitTimeoutSeconds)
    while ($true) {
        Exit-IfCancelled
        $current = Get-Process -Id $MainPid -ErrorAction SilentlyContinue
        if ($null -eq $current -or -not (Test-TargetIdentity $current)) {
            Write-WatchdogEvent 'target_exited'
            break
        }
        if ([DateTime]::UtcNow -ge $deadline) {
            if ($ForceAfterIdle -and [string]::IsNullOrWhiteSpace($script:ForceDisabledReason)) {
                Disable-ControlledForce -Reason 'wait-timeout'
            }
            Write-WatchdogEvent 'wait_timeout'
            $exitCode = 5
            exit $exitCode
        }
        if ($ForceAfterIdle -and [string]::IsNullOrWhiteSpace($script:ForceDisabledReason)) {
            $forceStep = Invoke-ForceLoopStep
            if ($forceStep.kind -eq 'cancelled') {
                Exit-IfCancelled
                continue
            }
            if ($forceStep.kind -eq 'terminated') {
                Write-WatchdogEvent 'target_exited' @{ after = 'controlled-idle-force' }
                break
            }
            if ($forceStep.kind -eq 'failed') {
                $failedUtc = [DateTime]::UtcNow
                Save-RelaunchState -StartedUtc $failedUtc -Outcome 'force-termination-failed' -Attempts @() -Finished
                Show-FailureNotice -Reason 'force_termination_failed' -Message "受控强杀未能完整终止经核验的 DSH 进程树（$($forceStep.reason)）。为避免重复实例，本 watchdog 不会重新拉起 DSH，也不会重试；请查看日志并手动确认后打开 DSH。"
                $exitCode = 6
                exit $exitCode
            }
        }
        Start-Sleep -Milliseconds 250
    }
    Exit-IfCancelled

    # 等旧实例的所有已记录 DSH 进程退出；只等待，绝不补杀。
    $exitDeadline = [DateTime]::UtcNow.AddSeconds(30)
    while ($true) {
        Exit-IfCancelled
        $alive = @($oldProcesses.Keys | Where-Object {
            Test-SnapshotProcessAlive -Id $_ -StartFileTimeUtc $oldProcesses[$_]
        })
        if ($alive.Count -eq 0) { break }
        if ([DateTime]::UtcNow -ge $exitDeadline) {
            $stillAlive = @($oldProcesses.Keys | Where-Object {
                Test-SnapshotProcessAlive -Id $_ -StartFileTimeUtc $oldProcesses[$_]
            })
            if ($stillAlive.Count -gt 0) {
                Write-WatchdogEvent 'old_processes_lingering' @{ pids = $stillAlive -join ','; mode = 'wait-only' }
                $started = if ($null -ne $runStartedAtUtc) { $runStartedAtUtc } else { [DateTime]::UtcNow }
                Save-RelaunchState -StartedUtc $started -Outcome 'old-processes-lingering' -Attempts @() -Finished
                Show-FailureNotice -Reason 'old_processes_lingering' -Message "旧 DSH 进程未能全部退出（PID $($stillAlive -join ',')），已取消重新打开以避免重复实例。请手动确认后打开 DSH。"
                $exitCode = 6
                exit $exitCode
            }
            break
        }
        Start-Sleep -Milliseconds 300
    }

    if ($RelaunchDelaySeconds -gt 0) {
        $delayDeadline = [DateTime]::UtcNow.AddSeconds($RelaunchDelaySeconds)
        while ([DateTime]::UtcNow -lt $delayDeadline) {
            Exit-IfCancelled
            Start-Sleep -Milliseconds 250
        }
    }
    Exit-IfCancelled

    # 如果用户或其它机制已经重新打开了 DSH，绝不重复拉起。
    $existingRoots = @(Get-DshRootCandidates)
    if ($existingRoots.Count -gt 0) {
        Write-WatchdogEvent 'already_running_not_relaunched' @{ pids = ($existingRoots.ProcessId -join ',') }
        exit 0
    }

    if ($null -eq $runStartedAtUtc) {
        if (Test-Cooldown) {
            Write-WatchdogEvent 'cooldown_blocked'
            $exitCode = 4
            exit $exitCode
        }
        $runStartedAtUtc = [DateTime]::UtcNow
    }
    Save-RelaunchState -StartedUtc $runStartedAtUtc -Outcome 'attempting-launch' -Attempts @()

    # 不能把 DSH 工具环境的 ELECTRON_RUN_AS_NODE=1 传给 Electron，否则 GUI 会以纯 Node 运行。
    # 只清除 Host/工作会话注入的运行时变量，保留 DSH_HOME 和用户自定义环境。
    $removed = @()
    $removeFailures = @()
    $runtimeNames = @(
        'ELECTRON_RUN_AS_NODE', 'DSH_SHELL', 'DSH_SESSION_ID', 'DSH_WEB_URL',
        'DSH_PROFILE', 'DSH_PROFILE_DIR', 'DSH_NODE_EXECUTABLE', 'DSH_INSTALL_DIR',
        'DSH_PRIMARY_RUNTIME', 'DSH_DESKTOP_NODE_EXECUTABLE', 'DSH_DESKTOP_DIAGNOSTIC_FILE',
        'DSH_DESKTOP_UPDATE_JOURNAL_DIR', 'DSH_CLIENT_VERSION',
        'DSH_DESKTOP_DEV_APP', 'DSH_DESKTOP_OPEN_DEVTOOLS'
    )
    foreach ($name in $runtimeNames) {
        if ($null -ne [Environment]::GetEnvironmentVariable($name, 'Process')) {
            if (Remove-ProcessEnvVar -Name $name) {
                $removed += [string]$name
            } else {
                $removeFailures += [string]$name
            }
        }
    }
    if (-not [string]::IsNullOrWhiteSpace($DshHome)) {
        [Environment]::SetEnvironmentVariable('DSH_HOME', $DshHome, 'Process')
    }
    $remainingDshNames = @([Environment]::GetEnvironmentVariables().Keys |
        Where-Object { $_ -like 'DSH_*' -and $_ -ne 'DSH_HOME' } |
        Sort-Object)
    $electronStillPresent = $null -ne [Environment]::GetEnvironmentVariable('ELECTRON_RUN_AS_NODE', 'Process')
    Write-WatchdogEvent 'launch_environment_prepared' @{
        removed = $removed
        removedCount = $removed.Count
        removeFailures = $removeFailures
        remainingDshNames = $remainingDshNames
        electronRunAsNodePresent = $electronStillPresent
        dshHome = if ([string]::IsNullOrWhiteSpace($DshHome)) { $null } else { $DshHome }
        defaultDshHome = $defaultDshHome
        userDshHome = if ([string]::IsNullOrWhiteSpace($userDshHome)) { $null } else { $userDshHome }
        machineDshHome = if ([string]::IsNullOrWhiteSpace($machineDshHome)) { $null } else { $machineDshHome }
        userElectronRunAsNode = if ([string]::IsNullOrWhiteSpace($userElectron)) { $null } else { $userElectron }
        machineElectronRunAsNode = if ([string]::IsNullOrWhiteSpace($machineElectron)) { $null } else { $machineElectron }
        useExplorerRetry = $useExplorerRetry
        lockfile = (Get-LockfileSnapshot)
    }
    if ($electronStillPresent) {
        Write-WatchdogEvent 'launch_environment_invalid' @{ reason = 'ELECTRON_RUN_AS_NODE_remained'; removeFailures = $removeFailures; remainingDshNames = $remainingDshNames }
        Save-RelaunchState -StartedUtc $runStartedAtUtc -Outcome 'environment-cleanup-failed' -Attempts @() -Finished
        Show-FailureNotice -Reason 'environment_cleanup_failed' -Message '无法清除 ELECTRON_RUN_AS_NODE，继续启动会把 DSH 当成纯 Node 运行。为避免误导，自动拉起已取消；请手动打开 DSH。'
        $exitCode = 6
        exit $exitCode
    }

    if (-not (Test-Path -LiteralPath $diagnosticsDirectory)) {
        New-Item -ItemType Directory -Path $diagnosticsDirectory -Force | Out-Null
    }

    $attempts = [System.Collections.Generic.List[object]]::new()
    $verified = $false
    $lastOutcome = 'not-attempted'
    for ($attemptNumber = 1; $attemptNumber -le $MaxRelaunchAttempts; $attemptNumber += 1) {
        Exit-IfCancelled
        $existingBeforeAttempt = @(Get-DshRootCandidates)
        if ($existingBeforeAttempt.Count -gt 0) {
            Write-WatchdogEvent 'already_running_not_relaunched' @{ pids = ($existingBeforeAttempt.ProcessId -join ','); beforeAttempt = $attemptNumber }
            Save-RelaunchState -StartedUtc $runStartedAtUtc -Outcome 'already-running' -Attempts $attempts -Finished
            exit 0
        }
        $stamp = [DateTime]::UtcNow.ToString('yyyyMMdd-HHmmss-fff')
        $kind = if ($attemptNumber -eq 1 -or -not $useExplorerRetry) { 'captured' } else { 'explorer' }
        if ($kind -eq 'explorer') {
            $result = Invoke-ExplorerAttempt -AttemptNumber $attemptNumber
        } else {
            $result = Invoke-CapturedAttempt -AttemptNumber $attemptNumber -FileStamp $stamp
        }
        $attempts.Add($result)
        $lastOutcome = [string]$result['outcome']
        Save-RelaunchState -StartedUtc $runStartedAtUtc -Outcome $lastOutcome -Attempts $attempts
        if ($lastOutcome -eq 'verified') {
            $verified = $true
            break
        }
        if ($attemptNumber -ge $MaxRelaunchAttempts) { break }
        if ($lastOutcome -notin @('new_process_exited', 'start_failed')) {
            # 进程还活着但没有窗口，或已经出现过窗口又退出：不重复拉起，避免双开或循环。
            break
        }
        Write-WatchdogEvent 'relaunch_retry_waiting' @{
            afterAttempt = $attemptNumber
            retryInSeconds = $RetryDelaySeconds
            nextKind = if ($useExplorerRetry) { 'explorer' } else { 'captured' }
            residualDshPids = @(Get-DshProcesses | ForEach-Object { [int]$_.ProcessId })
        }
        if ($RetryDelaySeconds -gt 0) {
            $retryDeadline = [DateTime]::UtcNow.AddSeconds($RetryDelaySeconds)
            while ([DateTime]::UtcNow -lt $retryDeadline) {
                Exit-IfCancelled
                Start-Sleep -Milliseconds 250
            }
        }
    }

    if ($verified) {
        Write-WatchdogEvent 'relaunch_verified' @{
            newPid = if ($attempts.Count -gt 0) { $attempts[$attempts.Count - 1]['pid'] } else { $null }
            attempts = $attempts.Count
        }
        Save-RelaunchState -StartedUtc $runStartedAtUtc -Outcome 'verified' -Attempts $attempts -Finished
        $exitCode = 0
    } else {
        Write-WatchdogEvent 'relaunch_unverified' @{
            reason = $lastOutcome
            attempts = $attempts.Count
            attemptsDetail = $attempts
        }
        Save-RelaunchState -StartedUtc $runStartedAtUtc -Outcome $lastOutcome -Attempts $attempts -Finished
        $summaryLines = @($attempts | ForEach-Object { Get-AttemptSummary -Attempt $_ })
        $message = "DSH 自动重新拉起失败（共尝试 $($attempts.Count) 次，未强杀新进程）。`n" +
            ($summaryLines -join "`n") +
            "`n诊断文件：$diagnosticsDirectory"
        Show-FailureNotice -Reason $lastOutcome -Message $message
        $exitCode = 6
    }
} catch {
    Write-WatchdogEvent 'watchdog_error' @{ error = $_.Exception.Message }
    try { Show-FailureNotice -Reason 'watchdog_error' -Message "自动重启 watchdog 出错：$($_.Exception.Message)" } catch {}
    $exitCode = 6
} finally {
    if ($mutexState.Owned) {
        try { $mutexState.Mutex.ReleaseMutex() } catch {}
    }
    try { $mutexState.Mutex.Dispose() } catch {}
}

exit $exitCode
