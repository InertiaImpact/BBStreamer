Option Explicit
Dim shell, fso, root, script
Set shell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
root = fso.GetParentFolderName(WScript.ScriptFullName)
script = fso.BuildPath(root, "windows\Tray.ps1")
Dim arguments
arguments = ""
If WScript.Arguments.Count > 0 Then
  If LCase(WScript.Arguments(0)) = "--startup" Then arguments = " -Startup"
End If
shell.Run "powershell.exe -NoProfile -STA -ExecutionPolicy Bypass -File """ & script & """" & arguments, 0, False
