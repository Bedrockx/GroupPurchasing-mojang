using System;
using System.Diagnostics;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Security.Principal;
using Microsoft.Win32.SafeHandles;

// 直接读取系统进程列表。多用户环境下，会话服务返回的列表可能漏掉还在运行的进程。
internal static class ProcessSnapshot
{
    private const string Bgi = "BetterGI.exe";
    private const string Game = "YuanShen.exe";

    [DllImport("kernel32.dll")]
    private static extern SafeProcessHandle OpenProcess(int access, bool inheritHandle, int pid);

    [DllImport("advapi32.dll")]
    private static extern bool OpenProcessToken(SafeProcessHandle process, int access, out SafeAccessTokenHandle token);

    private static bool Owns(SecurityIdentifier current, SafeProcessHandle process)
    {
        const int TokenQuery = 0x0008;
        SafeAccessTokenHandle token;
        if (process.IsInvalid || !OpenProcessToken(process, TokenQuery, out token)) throw new InvalidOperationException();
        using (token)
        using (var identity = new WindowsIdentity(token.DangerousGetHandle()))
            return current.Equals(identity.User);
    }

    private static int Main(string[] args)
    {
        int caller;
        if (args.Length != 2 || !int.TryParse(args[0], out caller) || caller <= 0 ||
            (args[1] != Bgi && args[1] != Game && args[1] != "both")) return 2;

        Process[] rows;
        try { rows = Process.GetProcesses(); }
        catch (Exception) { return 3; }
        try
        {
            SecurityIdentifier current;
            using (var identity = WindowsIdentity.GetCurrent()) current = identity.User;
            const int QueryLimitedInformation = 0x1000;
            bool callerSeen = false;
            int bgi = 0, game = 0;
            foreach (var row in rows)
            {
                bool isCaller = row.Id == caller;
                string name = row.ProcessName + ".exe";
                bool isBgi = string.Equals(name, Bgi, StringComparison.OrdinalIgnoreCase);
                bool isGame = string.Equals(name, Game, StringComparison.OrdinalIgnoreCase);
                if (!isCaller && !(isBgi && args[1] != Game || isGame && args[1] != Bgi)) continue;

                // 只按当前用户和指定程序名计数。退出中的进程无需再读取启动时间。
                using (var process = OpenProcess(QueryLimitedInformation, false, row.Id))
                {
                    if (isCaller)
                    {
                        if (!Owns(current, process)) return 4;
                        callerSeen = true;
                        continue;
                    }
                    if (!Owns(current, process)) continue;
                    if (isBgi) bgi++; else game++;
                }
            }
            if (!callerSeen) return 4;
            Console.WriteLine(string.Format(CultureInfo.InvariantCulture, "PAIR:{0}:{1}:{2}", caller, bgi, game));
            return 0;
        }
        catch (Exception) { return 5; }
        finally { foreach (var row in rows) row.Dispose(); }
    }
}
