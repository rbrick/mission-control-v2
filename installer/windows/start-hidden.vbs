Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")
dir = fso.GetParentFolderName(WScript.ScriptFullName)
cmdFile = fso.BuildPath(dir, "run-service.cmd")
shell.Run Chr(34) & cmdFile & Chr(34), 0, False
