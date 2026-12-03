# Streams what is currently playing on this PC, one JSON line per second.
# Uses Windows' own "now playing" interface (System Media Transport Controls),
# the same data the volume flyout shows. Spotify and browsers (YouTube in
# Firefox, Opera, Chrome...) all report to it, so no browser extension or
# account access is needed. It only reads, except for one command it accepts on
# its input: "toggle <app id>" presses play/pause for that player, and "next" or
# "prev <app id>" skips a track. One more command has nothing to do with media
# and lives here only because this helper is always running: "focus <window
# handle>" brings one of the app's own windows to the front (see below).
#   -Once   print a single snapshot and exit (for testing)
param([switch]$Once)

$ErrorActionPreference = 'Stop'
# The app reads our output as UTF-8; without this, accented titles arrive garbled.
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false
Add-Type -AssemblyName System.Runtime.WindowsRuntime
[void][Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager, Windows.Media.Control, ContentType = WindowsRuntime]

# WinRT calls are asynchronous; this waits for one and returns its result.
$asTask = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
} | Select-Object -First 1
function Await($operation, [Type]$resultType) {
    $task = $asTask.MakeGenericMethod($resultType).Invoke($null, @($operation))
    [void]$task.Wait(4000)
    $task.Result
}

$manager = Await ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager]::RequestAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager])
$propsType = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionMediaProperties]

# Windows does not let a background program put its window in front of the one
# being used, so a window opened from a Stream Deck key would appear without the
# keyboard. Joining the input queue of the window in front for a moment is the
# standard way to be allowed to; a tap of Alt is the fallback.
Add-Type -Namespace WingMon -Name Front -MemberDefinition @'
[DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
[DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hWnd, IntPtr processId);
[DllImport("user32.dll")] static extern bool AttachThreadInput(uint from, uint to, bool attach);
[DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr hWnd);
[DllImport("user32.dll")] static extern bool BringWindowToTop(IntPtr hWnd);
[DllImport("user32.dll")] static extern void keybd_event(byte key, byte scan, uint flags, UIntPtr extra);
[DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
public static string Bring(long handle) {
    IntPtr target = new IntPtr(handle);
    IntPtr front = GetForegroundWindow();
    if (front == target) return "already in front";
    uint me = GetCurrentThreadId();
    uint other = GetWindowThreadProcessId(front, IntPtr.Zero);
    bool joined = other != 0 && other != me && AttachThreadInput(me, other, true);
    BringWindowToTop(target);
    SetForegroundWindow(target);
    if (joined) AttachThreadInput(me, other, false);
    if (GetForegroundWindow() == target) return "in front";
    keybd_event(0x12, 0, 0, UIntPtr.Zero);       // Alt down
    SetForegroundWindow(target);
    keybd_event(0x12, 0, 2, UIntPtr.Zero);       // Alt up
    return GetForegroundWindow() == target ? "in front (after Alt)" : "refused by Windows";
}
'@

# Commands from the app arrive as lines on stdin. Read through our own reader:
# the console's built-in one would block the whole loop while it waits.
$stdin = $null
$pending = $null
if (-not $Once) {
    $stdin = New-Object System.IO.StreamReader([Console]::OpenStandardInput())
    $pending = $stdin.ReadLineAsync()
}

while ($true) {
    $items = @()
    try {
        $currentId = ''
        $current = $manager.GetCurrentSession()
        if ($current) { $currentId = $current.SourceAppUserModelId }
        foreach ($session in $manager.GetSessions()) {
            try {
                $props = Await ($session.TryGetMediaPropertiesAsync()) $propsType
                $playback = $session.GetPlaybackInfo()
                $timeline = $session.GetTimelineProperties()
                $items += [ordered]@{
                    app      = [string]$session.SourceAppUserModelId
                    current  = ($session.SourceAppUserModelId -eq $currentId)
                    title    = [string]$props.Title
                    artist   = [string]$props.Artist
                    album    = [string]$props.AlbumTitle
                    status   = [string]$playback.PlaybackStatus
                    position = [math]::Round($timeline.Position.TotalSeconds, 1)
                    duration = [math]::Round(($timeline.EndTime - $timeline.StartTime).TotalSeconds, 1)
                    # When the position above was true; players only refresh it every few seconds.
                    updated  = $timeline.LastUpdatedTime.ToUnixTimeMilliseconds()
                }
            } catch { }
        }
    } catch { }
    [Console]::Out.WriteLine((ConvertTo-Json -InputObject @($items) -Compress -Depth 4))
    [Console]::Out.Flush()
    if ($Once) { break }
    # Wait a second for the next snapshot, but act on a command straight away.
    for ($i = 0; $i -lt 10; $i++) {
        Start-Sleep -Milliseconds 100
        if (-not $pending.IsCompleted) { continue }
        $line = $pending.Result
        if ($null -eq $line) { exit } # the app closed our input: it is gone
        $pending = $stdin.ReadLineAsync()
        if ($line -match '^focus (\d+)$') {
            try { [Console]::Out.WriteLine('focus: ' + [WingMon.Front]::Bring([long]$Matches[1])) } catch { [Console]::Out.WriteLine('focus: failed') }
            [Console]::Out.Flush()
            continue
        }
        if ($line -match '^(toggle|next|prev) (.+)$') {
            $verb = $Matches[1]
            $want = $Matches[2].Trim()
            try {
                foreach ($session in $manager.GetSessions()) {
                    if ($session.SourceAppUserModelId -ne $want) { continue }
                    if ($verb -eq 'next') { [void](Await ($session.TrySkipNextAsync()) ([bool])) }
                    elseif ($verb -eq 'prev') { [void](Await ($session.TrySkipPreviousAsync()) ([bool])) }
                    else { [void](Await ($session.TryTogglePlayPauseAsync()) ([bool])) }
                }
            } catch { }
            Start-Sleep -Milliseconds 150 # let the player report its new state
            break
        }
    }
}
