# Windows PowerShell, invoked only for this run's isolated portable desktop.
# Address only the app's own native dialog and controls. Never send keys to the foreground window.
[CmdletBinding()]
param(
    [Parameter(Mandatory)][int]$AppId,
    [Parameter(Mandatory)][string]$Fixture,
    [ValidateSet('open', 'draft', 'mixed')][string]$Check = 'open'
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$directory = Get-Item -LiteralPath $Fixture
$scratch = $directory.Parent
if ($directory.Name -notin 's1-light.deifinu', 's1-dark.deifinu' -or
    $scratch.Name -notmatch '^deifinu-lab-[A-Za-z0-9._-]+$' -or
    $scratch.Parent.FullName.TrimEnd('\') -ne [IO.Path]::GetTempPath().TrimEnd('\') -or
    $directory.Attributes.HasFlag([IO.FileAttributes]::ReparsePoint) -or
    $scratch.Attributes.HasFlag([IO.FileAttributes]::ReparsePoint) -or
    -not (Test-Path -LiteralPath (Join-Path $scratch.FullName '.portable')) -or
    (Get-Process -Id $AppId).Path -ne (Join-Path $scratch.FullName 'current\Deifinu.exe')) {
    throw 'Expected a new synthetic project and the private copy of the desktop app.'
}
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public static class WorkspacePicker {
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern IntPtr FindWindowEx(IntPtr parent, IntPtr after, string cls, string name);
    [DllImport("user32.dll")]
    private static extern uint GetWindowThreadProcessId(IntPtr handle, out int pid);
    private delegate bool EnumWindow(IntPtr window, IntPtr data);
    [DllImport("user32.dll")]
    private static extern bool EnumChildWindows(IntPtr parent, EnumWindow callback, IntPtr data);
    [DllImport("user32.dll")]
    private static extern int GetDlgCtrlID(IntPtr child);
    [DllImport("user32.dll")]
    private static extern IntPtr GetParent(IntPtr child);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetClassName(IntPtr child, StringBuilder cls, int size);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern IntPtr SendMessage(IntPtr child, int message, int length, string value);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern IntPtr SendMessage(IntPtr child, int message, int length, StringBuilder value);
    [DllImport("user32.dll")]
    private static extern bool PostMessage(IntPtr child, int message, int wParam, int lParam);
    private static IntPtr Find(int appId, string title = "Open editable Deifinu project folder", string cls = "#32770") {
        IntPtr handle = IntPtr.Zero;
        int pid;
        while ((handle = FindWindowEx(IntPtr.Zero, handle, cls, title)) != IntPtr.Zero) {
            GetWindowThreadProcessId(handle, out pid);
            if (pid == appId) return handle;
        }
        return IntPtr.Zero;
    }
    public static void RequestClose(int appId) {
        var window = Find(appId, "Deifinu", null);
        if (window == IntPtr.Zero || !PostMessage(window, 0x0010, 0, 0))
            throw new Exception("Could not request close from the synthetic workspace.");
    }
    public static IntPtr DraftPrompt(int appId) {
        return Find(appId, "Unapplied script drafts", null);
    }
    public static string Choose(int appId, string folder) {
        var dialog = Find(appId);
        if (dialog == IntPtr.Zero) return "No project picker";
        var fields = new List<IntPtr>();
        var ids = new List<string>();
        var accept = IntPtr.Zero;
        EnumChildWindows(dialog, delegate(IntPtr child, IntPtr unused) {
            int pid;
            GetWindowThreadProcessId(child, out pid);
            if (pid != appId) return true;
            var cls = new StringBuilder(128);
            GetClassName(child, cls, cls.Capacity);
            int id = GetDlgCtrlID(child), parent = GetDlgCtrlID(GetParent(child));
            if (cls.ToString() == "Edit" || cls.ToString() == "Button")
                ids.Add(cls.ToString() + ":" + id + "/" + parent);
            if (cls.ToString() == "Edit" && (parent == 1148 || id == 1152 || id == 1148)) fields.Add(child);
            if (cls.ToString() == "Button" && id == 1) accept = child;
            return true;
        }, IntPtr.Zero);
        if (fields.Count != 1 || accept == IntPtr.Zero)
            return "Expected a unique folder field and OK button. " + String.Join(", ", ids);
        if (Find(appId) != dialog) throw new Exception("The project picker changed.");
        SendMessage(fields[0], 0x000C, 0, folder); // WM_SETTEXT
        var value = new StringBuilder(folder.Length + 2);
        SendMessage(fields[0], 0x000D, value.Capacity, value); // WM_GETTEXT
        if (folder != value.ToString()) throw new Exception("Synthetic folder path could not be verified.");
        if (!PostMessage(accept, 0x00F5, 0, 0)) throw new Exception("Could not confirm project selection."); // BM_CLICK
        return "selected";
    }
}
'@
$timer = [Diagnostics.Stopwatch]::StartNew()
if ($Check -ne 'open') {
    Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
    function Get-PromptControl([string]$Id) {
        $filter = [System.Windows.Automation.PropertyCondition]::new(
            [System.Windows.Automation.AutomationElement]::AutomationIdProperty, $Id)
        $prompt.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $filter)
    }
    [WorkspacePicker]::RequestClose($AppId)
    do {
        Start-Sleep -Milliseconds 120
        $handle = [WorkspacePicker]::DraftPrompt($AppId)
        if ($handle -eq [IntPtr]::Zero) { continue }
        $prompt = [System.Windows.Automation.AutomationElement]::FromHandle($handle)
        $return = Get-PromptControl 'ReturnToEditor'
        $scripts = Get-PromptControl 'Scripts'
        $warning = Get-PromptControl 'Warning'
        if (-not $return -or -not $warning -or -not $scripts) { continue }
        $text = $warning.Current.Name
        $labels = $scripts.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern).Current.Value
        $expected = if ($Check -eq 'draft') { 'Start / Tapped' } else { 'ProcessControl' }
        if ($text -notlike '*only in memory and cannot be recovered*' -or
            ($text -like '*completed recovery copy*') -ne ($Check -eq 'mixed') -or
            -not $labels.Contains($expected) -or $return.Current.Name -ne 'Return to editor') {
            throw "Draft warning mismatch for $Check. Warning: $text. Scripts: $labels."
        }
        $return.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke()
        while ([WorkspacePicker]::DraftPrompt($AppId) -ne [IntPtr]::Zero -and $timer.Elapsed.TotalSeconds -lt 8) {
            Start-Sleep -Milliseconds 100
        }
        if ([WorkspacePicker]::DraftPrompt($AppId) -ne [IntPtr]::Zero) { throw 'Close cancellation failed.' }
        exit 0
    } while ($timer.Elapsed.TotalSeconds -lt 8)
    throw "No script warning in the isolated app for $Check."
}
do {
    Start-Sleep -Milliseconds 150
    $result = [WorkspacePicker]::Choose($AppId, $directory.FullName)
    if ($result -eq 'selected') { exit 0 }
} while ($timer.Elapsed.TotalSeconds -lt 8)
throw $result
