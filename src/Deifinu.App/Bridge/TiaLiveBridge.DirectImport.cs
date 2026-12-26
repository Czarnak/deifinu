using System.IO;
using System.Text.Json;
using Deifinu.Contracts.Protocol;
using Deifinu.Contracts.Worker;
using Deifinu.Core.Editor;
using Deifinu.Core.Vci;
using Deifinu.Core.Vci.ImportPlanning;
using Deifinu.Core.Worker;

namespace Deifinu.App.Bridge;

internal sealed record DirectImportDevice(string Path, LiveHmiDevice Device);

internal sealed record DirectImportTarget(
    Guid Attachment,
    SessionAttachResult Project,
    IReadOnlyList<DirectImportDevice> Devices
);

internal sealed partial class TiaLiveBridge
{
    private static readonly TimeSpan ImportTimeout = TimeSpan.FromMinutes(5);
    private const string UncertainImport = "Disconnect and reconcile the import in TIA Portal before attaching again. "
        + "If the connection was lost or disconnect fails, close and reopen Deifinu.";
    private bool _importRequiresReconciliation;
    private static readonly JsonSerializerOptions ImportJson = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        AllowDuplicateProperties = false,
        UnmappedMemberHandling = System.Text.Json.Serialization.JsonUnmappedMemberHandling.Disallow,
        RespectRequiredConstructorParameters = true,
    };

    internal DirectImportTarget GetDirectImportTarget()
    {
        var (project, attachment) = Attached();
        if (!Path.GetExtension(project.ProjectPath).Equals(".ap21_1", StringComparison.OrdinalIgnoreCase))
            throw Invalid("Direct import requires an attached TIA Portal V21.1 primary project.");
        var devices = project.Devices.Where(device => device.IsPcStation
            && project.Devices.Count(candidate => candidate.DeviceName == device.DeviceName
                || candidate.SoftwareName == device.DeviceName) == 1)
            .Select(device => new DirectImportDevice($"{device.DeviceName}/{device.SoftwareName}", device))
            .ToArray();
        if (devices.Length == 0)
            throw Invalid("No unique WinCC Unified PC Runtime device is available for direct import.");
        return new(attachment, project, devices);
    }

    internal void CaptureDirectImportTarget(
        DirectImportTarget target,
        DirectImportDevice device,
        string capture,
        DirectoryInfo workerFolder
    ) => DuringOperation(Operation.General, () =>
    {
        RequireImportTarget(target);
        CaptureImportTarget(target, device, capture, workerFolder);
        return new object();
    });

    internal string ImportApproved(
        DirectImportTarget target,
        DirectImportDevice device,
        EditorImportPlanDocument reviewed,
        IReadOnlySet<string> replacements,
        EditorProjectSnapshot snapshot,
        string destination,
        Func<string?, Task<string?>> verifyScreen
    ) => (string)DuringOperation(Operation.General, () => Wait(ImportApprovedAsync(
        target, device, reviewed, replacements, snapshot, destination, verifyScreen
    )));

    private void CaptureImportTarget(
        DirectImportTarget target,
        DirectImportDevice device,
        string capture,
        DirectoryInfo workerFolder
    )
    {
        var export = Wait(LiveVciExport.ExportAsync(
            _client,
            new(
                target.Project.ProcessId, target.Project.ProjectPath,
                device.Device.DeviceName, [], [], device.Device.ScreenCount
            )
            {
                ExpectedDevice = device.Device,
                WorkerAttachmentId = target.Project.WorkerAttachmentId,
                DirectCaptureFolder = workerFolder,
            },
            capture,
            workspaces: _workspaces
        ));
        if (export.IsModified)
            throw Invalid("Save the attached TIA project before starting a direct import.");
        if (!export.Published || export.DevicePath != device.Path
            || export.ConfirmedRoots.Count != export.AvailableScreens.Count
            || export.Warnings.Count != 0)
            throw Invalid("The full fresh TIA capture could not be confirmed. "
                + string.Join(" ", export.Warnings));
    }

    private async Task<string> ImportApprovedAsync(
        DirectImportTarget target,
        DirectImportDevice device,
        EditorImportPlanDocument reviewed,
        IReadOnlySet<string> replacements,
        EditorProjectSnapshot snapshot,
        string destination,
        Func<string?, Task<string?>> verifyScreen
    )
    {
        RequireImportTarget(target);
        var output = EditorProjectPaths.FullPath(destination);
        var liveProjectFolder = Path.GetDirectoryName(target.Project.ProjectPath)!;
        if (output.Equals(liveProjectFolder, StringComparison.OrdinalIgnoreCase)
            || EditorProjectPaths.IsInside(liveProjectFolder, output))
            throw Invalid("Choose a backup folder outside the attached TIA project.");
        var items = EditorDirectImport.Items(reviewed.Review);
        EditorDirectImport.ValidateRoutes(items);
        if (items.Any(item => item.Kind == "screen") && await verifyScreen(null).ConfigureAwait(false) != "ready")
            throw new InvalidOperationException("The bundled screen comparator is unavailable.");

        using var run = _workspaces.Open();
        var workerAttachment = target.Project.WorkerAttachmentId;
        async Task<T> CallImportAsync<T>(string method, object parameters) where T : class
        {
            using var reply = await _client.CallAttachedAsync<JsonDocument>(
                workerAttachment, method, parameters, ImportTimeout
            ).ConfigureAwait(false);
            return reply.RootElement.Deserialize<T>(ImportJson)
                ?? throw new InvalidDataException("The worker returned no direct import result.");
        }

        var completed = new List<string>();
        string? active = null;
        string? error = null;
        string? endError = null;
        var importId = Guid.NewGuid();
        EditorImportApprovalReceipt? published = null;
        try
        {
            var begin = await CallImportAsync<DirectImportBegin>(
                "hmi.import.begin",
                new
                {
                    ImportId = importId,
                    target.Project.ProcessId,
                    target.Project.ProjectPath,
                    Device = device.Device.DeviceName,
                    ExpectedSoftwareName = device.Device.SoftwareName,
                    WorkFolder = run.Payload.FullName,
                    Items = items.Select(item => new { item.Kind, item.Name, item.Group, item.Replace }),
                }
            ).ConfigureAwait(false);
            if (begin.ImportId != importId)
                throw new InvalidDataException("The TIA worker did not confirm the direct import session.");
            var capture = Path.Combine(run.Payload.FullName, "fresh");
            CaptureImportTarget(target, device, capture, run.Payload.CreateSubdirectory("capture"));
            var approved = EditorImportPlanSession.ApproveLive(reviewed, capture, replacements, snapshot);

            var handoff = Path.Combine(run.Payload.FullName, "checked");
            var receipt = approved.PublishLiveBackup(handoff);
            if (receipt.PlanId != approved.Document.Review.PlanId)
                throw new InvalidDataException("The prepared handoff does not match the final approval.");
            items = EditorDirectImport.Items(approved.Document.Review);
            EditorDirectImport.ValidateRoutes(items);
            await EditorImportComparison.ValidateDirectHandoffAsync(handoff, receipt,
                (name, expected) => VerifyScreenAsync(name, new { ExpectedOnly = true, Expected = expected }, verifyScreen)
            ).ConfigureAwait(false);
            var prepared = items.Select((item, index) =>
            {
                var source = run.Payload.CreateSubdirectory($"in{index:D4}").FullName;
                var files = run.Payload.CreateSubdirectory($"out{index:D4}").FullName;
                var comparison = Path.Combine(run.Payload.FullName, $"compare{index:D4}");
                var inventory = EditorDirectImport.StageInput(handoff, item, source);
                return (Item: item, Source: source, Files: files, Comparison: comparison, Inventory: inventory);
            }).ToArray();

            var preflight = await CallImportAsync<DirectImportPreflight>(
                "hmi.import.preflight",
                new
                {
                    ImportId = importId,
                    Items = prepared.Select(entry => new
                    {
                        ImportId = importId,
                        entry.Item.Kind, entry.Item.Name, entry.Item.Group, entry.Item.Replace,
                        SourceFolder = entry.Source,
                        WorkFolder = entry.Files,
                        Files = entry.Inventory,
                    }),
                }
            ).ConfigureAwait(false);
            var receipts = new HashSet<Guid>();
            if (preflight.ImportId != importId || preflight.Receipts is null
                || preflight.Receipts.Length != prepared.Length
                || preflight.Receipts.Where((ticket, index) =>
                    ticket is null || ticket.Index != index || ticket.Name != prepared[index].Item.Name
                    || ticket.Kind != prepared[index].Item.Kind || ticket.Receipt == Guid.Empty
                    || !receipts.Add(ticket.Receipt)).Any())
                throw new InvalidDataException("The worker did not confirm preflight of every approved item.");

            // External comparison and worker requests may have yielded control since staging.
            await EditorImportComparison.ValidateDirectHandoffAsync(handoff, receipt).ConfigureAwait(false);
            published = approved.PublishLiveBackup(output);
            if (published != receipt)
                throw new InvalidDataException("The durable backup receipt differs from the approved handoff.");
            await EditorImportComparison.ValidateDirectHandoffAsync(output, receipt).ConfigureAwait(false);
            foreach (var (item, source, files, readback, _) in prepared)
            {
                await EditorImportComparison.ValidateDirectHandoffAsync(handoff, receipt, onlyPath: item.SourcePath)
                    .ConfigureAwait(false);
                await EditorImportComparison.ValidateDirectHandoffAsync(output, receipt, onlyPath: item.SourcePath)
                    .ConfigureAwait(false);
                active = item.SourcePath;
                var read = await CallImportAsync<DirectImportReadback>(
                    "hmi.import.item",
                    new
                    {
                        ImportId = importId,
                        Receipt = preflight.Receipts[completed.Count].Receipt,
                        item.Kind,
                        item.Name,
                        item.Group,
                        item.Replace,
                        SourceFolder = source,
                        WorkFolder = files,
                    }
                ).ConfigureAwait(false);
                EditorDirectImport.StageReadback(item, files, readback,
                    read.Files ?? throw new InvalidDataException("The worker response omitted the exported files."));
                var comparison = EditorImportComparison.ReadHandoff(handoff, readback, receipt.PlanDigest);
                await VerifyItemAsync(comparison, item, verifyScreen).ConfigureAwait(false);
                completed.Add(active);
                active = null;
            }
        }
        catch (Exception exception) when (IsImportFailure(exception))
        {
            error = exception.Message;
        }
        finally
        {
            // Begin may have acquired exclusive access before its reply was lost.
            try
            {
                var end = await CallImportAsync<DirectImportEnd>(
                    "hmi.import.end", new { ImportId = importId }
                ).ConfigureAwait(false);
                if (!end.Ended || end.ImportId != importId)
                    throw new InvalidDataException("The worker returned no confirmation for this import.");
            }
            catch (Exception exception) when (IsImportFailure(exception))
            {
                endError = "The worker could not confirm that it released exclusive access. "
                    + exception.Message;
            }
            if (endError is not null || active is not null)
            {
                lock (_gate)
                    _importRequiresReconciliation = true;
            }
        }

        var unstarted = items.Skip(completed.Count + (active is null ? 0 : 1))
            .Select(item => item.SourcePath).ToArray();
        string? reportError = null;
        if (published is not null)
        {
            try
            {
                using var report = File.Open(
                    EditorProjectPaths.Resolve(output, "direct-result.json"), FileMode.CreateNew
                );
                JsonSerializer.Serialize(report, new
                {
                    published.PlanId,
                    published.PlanDigest,
                    ReviewPlanId = reviewed.Review.PlanId,
                    Completed = completed,
                    Failed = active,
                    NotStarted = unstarted,
                    Error = error,
                    ReleaseError = endError,
                }, ImportJson);
            }
            catch (Exception exception) when (EditorProjectPaths.IsFileError(exception))
            {
                reportError = $"The result file could not be written. {exception.Message}";
            }
        }

        var lines = new List<string> { "The TIA project was not saved." };
        if (published is not null)
            lines.Add($"Backup and approved packages: {output}");
        if (error is not null)
            lines.Add(error);
        if (endError is not null)
            lines.Add(endError);
        if (reportError is not null)
            lines.Add(reportError);
        if (endError is not null || active is not null)
            lines.Add(UncertainImport);
        lines.Add($"Completed and verified ({completed.Count}): {string.Join(", ", completed)}");
        if (active is not null)
            lines.Add($"Failed or unverified: {active}. This item may have changed in TIA.");
        if (unstarted.Length > 0)
            lines.Add($"Not started ({unstarted.Length}): {string.Join(", ", unstarted)}");
        return string.Join(Environment.NewLine, lines);
    }

    private static async Task VerifyItemAsync(
        EditorImportComparison comparison,
        EditorDirectImportItem item,
        Func<string?, Task<string?>> verifyScreen
    )
    {
        if (item.Kind != "screen")
        {
            var diagnostics = comparison.ReadAsset(item.SourcePath);
            if (diagnostics.Count > 0)
                throw new InvalidDataException(string.Join(" ", diagnostics.Select(issue => issue.Message)));
            return;
        }

        var pair = comparison.ReadScreen(item.SourcePath);
        if (pair.Diagnostics.Count > 0)
            throw new InvalidDataException(string.Join(" ", pair.Diagnostics.Select(issue => issue.Message)));
        if (pair is not { Expected: { } expected, Actual: { } actual })
            throw new InvalidDataException($"TIA did not export the exact approved screen '{item.Name}'.");
        await VerifyScreenAsync(item.Name, new { Expected = expected, Actual = actual }, verifyScreen).ConfigureAwait(false);
    }

    private static async Task VerifyScreenAsync(string name, object input, Func<string?, Task<string?>> verifyScreen)
    {
        var request = ProtocolJson.Serialize(input);
        var response = await verifyScreen(request).ConfigureAwait(false);
        if (response is null)
            throw new InvalidOperationException("The bundled screen comparator did not answer.");
        var result = EditorImportVerificationResult.Parse(response, name);
        if (!result.Equal)
            throw new InvalidDataException(string.Join(" ", result.Differences.Select(issue => issue.Message)));
    }

    private void RequireImportTarget(DirectImportTarget expected)
    {
        var (project, attachment) = Attached();
        if (attachment != expected.Attachment || project.WorkerAttachmentId != expected.Project.WorkerAttachmentId)
            throw Invalid("The attached TIA project changed. Review a new direct import plan.");
    }

    private static bool IsImportFailure(Exception exception) =>
        EditorProjectPaths.IsFileError(exception)
        || exception is WorkerException or ProtocolException or InvalidOperationException
            or OperationCanceledException or TimeoutException;

    private sealed record DirectImportBegin(Guid ImportId);
    private sealed record DirectImportPreflight(Guid ImportId, ImportTicket[] Receipts);
    private sealed record ImportTicket(int? Index, string Kind, string Name, Guid Receipt);
    private sealed record DirectImportReadback(WorkFolderFile[] Files);
    private sealed record DirectImportEnd(bool Ended, Guid ImportId);
}
