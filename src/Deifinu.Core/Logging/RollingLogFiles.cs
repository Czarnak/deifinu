using System.Globalization;
using System.Security;

namespace Deifinu.Core.Logging;

internal sealed class RollingLogFiles(string dataRoot)
{
    private const int FileLimit = 5;
    private const long ByteLimit = 5_000_000;
    private const string Prefix = "deifinu-";
    private const string StampFormat = "yyyyMMdd'T'HHmmssfff'Z'";
    private const int StampLength = 19;
    private const FileAttributes LinkOrDirectory =
        FileAttributes.ReparsePoint | FileAttributes.Directory;
    private static readonly TimeSpan Retention = TimeSpan.FromDays(14);

    private readonly string _directory = Path.Combine(Path.GetFullPath(dataRoot), "logs");
    private readonly string _gate = Path.Combine(Path.GetFullPath(dataRoot), "logs.lock");

    internal async Task AppendAsync(byte[] line)
    {
        try
        {
            if (HasLinkInPath(_directory) || (TryAttributes(_gate) & LinkOrDirectory) != 0)
            {
                return;
            }

            Directory.CreateDirectory(_directory);
            using var gate = await AcquireGate().ConfigureAwait(false);
            if (HasLinkInPath(_directory))
            {
                return;
            }

            var utcNow = DateTimeOffset.UtcNow;
            var files = new List<FileInfo>();
            foreach (var file in new DirectoryInfo(_directory).EnumerateFiles(Prefix + "*.jsonl"))
            {
                if (
                    (file.Attributes & LinkOrDirectory) != 0
                    || !TryReadStamp(file.Name, out var stamp)
                )
                {
                    continue;
                }

                if (utcNow - stamp >= Retention)
                {
                    file.Delete();
                }
                else
                {
                    files.Add(file);
                }
            }

            files.Sort((left, right) => StringComparer.Ordinal.Compare(left.Name, right.Name));
            TrimOldest(files, FileLimit);
            if (files.Count > 0 && TryAppendToCurrent(files[^1].FullName, line))
            {
                return;
            }

            TrimOldest(files, FileLimit - 1);
            var next = Path.Combine(
                _directory,
                Prefix
                    + utcNow.ToString(StampFormat, CultureInfo.InvariantCulture)
                    + "-"
                    + Guid.NewGuid().ToString("N")
                    + ".jsonl"
            );
            using var output = new FileStream(
                next,
                FileMode.CreateNew,
                FileAccess.Write,
                FileShare.Read
            );
            WriteLine(output, line);
        }
        catch (Exception exception)
            when (exception is IOException or UnauthorizedAccessException or SecurityException)
        {
            // A full, busy, or unavailable destination must not stop future writes.
        }
    }

    private async Task<FileStream> AcquireGate()
    {
        try
        {
            return OpenGate();
        }
        catch (IOException)
        {
            await Task.Delay(TimeSpan.FromMilliseconds(10)).ConfigureAwait(false);
            return OpenGate();
        }
    }

    private FileStream OpenGate() =>
        new(_gate, FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None);

    private static bool TryAppendToCurrent(string path, byte[] line)
    {
        using var output = new FileStream(
            path,
            FileMode.Open,
            FileAccess.ReadWrite,
            FileShare.Read
        );
        TrimIncompleteTail(output);
        if (output.Length + line.Length + 1 > ByteLimit)
        {
            return false;
        }

        output.Position = output.Length;
        WriteLine(output, line);
        return true;
    }

    private static void WriteLine(Stream output, byte[] line)
    {
        output.Write(line);
        output.WriteByte((byte)'\n');
    }

    private static void TrimIncompleteTail(FileStream output)
    {
        if (output.Length == 0)
        {
            return;
        }

        output.Position = output.Length - 1;
        if (output.ReadByte() == '\n')
        {
            return;
        }

        Span<byte> block = stackalloc byte[4096];
        var end = output.Length;
        while (end > 0)
        {
            var length = (int)Math.Min(end, block.Length);
            end -= length;
            output.Position = end;
            output.ReadExactly(block[..length]);
            var lastNewline = block[..length].LastIndexOf((byte)'\n');
            if (lastNewline >= 0)
            {
                output.SetLength(end + lastNewline + 1);
                return;
            }
        }

        output.SetLength(0);
    }

    private static void TrimOldest(List<FileInfo> files, int limit)
    {
        while (files.Count > limit)
        {
            files[0].Delete();
            files.RemoveAt(0);
        }
    }

    private static bool TryReadStamp(string name, out DateTimeOffset stamp)
    {
        stamp = default;
        var stem = Path.GetFileNameWithoutExtension(name);
        var separator = Prefix.Length + StampLength;
        return stem.StartsWith(Prefix, StringComparison.Ordinal)
            && name.EndsWith(".jsonl", StringComparison.Ordinal)
            && stem.Length == separator + 1 + 32
            && stem[separator] == '-'
            && Guid.TryParseExact(stem[(separator + 1)..], "N", out _)
            && DateTimeOffset.TryParseExact(
                stem.Substring(Prefix.Length, StampLength),
                StampFormat,
                CultureInfo.InvariantCulture,
                DateTimeStyles.AssumeUniversal | DateTimeStyles.AdjustToUniversal,
                out stamp
            );
    }

    private static bool HasLinkInPath(string path)
    {
        for (string? segment = path; segment is not null; segment = Path.GetDirectoryName(segment))
        {
            if ((TryAttributes(segment) & FileAttributes.ReparsePoint) != 0)
            {
                return true;
            }
        }

        return false;
    }

    private static FileAttributes TryAttributes(string path)
    {
        try
        {
            return File.GetAttributes(path);
        }
        catch (Exception exception)
            when (exception is FileNotFoundException or DirectoryNotFoundException)
        {
            return 0;
        }
    }
}
