' LeetCode 桌面版启动器：无命令行窗口，直接进入主界面（关闭窗口收进托盘）。
' 如需查看日志/崩溃信息：%APPDATA%\LeetCodeDesktop\app.log
Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")
base = fso.GetParentFolderName(WScript.ScriptFullName)
pythonw = fso.BuildPath(base, ".venv\Scripts\pythonw.exe")
If Not fso.FileExists(pythonw) Then
  MsgBox "未找到虚拟环境，请先在 desktop 目录运行: uv sync", 16, "LeetCode"
  WScript.Quit 1
End If
shell.CurrentDirectory = base
' 注意：窗口样式不能用 0（SW_HIDE 会经 STARTUPINFO 传给应用的首个窗口，导致主界面不显示）
' pythonw 本身无控制台窗口，用默认显示样式即可。
shell.Run """" & pythonw & """ """ & fso.BuildPath(base, "app.py") & """", 1, False
