' Starts the GitHub tests runner (WSL Ubuntu-24.04, user runner) hidden: scripts/install-runner-task.ps1 registers it at logon.
CreateObject("WScript.Shell").Run "wsl.exe -d Ubuntu-24.04 -u runner -- bash -lc ""cd ~/actions-runner && exec ./run.sh >> ~/runner.log 2>&1""", 0, False
