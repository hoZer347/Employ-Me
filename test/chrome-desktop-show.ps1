# Runs chrome-desktop.ps1 -Show from a desktop nobody is looking at, the way a
# background agent does, then reports which desktops the browser's windows
# landed on, as JSON. The browser gets a private port and profile and is
# stopped afterwards, so the shared one on 9333 is never touched.

[CmdletBinding()]
param(
  [Parameter(Mandatory)][int]$Port,
  [Parameter(Mandatory)][string]$UserDataDir,
  [Parameter(Mandatory)][string]$Url
)

$ErrorActionPreference = 'Stop'

Add-Type -Namespace ShowTest -Name Native -MemberDefinition @'
[StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
public struct STARTUPINFO {
  public int cb;
  public string lpReserved, lpDesktop, lpTitle;
  public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
  public short wShowWindow, cbReserved2;
  public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
}

[StructLayout(LayoutKind.Sequential)]
public struct PROCESS_INFORMATION {
  public IntPtr hProcess, hThread;
  public int dwProcessId, dwThreadId;
}

public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

[DllImport("user32.dll", EntryPoint = "CreateDesktopW", CharSet = CharSet.Unicode, SetLastError = true)]
public static extern IntPtr CreateDesktop(string name, IntPtr device, IntPtr devmode, int flags, uint access, IntPtr sa);

[DllImport("user32.dll", SetLastError = true)]
public static extern IntPtr OpenInputDesktop(int flags, bool inherit, uint access);

[DllImport("user32.dll", SetLastError = true)]
public static extern bool CloseDesktop(IntPtr hDesktop);

[DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
public static extern bool GetUserObjectInformation(IntPtr handle, int index, System.Text.StringBuilder info, int length, out int needed);

[DllImport("user32.dll", SetLastError = true)]
public static extern bool EnumDesktopWindows(IntPtr hDesktop, EnumWindowsProc callback, IntPtr lParam);

[DllImport("user32.dll")]
public static extern int GetWindowThreadProcessId(IntPtr hWnd, out int processId);

[DllImport("user32.dll")]
public static extern bool IsWindowVisible(IntPtr hWnd);

[DllImport("kernel32.dll", EntryPoint = "CreateProcessW", CharSet = CharSet.Unicode, SetLastError = true)]
public static extern bool CreateProcess(
  IntPtr app, System.Text.StringBuilder cmdLine, IntPtr procAttrs, IntPtr threadAttrs,
  bool inheritHandles, uint flags, IntPtr env, IntPtr cwd,
  ref STARTUPINFO si, out PROCESS_INFORMATION pi);

[DllImport("kernel32.dll", SetLastError = true)]
public static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);

[DllImport("kernel32.dll", SetLastError = true)]
public static extern bool GetExitCodeProcess(IntPtr process, out uint code);

[DllImport("kernel32.dll", SetLastError = true)]
public static extern bool CloseHandle(IntPtr h);
'@

$DESKTOP_ACCESS = 0x01FF
$UOI_NAME = 2
$NAME_CHARS = 256
$CREATE_NO_WINDOW = 0x08000000
$SHOW_TIMEOUT_MS = 60000
$WAIT_TIMEOUT = 0x102
$BACKGROUND_DESKTOP = "ChromeShowTest$PID"

$launcher = Join-Path (Split-Path $PSScriptRoot) 'tools\chrome-desktop.ps1'

function Get-DesktopName([IntPtr]$handle) {
  $name = New-Object Text.StringBuilder $NAME_CHARS
  $needed = 0
  [void][ShowTest.Native]::GetUserObjectInformation($handle, $UOI_NAME, $name, $NAME_CHARS * 2, [ref]$needed)
  $name.ToString()
}

function Get-PortPids {
  @(Get-CimInstance Win32_Process -Filter "Name = 'chrome.exe'" | Where-Object {
    $_.CommandLine -and $_.CommandLine.Contains("--remote-debugging-port=$Port")
  } | ForEach-Object { [int]$_.ProcessId })
}

function Get-VisibleWindowCount([IntPtr]$desktop, [int[]]$pids) {
  $found = [Collections.Generic.List[IntPtr]]::new()
  $callback = [ShowTest.Native+EnumWindowsProc]{
    param($hWnd, $lParam)
    $owner = 0
    [void][ShowTest.Native]::GetWindowThreadProcessId($hWnd, [ref]$owner)
    if ($pids -contains $owner -and [ShowTest.Native]::IsWindowVisible($hWnd)) { $found.Add($hWnd) }
    $true
  }.GetNewClosure()
  [void][ShowTest.Native]::EnumDesktopWindows($desktop, $callback, [IntPtr]::Zero)
  $found.Count
}

$background = [ShowTest.Native]::CreateDesktop($BACKGROUND_DESKTOP, [IntPtr]::Zero, [IntPtr]::Zero, 0, $DESKTOP_ACCESS, [IntPtr]::Zero)
if ($background -eq [IntPtr]::Zero) { throw "could not create desktop $BACKGROUND_DESKTOP" }
$userDesktop = [ShowTest.Native]::OpenInputDesktop(0, $false, $DESKTOP_ACCESS)
if ($userDesktop -eq [IntPtr]::Zero) { throw 'could not open the input desktop' }

try {
  $si = New-Object ShowTest.Native+STARTUPINFO
  $si.cb = [Runtime.InteropServices.Marshal]::SizeOf([type][ShowTest.Native+STARTUPINFO])
  $si.lpDesktop = "WinSta0\$BACKGROUND_DESKTOP"
  $pi = New-Object ShowTest.Native+PROCESS_INFORMATION
  $cmdLine = New-Object Text.StringBuilder("powershell -NoProfile -ExecutionPolicy Bypass -File `"$launcher`" -Show -Port $Port -UserDataDir `"$UserDataDir`" -Url `"$Url`"")
  if (-not [ShowTest.Native]::CreateProcess(
      [IntPtr]::Zero, $cmdLine, [IntPtr]::Zero, [IntPtr]::Zero, $false,
      $CREATE_NO_WINDOW, [IntPtr]::Zero, [IntPtr]::Zero, [ref]$si, [ref]$pi)) {
    throw "CreateProcess failed (win32 $([Runtime.InteropServices.Marshal]::GetLastWin32Error()))"
  }
  [void][ShowTest.Native]::CloseHandle($pi.hThread)
  $waited = [ShowTest.Native]::WaitForSingleObject($pi.hProcess, $SHOW_TIMEOUT_MS)
  $code = [uint32]0
  [void][ShowTest.Native]::GetExitCodeProcess($pi.hProcess, [ref]$code)
  [void][ShowTest.Native]::CloseHandle($pi.hProcess)

  $pids = Get-PortPids
  [pscustomobject]@{
    exitCode = if ($waited -eq $WAIT_TIMEOUT) { -1 } else { [int]$code }
    inputDesktop = Get-DesktopName $userDesktop
    onInput = Get-VisibleWindowCount $userDesktop $pids
    onBackground = Get-VisibleWindowCount $background $pids
    browserProcesses = $pids.Count
  } | ConvertTo-Json -Compress
}
finally {
  & powershell -NoProfile -ExecutionPolicy Bypass -File $launcher -Stop -Port $Port -UserDataDir $UserDataDir | Out-Null
  [void][ShowTest.Native]::CloseDesktop($userDesktop)
  [void][ShowTest.Native]::CloseDesktop($background)
}
