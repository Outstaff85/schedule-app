# The GitHub tests runner on the PC (docs/tests.md → The runner on the PC), on demand only (owner, 2026-12-09):
#   scripts/runner.ps1 start   — before a PR's checks: starts it hidden (the task "OutStaff GitHub tests runner",
#                                 which has no trigger of its own: it never starts at logon)
#   scripts/runner.ps1 stop    — once the checks are done: the runners stopped and the distro and WSL's VM shut,
#                                 unless another session still needs them (scripts/wsl-share.ps1)
#   scripts/runner.ps1 status  — listening or not
param([Parameter(Mandatory = $true)][ValidateSet('start', 'stop', 'status')][string]$Do)
$Task = 'OutStaff GitHub tests runner'
. (Join-Path $PSScriptRoot 'wsl-share.ps1')   # $Distro, Test-Running, Get-Listening, Get-Jobs, Get-PendingRuns, Stop-DistroIfFree
switch ($Do) {
  'start' {
    if ((Get-Listening) -ge 3) { 'the runners are already listening'; break }
    Start-ScheduledTask -TaskName $Task
    'the runners are starting (wsl -d Ubuntu-24.04 -u runner -- tail ~/actions-runner*/runner.log)'
  }
  'stop' {
    # only what this session started (owner, 2026-12-17): runners still running a job, or with another session's
    # Tests runs waiting for them, are left listening; the distro and the VM shut only when nobody else holds them
    $jobs = Get-Jobs; $pending = Get-PendingRuns
    if ($jobs -gt 0 -or $pending -gt 0) { "the runners left listening: $jobs job(s) running, $pending Tests run(s) of another session waiting" }
    else {
      if ($pending -lt 0) { 'gh could not list the Tests runs: the runners stopped all the same (no job runs on them)' }
      if ((Get-Listening) -gt 0) {
        wsl.exe -d $Distro -u runner -- pkill -INT -f Runner.Listener | Out-Null
        Start-Sleep -Seconds 5
      }
      'the runners are stopped'
    }
    Stop-DistroIfFree
  }
  'status' { "$(Get-Listening) of 3 runners listening" }
}
