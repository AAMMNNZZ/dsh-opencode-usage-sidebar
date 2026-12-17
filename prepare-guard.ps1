param(
  [int]$HostPid = 0,
  [int]$MaxSeconds = 900
)
# Detached guard launched by prepare.js when the user clicks "prepare update".
# It keeps terminating MCP servers that the host's MCP client reconnects after
# we killed them, for up to MaxSeconds, and lingers briefly after the host dies
# to clear leftover children. Only processes inside this host's process tree
# that look like MCP servers are touched.
$ErrorActionPreference = 'SilentlyContinue'
$deadline = (Get-Date).AddSeconds($MaxSeconds)
$quiet = 0
$self = $PID

function Test-McpTarget {
  param($ProcName, $CommandLine)
  if (-not $CommandLine) { return $false }
  if ($ProcName -match '^mcp-for-blender\.exe$') { return $true }
  if ($ProcName -match '^godot-ai\.exe$') { return $true }
  if ($ProcName -match '^threejs-devtools-mcp') { return $true }
  if ($ProcName -match '^(uvx|uv)\.exe$' -and $CommandLine -match 'mcp-for-blender|godot-ai') { return $true }
  if ($ProcName -match '^python(\d+(\.\d+)?)?\.exe$' -and $CommandLine -match 'mcp-for-blender|godot-ai' -and $CommandLine -match '\\uv\\cache\\') { return $true }
  if ($ProcName -match '^node\.exe$' -and $CommandLine -match 'npx-cli\.js' -and $CommandLine -match 'threejs-devtools-mcp') { return $true }
  if ($ProcName -match '^node\.exe$' -and $CommandLine -match '_npx\\.*threejs-devtools-mcp\\dist\\index\.js') { return $true }
  if ($ProcName -match '^cmd\.exe$' -and $CommandLine -match '/c\s+.*threejs-devtools-mcp') { return $true }
  return $false
}

while ((Get-Date) -lt $deadline) {
  $list = @(Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId, Name, CommandLine)
  $by = @{}
  foreach ($p in $list) { $by[[int]$p.ProcessId] = $p }
  $targets = New-Object System.Collections.Generic.List[int]
  foreach ($p in $list) {
    $procId = [int]$p.ProcessId
    if ($procId -eq $self -or $procId -eq $HostPid) { continue }
    if (-not (Test-McpTarget $p.Name $p.CommandLine)) { continue }
    $cur = [int]$p.ParentProcessId
    $owned = $false
    for ($i = 0; $i -lt 32 -and $cur -gt 0; $i++) {
      if ($cur -eq $HostPid) { $owned = $true; break }
      $parent = $by[$cur]
      if ($null -eq $parent) { break }
      $next = [int]$parent.ParentProcessId
      if ($next -eq $cur) { break }
      $cur = $next
    }
    if ($owned) { $targets.Add($procId) }
  }
  $hostAlive = $null -ne (Get-Process -Id $HostPid -ErrorAction SilentlyContinue)
  foreach ($t in $targets) { & taskkill.exe /PID $t /T /F 2>$null | Out-Null }
  if (-not $hostAlive -and $targets.Count -eq 0) {
    $quiet++
    if ($quiet -ge 3) { break }
  } else {
    $quiet = 0
  }
  Start-Sleep -Milliseconds 500
}
