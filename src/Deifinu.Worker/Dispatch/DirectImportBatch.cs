using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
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
            CheckSource(item, source);
            var files = WorkFolderManifest.Describe(source).Files;
            if (item.Files is null || item.Files.Length != files.Count
                || !files.Zip(item.Files, SameFile).All(same => same))
                throw Invalid("The staged file inventory differs from the approved payload.");
            _packages.Add(new(source, work, files, new(index, item.Kind, item.Name, Guid.NewGuid())));
        }
        _phase = Phase.Prepared;
        return _packages.Select(package => package.Ticket).ToArray();

        string Reserve(string path)
        {
            var folder = RequireChild(root, path);
            RequireSeparate(_capture!, folder);
            // The host creates sibling folders, one source and one empty readback per item.
            if (!string.Equals(Path.GetDirectoryName(folder), root, StringComparison.OrdinalIgnoreCase)
                || !folders.Add(folder))
                throw Invalid("Every import folder must be a distinct child of the import workspace.");
            return folder;
        }
    }

    public object Apply(DirectImportItemParams request, Func<DirectImportTarget, string, string, object> write)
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
        CheckSource(request, package.Source);
        var result = write(targets[Next], package.Source, package.Work);
        if (++Next < targets.Length) _phase = Phase.Prepared;
        return result;
    }

    private void Require(Phase expected)
    {
        var previous = _phase;
        _phase = Phase.Stopped;
        if (previous != expected) throw Invalid("The direct import is not ready for this operation.");
    }

    private static bool SameFile(WorkFolderFile actual, WorkFolderFile? expected) =>
        expected is not null && actual.Path == expected.Path
        && actual.Bytes == expected.Bytes && actual.Sha256 == expected.Sha256;

    private sealed class Package(string source, string work, List<WorkFolderFile> files, DirectImportTicket ticket)
    {
        public string Source { get; } = source;
        public string Work { get; } = work;
        public List<WorkFolderFile> Files { get; } = files;
        public DirectImportTicket Ticket { get; } = ticket;
    }
}
