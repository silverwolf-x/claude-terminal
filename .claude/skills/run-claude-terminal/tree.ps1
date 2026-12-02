# Lists terminal root processes (non-Code children of this test instance's Code.exe processes) and their children.
param([string]$Root)
$all = Get-CimInstance Win32_Process
$codes = @($all | Where-Object { $_.Name -eq 'Code.exe' -and $_.CommandLine -and $_.CommandLine.Contains($Root) })
$ids = New-Object System.Collections.Generic.HashSet[int]
foreach ($c in $codes) { [void]$ids.Add([int]$c.ProcessId) }
# Code's helper processes may not carry the path: add Code.exe descendants of the main process.
do {
  $added = $false
  foreach ($p in $all) { if ($p.Name -eq 'Code.exe' -and $ids.Contains([int]$p.ParentProcessId) -and $ids.Add([int]$p.ProcessId)) { $added = $true } }
} while ($added)
$out = foreach ($r in $all) {
  if ($r.Name -in 'Code.exe', 'conhost.exe' -or -not $ids.Contains([int]$r.ParentProcessId)) { continue }
  $kids = ($all | Where-Object { $_.ParentProcessId -eq $r.ProcessId -and $_.Name -ne 'conhost.exe' } | ForEach-Object { $_.Name }) -join ','
  "root $($r.ProcessId) $($r.Name) children=[$kids]"
}
if ($out) { $out -join '; ' } else { '(no terminal processes)' }
