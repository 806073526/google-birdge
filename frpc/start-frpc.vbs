Set fso = CreateObject("Scripting.FileSystemObject")
baseDir = fso.GetParentFolderName(WScript.ScriptFullName)
Set WshShell = CreateObject("WScript.Shell")
WshShell.CurrentDirectory = baseDir
WshShell.Run """" & baseDir & "\frpc.exe"" -c """ & baseDir & "\frpc.toml""", 0, False
