' Starts the GitHub tests runners (WSL Ubuntu-24.04, user runner; scripts/runner-start.sh — three jobs at once) hidden;
' run on demand by scripts/runner.ps1 start (never at logon). The script is reached through /mnt/<drive>/, from this file's folder.
Dim here, p
here = CreateObject("Scripting.FileSystemObject").GetParentFolderName(WScript.ScriptFullName)
p = "/mnt/" & LCase(Left(here, 1)) & Replace(Mid(here, 3), "\", "/") & "/runner-start.sh"
CreateObject("WScript.Shell").Run "wsl.exe -d Ubuntu-24.04 -u runner --exec bash """ & p & """", 0, False
