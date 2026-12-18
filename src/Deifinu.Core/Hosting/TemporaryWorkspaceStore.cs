using System.Globalization;
using Deifinu.Core.Vci;

namespace Deifinu.Core.Hosting;

/// <summary>Creates private, locked workspaces and reclaims abandoned workspaces it owns.</summary>
public sealed class TemporaryWorkspaceStore(string root, TimeProvider? clock = null)
{
    private const string SessionPrefix = "session-";
    private const string MarkerVersion = "deifinu-workspace-v1";
    private const string OwnershipFile = "owner.txt";
    private const string ActiveFile = "active.lock";
    private const string PayloadFolder = "payload";
    private const int MaximumMarkerBytes = 256;
    private static readonly TimeSpan AbandonedAge = TimeSpan.FromDays(7);

    private readonly string _root = Path.TrimEndingDirectorySeparator(Path.GetFullPath(root));
    private readonly TimeProvider _clock = clock ?? TimeProvider.System;

    public static TemporaryWorkspaceStore Default =>
        new(Path.Combine(Path.GetTempPath(), "Deifinu.Workspaces"));

    public static TemporaryWorkspaceStore ForApplication(ApplicationPaths paths) =>
        new(Path.Combine(paths.DataRoot, "workspaces"));

    public TemporaryWorkspaceLease Open()
    {
        if (!IsUnlinkedDirectoryPath(_root))
        {
            throw new IOException(
                "The temporary workspace root contains a linked or non-directory path."
            );
        }

        var session = new DirectoryInfo(
            Path.Combine(_root, SessionPrefix + Guid.NewGuid().ToString("N"))
        );
        if (session.Exists)
        {
            throw new IOException(
                "A temporary workspace already exists at the generated location."
            );
        }
        session.Create();
        if (!IsUnlinkedDirectoryPath(session.FullName))
        {
            throw new IOException("The temporary workspace could not be opened safely.");
        }

        var active = File.Open(
            Path.Combine(session.FullName, ActiveFile),
            FileMode.CreateNew,
            FileAccess.ReadWrite,
            FileShare.None
        );
        try
        {
            using (
                var marker = File.Open(
                    Path.Combine(session.FullName, OwnershipFile),
                    FileMode.CreateNew,
                    FileAccess.Write,
                    FileShare.None
                )
            )
            using (var writer = new StreamWriter(marker))
            {
                writer.WriteLine(MarkerVersion);
                writer.WriteLine(session.Name);
                writer.WriteLine(_clock.GetUtcNow().ToString("O", CultureInfo.InvariantCulture));
            }

            var payload = session.CreateSubdirectory(PayloadFolder);
            return new(payload, () => Release(session, active, olderThan: null));
        }
        catch
        {
            Release(session, active, olderThan: null);
            throw;
        }
    }

    /// <summary>Attempts to reclaim workspaces abandoned for more than seven days.</summary>
    public void SweepAbandoned()
    {
        try
        {
            if (!IsUnlinkedDirectoryPath(_root) || !Directory.Exists(_root))
            {
                return;
            }

            var olderThan = _clock.GetUtcNow() - AbandonedAge;
            foreach (
                var session in new DirectoryInfo(_root).EnumerateDirectories(SessionPrefix + "*")
            )
            {
                TryReclaim(session, olderThan);
            }
        }
        catch (Exception exception) when (IsFileAccessFailure(exception))
        {
            // Cleanup is optional when the workspace root is unavailable.
        }
    }

    /// <summary>Checks an explicit output destination against the reserved workspace root.</summary>
    public bool IsInternalDestination(string path)
    {
        var fullPath = Path.GetFullPath(path);
        if (VciSessionDocument.IsInside(_root, fullPath))
        {
            return true;
        }

        var resolved = VciSessionDocument.ResolveDirectoryLinks(fullPath);
        if (VciSessionDocument.IsInside(_root, resolved))
        {
            return true;
        }

        return AttributesIfPresent(resolved) is { } attributes
            && attributes.HasFlag(FileAttributes.ReparsePoint)
            && !attributes.HasFlag(FileAttributes.Directory)
            && File.ResolveLinkTarget(resolved, returnFinalTarget: true) is { } target
            && VciSessionDocument.IsInside(
                _root,
                VciSessionDocument.ResolveDirectoryLinks(target.FullName)
            );
    }

    private void TryReclaim(DirectoryInfo session, DateTimeOffset olderThan)
    {
        try
        {
            if (!IsSessionName(session.Name) || !IsUnlinkedDirectoryPath(session.FullName))
            {
                return;
            }

            var lockPath = Path.Combine(session.FullName, ActiveFile);
            if (
                !IsPlainFile(lockPath)
                || !IsPlainFile(Path.Combine(session.FullName, OwnershipFile))
            )
            {
                return;
            }

            var active = File.Open(lockPath, FileMode.Open, FileAccess.ReadWrite, FileShare.None);
            Release(session, active, olderThan);
        }
        catch (Exception exception) when (IsFileAccessFailure(exception))
        {
            // A live process or inaccessible session must not block other entries.
        }
    }

