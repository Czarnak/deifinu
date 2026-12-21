using System.Text;
using System.Text.Json;
using Deifinu.Contracts.Protocol;
using Deifinu.Core.Vci;
using Deifinu.Core.Vci.ImportPlanning;

namespace Deifinu.Core.Editor;

internal sealed record EditorImportSource(
    string Project,
    string Export,
    string Device,
    string[] Screens
);

internal sealed record EditorImportPlanDocument(
    int Version,
    EditorImportSource Source,
    VciImportPlan Review
);

internal sealed record EditorImportApprovalReceipt(string PlanId, string PlanDigest);

/// <summary>Reads exact source packages and publishes the local VCI handoff after desktop approval.</summary>
internal sealed class EditorImportPlanSession
{
    private const int Version = 1;
    private const string SourcePrefix = EditorProject.SourcePrefix;
    private const string ScreenFolder = "/Screens/";
    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web)
    {
        RespectRequiredConstructorParameters = true,
    };

    private readonly Dictionary<string, VciScreenPackage> _edited;
    private readonly Dictionary<string, VciScreenPackage> _targets;
    private readonly EditorImportAssetSet _assets;

    private EditorImportPlanSession(
        EditorImportPlanDocument document,
        Dictionary<string, VciScreenPackage> edited,
        Dictionary<string, VciScreenPackage> targets,
        EditorImportAssetSet assets
    )
    {
        Document = document;
        _edited = edited;
        _targets = targets;
        _assets = assets;
    }

    public EditorImportPlanDocument Document { get; }

    public static EditorImportPlanDocument ReadDocument(string path)
    {
        var exact = EditorProjectPaths.FullPath(path);
        using var stream = File.OpenRead(exact);
        if (stream.Length is 0 or > 16 * 1024 * 1024)
            throw new InvalidDataException("The import plan file is empty or too large.");
        var result = JsonSerializer.Deserialize<EditorImportPlanDocument>(stream, Json);
        if (
            result is not { Version: Version, Source: not null, Review: not null }
            || string.IsNullOrWhiteSpace(result.Source.Project)
            || !Path.IsPathFullyQualified(result.Source.Project)
            || string.IsNullOrWhiteSpace(result.Source.Export)
            || !Path.IsPathFullyQualified(result.Source.Export)
            || string.IsNullOrWhiteSpace(result.Source.Device)
            || result.Source.Screens is not { Length: <= 8192 }
            || result.Source.Screens.Any(string.IsNullOrWhiteSpace)
            || string.IsNullOrEmpty(result.Review.PlanId)
        )
            throw new InvalidDataException("Choose a Deifinu VCI import plan file.");

        return result;
    }

    public static EditorImportPlanSession Read(EditorImportSource request) =>
        Read(request, null, null, null).Session;

    public static EditorImportPlanSession Read(
        EditorImportSource request,
        EditorProjectSnapshot snapshot
    ) => Read(request, null, null, null, snapshot).Session;

    internal static EditorImportPlanSession ReadLive(
        EditorImportSource request,
        EditorProjectSnapshot snapshot,
        string targetIdentity
    ) => Read(request, null, null, null, snapshot, targetIdentity).Session;

    internal static EditorImportPlanSession ApproveLive(
        EditorImportPlanDocument reviewed,
        string freshExport,
        IReadOnlySet<string> replacements,
        EditorProjectSnapshot snapshot
    ) => Read(
        reviewed.Source with { Export = freshExport },
        replacements,
        reviewed.Review.PlanId,
        null,
        snapshot,
        reviewed.Review.TargetIdentity
    ).Session;

    public static void Approve(
        EditorImportPlanDocument reviewed,
        IReadOnlySet<string> replacements,
        string destination
    ) => Read(reviewed.Source, replacements, reviewed.Review.PlanId, destination);

    public static EditorImportApprovalReceipt Approve(
        EditorImportPlanDocument reviewed,
        IReadOnlySet<string> replacements,
        string destination,
        EditorProjectSnapshot snapshot
    ) =>
        Read(reviewed.Source, replacements, reviewed.Review.PlanId, destination, snapshot).Receipt
        ?? throw new InvalidOperationException("The import handoff was not published.");

    public static string RequireSeparateTargetFolder(string projectRoot, string requestedExport)
    {
        var export = EditorProjectPaths.FullPath(requestedExport);
        if (SameOrInside(projectRoot, export) || SameOrInside(export, projectRoot))
            throw new InvalidDataException(
                "Use a separate, complete, fresh VCI export for the target device."
            );
        return export;
    }

    private static (EditorImportPlanSession Session, EditorImportApprovalReceipt? Receipt) Read(
        EditorImportSource request,
        IReadOnlySet<string>? replacements,
        string? reviewId,
        string? approvedDestination,
        EditorProjectSnapshot? snapshot = null,
        string? targetIdentity = null
    )
    {
        var root = EditorProject.RequireProjectRoot(request.Project);
        var export = RequireSeparateTargetFolder(root, request.Export);

        var device = request.Device.Replace('\\', '/');
        if (device != ".")
            _ = EditorProjectPaths.Resolve(export, device);

        // Keep the editable capture coherent with its manifest, provenance and baseline.
        using var transaction = EditorProjectTransaction.Open(root);
        snapshot?.RequireImportVersion(root);
        var project = EditorProject.Open(root);
        var workspace = project.ReadWorkspace()
            ?? throw new InvalidDataException(
                "The editable project has no retained VCI source files."
            );
        var target = VciWorkspaceReader.Read(export);
        if (!target.DevicePaths.Contains(device, StringComparer.Ordinal)
            && !(targetIdentity is not null && target.DevicePaths.Count == 0))
            throw new InvalidDataException(
                "The export does not contain the exact requested target device path."
            );
        var targetPrefix = device == "." ? "Screens/" : device + ScreenFolder;
        if (
            target.Screens.Any(package =>
                package.Screen.Path.StartsWith(targetPrefix, StringComparison.OrdinalIgnoreCase)
                && ExactDevice(package) != device
            )
        )
            throw new InvalidDataException(
                "The target export contains ambiguous screen paths under the selected device."
            );
        var targetPackages = ReadPackages(
            target,
            package => ExactDevice(package) == device,
            device
        );
        var chosen =
            request.Screens.Length == 0
                ? project.Screens
                : request.Screens.Select(project.FindScreen).ToArray();
        var matching = chosen
            .Where(screen =>
                DeviceOf(screen.SourcePath) == device
                || (project.IsDraft(screen) && DeviceOf(screen.SourcePath) == ".")
            )
            .ToArray();
        if (request.Screens.Length != 0 && matching.Length != request.Screens.Length)
            throw new InvalidDataException(
                "A requested screen belongs to a different device from the target."
            );

        var matchingPaths = matching
            .Select(screen => screen.SourcePath)
            .ToHashSet(StringComparer.Ordinal);
        var current = ReadPackages(
            workspace,
            package => matchingPaths.Contains(package.Screen.Path),
            device
        );
        var baselineRoot = project.ResolveBaseline("source");
        var baseline = Directory.Exists(baselineRoot)
            ? VciWorkspaceReader.Read(baselineRoot)
            : null;
        var originalStamps = project.Baseline.ToDictionary(
            entry => entry.Path,
            StringComparer.Ordinal
        );
        var packages = new Dictionary<string, VciScreenPackage>(StringComparer.Ordinal);
        var candidates = new List<VciImportCandidate>();
        foreach (var screen in matching)
        {
            if (!current.TryGetValue(screen.SourcePath, out var package))
                throw new InvalidDataException(
                    $"The retained package for '{screen.View.Name}' cannot be read."
                );
            var edited = VciImportScreenStamp.FromExport(package);
            if (edited.Name != screen.View.Name)
                throw new InvalidDataException(
                    $"The retained screen '{screen.SourcePath}' does not match its saved viewer name."
                );
            VerifyManifestVersions(project, edited);

            VciImportScreenStamp? before = null;
            if (!project.IsDraft(screen))
            {
                var previous = baseline?.Screens.SingleOrDefault(entry =>
                    entry.Screen.Path == screen.SourcePath
                )
                    ?? throw new InvalidDataException(
                        $"The captured baseline for '{edited.Name}' is missing."
                    );
                before = VciImportScreenStamp.FromExport(previous);
                foreach (var file in before.PackageFiles())
                {
                    var recorded = originalStamps.GetValueOrDefault(SourcePrefix + file.Path)?.Hash;
                    if (!string.Equals(recorded, file.Sha256, StringComparison.OrdinalIgnoreCase))
                        throw new InvalidDataException(
                            $"The captured baseline for '{file.Path}' was modified."
                        );
                }
            }
            else if (device != "." && DeviceOf(edited.SourcePath) == ".")
            {
                edited = edited with { SourcePath = $"{device}/{edited.SourcePath}" };
            }

            if (request.Screens.Length == 0 && before?.Files == edited.Files)
                continue;
            if (!packages.TryAdd(edited.SourcePath, package))
                throw new InvalidDataException(
                    $"The plan has two packages for '{edited.SourcePath}'."
                );
            candidates.Add(new(edited, before));
        }

        var normalized = new EditorImportSource(root, export, device, request.Screens);
        var targetStamp = new VciImportTarget(
            targetIdentity ?? export,
            device,
            targetPackages.Values.Select(VciImportScreenStamp.FromExport).ToArray()
        );
        var assets = request.Screens.Length == 0
            ? EditorImportAssets.Plan(project, workspace, baseline, target, device, null)
            : EditorImportAssetSet.Empty;
        var initial = WithAssets(VciImportPlanner.Plan(root, candidates, targetStamp), assets);
        if (reviewId is not null && initial.PlanId != reviewId)
            throw new InvalidDataException(
                "The edited project or target export changed. Prepare a new import plan."
            );
        var plan = initial;
        if (replacements is not null)
        {
            if (assets.Rows.Count != 0)
                assets = EditorImportAssets.Plan(project, workspace, baseline, target, device, replacements);
            plan = WithAssets(
                VciImportPlanner.Plan(root, candidates, targetStamp,
                    replacements.Where(path => !assets.Selects(path)).ToArray()),
                assets
            );
        }
        var session = new EditorImportPlanSession(
            new(Version, normalized, plan),
            packages,
            targetPackages,
            assets
        );
        return (session, approvedDestination is null ? null : session.Publish(approvedDestination));
    }

    private static VciImportPlan WithAssets(VciImportPlan plan, EditorImportAssetSet assets) =>
        assets.Rows.Count == 0
            ? plan
            : plan with
            {
                PlanId = VciImportFileHashes.Digest(
                    JsonSerializer.SerializeToUtf8Bytes(new { plan.PlanId, assets.Rows }, Json)
                ),
                Diagnostics = plan.Diagnostics.Where(issue => issue.Code != "no_screens_to_import").ToArray(),
                Assets = assets.Rows,
            };

    public static EditorImportPlanSession Refresh(EditorImportPlanDocument requested)
    {
        var session = Read(requested.Source);
        if (
            !string.Equals(
                session.Document.Review.PlanId,
                requested.Review.PlanId,
                StringComparison.Ordinal
            )
        )
            throw new InvalidDataException(
                "The edited project or target export changed. Prepare a new import plan."
            );
        return session;
    }

    public void WritePlanFile(string path)
    {
        var file = EditorProjectPaths.FullPath(path);
        RequireOutsideInputs(file);
        using var stream = new FileStream(
            file,
            FileMode.CreateNew,
            FileAccess.Write,
            FileShare.None
        );
        JsonSerializer.Serialize(stream, Document, Json);
    }

    private EditorImportApprovalReceipt Publish(string requestedDestination)
        => Publish(requestedDestination, direct: false);

    internal EditorImportApprovalReceipt PublishLiveBackup(string destination)
        => Publish(destination, direct: true);

    private EditorImportApprovalReceipt Publish(string requestedDestination, bool direct)
    {
        var plan = Document.Review;
        if (!plan.CanApprove)
            throw new InvalidDataException(
                "Resolve all blockers and approve each item that will be replaced."
            );
        var destination = EditorProjectPaths.FullPath(requestedDestination);
        RequireOutsideInputs(destination);
        if (Path.Exists(destination))
            throw new IOException("Choose a new VCI handoff folder.");
        var parent = Path.GetDirectoryName(destination)
            ?? throw new IOException("Choose a folder below the drive root.");
        if (!Directory.Exists(parent))
            throw new DirectoryNotFoundException(
                "The parent of the VCI handoff folder must already exist."
            );

        if (!direct)
        {
            foreach (var file in plan.Screens.SelectMany(screen => screen.Edited.PackageFiles())
                .Concat((plan.Assets ?? []).SelectMany(asset => asset.Edited.Files))
                .Where(file => file.Sha256 is not null))
            {
                var final = EditorProjectPaths.Resolve(destination, "workspace/" + file.Path);
                if (final.Length >= 256)
                    throw new IOException(
                        "The destination would exceed TIA’s VCI path limit. Choose a shorter location."
                    );
            }
        }

        var planBytes = Encoding.UTF8.GetBytes(ProtocolJson.Serialize(plan));
        var receipt = new EditorImportApprovalReceipt(
            plan.PlanId,
            VciImportFileHashes.Digest(planBytes)
        );
        var stage = EditorProjectPaths.Resolve(parent, $".deifinu-import-{Guid.NewGuid():N}");
        Directory.CreateDirectory(stage);
        try
        {
            if (!direct)
                Directory.CreateDirectory(EditorProjectPaths.Resolve(stage, "workspace"));
            foreach (var screen in plan.Screens)
            {
                WritePackage(stage, "approved", screen.Edited, _edited[screen.Edited.SourcePath]);
                if (screen.Target is { } target)
                    WritePackage(stage, "backup", target, _targets[target.SourcePath]);
            }
            foreach (var asset in plan.Assets ?? [])
            {
                _assets.Edited[asset.Edited.SourcePath].Write(stage, "approved");
                if (asset.Target is { } target)
                    _assets.Targets[target.SourcePath].Write(stage, "backup");
            }
            File.WriteAllText(
                EditorProjectPaths.Resolve(stage, "instructions.txt"),
                direct ? DirectInstructions(plan) : Instructions(plan)
            );
            File.WriteAllBytes(EditorProjectPaths.Resolve(stage, "plan.json"), planBytes);
            Directory.Move(stage, destination);
        }
        finally
        {
            if (Directory.Exists(stage))
                Directory.Delete(EditorProjectPaths.FullPath(stage), recursive: true);
        }
        return receipt;
    }

    private static string DirectInstructions(VciImportPlan plan) =>
        $"""
        Direct import to TIA Portal
        Target: {plan.TargetIdentity}
        Device: {plan.DevicePath}

        The backup folder contains the original files from the live target before the first write.
        The approved folder contains the approved packages. The direct-result.json file, when present,
        records what the running app confirmed. Deifinu does not save the TIA project.

        Before saving in TIA, close the project without saving to discard the import.
        After saving, back up your current TIA project before restoring any replaced screen or script.
        Export that exact screen or script from TIA into a new VCI workspace, replace its package
        with the corresponding original files from backup, then import that mapped row in TIA.
        Remove any companions present in the new export that were absent from the original backup.
        Tag merges cannot be undone by VCI. Delete newly imported objects in TIA if needed.
        """;

    private void RequireOutsideInputs(string path)
    {
        if (
            SameOrInside(Document.Source.Project, path)
            || SameOrInside(Document.Source.Export, path)
        )
            throw new IOException(
                "Choose a location outside the editable project and target export."
            );
        for (
            var parent = Path.GetDirectoryName(path);
            parent is not null;
            parent = Path.GetDirectoryName(parent)
        )
        {
            if (Directory.Exists(Path.Combine(parent, ".vci")))
                throw new IOException("Choose a location outside an existing TIA VCI workspace.");
        }
    }

    private static Dictionary<string, VciScreenPackage> ReadPackages(
        VciWorkspace workspace,
        Func<VciScreenPackage, bool> selected,
        string device
    )
    {
        var result = new Dictionary<string, VciScreenPackage>(StringComparer.Ordinal);
        foreach (var package in workspace.Screens.Where(selected))
        {
            var path = package.Screen.Path;
            var stem = path[..^VciImportScreenStamp.ScreenSuffix.Length];
            if (
                workspace.Diagnostics.Any(issue =>
                    issue.Path.Equals(path, StringComparison.OrdinalIgnoreCase)
                    || issue.Path.StartsWith(stem + ".screen.", StringComparison.OrdinalIgnoreCase)
                )
            )
                throw new InvalidDataException(
                    $"Fix the SIMATIC SD diagnostics for '{path}' before planning an import."
                );
            if (!result.TryAdd(path, package))
                throw new InvalidDataException(
                    $"The export contains a duplicate screen source under '{device}'."
                );
        }
        return result;
    }

    private static void VerifyManifestVersions(EditorProject project, VciImportScreenStamp stamp)
    {
        foreach (var file in stamp.PackageFiles())
        {
            var path = SourcePrefix + file.Path;
            var retained = project.SourceFiles.Contains(path, StringComparer.Ordinal);
            if (
                retained != (file.Sha256 is not null)
                || (file.Sha256 is null && Path.Exists(project.Resolve(path)))
            )
                throw new InvalidDataException(
                    $"The retained VCI package for '{stamp.Name}' does not match the project manifest."
                );
        }
    }

    private static string? ExactDevice(VciScreenPackage package) =>
        VciDeviceResources.ScreenDevice(package) is { } device
        && device == DeviceOf(package.Screen.Path)
            ? device
            : null;

    private static string? DeviceOf(string path)
    {
        var rooted = "/" + path;
        var folder = rooted.IndexOf(ScreenFolder, StringComparison.Ordinal);
        return folder switch
        {
            < 0 => null,
            0 => ".",
            _ => rooted[1..folder],
        };
    }

    private static bool SameOrInside(string root, string path) =>
        root.Equals(path, StringComparison.OrdinalIgnoreCase)
        || EditorProjectPaths.IsInside(root, path);

    private static void WritePackage(
        string root,
        string folder,
        VciImportScreenStamp stamp,
        VciScreenPackage package
    )
    {
        VciSource?[] sources =
        [
            package.Screen,
            package.TextLibrary,
            package.FontLibrary,
            package.EventModule,
            package.TriggerModule,
        ];
        foreach (var (file, source) in stamp.PackageFiles().Zip(sources))
        {
            if (source is null)
                continue;
            var output = EditorProjectPaths.Resolve(root, $"{folder}/{file.Path}");
            Directory.CreateDirectory(Path.GetDirectoryName(output)!);
            using var stream = new FileStream(
                output,
                FileMode.CreateNew,
                FileAccess.Write,
                FileShare.None
            );
            stream.Write(source.Content.Span);
        }
    }

    private static string Instructions(VciImportPlan plan)
    {
        var text = new StringBuilder();
        text.AppendLine("Deifinu VCI handoff");
        text.AppendLine($"Target device: {plan.DevicePath}");
        text.AppendLine($"Reviewed target export: {plan.TargetIdentity}");
        text.AppendLine($"Approved plan: {plan.PlanId}");
        text.AppendLine();
        text.AppendLine(
            "1. In TIA Portal, add a new SIMATIC SD VCI workspace pointing to the empty workspace subfolder here."
        );
        text.AppendLine(
            "2. Check that the open project and device still match the approved target before importing. If any target changed, prepare a new plan."
        );
        text.AppendLine(
            "3. For each replacement, export the exact existing item into this new workspace to establish a mapping. If its package differs from backup, stop and prepare a new plan."
        );
        text.AppendLine(
            "4. Copy the complete approved package into the matching path under workspace. Remove only an omitted companion of the exact approved replacement from this new workspace."
        );
        text.AppendLine(
            "5. Import tag tables, scripts, then screens. For an existing item, select the exact mapped row and choose Import from workspace. For a new item, drag its exact workspace leaf into the matching TIA collection."
        );
        text.AppendLine(
            "6. Review TIA’s import messages and read the imported items back before saving the project."
        );
        text.AppendLine();
        foreach (var screen in plan.Screens)
        {
            text.AppendLine($"{screen.Action} {screen.Edited.SourcePath}");
            foreach (
                var file in screen.Edited.PackageFiles().Where(file => file.Sha256 is not null)
            )
                text.AppendLine($"  approved/{file.Path}");
            if (screen.Target is { } target)
            {
                foreach (var file in target.PackageFiles().Where(file => file.Sha256 is not null))
                    text.AppendLine($"  backup/{file.Path}");
                foreach (
                    var omitted in target
                        .PackageFiles()
                        .Zip(screen.Edited.PackageFiles())
                        .Where(pair => pair.First.Sha256 is not null && pair.Second.Sha256 is null)
                )
                    text.AppendLine($"  Omit workspace/{omitted.Second.Path}");
            }
        }
        foreach (var asset in plan.Assets ?? [])
        {
            var action = asset.Edited.Kind == EditorTagImport.Kind && asset.Action == VciImportScreenAction.Replace
                ? "Merge" : asset.Action.ToString();
            text.AppendLine($"{action} {asset.Edited.SourcePath}");
            foreach (var file in asset.Edited.Files)
                text.AppendLine($"  approved/{file.Path}");
            foreach (var file in asset.Target?.Files ?? [])
                text.AppendLine($"  backup/{file.Path}");
            if (action == "Merge")
                text.AppendLine("  The backup records the previous table for comparison. VCI cannot undo tag merges.");
        }
        return text.ToString();
    }
}
