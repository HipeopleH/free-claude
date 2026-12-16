using System.Diagnostics;
using System.IO.Compression;

namespace FreeclaudeLauncher;

/* One-file entry point. The exe carries a zip payload appended after the last
   PE section, with the payload length written as the final 8 bytes. On first
   run (or a new version) it unpacks into %LOCALAPPDATA%\freeclaude\app\<ver>
   and starts the real freeclaude.exe from there, so the working copy is never
   inside Downloads, OneDrive or a read-only folder. */
internal static class Program
{
    private const string Version = "1.9.5";

    private static int Main()
    {
        try
        {
            var local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            var root = Path.Combine(local, "freeclaude");
            var target = Path.Combine(root, "app", Version);
            var exe = Path.Combine(target, "freeclaude.exe");

            if (!IsCurrent(target, exe))
            {
                using var mutex = new Mutex(false, @"Local\freeclaude-unpack");
                mutex.WaitOne(TimeSpan.FromMinutes(10));
                try
                {
                    if (!IsCurrent(target, exe)) Install(target);
                }
                finally
                {
                    mutex.ReleaseMutex();
                }
                Prune(root);
            }

            Process.Start(new ProcessStartInfo(exe)
            {
                WorkingDirectory = target,
                UseShellExecute = false,
            });
            return 0;
        }
        catch (Exception error)
        {
            Log(error);
            return 1;
        }
    }

    private static long PayloadLength(string self, Stream stream, long total)
    {
        stream.Seek(-8, SeekOrigin.End);
        var footer = new byte[8];
        stream.ReadExactly(footer);
        var length = BitConverter.ToInt64(footer);
        if (length <= 0 || length > total - 8) throw new InvalidDataException("payload footer is invalid");
        return length;
    }

    private static bool IsCurrent(string target, string exe)
    {
        // Same version can be rebuilt (for example a lane fix). The payload
        // length marker lets a newer exe refresh an older 1.9.5 unpack instead
        // of reusing stale files forever.
        if (!File.Exists(exe)) return false;
        try
        {
            var self = Environment.ProcessPath ?? throw new InvalidOperationException("no process path");
            using var stream = File.OpenRead(self);
            var length = PayloadLength(self, stream, stream.Length);
            var marker = Path.Combine(target, ".payload");
            return File.Exists(marker) && File.ReadAllText(marker).Trim() == length.ToString();
        }
        catch
        {
            return false;
        }
    }

    private static void Install(string target)
    {
        var self = Environment.ProcessPath ?? throw new InvalidOperationException("no process path");
        var total = new FileInfo(self).Length;
        using var stream = File.OpenRead(self);

        var length = PayloadLength(self, stream, total);
        var start = total - 8 - length;
        var parent = Path.GetDirectoryName(target) ?? throw new InvalidOperationException("no target folder");
        Directory.CreateDirectory(parent);
        var zip = Path.Combine(parent, $".payload-{Environment.ProcessId}.zip");
        using (var copy = File.Create(zip))
        {
            stream.Seek(start, SeekOrigin.Begin);
            CopyRange(stream, copy, length);
        }

        var staging = target + $".staging-{Environment.ProcessId}";
        if (Directory.Exists(staging)) Directory.Delete(staging, true);
        ZipFile.ExtractToDirectory(zip, staging);
        File.Delete(zip);
        File.WriteAllText(Path.Combine(staging, ".payload"), length.ToString());
        if (Directory.Exists(target)) Directory.Delete(target, true);
        Directory.Move(staging, target);
        if (!File.Exists(Path.Combine(target, "freeclaude.exe")))
            throw new FileNotFoundException("freeclaude.exe was not unpacked");
    }

    private static void Prune(string root)
    {
        // Older builds live beside this one; drop them so upgrades do not pile
        // up hundreds of megabytes. A build still open cannot be deleted and is
        // simply left for the next run.
        try
        {
            var app = Path.Combine(root, "app");
            if (!Directory.Exists(app)) return;
            foreach (var dir in Directory.GetDirectories(app))
            {
                if (string.Equals(Path.GetFileName(dir), Version, StringComparison.OrdinalIgnoreCase)) continue;
                try { Directory.Delete(dir, true); } catch { /* in use */ }
            }
        }
        catch
        {
            /* cleanup is best effort */
        }
    }

    private static void CopyRange(Stream source, Stream destination, long count)
    {
        var buffer = new byte[1 << 20];
        while (count > 0)
        {
            var read = source.Read(buffer, 0, (int)Math.Min(buffer.Length, count));
            if (read <= 0) throw new EndOfStreamException();
            destination.Write(buffer, 0, read);
            count -= read;
        }
    }

    private static void Log(Exception error)
    {
        try
        {
            var local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            var folder = Path.Combine(local, "freeclaude");
            Directory.CreateDirectory(folder);
            File.AppendAllText(Path.Combine(folder, "launcher.log"),
                $"{DateTime.Now:o} {error.Message}{Environment.NewLine}{error}{Environment.NewLine}");
        }
        catch
        {
            /* nothing else to do without a console */
        }
    }
}
