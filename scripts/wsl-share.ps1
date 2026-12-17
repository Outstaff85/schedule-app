# WSL shared by several users (owner, 2026-12-17): a session shuts only what it started, and shuts the distro and the
# WSL virtual machine (vmmemWSL) only when nobody else holds them — another Claude session's pretest or checks in the
# distro, another distro (Docker Desktop's, another project's). Dot-sourced by scripts/runner.ps1 and scripts/pretest.ps1.
$Distro = 'Ubuntu-24.04'

# wsl -l prints UTF-16 (zero bytes taken out); with nothing running it prints a sentence, not a name, so only the names
# of installed distros count
function Get-WslLines($listArgs) { @((((wsl.exe @listArgs) -join "`n").Replace([string][char]0, '')) -split "`n" | ForEach-Object { $_.Trim() } | Where-Object { $_ }) }
function Get-RunningDistros {
  $installed = Get-WslLines @('-l', '--quiet')
  @(Get-WslLines @('-l', '--running', '--quiet') | Where-Object { $installed -contains $_ })
}
# whether the distro runs, without starting it (any wsl.exe -d command would start it again)
function Test-Running { (Get-RunningDistros) -contains $Distro }
# processes in the distro matching a pattern (0 when it is off — never started for the question)
function Get-DistroCount($pattern) { if (-not (Test-Running)) { return 0 }; @(wsl.exe -d $Distro -u runner -- pgrep -f $pattern).Count }
function Get-Listening { Get-DistroCount 'Runner.Listener' }   # three runners: ~/actions-runner, -2, -3
function Get-Pretests { Get-DistroCount 'scripts/pretest.sh' }   # a pretest of any session, running now
function Get-Jobs { Get-DistroCount 'Runner.Worker' }           # a CI job on the runners, running now

# the Tests runs waiting for or running on the PC's runners (another session's PR checks); -1 when gh cannot say
function Get-PendingRuns {
  if (-not (Get-Command gh -ErrorAction SilentlyContinue)) { return -1 }
  $n = 0
  foreach ($s in 'queued', 'in_progress', 'waiting', 'requested', 'pending') {
    $out = gh run list --workflow tests.yml --status $s --limit 50 --json databaseId -q '.[].databaseId' 2>$null
    if ($LASTEXITCODE -ne 0) { return -1 }
    $n += @($out | Where-Object { $_ }).Count
  }
  $n
}

# The distro shut only when nothing of anyone else's runs in it, then the VM only when no other distro runs.
function Stop-DistroIfFree {
  if (-not (Test-Running)) { 'the distro is off' }
  else {
    $busy = @()
    if ((Get-Pretests) -gt 0) { $busy += 'a pretest' }
    if ((Get-Listening) -gt 0) { $busy += 'the runners' }
    if ((Get-Jobs) -gt 0) { $busy += 'a CI job' }
    if ($busy.Count) { "the distro left running: $($busy -join ', ') of another session"; return }
    wsl.exe --terminate $Distro | Out-Null
    'the distro shut'
  }
  $others = Get-RunningDistros
  if ($others.Count -eq 0) { wsl.exe --shutdown | Out-Null; 'WSL shut down (vmmemWSL freed)' }
  else { "WSL left running: $($others -join ', ')" }
}
