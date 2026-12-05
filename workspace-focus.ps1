$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

public static class WorkspaceFocus {
    [StructLayout(LayoutKind.Sequential)] struct Rect { public int Left, Top, Right, Bottom; }
    [StructLayout(LayoutKind.Sequential)] struct Point { public int X, Y; }
    delegate bool WindowVisitor(IntPtr hwnd, IntPtr context);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr hwnd, out Rect rect);
    [DllImport("user32.dll")] static extern bool GetClientRect(IntPtr hwnd, out Rect rect);
    [DllImport("user32.dll")] static extern bool ClientToScreen(IntPtr hwnd, ref Point point);
    [DllImport("user32.dll")] static extern bool EnumWindows(WindowVisitor visitor, IntPtr context);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr hwnd, StringBuilder text, int limit);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr hwnd);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr hwnd);
    [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr hwnd, uint flags);
    [DllImport("user32.dll")] static extern bool GetGUIThreadInfo(uint thread, ref GuiInfo info);
    [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr hwnd, WindowVisitor visitor, IntPtr data);
    [DllImport("user32.dll")] static extern bool IsWindowEnabled(IntPtr hwnd);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr hwnd, StringBuilder name, int count);
    [StructLayout(LayoutKind.Sequential)] struct GuiInfo {
        public int Size, Flags;
        public IntPtr Active, Focus, Capture, Menu, Move, Caret;
        public Rect CaretBounds;
    }
    static string ProcessName(IntPtr hwnd) {
        uint id;
        GetWindowThreadProcessId(hwnd, out id);
        try { using (var p = Process.GetProcessById((int)id)) return p.ProcessName.ToLowerInvariant(); }
        catch { return ""; }
    }

    static bool IsProject(IntPtr hwnd, string marker) {
        var title = new StringBuilder(2048);
        if (!IsWindowVisible(hwnd) || GetWindowText(hwnd, title, title.Capacity) == 0) return false;
        var value = title.ToString();
        bool matches = value.StartsWith(marker, StringComparison.OrdinalIgnoreCase) ||
            (value.StartsWith("\"window.title\": \"" + marker, StringComparison.OrdinalIgnoreCase) &&
            (value.EndsWith("\"") || value.EndsWith("\",")));
        return matches && ProcessName(hwnd) == "code";
    }

    static bool Near(Rect actual, int left, int top, int width, int height, int tolerance) {
        return Math.Abs(actual.Left - left) <= tolerance && Math.Abs(actual.Top - top) <= tolerance &&
            Math.Abs(actual.Right - left - width) <= tolerance && Math.Abs(actual.Bottom - top - height) <= tolerance;
    }

    static GuiInfo KeyboardState() {
        var info = new GuiInfo { Size = Marshal.SizeOf(typeof(GuiInfo)) };
        return GetGUIThreadInfo(0, ref info) ? info : new GuiInfo();
    }

    static bool HasKeyboardFocus(IntPtr code) {
        var info = KeyboardState();
        return GetForegroundWindow() == code && info.Focus != IntPtr.Zero && info.Focus != code &&
            GetAncestor(info.Focus, 2) == code;
    }

    public static string Locate(string path, out IntPtr renderer) {
        renderer = IntPtr.Zero;
        string marker = "[CCC:" + path.TrimEnd('\\') + "] ";
        IntPtr initial = GetForegroundWindow();
        string initialProcess = ProcessName(initial);
        bool browser = initialProcess == "chrome" || initialProcess == "msedge";
        IntPtr code = IntPtr.Zero;
        int matches = 0;
        EnumWindows(delegate(IntPtr hwnd, IntPtr context) {
            if (IsProject(hwnd, marker)) { code = hwnd; matches++; }
            return true;
        }, IntPtr.Zero);
        if (matches != 1) return "no unique workspace window";

        // Give the registered URI handler the first chance to focus the workbench.
        for (int i = 0; i < 6; i++) {
            IntPtr foreground = GetForegroundWindow();
            if (HasKeyboardFocus(code)) return "focused";
            if (foreground != code && foreground != initial) return "foreground went to another window";
            Thread.Sleep(100);
        }
        if (!IsProject(code, marker) || IsIconic(code)) return "workspace window unavailable";
        if (GetForegroundWindow() == initial && browser) {
            SetForegroundWindow(code);
            Thread.Sleep(100);
        }
        if (GetForegroundWindow() != code) return "Windows declined foreground activation";
        if (HasKeyboardFocus(code)) return "focused";
        var info = KeyboardState();
        if (info.Active != code || info.Flags != 0 || info.Focus != IntPtr.Zero && info.Focus != code)
            return "keyboard state changed";

        // The workbench fills the native client area. Embedded browser views can have
        // their own renderer HWNDs, so require a unique renderer covering that area.
        Rect client;
        var origin = new Point();
        if (!GetClientRect(code, out client) || !ClientToScreen(code, ref origin)) return "workspace client area unavailable";
        IntPtr child = IntPtr.Zero;
        int renderers = 0;
        EnumChildWindows(code, delegate(IntPtr hwnd, IntPtr unused) {
            var name = new StringBuilder(128);
            GetClassName(hwnd, name, name.Capacity);
            Rect bounds;
            if (name.ToString() == "Chrome_RenderWidgetHostHWND" && IsWindowVisible(hwnd) && IsWindowEnabled(hwnd) &&
                GetWindowRect(hwnd, out bounds) && Near(bounds, origin.X, origin.Y, client.Right, client.Bottom, 2)) {
                child = hwnd;
                renderers++;
            }
            return true;
        }, IntPtr.Zero);
        if (renderers != 1 || GetForegroundWindow() != code) return "no unique foreground workbench renderer";
        renderer = child;
        return "workbench available";
    }

    public static bool IsForeground(IntPtr renderer) {
        var root = GetAncestor(renderer, 2);
        var info = KeyboardState();
        return root != IntPtr.Zero && root == GetForegroundWindow() && info.Active == root && info.Flags == 0;
    }

    public static bool IsFocused(IntPtr renderer) {
        return IsForeground(renderer) && KeyboardState().Focus == renderer;
    }
}
'@
$renderer = [IntPtr]::Zero
$result = [WorkspaceFocus]::Locate($env:CCC_WORKSPACE_DIRECTORY, [ref]$renderer)
if ($result -eq 'workbench available') {
    try {
        Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes
        $element = [System.Windows.Automation.AutomationElement]::FromHandle($renderer)
        $walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
        $document = $null
        for ($i=0; $i -lt 6 -and !$document -and [WorkspaceFocus]::IsForeground($renderer); $i++) {
            $document = $walker.GetFirstChild($element)
            if (!$document) { Start-Sleep -Milliseconds 80 }
        }
        $result = 'VS Code workbench accessibility document unavailable'
        if ($document -and $document.Current.ControlType -eq [System.Windows.Automation.ControlType]::Document -and
            $document.Current.IsKeyboardFocusable -and $document.Current.Name -match '\bVisual Studio Code\s*$' -and
            [WorkspaceFocus]::IsForeground($renderer)) {
            $document.SetFocus()
            $result = 'workbench focus could not be verified'
            for ($i=0; $i -lt 3 -and [WorkspaceFocus]::IsForeground($renderer); $i++) {
                if ([WorkspaceFocus]::IsFocused($renderer)) { $result = 'focused'; break }
                Start-Sleep -Milliseconds 75
            }
        }
    } catch { $result = 'Windows accessibility focus unavailable' }
}
@{ focused = $result -eq 'focused'; reason = $result } | ConvertTo-Json -Compress
