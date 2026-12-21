using System.IO;
using Deifinu.Contracts.Protocol;
using Deifinu.Core.Editor;
using Deifinu.Core.Vci.ImportPlanning;
using Deifinu.Core.Worker;

namespace Deifinu.App.Bridge;

internal sealed partial class EditorProjectBridge
{
    public const string PickDirectImportTargetMethod = "host.editor.pickDirectImportTarget";
    public const string ReviewDirectImportMethod = "host.editor.reviewDirectImport";

    private DirectImportSelection? _directSelection;

    public static bool IsDirectImportMethod(string method) =>
        method is PickDirectImportTargetMethod or ReviewDirectImportMethod;

    private object PickDirectImportTarget(RpcRequest request, TiaLiveBridge? tia)
    {
        var parameters = Parameters(request);
        var bridge = tia ?? throw Invalid("The desktop TIA connection is unavailable.");
        lock (_gate)
        {
            var session = RequireSession(parameters);
            _directSelection = null;
            var target = bridge.GetDirectImportTarget();
            var selection = new DirectImportSelection(Guid.NewGuid(), session.Id, target);
            _directSelection = selection;
            return new
            {
                TargetId = selection.Id,
                Project = target.Project.ProjectPath,
                Devices = target.Devices.Select(device => device.Path),
            };
        }
    }

    private object? ReviewDirectImport(RpcRequest request, TiaLiveBridge? tia)
    {
        var parameters = Parameters(request);
        var devicePath = RequireString(parameters, "devicePath");
        var bridge = tia ?? throw Invalid("The desktop TIA connection is unavailable.");
        var show = _options.ShowImportReview
            ?? throw Invalid("The desktop import review is unavailable.");
        var verify = _options.VerifyDirectImportScreen
            ?? throw Invalid("The desktop screen comparator is unavailable.");
        Session session;
        DirectImportSelection selection;
        DirectImportDevice device;
        lock (_gate)
        {
            session = RequireSession(parameters);
            if (_directSelection is not { } target || target.SessionId != session.Id
                || !Guid.TryParse(RequireString(parameters, "targetId"), out var requested)
                || target.Id != requested
                || target.Target.Devices.SingleOrDefault(device => device.Path == devicePath) is not { } selected)
                throw Invalid("Choose the attached TIA project and one of its exact device paths.");
            selection = target;
            device = selected;
        }

        using var capture = _workspaces.Open();
        var workspace = Path.Combine(capture.Payload.FullName, "target");
        try
        {
            bridge.CaptureDirectImportTarget(
                selection.Target, device, workspace, capture.Payload.CreateSubdirectory("capture")
            );
        }
        catch (WorkerException exception)
        {
            throw new EditorProjectException(exception.Code, exception.Message);
        }
        var reviewed = EditorImportPlanSession.ReadLive(
            new(session.Snapshot.Root, workspace, device.Path, []),
            session.Snapshot,
            selection.Target.Project.ProjectPath
        ).Document;
        VciImportPlan plan = reviewed.Review;
        try
        {
            EditorDirectImport.ValidateRoutes(EditorDirectImport.Items(plan));
        }
        catch (InvalidDataException exception)
        {
            plan = plan with
            {
                Diagnostics = [.. plan.Diagnostics, new("direct_route_unverified", exception.Message)],
            };
        }

        string? status = null;
        var approved = 0;
        show(new EditorImportReview(
            plan,
            (_, _) => throw Invalid("Choose the manual import review for a VCI handoff."),
            selection.Target.Project.ProjectPath,
            (replacements, destination) =>
            {
                if (Interlocked.Exchange(ref approved, 1) != 0)
                    throw Invalid("This direct import approval was already used.");
                if (_workspaces.IsInternalDestination(destination))
                    throw Invalid("Choose a backup folder outside Deifinu's temporary workspace.");
                lock (_gate)
                    _ = RequireSession(parameters);
                try
                {
                    var result = bridge.ImportApproved(
                        selection.Target, device, reviewed, replacements, session.Snapshot, destination, verify
                    );
                    status = result;
                    return Task.FromResult(result);
                }
                catch (WorkerException exception)
                {
                    throw new EditorProjectException(exception.Code, exception.Message);
                }
            }
        ));
        return status is null ? null : new { Status = status };
    }

    private sealed record DirectImportSelection(Guid Id, Guid SessionId, DirectImportTarget Target);
}
