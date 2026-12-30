[CmdletBinding(SupportsShouldProcess = $true)]
param(
    [int]$MainPid = 0,
    [string]$ExePath = '',
    [string]$WatchdogPath = (Join-Path $PSScriptRoot 'DshRelaunchWatchdog.ps1'),
    [string]$LogDirectory = (Join-Path $env:LOCALAPPDATA 'DSH-PluginAutoRestart'),
    [ValidateSet('Auto', 'Breakaway', 'Wmi')][string]$Transport = 'Auto',
    [ValidateRange(0, 600)][int]$RelaunchDelaySeconds = 2,
    [ValidateRange(5, 600)][int]$VerifyTimeoutSeconds = 90,
    [ValidateRange(0, 86400)][int]$WaitTimeoutSeconds = 1800,
    [ValidateSet(0)][int]$ForceAfterSeconds = 0,
    [ValidateRange(0, 86400)][int]$CooldownSeconds = 300,
    [ValidateRange(1, 2)][int]$MaxRelaunchAttempts = 2,
    [ValidateRange(1, 60)][int]$RetryDelaySeconds = 5,
    [switch]$NoNotification,
    [switch]$Json,
    [switch]$InfoOnly,
    [string]$RunId = '',
    [string]$CancelFile = '',
    [switch]$ForceAfterIdle,
    [string]$GoFile = '',
    [string]$AbortFile = '',
    [string]$DshHome = ''
)

# 在工作会话里运行本脚本。它只负责装配一个脱离 DSH Job 的 watchdog。
# 默认 ForceAfterSeconds=0 且未带 -ForceAfterIdle：watchdog 只等待用户退出
# DSH 后重新打开。受控强杀仅在显式 -ForceAfterIdle 且给出一次性 go/abort
# 路径时启用；它仍由 Host 的 idle 门禁和 watchdog 的最终核验共同约束。
# 启动逻辑使用 CreateProcessW/Breakaway 机制，随后由 watchdog 核对身份并重开。

