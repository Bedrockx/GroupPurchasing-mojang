using System;
using System.Collections.Generic;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Security.Principal;
using Microsoft.Win32.SafeHandles;

// 仅读取当前用户的两个固定目标。一次系统快照同时提供进程名、PID 和所属用户，
// 不逐个调用 WMI，双目标复核也不拼接不同时间的两份结果。
internal static class ProcessSnapshot
{
    private const string Bgi = "BetterGI.exe";
    private const string Game = "YuanShen.exe";

    [StructLayout(LayoutKind.Sequential)]
    private struct ProcessInfo
    {
        public int SessionId;
        public int Id;
        public IntPtr Name;
        public IntPtr UserSid;
    }

    [DllImport("wtsapi32.dll", EntryPoint = "WTSEnumerateProcessesW", ExactSpelling = true)]
    private static extern bool Enumerate(IntPtr server, int reserved, int version, out IntPtr rows, out int count);

    [DllImport("wtsapi32.dll")]
    private static extern void WTSFreeMemory(IntPtr rows);

    [DllImport("kernel32.dll")]
    private static extern SafeProcessHandle OpenProcess(int access, bool inheritHandle, int pid);

    [DllImport("kernel32.dll")]
    private static extern bool GetProcessTimes(SafeProcessHandle process, out long created, out long exited,
        out long kernel, out long user);

    [DllImport("kernel32.dll")]
    private static extern bool GetExitCodeProcess(SafeProcessHandle process, out int code);

    private static bool Owns(SecurityIdentifier current, IntPtr sid)
    {
        if (sid == IntPtr.Zero) throw new InvalidOperationException();
        return current.Equals(new SecurityIdentifier(sid));
    }

    // 只申请查询权限。进程中途退出或无法确认创建时间时，本次快照不可用于关闭。
    private static long StartTime(int pid)
    {
        const int QueryLimitedInformation = 0x1000;
        using (var process = OpenProcess(QueryLimitedInformation, false, pid))
        {
            long created, exited, kernel, user;
            int code;
            if (process.IsInvalid || !GetProcessTimes(process, out created, out exited, out kernel, out user) ||
                !GetExitCodeProcess(process, out code) || code != 259)
                throw new InvalidOperationException();
            return new DateTimeOffset(DateTime.FromFileTimeUtc(created)).ToUnixTimeMilliseconds();
        }
    }

    private static int Main(string[] args)
    {
        int caller;
        if (args.Length != 2 || !int.TryParse(args[0], out caller) || caller <= 0 ||
            (args[1] != Bgi && args[1] != Game && args[1] != "both")) return 2;

        IntPtr rows = IntPtr.Zero;
        try
        {
            int count;
            if (!Enumerate(IntPtr.Zero, 0, 1, out rows, out count) || rows == IntPtr.Zero || count <= 0) return 3;
            SecurityIdentifier current;
            using (var identity = WindowsIdentity.GetCurrent()) current = identity.User;
            bool callerSeen = false;
            int stride = Marshal.SizeOf(typeof(ProcessInfo)), bgi = 0, game = 0;
            var found = new List<string>();
            for (int i = 0; i < count; i++)
            {
                var row = (ProcessInfo)Marshal.PtrToStructure(IntPtr.Add(rows, i * stride), typeof(ProcessInfo));
                if (row.Id == caller) callerSeen = Owns(current, row.UserSid);
                string name = Marshal.PtrToStringUni(row.Name);
                bool isBgi = string.Equals(name, Bgi, StringComparison.OrdinalIgnoreCase);
                bool isGame = string.Equals(name, Game, StringComparison.OrdinalIgnoreCase);
                if (!(isBgi && args[1] != Game || isGame && args[1] != Bgi)) continue;
                if (!Owns(current, row.UserSid)) continue;
                if (args[1] == "both")
                {
                    if (isBgi) bgi++; else game++;
                }
                else found.Add(string.Format(CultureInfo.InvariantCulture, "{0}:{1}", row.Id, StartTime(row.Id)));
            }
            // 至少应当看见同用户的调用进程。失败或不可用的列表不能报告为“已退出”。
            if (!callerSeen) return 4;
            Console.WriteLine(args[1] == "both"
                ? string.Format(CultureInfo.InvariantCulture, "PAIR:{0}:{1}:{2}", caller, bgi, game)
                : string.Format(CultureInfo.InvariantCulture, "OK:{0}:{1}:{2}", caller, found.Count, string.Join(",", found)));
            return 0;
        }
        catch (Exception) { return 5; }
        finally { if (rows != IntPtr.Zero) WTSFreeMemory(rows); }
    }
}
