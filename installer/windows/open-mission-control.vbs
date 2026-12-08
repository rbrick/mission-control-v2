Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")
dir = fso.GetParentFolderName(WScript.ScriptFullName)
exe = fso.BuildPath(dir, "mission-control-node.exe")
' With no arguments the node makes sure its tray is running, then opens the pairing page.
shell.Run Chr(34) & exe & Chr(34), 0, False
