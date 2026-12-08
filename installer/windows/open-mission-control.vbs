Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")
dir = fso.GetParentFolderName(WScript.ScriptFullName)
exe = fso.BuildPath(dir, "mission-control-node.exe")
' Shows the links that pair this rig PC with a Mission Control server.
shell.Run "cmd.exe /k """ & Chr(34) & exe & Chr(34) & " pair""", 1, False
