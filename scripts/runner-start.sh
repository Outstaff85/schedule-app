#!/usr/bin/env bash
# The GitHub tests runners in WSL (user runner): each of ~/actions-runner, ~/actions-runner-2, ~/actions-runner-3 that is
# configured, started in the background with its log in <its folder>/runner.log; then this script stays, so the distro
# stays up while they listen. Started by scripts/runner-hidden.vbs (scripts/runner.ps1 start; never at logon).
for d in "$HOME/actions-runner" "$HOME/actions-runner-2" "$HOME/actions-runner-3"; do
  [ -f "$d/.runner" ] || continue
  pgrep -f "$d/bin/Runner.Listener" >/dev/null && continue
  (cd "$d" && nohup ./run.sh >> "$d/runner.log" 2>&1 &)
done
exec sleep infinity
