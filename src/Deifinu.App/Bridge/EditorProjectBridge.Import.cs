using System.IO;
using Deifinu.Contracts.Protocol;
using Deifinu.Core.Editor;
using Deifinu.Core.Vci;
using Deifinu.Core.Vci.ImportPlanning;

namespace Deifinu.App.Bridge;

internal sealed partial class EditorProjectBridge
{
    public const string PickImportTargetMethod = "host.editor.pickImportTarget";
    public const string ReviewImportMethod = "host.editor.reviewImport";

    private ImportTarget? _importTarget;
    private PublishedHandoff? _publishedHandoff;

    public static bool IsImportPlanMethod(string method) =>
        method is PickImportTargetMethod or ReviewImportMethod || IsDirectImportMethod(method);

    private object? PickImportTarget(RpcRequest request)
    {
        var parameters = Parameters(request);
        Session session;
        lock (_gate)
        {
            session = RequireSession(parameters);
            _importTarget = null;
        }

        var pick = _options.PickImportTarget
            ?? throw Invalid("The desktop import target picker is unavailable.");
        var selected = pick();
        if (selected is null)
            return null;

        var root = EditorImportPlanSession.RequireSeparateTargetFolder(
            session.Snapshot.Root,
            selected
        );
        var devices = VciWorkspaceReader.Read(root).DevicePaths;
        if (devices.Count == 0)
            throw Invalid("Choose a fresh SIMATIC SD export containing a WinCC Unified device.");

        var target = new ImportTarget(Guid.NewGuid(), root, devices);
        lock (_gate)
        {
            _ = RequireSession(parameters);
            _importTarget = target;
        }
        return new { TargetId = target.Id, target.Devices };
    }

    private object? ReviewImport(RpcRequest request)
    {
        var parameters = Parameters(request);
        var device = RequireString(parameters, "devicePath");
        var screen = parameters.TryGetProperty("screenPath", out _)
            ? RequireString(parameters, "screenPath")
            : null;
        Session session;
        ImportTarget target;
        lock (_gate)
        {
            session = RequireSession(parameters);
            if (
                _importTarget is not { } picked
                || !Guid.TryParse(RequireString(parameters, "targetId"), out var requested)
                || picked.Id != requested
                || !picked.Devices.Contains(device, StringComparer.Ordinal)
            )
                throw Invalid("Pick the target export and select one of its exact device paths.");
            target = picked;
        }

        if (
            screen is not null
            && (
                !screen.EndsWith(
                    VciImportScreenStamp.ScreenSuffix,
                    StringComparison.OrdinalIgnoreCase
                )
                || !session.Snapshot.Files.Any(file =>
                    file.Path == EditorProject.SourcePrefix + screen
                )
            )
        )
            throw Invalid("Select an exact source screen from the saved editor project.");

        var show = _options.ShowImportReview
            ?? throw Invalid("The desktop import review is unavailable.");
        var document = EditorImportPlanSession
            .Read(
                new(session.Snapshot.Root, target.Root, device, screen is null ? [] : [screen]),
                session.Snapshot
            )
            .Document;
        PublishedHandoff? published = null;
        show(new EditorImportReview(document.Review, (replacements, destination) =>
            {
                if (_workspaces.IsInternalDestination(destination))
                    throw new InvalidDataException(
                        "Choose a handoff folder outside Deifinu's temporary workspace."
                    );
                var root = EditorProjectPaths.FullPath(destination);
                var receipt = EditorImportPlanSession.Approve(
                    document,
                    replacements,
                    root,
                    session.Snapshot
                );
                published = new(Guid.NewGuid(), root, receipt);
            }));
        if (published is null)
            return null;

        lock (_gate)
        {
            _ = RequireSession(parameters);
            _publishedHandoff = published;
        }
        return new
        {
            HandoffId = published.Id,
            published.Receipt.PlanId,
            Name = Path.GetFileName(published.Root),
        };
    }

    // Called only by the comparison RPC when given an opaque handoff identifier.
    private PublishedHandoff RequireApprovedHandoff(Guid id)
    {
        lock (_gate)
        {
            return _publishedHandoff is { } handoff && handoff.Id == id
                ? handoff
                : throw Invalid("Select the approved handoff folder again before comparing.");
        }
    }

    private sealed record ImportTarget(Guid Id, string Root, IReadOnlyList<string> Devices);

    private sealed record PublishedHandoff(
        Guid Id,
        string Root,
        EditorImportApprovalReceipt Receipt
    );
}
