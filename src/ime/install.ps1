$ErrorActionPreference = "Stop"
$default = "D:\汉字转英"
if (-not (Test-Path "D:\")) { $default = Join-Path $env:LOCALAPPDATA "Programs\TranslateIME" }
Write-Host "===== 汉字转英 安装 ====="
Write-Host "会装到：$default （直接回车就用这个）"
$dest = Read-Host "要换位置就输入完整路径"
if (-not $dest -or -not $dest.Trim()) { $dest = $default }
$dest = $dest.Trim()
New-Item -ItemType Directory -Force -Path $dest | Out-Null
if (Test-Path (Join-Path $PSScriptRoot "python")) {
    Copy-Item (Join-Path $PSScriptRoot "python") (Join-Path $dest "python") -Recurse -Force
}
foreach ($f in @("ime_translate.py", "translate_prompt.py", "uia_check.ps1", "cedict_1_0_ts_utf-8_mdbg.txt.gz", "启动.bat", "卸载.ps1", "tray.ps1", "icon.ico")) {
    Copy-Item (Join-Path $PSScriptRoot $f) (Join-Path $dest $f) -Force
}
$ws = New-Object -ComObject WScript.Shell
$lnk = $ws.CreateShortcut((Join-Path ([Environment]::GetFolderPath("Desktop")) "汉字转英.lnk"))
$lnk.TargetPath = Join-Path $dest "启动.bat"
$lnk.WorkingDirectory = $dest
$lnk.Hotkey = "CTRL+ALT+Q"
$lnk.IconLocation = (Join-Path $dest "icon.ico")
$lnk.Save()
$unkey = "HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\TranslateIME"
New-Item -Path $unkey -Force | Out-Null
Set-ItemProperty $unkey -Name "DisplayName" -Value "汉字转英"
Set-ItemProperty $unkey -Name "DisplayVersion" -Value "1.0"
Set-ItemProperty $unkey -Name "Publisher" -Value "汉字转英"
Set-ItemProperty $unkey -Name "InstallLocation" -Value $dest
Set-ItemProperty $unkey -Name "DisplayIcon" -Value (Join-Path $dest "icon.ico")
Set-ItemProperty $unkey -Name "UninstallString" -Value ('powershell -NoProfile -ExecutionPolicy Bypass -File "' + (Join-Path $dest "卸载.ps1") + '"')
Set-ItemProperty $unkey -Name "NoModify" -Value 1 -Type DWord
Set-ItemProperty $unkey -Name "NoRepair" -Value 1 -Type DWord
Start-Process (Join-Path $dest "启动.bat")
Write-Host "装好了：$dest"
Write-Host "桌面上有「汉字转英」图标；卸载去「设置 → 应用 → 已安装的应用」里找 汉字转英。"
