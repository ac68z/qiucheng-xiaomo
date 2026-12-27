Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, WindowsBase
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class W32B {
    [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }
    [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT p);
}
"@
[Console]::Out.WriteLine("READY")
[Console]::Out.Flush()
while ($true) {
    $line = [Console]::In.ReadLine()
    if ($line -eq $null) { break }
    $line = $line.Trim()
    if ($line -eq "" ) { continue }
    if ($line -eq "quit") { break }
    try {
        $p = New-Object W32B+POINT
        [void][W32B]::GetCursorPos([ref]$p)
        $pt = New-Object System.Windows.Point($p.X, $p.Y)
        $el = [System.Windows.Automation.AutomationElement]::FromPoint($pt)
        if ($el -eq $null) { [Console]::Out.WriteLine("NONE"); [Console]::Out.Flush(); continue }
        $t = $el.Current.ControlType.ProgrammaticName
        $kb = $el.Current.IsKeyboardFocusable
        $val = $false
        try { $vp = $null; if ($el.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$vp)) { $val = $true } } catch {}
        $cls = $el.Current.ClassName
        [Console]::Out.WriteLine("$t|$kb|$val|$cls")
    } catch {
        [Console]::Out.WriteLine("ERR|" + $_.Exception.Message)
    }
    [Console]::Out.Flush()
}
