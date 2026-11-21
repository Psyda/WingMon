# Streams CPU temperature readings from MSI Afterburner's shared monitoring
# memory (MAHMSharedMemory), one line per second:  cpu=<C>;die=<C>
#   cpu = Afterburner's "CPU temperature" source (needs to be ticked in
#         Afterburner > Settings > Monitoring), empty if not available
#   die = temperature of the AMD integrated GPU, which sits on the CPU die;
#         a rough stand-in when the real CPU sensor is not enabled
# Read-only. Exits on its own when the parent process closes the pipe.

$inv = [Globalization.CultureInfo]::InvariantCulture
$buf = New-Object byte[] 260

function Read-Text($view, $offset) {
    [void]$view.ReadArray($offset, $buf, 0, 260)
    return [Text.Encoding]::ASCII.GetString($buf).Split([char]0)[0]
}

while ($true) {
    $cpu = ''
    $die = ''
    try {
        $map = [IO.MemoryMappedFiles.MemoryMappedFile]::OpenExisting('MAHMSharedMemory', [IO.MemoryMappedFiles.MemoryMappedFileRights]::Read)
        $view = $map.CreateViewAccessor(0, 0, [IO.MemoryMappedFiles.MemoryMappedFileAccess]::Read)
        try {
            if ($view.ReadUInt32(0) -eq 0x4D41484D) {
                $header = $view.ReadUInt32(8)
                $count = $view.ReadUInt32(12)
                $size = $view.ReadUInt32(16)

                # Find which GPU slot is the AMD integrated one (header v2+ lists devices).
                $dieName = ''
                if ($header -ge 32) {
                    $gpuCount = $view.ReadUInt32(24)
                    $gpuSize = $view.ReadUInt32(28)
                    for ($g = 0; $g -lt $gpuCount; $g++) {
                        $device = Read-Text $view ($header + $count * $size + $g * $gpuSize + 520)
                        if ($device -match 'AMD|Radeon' -and $device -notmatch 'NVIDIA|GeForce') {
                            $dieName = "GPU$($g + 1) temperature"
                            break
                        }
                    }
                }

                $coreMax = $null
                for ($i = 0; $i -lt $count; $i++) {
                    $o = $header + $i * $size
                    $name = Read-Text $view $o
                    if ($name -eq 'CPU temperature') { $cpu = $view.ReadSingle($o + 1300).ToString('0.0', $inv) }
                    elseif ($name -match '^CPU\d+ temperature$') {
                        $t = $view.ReadSingle($o + 1300)
                        if ($null -eq $coreMax -or $t -gt $coreMax) { $coreMax = $t }
                    }
                    elseif ($dieName -and $name -eq $dieName) { $die = $view.ReadSingle($o + 1300).ToString('0.0', $inv) }
                }
                if (-not $cpu -and $null -ne $coreMax) { $cpu = $coreMax.ToString('0.0', $inv) }
            }
        } finally {
            $view.Dispose()
            $map.Dispose()
        }
    } catch {
        # Afterburner is not running: report nothing and keep trying.
    }
    [Console]::Out.WriteLine("cpu=$cpu;die=$die")
    [Console]::Out.Flush()
    Start-Sleep -Seconds 1
}
