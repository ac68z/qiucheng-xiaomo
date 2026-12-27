Add-Type -AssemblyName System.Windows.Forms, System.Drawing
$notify = New-Object System.Windows.Forms.NotifyIcon
$ico = Join-Path $PSScriptRoot "icon.ico"
if (Test-Path $ico) { $notify.Icon = New-Object System.Drawing.Icon($ico) } else { $notify.Icon = [System.Drawing.SystemIcons]::Application }
$notify.Text = "汉字转英"
$notify.Visible = $true
$menu = New-Object System.Windows.Forms.ContextMenuStrip
$open = New-Object System.Windows.Forms.ToolStripMenuItem("打开")
$exit = New-Object System.Windows.Forms.ToolStripMenuItem("退出")
[void]$menu.Items.Add($open)
$menu.Items.Add($exit) | Out-Null
$notify.ContextMenuStrip = $menu
function Send-Cmd([string]$cmd) {
    try {
        $c = New-Object System.Net.Sockets.TcpClient("127.0.0.1", 8789)
        $s = $c.GetStream()
        $b = [System.Text.Encoding]::UTF8.GetBytes($cmd)
        $s.Write($b, 0, $b.Length)
        $s.Flush()
        $c.Close()
    } catch {}
}
$open.Add_Click({ Send-Cmd "show" })
$exit.Add_Click({ Send-Cmd "quit"; $notify.Visible = $false; [System.Windows.Forms.Application]::Exit() })
$notify.Add_MouseClick({ param($sender, $e) if ($e.Button -eq [System.Windows.Forms.MouseButtons]::Left) { Send-Cmd "show" } })
[System.Windows.Forms.Application]::Run()
