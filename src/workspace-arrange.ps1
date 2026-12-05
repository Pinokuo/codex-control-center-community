$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

public static class WorkspacePlacement {
    [StructLayout(LayoutKind.Sequential)] struct Rect { public int Left, Top, Right, Bottom; }
    [StructLayout(LayoutKind.Sequential)] struct Monitor { public int Size; public Rect Bounds, Work; public uint Flags; }
    delegate bool WindowVisitor(IntPtr hwnd, IntPtr context);
    delegate bool MonitorVisitor(IntPtr handle, IntPtr dc, ref Rect rect, IntPtr context);
    [DllImport("user32.dll")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
    [DllImport("user32.dll")] static extern bool GetMonitorInfo(IntPtr handle, ref Monitor info);
    [DllImport("user32.dll")] static extern bool EnumDisplayMonitors(IntPtr dc, IntPtr clip, MonitorVisitor visitor, IntPtr context);
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr hwnd, out Rect rect);
    [DllImport("user32.dll")] static extern bool EnumWindows(WindowVisitor visitor, IntPtr context);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr hwnd, StringBuilder text, int limit);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool IsZoomed(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool ShowWindowAsync(IntPtr hwnd, int command);
    [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr hwnd, IntPtr z, int x, int y, int w, int h, uint flags);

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

    public static string Arrange(string path, int percent, bool browserLeft, bool primary,
        int x, int y, int displayWidth, int displayHeight, int workWidth, int workHeight) {
        if (percent < 20 || percent > 80 || percent % 5 != 0) return "the requested workspace split is invalid";
        if (SetThreadDpiAwarenessContext(new IntPtr(-4)) == IntPtr.Zero) return "per-monitor coordinates unavailable";
        var candidates = new List<Monitor>();
        var originMatches = new List<Monitor>();
        EnumDisplayMonitors(IntPtr.Zero, IntPtr.Zero, delegate(IntPtr handle, IntPtr dc, ref Rect area, IntPtr context) {
            var display = new Monitor { Size = Marshal.SizeOf(typeof(Monitor)) };
            if (!GetMonitorInfo(handle, ref display) || ((display.Flags & 1) != 0) != primary) return true;
            var bounds = display.Bounds;
            var candidateWork = display.Work;
            double scale = (double)(bounds.Right - bounds.Left) / displayWidth;
            if (scale < 0.9 || scale > 5 || Math.Sign(bounds.Left) != Math.Sign(x) || Math.Sign(bounds.Top) != Math.Sign(y) ||
                Math.Abs(bounds.Bottom - bounds.Top - displayHeight * scale) > 5 ||
                Math.Abs(candidateWork.Right - candidateWork.Left - workWidth * scale) > 5 ||
                Math.Abs(candidateWork.Bottom - candidateWork.Top - workHeight * scale) > 5) return true;
            candidates.Add(display);
            if (Math.Abs(bounds.Left - x * scale) <= 5 && Math.Abs(bounds.Top - y * scale) <= 5) originMatches.Add(display);
            return true;
        }, IntPtr.Zero);
        if (candidates.Count != 1 && originMatches.Count != 1) return "the Chromium display did not match exactly one Windows monitor";
        var work = (candidates.Count == 1 ? candidates[0] : originMatches[0]).Work;
        Rect actual;
        int width = work.Right - work.Left, height = work.Bottom - work.Top;
        int browserWidth = width * percent / 100;

        string marker = "[CCC:" + path.TrimEnd('\\') + "] ";
        IntPtr code = IntPtr.Zero;
        for (int attempt = 0; attempt < 20 && code == IntPtr.Zero; attempt++) {
            int matches = 0;
            EnumWindows(delegate(IntPtr hwnd, IntPtr context) {
                if (IsProject(hwnd, marker)) { code = hwnd; matches++; }
                return true;
            }, IntPtr.Zero);
            if (matches > 1) return "multiple VS Code windows claimed the exact workspace path";
            if (matches == 0) Thread.Sleep(225);
        }
        if (code == IntPtr.Zero || !IsProject(code, marker))
            return "no unique VS Code window exposed the full project path. Check the window.title value in the README and reopen the project";

        if (IsIconic(code) || IsZoomed(code)) {
            ShowWindowAsync(code, 9);
            for (int i = 0; i < 10 && (IsIconic(code) || IsZoomed(code)); i++) Thread.Sleep(50);
        }
        int left = browserLeft ? work.Left + browserWidth : work.Left;
        // Moving across monitors may cause Electron to apply a new DPI rectangle after the first move.
        for (int attempt = 0; attempt < 4; attempt++) {
            if (!IsProject(code, marker) || IsIconic(code) || IsZoomed(code) ||
                !SetWindowPos(code, IntPtr.Zero, left, work.Top, width - browserWidth, height, 0x0010 | 0x0040))
                return "Windows declined to position the verified VS Code window";
            Thread.Sleep(250);
            if (GetWindowRect(code, out actual) && Near(actual, left, work.Top, width - browserWidth, height, 5))
                return null;
        }
        return "VS Code did not fit the requested bounds";
    }
}
'@
$display = $env:CCC_WORKSPACE_DISPLAY | ConvertFrom-Json
$problem = [WorkspacePlacement]::Arrange($env:CCC_WORKSPACE_DIRECTORY, [int]$env:CCC_WORKSPACE_PERCENT,
    $env:CCC_WORKSPACE_SIDE -eq 'left', $display.isPrimary, $display.bounds.left, $display.bounds.top,
    $display.bounds.width, $display.bounds.height, $display.workArea.width, $display.workArea.height)
@{ arranged = !$problem; reason = $problem } | ConvertTo-Json -Compress
