# The GitHub tests runner on the PC (docs/tests.md → The runner on the PC), on demand only (owner, 2026-12-09):
#   scripts/runner.ps1 start   — before a PR's checks: starts it hidden (the task "OutStaff GitHub tests runner",
#                                 which has no trigger of its own: it never starts at logon)
#   scripts/runner.ps1 stop    — once the checks are done: the runner stopped and the distro shut, its memory freed
#   scripts/runner.ps1 status  — listening or not
param([Parameter(Mandatory = $true)][ValidateSet('start', 'stop', 'status')][string]$Do)
$Task = 'OutStaff GitHub tests runner'
$Distro = 'Ubuntu-24.04'
function Get-Listening { @(wsl.exe -d $Distro -u runner -- pgrep -f Runner.Listener).Count }   # three runners: ~/actions-runner, -2, -3
switch ($Do) {
  'start' {
    if ((Get-Listening) -ge 3) { 'the runners are already listening'; break }
    Start-ScheduledTask -TaskName $Task
    'the runners are starting (wsl -d Ubuntu-24.04 -u runner -- tail ~/actions-runner*/runner.log)'
  }
  'stop' {
    wsl.exe -d $Distro -u runner -- pkill -INT -f Runner.Listener | Out-Null
    Start-Sleep -Seconds 5
    wsl.exe --terminate $Distro | Out-Null
    'the runners are stopped and the distro shut'
  }
  'status' { "$(Get-Listening) of 3 runners listening" }
}
