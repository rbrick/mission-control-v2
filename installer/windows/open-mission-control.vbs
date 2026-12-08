Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")
dir = fso.GetParentFolderName(WScript.ScriptFullName)
exe = fso.BuildPath(dir, "mission-control-node.exe")
shell.Run Chr(34) & exe & Chr(34) & " pair --open", 0, False
