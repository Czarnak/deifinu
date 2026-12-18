using System.ComponentModel;
using System.Diagnostics;
using System.Text.Json;

namespace Deifinu.Core.Worker;

/// <summary>Verifies the bundled worker and starts it from a stable, content-addressed folder.</summary>
public sealed class VerifiedWorkerCache(
    string bundledWorkerDirectory,
    string cacheRoot,
    string? lockFilePath = null,
    Func<string, bool>? isWorkerActive = null
)
{
    private const int RetainedVersions = 3;
    private const string StagePrefix = ".stage-";
    private const string StageMarkerSuffix = ".owned";
    private const string StageMarker = "deifinu-worker-stage-v1";
    private const string OwnedPrefix = ".owned-";
    private const string UsedPrefix = ".used-";
    private static readonly DateTime PinnedExecutableTimestamp = new(
        2000,
        1,
        1,
        0,
        0,
        0,
        DateTimeKind.Utc
    );
    private static readonly TimeSpan GateTimeout = TimeSpan.FromSeconds(15);

    private readonly string _source = NormalizeDirectory(bundledWorkerDirectory);
    private readonly string _root = NormalizeDirectory(cacheRoot);
    private readonly string? _manifest = lockFilePath is not null
        ? Path.GetFullPath(lockFilePath)
        : null;
    private readonly Func<string, bool> _isWorkerActive = isWorkerActive ?? IsWorkerActive;

    /// <summary>Prepares the worker only when a caller is about to start a process.</summary>
    public T Start<T>(Func<string, T> launch) => Start(launch, CancellationToken.None);

    public T Start<T>(Func<string, T> launch, CancellationToken cancellationToken)
    {
        ArgumentNullException.ThrowIfNull(launch);
        cancellationToken.ThrowIfCancellationRequested();

        FileStream gate;
        string folder;
        try
        {
            (gate, folder) = Prepare(cancellationToken);
        }
        catch (Exception exception) when (IsCacheError(exception))
        {
            throw new WorkerCrashedException(
                $"Could not prepare the worker: {exception.Message}",
                exception
            );
        }

        using (gate)
        {
            cancellationToken.ThrowIfCancellationRequested();
            var result = launch(ExecutableIn(folder));
            TryMaintenance(() => RecordUseAndPrune(folder, cancellationToken));
            return result;
        }
    }

    private (FileStream Gate, string Folder) Prepare(CancellationToken cancellationToken)
    {
        if (ContainsPath(_source, _root) || ContainsPath(_root, _source))
        {
            throw new InvalidDataException(
                "The bundled worker and worker cache directories overlap."
            );
        }

        // A missing source is an error even when a previous copy is available.
        if (!Directory.Exists(_source))
        {
            throw new DirectoryNotFoundException(
                $"The bundled worker directory '{_source}' does not exist."
            );
        }

        WorkerFileSet.RequireUnlinkedPath(_root);
        Directory.CreateDirectory(_root);
        var gate = AcquireGate(cancellationToken);
        try
        {
            var expected = ReadVerifiedSource(cancellationToken);
            RecoverInterruptedStages(cancellationToken);
            var folder = Path.Combine(_root, WorkerFileSet.Hash(expected, cancellationToken));
            if (!MatchesCache(folder, expected, cancellationToken))
            {
                Publish(folder, expected, cancellationToken);
            }

            return (gate, folder);
        }
        catch
        {
            gate.Dispose();
            throw;
        }
    }

    private WorkerFile[] ReadVerifiedSource(CancellationToken cancellationToken)
    {
        var source = WorkerFileSet.ReadDirectory(_source, cancellationToken);
        if (
            _manifest is not null
            && !source.SequenceEqual(WorkerFileSet.ReadManifest(_manifest, cancellationToken))
        )
        {
            throw new InvalidDataException(
                "The bundled worker files do not match the worker manifest."
            );
        }

        return source;
    }

    private FileStream AcquireGate(CancellationToken cancellationToken)
    {
        var path = Path.Combine(_root, ".worker-cache.lock");
        WorkerFileSet.RequireUnlinkedPath(path);
        var waiting = Stopwatch.StartNew();
        while (true)
        {
            cancellationToken.ThrowIfCancellationRequested();
            try
            {
                return new FileStream(
                    path,
                    FileMode.OpenOrCreate,
                    FileAccess.ReadWrite,
                    FileShare.None
                );
            }
            catch (IOException exception)
                when ((exception.HResult & 0xFFFF) is 32 or 33)
            {
                cancellationToken.ThrowIfCancellationRequested();
                if (waiting.Elapsed >= GateTimeout)
                {
                    throw;
                }
                Thread.Sleep(30);
            }
        }
    }

    private static bool MatchesCache(
        string folder,
        WorkerFile[] expected,
        CancellationToken cancellationToken
    )
    {
        if (!Directory.Exists(folder))
        {
            return false;
        }

        try
        {
            return WorkerFileSet.ReadDirectory(folder, cancellationToken).SequenceEqual(expected)
                && File.GetLastWriteTimeUtc(ExecutableIn(folder)) == PinnedExecutableTimestamp;
        }
        catch (InvalidDataException)
        {
            // An incomplete or corrupt tree cannot be used. Publish rechecks the tree before deletion.
            return false;
        }
    }

    private void Publish(string folder, WorkerFile[] expected, CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();
        var stage = Path.Combine(_root, StagePrefix + Guid.NewGuid().ToString("N"));
        var marker = stage + StageMarkerSuffix;
        using (
            var stream = new FileStream(
                marker,
                FileMode.CreateNew,
                FileAccess.Write,
                FileShare.None
            )
        )
        using (var owner = new StreamWriter(stream))
        {
            owner.Write(StageMarker);
        }

        try
        {
            Directory.CreateDirectory(stage);
            foreach (var file in expected)
            {
                cancellationToken.ThrowIfCancellationRequested();
                var destination = Path.Combine(stage, file.Path);
                Directory.CreateDirectory(Path.GetDirectoryName(destination)!);
                File.Copy(Path.Combine(_source, file.Path), destination);
                File.SetAttributes(destination, FileAttributes.Normal);
            }

            File.SetLastWriteTimeUtc(ExecutableIn(stage), PinnedExecutableTimestamp);
            if (!MatchesCache(stage, expected, cancellationToken))
            {
                throw new InvalidDataException(
                    "The staged worker copy does not match the bundled worker."
                );
            }

            var attributes = WorkerFileSet.GetAttributesIfPresent(folder);
            if (attributes is not null)
            {
                WorkerFileSet.RequireUnlinkedPath(folder);
                if (_isWorkerActive(ExecutableIn(folder)))
                {
                    cancellationToken.ThrowIfCancellationRequested();
                    throw new IOException(
                        "The cached worker is in use and cannot be repaired yet."
                    );
                }

            }

            cancellationToken.ThrowIfCancellationRequested();
            // Finish replacing the cache entry once deletion or publication starts.
            if (attributes is { } existingAttributes)
            {
                if ((existingAttributes & FileAttributes.Directory) != 0)
                {
                    DeleteRegularTree(folder);
                }
                else
                {
                    File.Delete(folder);
                }
            }

            EnsureMarker(MarkerFor(folder, OwnedPrefix));
            Directory.Move(stage, folder);
        }
        finally
        {
            TryMaintenance(() => RecoverStage(marker));
        }
    }

    private void RecoverInterruptedStages(CancellationToken cancellationToken)
    {
        TryMaintenance(() =>
        {
            foreach (
                var marker in Directory.EnumerateFiles(_root, StagePrefix + "*" + StageMarkerSuffix)
            )
            {
                cancellationToken.ThrowIfCancellationRequested();
                TryMaintenance(() => RecoverStage(marker));
            }
        });
    }

    private void RecoverStage(string marker)
    {
        var name = Path.GetFileName(marker);
        if (
            !name.StartsWith(StagePrefix, StringComparison.Ordinal)
            || !name.EndsWith(StageMarkerSuffix, StringComparison.Ordinal)
            || !WorkerFileSet.IsLowerHex(name[StagePrefix.Length..^StageMarkerSuffix.Length], 32)
        )
        {
            return;
        }

        WorkerFileSet.RequireUnlinkedPath(marker);
        if (!File.Exists(marker) || new FileInfo(marker).Length != StageMarker.Length)
        {
            return;
        }

        if (File.ReadAllText(marker) != StageMarker)
        {
            return;
        }

        var stage = marker[..^StageMarkerSuffix.Length];
        if (WorkerFileSet.GetAttributesIfPresent(stage) is not null)
        {
            if (_isWorkerActive(ExecutableIn(stage)))
            {
                return;
            }

            DeleteRegularTree(stage);
        }

        File.Delete(marker);
    }

    private void RecordUseAndPrune(string folder, CancellationToken cancellationToken)
    {
        EnsureMarker(MarkerFor(folder, OwnedPrefix));
        var marker = MarkerFor(folder, UsedPrefix);
        EnsureMarker(marker);
        File.SetLastWriteTimeUtc(marker, DateTime.UtcNow);

        var versions =
            new List<(string Directory, string Owner, string UseMarker, DateTime? LastUse)>();
        foreach (var candidate in Directory.EnumerateDirectories(_root))
        {
            if (cancellationToken.IsCancellationRequested)
            {
                return;
            }
            if (!WorkerFileSet.IsLowerHex(Path.GetFileName(candidate), 64))
            {
                continue;
            }

            var owner = MarkerFor(candidate, OwnedPrefix);
            if (!IsRegularFile(owner))
            {
                continue;
            }

            var useMarker = MarkerFor(candidate, UsedPrefix);
            DateTime? lastUse = IsRegularFile(useMarker)
                ? File.GetLastWriteTimeUtc(useMarker)
                : null;
            versions.Add((candidate, owner, useMarker, lastUse));
        }

        var retentionCount = Math.Min(
            RetainedVersions,
            versions.Count(version => version.LastUse.HasValue)
        );
        foreach (
            var candidate in versions
                .OrderByDescending(entry => entry.LastUse)
                .ThenBy(entry => entry.Directory, StringComparer.Ordinal)
                .Skip(retentionCount)
        )
        {
            if (cancellationToken.IsCancellationRequested)
            {
                return;
            }
            if (!string.Equals(candidate.Directory, folder, StringComparison.OrdinalIgnoreCase))
            {
                TryMaintenance(() =>
                {
                    if (!_isWorkerActive(ExecutableIn(candidate.Directory)))
                    {
                        DeleteRegularTree(candidate.Directory);
                        if (candidate.LastUse.HasValue)
                        {
                            File.Delete(candidate.UseMarker);
                        }

                        File.Delete(candidate.Owner);
                    }
                });
            }
        }
    }

    private static void EnsureMarker(string marker)
    {
        WorkerFileSet.RequireUnlinkedPath(marker);
        using var stream = new FileStream(
            marker,
            FileMode.OpenOrCreate,
            FileAccess.Write,
            FileShare.Read
        );
    }

    private static bool IsRegularFile(string path) =>
        WorkerFileSet.GetAttributesIfPresent(path) is { } attributes
        && (attributes & (FileAttributes.Directory | FileAttributes.ReparsePoint)) == 0;

    private string MarkerFor(string folder, string prefix) =>
        Path.Combine(_root, prefix + Path.GetFileName(folder));

    private static void DeleteRegularTree(string folder)
    {
        WorkerFileSet.RequireUnlinkedPath(folder);
        foreach (var _ in WorkerFileSet.EnumerateRegularFiles(new DirectoryInfo(folder)))
        {
            // Check every entry before recursively deleting a directory in the worker cache.
        }

        Directory.Delete(folder, recursive: true);
    }

    private static bool IsWorkerActive(string workerExecutable)
    {
        Process[] processes;
        try
        {
            processes = Process.GetProcessesByName(
                Path.GetFileNameWithoutExtension(WorkerFileSet.ExecutableName)
            );
        }
        catch (Exception exception)
            when (exception is Win32Exception or InvalidOperationException or NotSupportedException)
        {
            return true;
        }

        try
        {
            foreach (var process in processes)
            {
                try
                {
                    if (process.HasExited)
                    {
                        continue;
                    }

                    var image = process.MainModule?.FileName;
                    if (
                        image is null
                        || string.Equals(
                            Path.GetFullPath(image),
                            workerExecutable,
                            StringComparison.OrdinalIgnoreCase
                        )
                    )
                    {
                        return true;
                    }
                }
                catch (Exception exception)
                    when (exception
                            is Win32Exception
                                or InvalidOperationException
                                or NotSupportedException
                    )
                {
                    // A worker might outlive the host that started it. Preserve an unreadable image.
                    return true;
                }
            }

            return false;
        }
        finally
        {
            foreach (var process in processes)
            {
                process.Dispose();
            }
        }
    }

    private static string NormalizeDirectory(string directory) =>
        Path.TrimEndingDirectorySeparator(Path.GetFullPath(directory));

    private static bool ContainsPath(string directory, string path)
    {
        var prefix = Path.EndsInDirectorySeparator(directory)
            ? directory
            : directory + Path.DirectorySeparatorChar;
        return string.Equals(directory, path, StringComparison.OrdinalIgnoreCase)
            || path.StartsWith(prefix, StringComparison.OrdinalIgnoreCase);
    }

    private static string ExecutableIn(string folder) =>
        Path.Combine(folder, WorkerFileSet.ExecutableName);

    private static bool IsCacheError(Exception exception) =>
        exception
            is IOException
                or InvalidDataException
                or UnauthorizedAccessException
                or JsonException;

    private static void TryMaintenance(Action maintenance)
    {
        try
        {
            maintenance();
        }
        catch (Exception exception) when (IsCacheError(exception))
        {
            // Another launch will retry interrupted cleanup. A cleanup error must not fail the launch.
        }
    }
}
