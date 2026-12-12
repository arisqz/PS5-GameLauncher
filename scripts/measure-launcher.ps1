<#
.SYNOPSIS
    Sample the Tauri launcher's physical memory without enabling debug mode.
.EXAMPLE
    .\scripts\measure-launcher.ps1 -Samples 60 | Export-Csv launcher.csv -NoTypeInformation
.NOTES
    PrivateWorkingSetMiB excludes shared pages. PrivateCommitMiB also includes
    nonresident allocations. CpuSeconds is cumulative for the live processes.
    Each running instance gets its own row. Games and unrelated WebViews are excluded.
#>
param(
    [ValidateRange(1, 86400)]
    [int]$Samples = 1
)

$filter = "Name LIKE 'PS5 Game Launcher%' OR Name LIKE 'ps5-game-launcher%' OR Name LIKE 'msedgewebview2%' OR Name LIKE 'syshelper%'"
for ($i = 0; $i -lt $Samples; $i++) {
    if ($i) { Start-Sleep -Seconds 1 }
    $processes = Get-CimInstance Win32_PerfRawData_PerfProc_Process -Filter $filter -ErrorAction Stop
    $roots = $processes | Where-Object Name -Match '^PS5[ -]Game[ -]Launcher(#\d+)?$'
    if (!$roots) {
        Write-Warning 'No running Tauri launcher found.'
        break
    }
    $helpers = $processes | Where-Object Name -Match '^(msedgewebview2|syshelper)(#\d+)?$'
    foreach ($root in $roots) {
        $tree = @($root)
        do {
            $children = @($helpers | Where-Object {
                $_.CreatingProcessID -in $tree.IDProcess -and $_.IDProcess -notin $tree.IDProcess
            })
            $tree += $children
        } while ($children.Count)

        [pscustomobject]@{
            Time = Get-Date -Format 'HH:mm:ss.fff'
            LauncherId = $root.IDProcess
            Processes = $tree.Count
            PrivateWorkingSetMiB = [math]::Round(($tree | Measure-Object WorkingSetPrivate -Sum).Sum / 1MB, 1)
            PrivateCommitMiB = [math]::Round(($tree | Measure-Object PrivateBytes -Sum).Sum / 1MB, 1)
            CpuSeconds = [math]::Round(($tree | Measure-Object PercentProcessorTime -Sum).Sum / 1e7, 2)
        }
    }
}