    private void Release(DirectoryInfo session, FileStream active, DateTimeOffset? olderThan)
    {
        try
        {
            using (active)
            {
                if (
                    !TryReadOwnership(session, out var created)
                    || (olderThan is { } cutoff && created >= cutoff)
                )
                {
                    return;
                }

                var payload = new DirectoryInfo(Path.Combine(session.FullName, PayloadFolder));
                if (!HasKnownLayout(session, payload))
                {
                    return;
                }

                if (AttributesIfPresent(payload.FullName) is { } attributes)
                {
                    if (!IsPlainDirectory(attributes) || !IsUnlinkedDirectoryPath(session.FullName))
                    {
                        return;
                    }
                    payload.Delete(recursive: true);
                    if (AttributesIfPresent(payload.FullName) is not null)
                    {
                        return;
                    }
                }

                // Retire ownership while the lock is held, so another sweeper cannot claim the shell.
                File.Delete(Path.Combine(session.FullName, OwnershipFile));
            }

            if (
                IsUnlinkedDirectoryPath(session.FullName)
                && IsPlainFile(Path.Combine(session.FullName, ActiveFile))
            )
            {
                File.Delete(Path.Combine(session.FullName, ActiveFile));
                session.Delete();
            }
        }
        catch (Exception exception) when (IsFileAccessFailure(exception))
        {
            // Leave an inaccessible workspace for a later startup.
        }
    }

    private bool TryReadOwnership(DirectoryInfo session, out DateTimeOffset created)
    {
        created = default;
        if (
            !string.Equals(session.Parent?.FullName, _root, StringComparison.OrdinalIgnoreCase)
            || !IsSessionName(session.Name)
            || !IsUnlinkedDirectoryPath(session.FullName)
        )
        {
            return false;
        }

        var path = Path.Combine(session.FullName, OwnershipFile);
        if (!IsPlainFile(path))
        {
            return false;
        }

        using var marker = File.Open(path, FileMode.Open, FileAccess.Read, FileShare.Read);
        if (marker.Length > MaximumMarkerBytes)
        {
            return false;
        }

        using var reader = new StreamReader(marker);
        return reader.ReadLine() == MarkerVersion
            && reader.ReadLine() == session.Name
            && DateTimeOffset.TryParseExact(
                reader.ReadLine(),
                "O",
                CultureInfo.InvariantCulture,
                DateTimeStyles.None,
                out created
            )
            && created.Offset == TimeSpan.Zero
            && reader.ReadLine() is null;
    }

    private static bool HasKnownLayout(DirectoryInfo session, DirectoryInfo payload)
    {
        foreach (var entry in session.EnumerateFileSystemInfos())
        {
            if (entry.Name is OwnershipFile or ActiveFile)
            {
                if (!IsPlainFile(entry.FullName))
                {
                    return false;
                }
            }
            else if (entry.Name != PayloadFolder || entry is not DirectoryInfo)
            {
                return false;
            }
        }

        if (AttributesIfPresent(payload.FullName) is null)
        {
            // An earlier interrupted sweep may have already removed the payload.
            return true;
        }

        var pending = new Stack<DirectoryInfo>();
        pending.Push(payload);
        while (pending.TryPop(out var folder))
        {
            if (
                AttributesIfPresent(folder.FullName) is not { } attributes
                || !IsPlainDirectory(attributes)
            )
            {
                return false;
            }

            foreach (var entry in folder.EnumerateFileSystemInfos())
            {
                if ((entry.Attributes & (FileAttributes.ReparsePoint | FileAttributes.Device)) != 0)
                {
                    return false;
                }

                if (entry is DirectoryInfo directory)
                {
                    pending.Push(directory);
                }
            }
        }
        return true;
    }

    private static bool IsSessionName(string name) =>
        name.StartsWith(SessionPrefix, StringComparison.Ordinal)
        && Guid.TryParseExact(name.AsSpan(SessionPrefix.Length), "N", out var id)
        && name == SessionPrefix + id.ToString("N");

    private static bool IsUnlinkedDirectoryPath(string path)
    {
        for (
            string? ancestor = path;
            ancestor is not null;
            ancestor = Path.GetDirectoryName(ancestor)
        )
        {
            if (AttributesIfPresent(ancestor) is { } attributes && !IsPlainDirectory(attributes))
            {
                return false;
            }
        }
        return true;
    }

    private static bool IsPlainDirectory(FileAttributes attributes) =>
        (
            attributes
            & (FileAttributes.Directory | FileAttributes.ReparsePoint | FileAttributes.Device)
        ) == FileAttributes.Directory;

    private static bool IsPlainFile(string path) =>
        AttributesIfPresent(path) is { } attributes
        && (
            attributes
            & (FileAttributes.Directory | FileAttributes.ReparsePoint | FileAttributes.Device)
        ) == 0;

    private static FileAttributes? AttributesIfPresent(string path)
    {
        try
        {
            return File.GetAttributes(path);
        }
        catch (Exception exception)
            when (exception is FileNotFoundException or DirectoryNotFoundException)
        {
            return null;
        }
    }

    private static bool IsFileAccessFailure(Exception exception) =>
        exception is IOException or UnauthorizedAccessException;
}

/// <summary>Holds the workspace lock until the last consumer disposes it.</summary>
public sealed class TemporaryWorkspaceLease : IDisposable
{
    private Action? _release;

    internal TemporaryWorkspaceLease(DirectoryInfo payload, Action release)
    {
        Payload = payload;
        _release = release;
    }

    public DirectoryInfo Payload { get; }

    public void Dispose() => Interlocked.Exchange(ref _release, null)?.Invoke();
}
