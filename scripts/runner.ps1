# The GitHub tests runner on the PC (docs/tests.md → The runner on the PC), on demand only (owner, 2026-12-09):
#   scripts/runner.ps1 start   — before a PR's checks: starts it hidden (the task "OutStaff GitHub tests runner",
#                                 which has no trigger of its own: it never starts at logon)
#   scripts/runner.ps1 stop    — once the checks are done: the runner stopped and the distro shut, its memory freed
#   scripts/runner.ps1 status  — listening or not
param([Parameter(Mandatory = $true)][ValidateSet('start', 'stop', 'status')][string]$Do)
$Task = 'OutStaff GitHub tests runner'
$Distro = 'Ubuntu-24.04'
# whether the distro runs, without starting it (any wsl.exe -d command would start it again — owner, 2026-12-09:
# nothing of WSL runs once the tests are done); wsl -l prints UTF-16, hence the zero bytes taken out
function Test-Running { ((wsl.exe -l --running --quiet) -join ' ').Replace([string][char]0, '') -match [regex]::Escape($Distro) }
function Get-Listening { if (-not (Test-Running)) { return 0 }; @(wsl.exe -d $Distro -u runner -- pgrep -f Runner.Listener).Count }   # three runners: ~/actions-runner, -2, -3
# The WSL virtual machine (vmmemWSL) stays after the distro is terminated and holds GBs (owner, 2026-12-17: shut it
# down after the tests): wsl --shutdown when no other distro runs - another project's or Docker's is left alone.
function Stop-WslVm {
  $others = @((((wsl.exe -l --running --quiet) -join "`n").Replace([string][char]0, '')) -split "`n" | ForEach-Object { $_.Trim() } | Where-Object { $_ })
  if ($others.Count -eq 0) { wsl.exe --shutdown | Out-Null; 'WSL shut down' } else { "WSL left running: $($others -join ', ')" }
}
switch ($Do) {
  'start' {
    if ((Get-Listening) -ge 3) { 'the runners are already listening'; break }
    Start-ScheduledTask -TaskName $Task
    'the runners are starting (wsl -d Ubuntu-24.04 -u runner -- tail ~/actions-runner*/runner.log)'
  }
  'stop' {
    if (Test-Running) {
      wsl.exe -d $Distro -u runner -- pkill -INT -f Runner.Listener | Out-Null
      Start-Sleep -Seconds 5
    }
    wsl.exe --terminate $Distro | Out-Null
    'the runners are stopped and the distro shut'
    Stop-WslVm
  }
  'status' { "$(Get-Listening) of 3 runners listening" }
}
