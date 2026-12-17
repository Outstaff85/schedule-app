# The tests before a push (owner, 2026-12-10; docs/tests.md → Before a push): runs scripts/pretest.sh in the PC's WSL
# on this checkout as it is now — the commit, the uncommitted change and the new files — with the parts the PR's run
# would pick. Leaves WSL as it found it: shut when it was off (owner, 2026-12-09: nothing of WSL runs once tests are done).
#   powershell -File scripts/pretest.ps1                 — the parts the change needs (as the PR's run)
#   powershell -File scripts/pretest.ps1 web fn          — those parts; all = every part
#   powershell -File scripts/pretest.ps1 e2e=main,hr     — only those browser test files (next, phone, main, hr, scanner)
#   powershell -File scripts/pretest.ps1 slot=a fn       — its own clone and logs in WSL (~/pretest/a/): several at once
#   powershell -File scripts/pretest.ps1 golden          — the builders' golden hashes written into tests/auth/builder_golden.json
param([Parameter(ValueFromRemainingArguments = $true)][string[]]$Parts)
$ErrorActionPreference = 'Stop'
$Distro = 'Ubuntu-24.04'
$Root = Split-Path -Parent $PSScriptRoot
function Test-Running { ((wsl.exe -l --running --quiet) -join ' ').Replace([string][char]0, '') -match [regex]::Escape($Distro) }
$wasRunning = Test-Running

$slot = ($Parts | Where-Object { $_ -like 'slot=*' } | Select-Object -First 1); $slot = if ($slot) { $slot.Substring(5) } else { 'main' }
$tmp = Join-Path (Join-Path $env:TEMP 'pretest') $slot; New-Item -ItemType Directory -Force $tmp | Out-Null
$patch = Join-Path $tmp 'change.patch'; $untracked = Join-Path $tmp 'untracked.txt'; $changed = Join-Path $tmp 'changed.txt'
Push-Location $Root
try {
  git fetch -q origin main
  $head = (git rev-parse HEAD).Trim()
  # the change as git keeps it (LF), never the checkout's CRLF bytes
  git diff HEAD --binary --output="$patch"
  $new = @(git ls-files --others --exclude-standard)
  [IO.File]::WriteAllText($untracked, (($new | Where-Object { $_ }) -join "`n") + "`n")
  # the paths the PR would show: since main, committed or not, and the new files
  $base = (git merge-base origin/main HEAD).Trim()
  $paths = @(git diff --name-only $base) + $new | Where-Object { $_ } | Sort-Object -Unique
  [IO.File]::WriteAllText($changed, ($paths -join "`n") + "`n")
} finally { Pop-Location }

$w = { param($p) (wsl.exe -d $Distro -u runner -- wslpath -a ($p -replace '\\', '/')).Trim() }
$src = & $w $Root
$args2 = @($src, $head, (& $w $patch), (& $w $untracked), (& $w $changed)) + $Parts
wsl.exe -d $Distro -u runner -- bash "$src/scripts/pretest.sh" @args2
$code = $LASTEXITCODE
# The WSL virtual machine (vmmemWSL) stays after the distro is terminated and holds GBs (owner, 2026-12-17: shut it
# down after the tests): wsl --shutdown when no other distro runs - another project's or Docker's is left alone.
function Stop-WslVm {
  $others = @((((wsl.exe -l --running --quiet) -join "`n").Replace([string][char]0, '')) -split "`n" | ForEach-Object { $_.Trim() } | Where-Object { $_ })
  if ($others.Count -eq 0) { wsl.exe --shutdown | Out-Null; 'WSL shut down' } else { "WSL left running: $($others -join ', ')" }
}
if (-not $wasRunning) { wsl.exe --terminate $Distro | Out-Null; Stop-WslVm | Out-Host }
exit $code
