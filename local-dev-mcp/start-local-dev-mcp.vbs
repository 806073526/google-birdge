Set fso = CreateObject("Scripting.FileSystemObject")
baseDir = fso.GetParentFolderName(WScript.ScriptFullName)
Set WshShell = CreateObject("WScript.Shell")
WshShell.CurrentDirectory = baseDir
nodeExe = WshShell.ExpandEnvironmentStrings("%NODE_EXE%")
If nodeExe = "%NODE_EXE%" Or nodeExe = "" Then
  nodeExe = "node"
End If
WshShell.Run """" & nodeExe & """ """ & baseDir & "\src\server.js""", 0, False
