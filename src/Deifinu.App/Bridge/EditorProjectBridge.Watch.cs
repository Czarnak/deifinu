using System.IO;
using System.Threading;
using Deifinu.Contracts.Protocol;
using Deifinu.Core.Editor;

namespace Deifinu.App.Bridge;

internal sealed partial class EditorProjectBridge
{
    public const string ReloadMethod = "host.editor.reload";
    public const string AcceptReloadMethod = "host.editor.acceptReload";
    public const string CloseMethod = "host.editor.close";

    private ProjectWatch? _watch;
    private long _checkedRevision;
    private Session? _refreshCandidate;
    private bool _disposed;

    private object? Reload(RpcRequest request)
    {
        lock (_gate)
        {
            var current = RequireSession(Parameters(request));
            var watch = _watch!;
            var revision = watch.Revision;
            if (!watch.IsQuiet)
                return null;
            if (revision == _checkedRevision)
                return _refreshCandidate is { } pending ? Describe(pending) : null;

            EditorProjectSnapshot latest;
            try
            {
                latest = EditorProjectSnapshot.Open(current.Snapshot.Root);
            }
            catch (IOException exception) when (IsProjectLocked(exception))
            {
                // A CLI transaction is still publishing. Keep the revision pending.
                return null;
            }

            _checkedRevision = revision;
            var previous = _refreshCandidate ?? current;
            if (SameFiles(previous.Snapshot, latest))
                return _refreshCandidate is { } unchanged ? Describe(unchanged) : null;

            _refreshCandidate = new Session(Guid.NewGuid(), current.RecoveryKey, latest);
            return Describe(_refreshCandidate);
        }
    }

    private object AcceptReload(RpcRequest request)
    {
        lock (_gate)
        {
            var candidate = RequireSession(Parameters(request), allowRefresh: true);
            if (candidate != _refreshCandidate)
                throw Invalid("Choose a newer version of the open project to reload.");

            try
            {
                var root = candidate.Snapshot.Root;
                using var transaction = EditorProjectTransaction.Open(root);
                candidate.Snapshot.RequireImportVersion(root);
                _session = candidate;
                _refreshCandidate = null;
                _importTarget = null;
                return Describe(candidate);
            }
            catch (EditorProjectException exception) when (exception.Code == "project_changed")
            {
                throw StaleCandidate();
            }
            catch (IOException exception) when (IsProjectLocked(exception))
            {
                throw StaleCandidate();
            }
        }
    }

    private EditorProjectException StaleCandidate()
    {
        _checkedRevision = -1;
        return new(
            "editor_reload_stale",
            "The project changed or is still being written. Wait for the latest changes before reloading."
        );
    }

    private static bool IsProjectLocked(IOException exception) =>
        exception.InnerException is IOException inner && (inner.HResult & 0xFFFF) is 32 or 33;

    private object Close(RpcRequest request)
    {
        lock (_gate)
        {
            _ = RequireSession(Parameters(request));
            ClearSession();
            return new { Closed = true };
        }
    }

    public void Dispose()
    {
        lock (_gate)
        {
            _disposed = true;
            ClearSession();
        }
    }

    private void ClearSession()
    {
        StopLiveLink();
        _watch?.Dispose();
        _watch = null;
        _session = null;
        _refreshCandidate = null;
        _importTarget = null;
    }

    private static bool SameFiles(EditorProjectSnapshot before, EditorProjectSnapshot after)
    {
        var files = before.Files.ToDictionary(file => file.Path, StringComparer.Ordinal);
        var latest = after.Files;
        return files.Count == latest.Count
            && latest.All(file => files.TryGetValue(file.Path, out var previous) && previous == file);
    }

    private sealed class ProjectWatch : IDisposable
    {
        private readonly FileSystemWatcher _watcher;
        private long _revision;
        private long _lastChange;

        public ProjectWatch(string root)
        {
            _watcher = new FileSystemWatcher(root)
            {
                IncludeSubdirectories = true,
                NotifyFilter = NotifyFilters.FileName | NotifyFilters.DirectoryName | NotifyFilters.LastWrite
                    | NotifyFilters.Size,
            };
            _watcher.Changed += (_, change) => Observe(change.Name);
            _watcher.Created += (_, change) => Observe(change.Name);
            _watcher.Deleted += (_, change) => Observe(change.Name);
            _watcher.Renamed += (_, change) =>
            {
                Observe(change.OldName);
                Observe(change.Name);
            };
            _watcher.Error += (_, _) => MarkChanged();

            try
            {
                _watcher.EnableRaisingEvents = true;
            }
            catch
            {
                _watcher.Dispose();
                throw;
            }
        }

        public long Revision => Interlocked.Read(ref _revision);
        public bool IsQuiet => Environment.TickCount64 - Interlocked.Read(ref _lastChange) >= 200;

        private void Observe(string? name)
        {
            var path = name?.Replace('\\', '/');
            if (path is not null && (
                path.Equals(".editor/write.lock", StringComparison.OrdinalIgnoreCase)
                || path.Equals(".editor/history.json", StringComparison.OrdinalIgnoreCase)
                || path.Equals(".editor/transaction", StringComparison.OrdinalIgnoreCase)
                || path.StartsWith(".editor/transaction/", StringComparison.OrdinalIgnoreCase)))
                return;
            MarkChanged();
        }

        private void MarkChanged()
        {
            Interlocked.Exchange(ref _lastChange, Environment.TickCount64);
            Interlocked.Increment(ref _revision);
        }

        public void Dispose() => _watcher.Dispose();
    }
}
