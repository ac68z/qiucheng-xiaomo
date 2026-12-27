$ErrorActionPreference = "SilentlyContinue"
$here = $PSScriptRoot
Write-Host "===== 卸载 汉字转英 ====="
Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like "*ime_translate.py*" } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
Start-Sleep -Milliseconds 500
Remove-Item (Join-Path ([Environment]::GetFolderPath("Desktop")) "汉字转英.lnk") -Force
Remove-Item (Join-Path ([Environment]::GetFolderPath("Programs")) "汉字转英.lnk") -Force
Remove-Item "HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\TranslateIME" -Recurse -Force
Set-Location "D:\"
Remove-Item $here -Recurse -Force
Write-Host "已卸载。"
