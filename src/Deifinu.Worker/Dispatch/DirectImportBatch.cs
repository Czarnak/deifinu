using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Security.Cryptography;
using Deifinu.Contracts.Worker;
using static Deifinu.Worker.Dispatch.DirectImportRequest;

namespace Deifinu.Worker.Dispatch;

internal sealed class DirectImportTicket(int index, string kind, string name, Guid receipt)
{
    public int Index { get; } = index;
    public string Kind { get; } = kind;
    public string Name { get; } = name;
    public Guid Receipt { get; } = receipt;
}

/// <summary>One exclusive import on the serial worker loop. A failed operation permits only release.</summary>
internal sealed class DirectImportBatch(Guid id, string root, DirectImportTarget[] targets)
{
    private enum Phase { Begun, Capturing, Captured, Prepared, Stopped }
    private Phase _phase;
    private string? _capture;
    private readonly List<Package> _packages = [];
    public int Next { get; private set; }

    public void StartCapture(string path)
    {
        Require(Phase.Begun);
        _capture = RequireChild(root, path);
        _phase = Phase.Capturing;
    }

    public void ConfirmCapture()
    {
        Require(Phase.Capturing);
        _phase = Phase.Captured;
    }

    public DirectImportTicket[] Preflight(DirectImportPreflightParams request)
    {
        Require(Phase.Captured);
        if (request.ImportId != id || request.Items is null || request.Items.Length != targets.Length)
            throw Invalid("Preflight requires every item in the active import.");
        ValidateTargets(request.Items);
        var folders = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        for (var index = 0; index < targets.Length; index++)
        {
            var item = request.Items[index];
            if (item.ImportId != id || !targets[index].Matches(item) || item.Receipt != Guid.Empty)
                throw Invalid("The staged items do not match the ordered import review.");
            var source = Reserve(item.SourceFolder);
            var work = Reserve(item.WorkFolder);
            WorkFolder.Require(work);
            using var checkedFiles = new CheckedFiles(item, source, item.Files);
            _packages.Add(new(source, work, checkedFiles.Files, new(index, item.Kind, item.Name, Guid.NewGuid())));
        }
        _phase = Phase.Prepared;
        return _packages.Select(package => package.Ticket).ToArray();

        string Reserve(string path)
        {
            var folder = RequireChild(root, path);
            RequireSeparate(_capture!, folder);
            // The host creates sibling folders, one source and one empty readback per item.
            if (path != folder || !string.Equals(Path.GetDirectoryName(folder), root, StringComparison.OrdinalIgnoreCase)
                || !folders.Add(folder))
                throw Invalid("Every import folder must be a distinct child of the import workspace.");
            return folder;
        }
    }

    public object Apply(DirectImportItemParams request, Func<DirectImportTarget, string, string, Action, object> write)
    {
        Require(Phase.Prepared);
        request.Validate();
        if (Next >= _packages.Count || request.ImportId != id || !targets[Next].Matches(request))
            throw Invalid("This is not the next approved destination for the active import.");
        var package = _packages[Next];
        if (request.Receipt != package.Ticket.Receipt || request.SourceFolder != package.Source
            || request.WorkFolder != package.Work)
            throw Invalid("The import item does not match its preflight receipt.");
        RequireChild(root, package.Source);
        RequireChild(root, WorkFolder.Require(package.Work));
        using var checkedFiles = new CheckedFiles(request, package.Source, package.Files);
        var result = write(targets[Next], package.Source, package.Work, () =>
        {
            RequireChild(root, WorkFolder.Require(package.Work));
            checkedFiles.RequireInventory(RequireChild(root, package.Source));
        });
        if (++Next < targets.Length) _phase = Phase.Prepared;
        return result;
    }

    public void Release(Action release)
    {
        _phase = Phase.Stopped;
        release();
    }

    private void Require(Phase expected)
    {
        var previous = _phase;
        _phase = Phase.Stopped;
        if (previous != expected) throw Invalid("The direct import is not ready for this operation.");
    }

    // Keep read handles open through the native call. On Windows this denies replacing, writing
    // or deleting a checked file between hashing and Openness opening it by path.
    private sealed class CheckedFiles : IDisposable
    {
        private readonly List<FileStream> _handles = [];
        public List<WorkFolderFile> Files { get; } = [];

        public CheckedFiles(DirectImportTarget target, string source, IReadOnlyList<WorkFolderFile> expected)
        {
            try
            {
                var entries = new DirectoryInfo(source).EnumerateFileSystemInfos().Take(6)
                    .OrderBy(file => file.Name, StringComparer.Ordinal).ToArray();
                if (expected is null || expected.Count != entries.Length || entries.Length is < 1 or > 5)
                    throw Invalid("The staged package does not match the approved file inventory.");
                long total = 0;
                for (var index = 0; index < entries.Length; index++)
                {
                    if (entries[index] is not FileInfo file || IsReparsePoint(file) || !target.AllowsFile(file.Name)
                        || expected[index] is not { } stamp || file.Name != stamp.Path)
                        throw Invalid("The staged file name does not match the approved inventory.");
                    var stream = File.OpenRead(file.FullName);
                    _handles.Add(stream);
                    if (stream.Length != stamp.Bytes || stream.Length > 32L * 1024 * 1024
                        || (total += stream.Length) > 64L * 1024 * 1024)
                        throw Invalid("A staged file changed size or exceeded the package limit.");
                    using var sha = SHA256.Create();
                    var hash = string.Concat(sha.ComputeHash(stream).Select(b => b.ToString("x2")));
                    if (hash != stamp.Sha256)
                        throw Invalid("The staged file differs from the approved payload.");
                    Files.Add(new() { Path = file.Name, Bytes = stream.Length, Sha256 = hash });
                }
                CheckSource(target, source);
                RequireInventory(source);
            }
            catch
            {
                Dispose();
                throw;
            }
        }

        // Read handles protect the checked bytes, but a directory can gain a new companion.
        public void RequireInventory(string source)
        {
            var names = Directory.EnumerateFileSystemEntries(source).Take(Files.Count + 1)
                .Select(Path.GetFileName).OrderBy(name => name, StringComparer.Ordinal);
            if (!names.SequenceEqual(Files.Select(file => file.Path), StringComparer.Ordinal))
                throw Invalid("The staged file inventory changed after approval.");
        }

        public void Dispose()
        {
            foreach (var stream in _handles) stream.Dispose();
        }
    }

    private sealed class Package(string source, string work, List<WorkFolderFile> files, DirectImportTicket ticket)
    {
        public string Source { get; } = source;
        public string Work { get; } = work;
        public List<WorkFolderFile> Files { get; } = files;
        public DirectImportTicket Ticket { get; } = ticket;
    }
}