$ErrorActionPreference = 'Stop'
if ($ForceAfterSeconds -ne 0) { throw 'ForceAfterSeconds 必须为 0；受控强杀仅由 -ForceAfterIdle 显式启用。' }
if (-not $InfoOnly -and $WaitTimeoutSeconds -le 0) { throw 'WaitTimeoutSeconds 必须为正数；0 表示无限等待，本插件不允许。' }
if (-not [string]::IsNullOrWhiteSpace($RunId) -and $RunId -notmatch '^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$') { throw 'RunId 格式无效。' }
if (-not [string]::IsNullOrWhiteSpace($CancelFile) -and -not [IO.Path]::IsPathRooted($CancelFile)) { throw 'CancelFile 必须是绝对路径。' }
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
$watchdogMode = if ($ForceAfterIdle) { 'controlled-idle-force' } else { 'wait-only' }
$scriptDirectory = [IO.Path]::GetFullPath($PSScriptRoot)
$WatchdogPath = [IO.Path]::GetFullPath($WatchdogPath)
$LogDirectory = [IO.Path]::GetFullPath($LogDirectory).TrimEnd('\')
if (-not (Test-Path -LiteralPath $WatchdogPath -PathType Leaf)) {
    throw "找不到 watchdog 脚本：$WatchdogPath"
}

function Get-AncestorDshMain {
    $current = Get-CimInstance Win32_Process -Filter "ProcessId=$PID"
    $insideDshChain = $false
    for ($depth = 0; $depth -lt 12 -and $null -ne $current; $depth++) {
        $parent = Get-CimInstance Win32_Process -Filter "ProcessId=$($current.ParentProcessId)" -ErrorAction SilentlyContinue
        if ($null -eq $parent) { break }
        if ($parent.Name -ieq 'DeepSeek Harness.exe') {
            $insideDshChain = $true
            $line = [string]$parent.CommandLine
            if ($line -notmatch '--type=|--expose-internals|\\runner\.js|--inspect=') {
                return $parent
            }
            # Skip excluded DSH Host/runner children only while the DSH
            # ancestor chain is contiguous. Never leave that chain through a
            # non-DSH parent to reach an unrelated outer instance.
            $current = $parent
            continue
        }
        if ($insideDshChain) { break }
        if ($parent.Name -ieq 'explorer.exe') { break }
        $current = $parent
    }
    return $null
}

if ($MainPid -le 0 -or [string]::IsNullOrWhiteSpace($ExePath)) {
    $ancestor = Get-AncestorDshMain
    if ($null -eq $ancestor) {
        throw '没有从当前进程祖先找到 DSH 主进程。请从 DSH 工作会话运行，或显式传入 -MainPid 和 -ExePath。'
    }
    if ($MainPid -le 0) { $MainPid = [int]$ancestor.ProcessId }
    if ([string]::IsNullOrWhiteSpace($ExePath)) { $ExePath = [string]$ancestor.ExecutablePath }
}

$main = Get-CimInstance Win32_Process -Filter "ProcessId=$MainPid" -ErrorAction SilentlyContinue
if ($null -eq $main) { throw "主进程 PID $MainPid 不存在。" }
if ($main.Name -ine 'DeepSeek Harness.exe') { throw "PID $MainPid 不是 DeepSeek Harness.exe。" }
if ([string]$main.CommandLine -match '--type=|--expose-internals|\\runner\.js|--inspect=') {
    throw "PID $MainPid 看起来是 DSH 子进程，不是 Electron 主进程。"
}
if ([string]::IsNullOrWhiteSpace($ExePath)) { $ExePath = [string]$main.ExecutablePath }
$ExePath = [IO.Path]::GetFullPath($ExePath)
if (-not [string]::Equals($ExePath, [string]$main.ExecutablePath, [StringComparison]::OrdinalIgnoreCase)) {
    throw 'ExePath 与主进程实际可执行文件不一致。'
}
if (-not (Test-Path -LiteralPath $ExePath -PathType Leaf)) { throw "DSH 可执行文件不存在：$ExePath" }

try {
    $mainStartFileTimeUtc = (Get-Process -Id $MainPid -ErrorAction Stop).StartTime.ToFileTimeUtc()
} catch {
    throw "无法读取 DSH 主进程启动时间：$($_.Exception.Message)"
}

$currentPowerShell = (Get-Process -Id $PID).Path
if ([string]::IsNullOrWhiteSpace($currentPowerShell) -or -not (Test-Path -LiteralPath $currentPowerShell)) {
    throw '无法定位当前 pwsh.exe。'
}

if ([string]::IsNullOrWhiteSpace($DshHome)) {
    if (-not [string]::IsNullOrWhiteSpace($env:DSH_HOME)) { $dshHome = $env:DSH_HOME }
    else { $dshHome = Join-Path $HOME '.dsh' }
} else {
    $dshHome = $DshHome
}
if (-not [IO.Path]::IsPathRooted($dshHome)) { throw 'DshHome 必须是绝对路径。' }
$dshHome = [IO.Path]::GetFullPath($dshHome).TrimEnd('\')

if ($InfoOnly) {
    [ordered]@{
        ok = $true
        platform = 'win32'
        mainPid = [int]$MainPid
        mainStartFileTimeUtc = [string]$mainStartFileTimeUtc
        exePath = $ExePath
        powerShellPath = $currentPowerShell
        dshHome = $dshHome
        watchdogPath = $WatchdogPath
    } | ConvertTo-Json -Compress -Depth 6
    exit 0
}

$parts = [Collections.Generic.List[string]]::new()
foreach ($item in @(
    '-NoLogo', '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden',
    '-File', ('"' + $WatchdogPath + '"'),
    '-Arm',
    '-MainPid', [string]$MainPid,
    '-MainStartFileTimeUtc', [string]$mainStartFileTimeUtc,
    '-ExePath', ('"' + $ExePath + '"'),
    '-RelaunchDelaySeconds', [string]$RelaunchDelaySeconds,
    '-VerifyTimeoutSeconds', [string]$VerifyTimeoutSeconds,
    '-WaitTimeoutSeconds', [string]$WaitTimeoutSeconds,
    '-ForceAfterSeconds', [string]$ForceAfterSeconds,
    '-CooldownSeconds', [string]$CooldownSeconds,
    '-MaxRelaunchAttempts', [string]$MaxRelaunchAttempts,
    '-RetryDelaySeconds', [string]$RetryDelaySeconds,
    '-LogDirectory', ('"' + $LogDirectory + '"')
)) { $parts.Add($item) }
if (-not [string]::IsNullOrWhiteSpace($dshHome)) {
    $parts.Add('-DshHome')
    $parts.Add('"' + $dshHome + '"')
}
if (-not [string]::IsNullOrWhiteSpace($RunId)) {
    $parts.Add('-RunId')
    $parts.Add($RunId)
}
if (-not [string]::IsNullOrWhiteSpace($CancelFile)) {
    $cancelFull = [IO.Path]::GetFullPath($CancelFile)
    $parts.Add('-CancelFile')
    $parts.Add('"' + $cancelFull + '"')
}
if ($ForceAfterIdle) {
    $parts.Add('-ForceAfterIdle')
    $parts.Add('-GoFile')
    $parts.Add('"' + $GoFile + '"')
    $parts.Add('-AbortFile')
    $parts.Add('"' + $AbortFile + '"')
}
if ($NoNotification) { $parts.Add('-NoNotification') }
$watchdogCommandLine = '"' + $currentPowerShell + '" ' + ($parts -join ' ')

if (-not $PSCmdlet.ShouldProcess("$ExePath (主进程 PID $MainPid)", "装配脱离 DSH Job 的 watchdog（mode=$watchdogMode，ForceAfterSeconds=$ForceAfterSeconds，最多自动尝试 $MaxRelaunchAttempts 次）")) {
    return
}

Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;

public static class DshRelaunchSpawn
{
    [StructLayout(LayoutKind.Sequential)]
    public struct STARTUPINFO
    {
        public int cb;
        public IntPtr lpReserved;
        public IntPtr lpDesktop;
        public IntPtr lpTitle;
        public int dwX;
        public int dwY;
        public int dwXSize;
        public int dwYSize;
        public int dwXCountChars;
        public int dwYCountChars;
        public int dwFillAttribute;
        public int dwFlags;
        public short wShowWindow;
        public short cbReserved2;
        public IntPtr lpReserved2;
        public IntPtr hStdInput;
        public IntPtr hStdOutput;
        public IntPtr hStdError;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct PROCESS_INFORMATION
    {
        public IntPtr hProcess;
        public IntPtr hThread;
        public int dwProcessId;
        public int dwThreadId;
    }

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern bool CreateProcessW(
        string applicationName,
        StringBuilder commandLine,
        IntPtr processAttributes,
        IntPtr threadAttributes,
        bool inheritHandles,
        uint creationFlags,
        IntPtr environment,
        string currentDirectory,
        ref STARTUPINFO startupInfo,
        out PROCESS_INFORMATION processInformation);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr handle);

    public static int Breakaway(string commandLine, string cwd)
    {
        STARTUPINFO startup = new STARTUPINFO();
        startup.cb = Marshal.SizeOf(startup);
        PROCESS_INFORMATION info;
        // CREATE_NEW_PROCESS_GROUP | CREATE_NO_WINDOW | CREATE_BREAKAWAY_FROM_JOB
        const uint flags = 0x00000200 | 0x08000000 | 0x01000000;
        if (!CreateProcessW(null, new StringBuilder(commandLine), IntPtr.Zero, IntPtr.Zero, false, flags, IntPtr.Zero, cwd, ref startup, out info))
            throw new Win32Exception(Marshal.GetLastWin32Error());
        CloseHandle(info.hThread);
        CloseHandle(info.hProcess);
        return info.dwProcessId;
    }
}
'@

$watchdogPid = 0
$usedTransport = ''
$errors = [Collections.Generic.List[string]]::new()

if ($Transport -in @('Auto', 'Breakaway')) {
    try {
        $watchdogPid = [DshRelaunchSpawn]::Breakaway($watchdogCommandLine, $scriptDirectory)
        $usedTransport = 'Breakaway'
    } catch {
        $errors.Add("Breakaway: $($_.Exception.Message)")
        if ($Transport -eq 'Breakaway') { throw }
    }
}

if ($watchdogPid -le 0 -and $Transport -in @('Auto', 'Wmi')) {
    try {
        $result = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{
            CommandLine = $watchdogCommandLine
            CurrentDirectory = $scriptDirectory
        }
        if ($result.ReturnValue -ne 0) {
            throw "Win32_Process.Create 返回 $($result.ReturnValue)"
        }
        $watchdogPid = [int]$result.ProcessId
        $usedTransport = 'Wmi'
    } catch {
        $errors.Add("Wmi: $($_.Exception.Message)")
        throw "无法装配 watchdog：$($errors -join '；')"
    }
}

Start-Sleep -Milliseconds 600
$alive = $false
try { $alive = $null -ne (Get-Process -Id $watchdogPid -ErrorAction Stop) } catch {}
if (-not $alive) {
    Write-Warning "watchdog 进程 $watchdogPid 在启动后立即退出；可能已有 watchdog 在运行、处于冷却期或参数错误。请检查 $LogDirectory\watchdog.jsonl。"
}

$receipt = [ordered]@{
    ok = ($alive -and $watchdogPid -gt 0)
    watchdogPid = $watchdogPid
    watchdogAlive = $alive
    transport = $usedTransport
    mainPid = [int]$MainPid
    mainStartFileTimeUtc = [string]$mainStartFileTimeUtc
    mode = $watchdogMode
    forceAfterSeconds = 0
    forceAfterIdle = [bool]$ForceAfterIdle
    runId = if ([string]::IsNullOrWhiteSpace($RunId)) { $null } else { $RunId }
    logFile = (Join-Path $LogDirectory 'watchdog.jsonl')
    fallbackErrors = ($errors -join '；')
}
if ($Json) { $receipt | ConvertTo-Json -Compress -Depth 6 }
else { [pscustomobject]$receipt | Format-List }
