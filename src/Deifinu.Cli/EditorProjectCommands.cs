using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;
using Deifinu.Contracts.Protocol;
using Deifinu.Core.Hosting;
using Deifinu.Core.Vci;
using static Deifinu.Cli.CliExit;
using static Deifinu.Cli.CliFiles;
using static Deifinu.Cli.ScreenFileCommands;

namespace Deifinu.Cli;

internal sealed partial class EditorProjectCommands(
    TextWriter output,
    TemporaryWorkspaceStore workspaces,
    Func<BridgeRequest, BridgeResult>? screenEditor = null,
    TextWriter? error = null
)
{
    private const string SourcePrefix = "source/";
    private const int MaximumDiffLines = 100;
    private const int MaximumDiffCharacters = 400;
    private const int MaximumPreflightBatchCharacters = 4 * 1024 * 1024;
    private const string InvalidBatchMessage =
        "Supply an operations array and optionally a 64-digit hexadecimal expectHash.";

    public async Task<int> RunAsync(CliCommandKind kind, EditorProjectOptions? options)
    {
        var command = kind switch
        {
            CliCommandKind.ProjectCreate => "project create",
            CliCommandKind.ProjectInspect => "project inspect",
            CliCommandKind.ProjectApply => "edit apply",
            CliCommandKind.ProjectUndo => "edit undo",
            CliCommandKind.ProjectCheck => "check",
            CliCommandKind.ProjectDiff => "diff",
            _ => throw new ArgumentOutOfRangeException(nameof(kind)),
        };
        var hash = (string?)null;
        var committed = false;
        if (options is null)
        {
            return Fail(
                "invalid_arguments",
                $"Invalid arguments for {command}. See deifinu-cli --help.",
                UsageError
            );
        }

        try
        {
            if (kind == CliCommandKind.ProjectCreate)
            {
                workspaces.RequireExternalOutputPath(options.Path);
                var adjustments = new List<JsonElement>();
                var created = CreateProject(options, adjustments);
                committed = true;
                return Report(
                    Success,
                    data: new CreationData(
                        created.Root,
                        created.Name,
                        created.Screens.Count,
                        adjustments.Count == 0 ? null : adjustments
                    )
                );
            }

            if (
                kind == CliCommandKind.ProjectCheck
                && options.Path.EndsWith(ScreenSuffix, StringComparison.OrdinalIgnoreCase)
            )
            {
                var path = Path.GetFullPath(options.Path);
                var diagnostics = CheckImport([
                        new(
                            "screen",
                            new(EditorFile.Read(path).Text),
                            new(
                                options.Screen,
                                Directory
                                    .EnumerateFiles(Path.GetDirectoryName(path)!)
                                    .Select(Path.GetFileName)
                                    .OfType<string>()
                                    .ToArray()
                            )
                        ),
                    ])
                    .Single();
                return Report(
                    diagnostics.Any(issue => issue.Severity == "error") ? Failure : Success,
                    diagnostics: diagnostics
                );
            }

            var root = EditorProject.RequireProjectRoot(options.Path);
            if (options.Live)
            {
                using var batchDocument = JsonDocument.Parse(EditorFile.Read(options.Batch!).Text);
                var batch = batchDocument.RootElement;
                if (!TryReadBatch(batch, out _, out _))
                    return Fail("invalid_batch", InvalidBatchMessage);

                var result = await EditorLiveLinkClient.SendAsync(root, new(batch, options.DryRun));
                return WriteReport(
                    command,
                    result.Ok ? Success : Failure,
                    result.Changed,
                    result.Hash,
                    result.Diagnostics,
                    result.Data,
                    options.DryRun ? null
                    : result.Ok ? "The editor accepted the request. Check the draft before retrying."
                    : result.Diagnostics?.Any(issue => issue?.Code == "live_link_result_unknown") != false
                        ? "The live result is unknown. Check the app before retrying."
                        : "The live request failed. Check the app before retrying."
                );
            }

            using var transaction = EditorProjectTransaction.Open(root);
            var project = EditorProject.Open(root);
            var screen = options.Screen is { } selector ? project.FindScreen(selector) : null;
            switch (kind)
            {
                case CliCommandKind.ProjectInspect:
                    var workspace = options.Kind is null or "tags" or "scripts" ? project.ReadWorkspace() : null;
                    var inspected = options.Kind is null
                        ? workspace?.Sources.ToDictionary(file => SourcePrefix + file.Path, StringComparer.Ordinal)
                        : null;
                    return Report(
                        Success,
                        data: EditorProjectInventory.Inspect(
                            project,
                            workspace,
                            screen,
                            options.Kind,
                            target => ReadScreen(project, target, inspected).Hash
                        )
                    );
                case CliCommandKind.ProjectDiff:
                    return RunDiff(project, screen);
                case CliCommandKind.ProjectCheck:
                    return RunCheck(project, screen);
                case CliCommandKind.ProjectApply:
                    return RunApply(project, transaction, options);
                case CliCommandKind.ProjectUndo:
                    var undo = EditorProjectHistory.PrepareUndo(project);
                    transaction.Commit(undo.Changes, undo.Guards);
                    committed = true;
                    return Report(Success, SourceChanges(undo.Changes));
                default:
                    throw new ArgumentOutOfRangeException(nameof(kind));
            }
        }
        catch (EditorProjectException exception)
        {
            return Fail(exception.Code, exception.Message);
        }
        catch (JsonException)
        {
            return Fail("invalid_json", "Could not read the edit batch or project data as JSON.");
        }
        catch (DecoderFallbackException)
        {
            return Fail("invalid_encoding", "Editor inputs must be valid UTF-8.");
        }
        catch (InvalidOperationException exception)
        {
            return Fail("editor_failed", exception.Message);
        }
        catch (Exception exception) when (IsFileError(exception))
        {
            return Fail("file_error", exception.Message);
        }

        int Fail(string code, string message, int exitCode = Failure) =>
            Report(exitCode, diagnostics: [new("error", code, message)]);

        int Report(
            int exitCode,
            IReadOnlyList<string>? changed = null,
            IReadOnlyList<EditorDiagnostic>? diagnostics = null,
            object? data = null
        ) => WriteReport(
            command,
            exitCode,
            changed ?? [],
            hash,
            diagnostics ?? [],
            data,
            committed ? "The project was updated. Inspect the saved files before retrying." : null
        );

        int RunApply(
            EditorProject project,
            EditorProjectTransaction transaction,
            EditorProjectOptions options
        )
        {
            using var batchDocument = JsonDocument.Parse(EditorFile.Read(options.Batch!).Text);
            var batch = batchDocument.RootElement;
            if (!TryReadBatch(batch, out var operations, out var expectation))
                return Fail("invalid_batch", InvalidBatchMessage);
            if (operations.EnumerateArray().Any(EditorProjectDrafts.IsScreenOperation))
            {
                if (operations.GetArrayLength() != 1)
                    return Fail(
                        "invalid_batch",
                        "Create, copy, rename or delete one screen in its own batch."
                    );

                var draft = EditorProjectDrafts.Plan(project, operations[0], expectation, input =>
                    ProjectView(project, input)
                );
                hash = draft.Hash;
                if (draft.Diagnostics.Any(issue => issue.Severity == "error"))
                    return Report(Failure, diagnostics: draft.Diagnostics);

                committed = CommitEdit(project, transaction, draft.Changes, draft.Guards, options.DryRun);
                return Report(
                    Success,
                    SourceChanges(draft.Changes),
                    draft.Diagnostics,
                    new { dryRun = options.DryRun, draft.SourcePath }
                );
            }

            var contentOperations = operations.EnumerateArray().Where(IsContentOperation).ToArray();
            if (contentOperations.Length > 0 && contentOperations.Length == operations.GetArrayLength())
            {
                if (expectation is not null)
                    return Fail("invalid_batch", "ExpectHash requires a screen batch.");

                var content = PlanContent(project, contentOperations, []);
                if (content.Diagnostics.Any(issue => issue.Severity == "error"))
                    return Report(Failure, diagnostics: content.Diagnostics);
                var contentChanges = content.Changes.ToList();
                UpdateContentManifest(project, content, contentChanges);
                committed = CommitEdit(project, transaction, contentChanges, content.Guards, options.DryRun);
                return Report(Success, SourceChanges(contentChanges), content.Diagnostics, new { dryRun = options.DryRun });
            }

            if (!IsValidBatch(batch))
                return Fail("invalid_batch", "Supply a screen name for the object edit batch.");

            if (contentOperations.Length > 0)
                operations = JsonSerializer.SerializeToElement(operations.EnumerateArray().Where(operation => !IsContentOperation(operation)));

            var selected = batch.GetProperty("screen").GetString()!;
            var target = project.FindScreen(selected);
            var files = ReadScreen(project, target);
            hash = files.Hash;
            if (
                expectation is not null
                && !hash.Equals(expectation, StringComparison.OrdinalIgnoreCase)
            )
            {
                return Fail("stale_hash", ScreenPackage.StaleMessage);
            }

            var guards = new List<EditorProjectGuard>
            {
                new(EditorProject.MetadataFile, project.MetadataBytes),
            };
            var request = new BridgeRequest(
                files.Source.Text,
                files.Library?.Text,
                JsonSerializer.SerializeToElement(new { screen = target.View.Name, operations }),
                files.EventModule?.Text,
                Path.GetFileName(files.Stem),
                FontLibrary: files.FontLibrary?.Text,
                ProjectLanguages: ReadProjectLanguages(project, operations),
                TriggerModule: files.TriggerModule?.Text,
                FaceplateEvents: ReadFaceplateEvents(project, target, operations, guards)
            );
            var result = (screenEditor ?? Edit)(request);
            if (result.Diagnostics?.Any(diagnostic => diagnostic.Severity == "error") == true)
            {
                return Report(Failure, diagnostics: result.Diagnostics);
            }

            if (result.Diagnostics is null || files.WithEdits(result, []) is not { } edited)
            {
                return Fail("editor_failed", "The CLI editor returned an invalid response.");
            }

            var changes = new List<EditorProjectChange>();
            var textPath = CompanionPath(TextSuffix, files.Library);
            var eventPath = CompanionPath(EventSuffix, files.EventModule);
            var fontPath = CompanionPath(FontSuffix, files.FontLibrary);
            var triggerPath = CompanionPath(TriggerSuffix, files.TriggerModule);
            var staged = new Dictionary<string, byte[]>(StringComparer.Ordinal);
            var checkedInputs = new Dictionary<string, EditorFile>(StringComparer.Ordinal);
            AddFile(files.Path, files.Source, edited.Source);
            AddFile(textPath, files.Library, edited.Library);
            AddFile(eventPath, files.EventModule, edited.EventModule);
            AddFile(fontPath, files.FontLibrary, edited.FontLibrary);
            AddFile(triggerPath, files.TriggerModule, edited.TriggerModule);

            var diagnostics = result.Diagnostics;
            ContentPlan? contentPlan = null;
            if (contentOperations.Length > 0)
            {
                contentPlan = PlanContent(project, contentOperations, changes, eventPath, checkedInputs);
                diagnostics = [.. diagnostics, .. contentPlan.Diagnostics];
                if (diagnostics.Any(issue => issue.Severity == "error"))
                    return Report(Failure, diagnostics: diagnostics);
            }

            if (changes.Count > 0)
            {
                var newFiles = changes
                    .Where(change => change.Before is null)
                    .Select(change => change.Path)
                    .ToArray();
                if (
                    EditorProjectDrafts.UpdateManifestForEdit(
                        project,
                        newFiles,
                        result.LocalizedLanguages
                    ) is
                    { } updatedManifest
                )
                    changes.Add(updatedManifest);
                else
                    guards.Add(new(EditorProject.ManifestFile, project.ManifestBytes));

                changes.Add(
                    new(
                        target.ViewPath,
                        target.ReadViewVersion(project),
                        ProjectView(
                            project,
                            new(target.SourcePath, target.ViewPath, target, staged)
                        )
                    )
                );
            }

            if (contentPlan is not null)
            {
                UpdateContentManifest(project, contentPlan, changes);
                MergeContentChanges(changes, contentPlan.Changes);
                guards.AddRange(contentPlan.Guards.Where(guard =>
                    !guards.Any(existing => existing.Path == guard.Path)
                    && !changes.Any(change => change.Path == guard.Path)));
            }

            // Reference checks must see the same bytes as the edit, even for unchanged or absent companions.
            var pending = changes.ToDictionary(change => change.Path, change => change.After, StringComparer.Ordinal);
            foreach (var guard in guards)
                pending.TryAdd(guard.Path, guard.Expected);
            var referenceProject = contentPlan?.Changes.Count > 0 ? EditorProject.Open(project.Root, pending) : project;
            var missingReferences = CheckEditReferences(
                    referenceProject,
                    target,
                    operations,
                    result.PastedTags ?? [],
                    result.SeriesTags ?? [],
                    result.FaceplateBindings ?? [],
                    pending,
                    contentPlan?.EventImports
                )
                .ToArray();
            if (missingReferences.Length > 0)
                return Report(Failure, diagnostics: [.. diagnostics, .. missingReferences]);

            var resultingHash = ScreenPackage.Fingerprint(
                pending[files.Path]!, pending[textPath], pending[fontPath], pending[eventPath], pending[triggerPath]
            );
            committed = CommitEdit(project, transaction, changes, guards, options.DryRun);
            hash = resultingHash;

            var changed = SourceChanges(changes);
            var requiresScreenReplacement = changed.Any(path => IsScreenFile(target, path)) && !project.IsDraft(target);
            return Report(
                Success,
                changed,
                diagnostics,
                result.SeriesPreview is { Length: > 0 } seriesPreview
                    ? new
                    {
                        dryRun = options.DryRun,
                        requiresScreenReplacement,
                        seriesPreview,
                    }
                    : new { dryRun = options.DryRun, requiresScreenReplacement }
            );

            string CompanionPath(string suffix, EditorFile? companion) =>
                companion?.Name ?? files.Stem + suffix;

            void AddFile(string path, EditorFile? before, EditorFile? after)
            {
                if (before is not null)
                    checkedInputs.Add(path, before);
                if (after is not null)
                    staged.Add(path[SourcePrefix.Length..], after.Bytes);
                if (before != after)
                    changes.Add(new(path, before?.Bytes, after?.Bytes));
                else
                    guards.Add(new(path, before?.Bytes));
            }
        }

        int RunDiff(EditorProject project, EditorProjectScreen? screen)
        {
            var paths = project
                .SourceFiles.Concat(project.Baseline.Select(entry => entry.Path))
                .Distinct(StringComparer.OrdinalIgnoreCase)
                .Where(path => screen is null || IsScreenFile(screen, path))
                .Order(StringComparer.Ordinal);
            var original = project.Baseline.ToDictionary(
                entry => entry.Path,
                StringComparer.OrdinalIgnoreCase
            );
            var tracked = project.SourceFiles.ToHashSet(StringComparer.OrdinalIgnoreCase);
            var differences = new List<object>();
            var changed = new List<string>();
            foreach (var path in paths)
            {
                var baseEntry = original.GetValueOrDefault(path);
                var currentPath = project.Resolve(path);
                var currentHash =
                    tracked.Contains(path) && File.Exists(currentPath)
                        ? EditorProject.HashFile(currentPath)
                        : null;
                var originalPath = baseEntry is null ? null : project.ResolveBaseline(path);
                if (
                    originalPath is not null
                    && !string.Equals(
                        EditorProject.HashFile(originalPath),
                        baseEntry!.Hash,
                        StringComparison.OrdinalIgnoreCase
                    )
                )
                {
                    return Fail(
                        "baseline_changed",
                        $"The original snapshot for '{path}' was modified."
                    );
                }

                if (string.Equals(currentHash, baseEntry?.Hash, StringComparison.OrdinalIgnoreCase))
                {
                    continue;
                }

                var status =
                    baseEntry is null ? "added"
                    : currentHash is null ? "removed"
                    : "modified";
                var lines =
                    currentHash is not null
                    && originalPath is not null
                    && path.EndsWith(".hmi.yml", StringComparison.OrdinalIgnoreCase)
                        ? DiffLines(originalPath, currentPath)
                        : null;
                differences.Add(
                    new
                    {
                        path,
                        status,
                        beforeHash = baseEntry?.Hash,
                        afterHash = currentHash,
                        lines,
                    }
                );
                changed.Add(path);
            }

            return Report(Success, changed, data: new { files = differences });
        }

        int RunCheck(EditorProject project, EditorProjectScreen? screen)
        {
            var workspace = project.ReadWorkspace();
            var diagnostics = new List<EditorDiagnostic>();
            var unreadable = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            foreach (
                var path in project.SourceFiles.Where(path =>
                    screen is null || IsScreenFile(screen, path)
                )
            )
            {
                if (!File.Exists(project.Resolve(path)))
                {
                    diagnostics.Add(
                        new(
                            "error",
                            "missing_source",
                            $"The source file '{path}' is missing.",
                            Screen: screen?.View.Name,
                            Suggestion: "Restore the source from a fresh export or the original snapshot."
                        )
                    );
                    unreadable.Add(path);
                }
            }

            foreach (var issue in workspace?.Diagnostics ?? [])
            {
                if (project.SourceFiles.Count == 0 && issue.Code == "no-simatic-sd-files")
                {
                    continue;
                }

                if (screen is null || IsScreenFile(screen, SourcePrefix + issue.Path))
                {
                    diagnostics.Add(
                        new(
                            "error",
                            issue.Code,
                            $"{SourcePrefix}{issue.Path}: {issue.Message}",
                            Screen: screen?.View.Name,
                            Suggestion: "Compare this file and its companions with the original TIA export."
                        )
                    );
                    if (issue.Code == "invalid-yaml")
                        unreadable.Add(SourcePrefix + issue.Path);
                }
            }

            var profileSource = project.CloneManifest()["source"];
            var profile = new ImportProfile(
                EditorProject.String(profileSource?["tiaVersion"]),
                EditorProject.String(profileSource?["deviceType"])
            );
            var siblings = project.SourceFiles.ToLookup(
                DirectoryPart,
                StringComparer.OrdinalIgnoreCase
            );
            var batch = new List<ImportRequest>();
            var characters = 0;
            foreach (
                var target in project.Screens.Where(target => screen is null || target == screen)
            )
            {
                var path = SourcePrefix + target.SourcePath;
                if (!unreadable.Contains(path))
                    Queue(
                        new(
                            "screen",
                            new(EditorFile.Read(project.Resolve(path)).Text),
                            new(target.View.Name, Basenames(path), profile)
                        )
                    );
            }
            if (screen is null && workspace is not null)
            {
                var categories = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
                foreach (var package in workspace.GlobalScripts)
                    categories[SourcePrefix + package.Metadata.Path] = "script";
                foreach (var table in workspace.TagTables)
                    categories[SourcePrefix + table.Path] = "tags";

                foreach (var path in project.ResourcePaths)
                {
                    if (!path.EndsWith(".hmi.yml", StringComparison.OrdinalIgnoreCase))
                        continue;
                    var directory = DirectoryPart(path);
                    if (
                        path.EndsWith(".tagtable.hmi.yml", StringComparison.OrdinalIgnoreCase)
                        || directory.Contains("/HMI tags/", StringComparison.OrdinalIgnoreCase)
                    )
                        categories.TryAdd(path, "tags");
                    else if (directory.Contains("/Scripts/", StringComparison.OrdinalIgnoreCase))
                        categories.TryAdd(path, "script");
                }

                foreach (var (path, category) in categories)
                {
                    if (!unreadable.Contains(path))
                        Queue(
                            new(
                                category,
                                new(EditorFile.Read(project.Resolve(path)).Text),
                                new(null, category == "script" ? Basenames(path) : [])
                            )
                        );
                }
            }
            Flush();
            return Report(
                diagnostics.Any(issue => issue.Severity == "error") ? Failure : Success,
                diagnostics: diagnostics
            );

            void Queue(ImportRequest request)
            {
                if (characters + request.Files.Source.Length > MaximumPreflightBatchCharacters)
                    Flush();
                batch.Add(request);
                characters += request.Files.Source.Length;
            }

            void Flush()
            {
                if (batch.Count == 0)
                    return;
                diagnostics.AddRange(CheckImport(batch).SelectMany(issues => issues));
                batch.Clear();
                characters = 0;
            }

            string[] Basenames(string path) =>
                siblings[DirectoryPart(path)]
                    .Where(sibling => File.Exists(project.Resolve(sibling)))
                    .Select(sibling => sibling[(sibling.LastIndexOf('/') + 1)..])
                    .ToArray();

            static string DirectoryPart(string path) => path[..(path.LastIndexOf('/') + 1)];
        }
    }

    private sealed record CreationData(
        string Path,
        string Name,
        int Screens,
        [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
        IReadOnlyList<JsonElement>? WorkspaceAdjustments
    );

    private sealed record IntakePlan(string? Source, JsonElement[]? Adjustments, string? Error);

    private static EditorProject CreateProject(EditorProjectOptions options, List<JsonElement> adjustments)
    {
        if (options.From is null)
            return EditorProject.Create(options.Path, null);

        using var intake = EditorProject.PrepareIntake(options.Path, options.From);
        var replacements = new Dictionary<string, byte[]>(StringComparer.Ordinal);
        EditorScriptHost.WithWorkspacePlanner(plan =>
        {
            foreach (var screen in intake.Screens)
            {
                var path = screen.SourcePath;
                if (!path.StartsWith(SourcePrefix, StringComparison.Ordinal))
                    throw new InvalidDataException("A staged screen is missing its source path.");
                var sourcePath = path[SourcePrefix.Length..];
                var file = EditorFile.FromBytes(path, intake.Read(path, screen.Version));
                var request = new { source = file.Text, screen = screen.Name, sourcePath };
                var response = plan(JsonSerializer.Serialize(request, BridgeJson));
                var result = JsonSerializer.Deserialize<IntakePlan>(response, BridgeJson);
                if (result?.Error is { Length: > 0 } error)
                    throw new EditorProjectException("workspace_intake_failed", error);
                if (
                    result?.Adjustments is null
                    || (result.Adjustments.Length == 0) != (result.Source is null)
                    || result.Source == file.Text
                    || result.Adjustments.Any(entry =>
                        entry.ValueKind != JsonValueKind.Object
                        || !entry.TryGetProperty("sourcePath", out var source)
                        || !source.ValueEquals(sourcePath)
                        || !entry.TryGetProperty("screen", out var name)
                        || !name.ValueEquals(screen.Name))
                )
                    throw new InvalidOperationException($"Invalid workspace adjustment plan for '{sourcePath}'.");
                if (result.Source is not { } updated)
                    continue;

                replacements.Add(path, file.WithText(updated, []).Bytes);
                adjustments.AddRange(result.Adjustments);
            }
        });
        return intake.Publish(replacements);
    }

    private int WriteReport(
        string command,
        int exitCode,
        IReadOnlyList<string> changed,
        string? hash,
        object diagnostics,
        object? data,
        string? recovery
    )
    {
        return WriteEditorReport(
            output,
            error,
            exitCode,
            new
            {
                contract = "1.0",
                command,
                ok = exitCode == Success,
                changed,
                hash,
                diagnostics,
                data,
            },
            recovery
        );
    }

    private static bool TryReadBatch(
        JsonElement batch,
        out JsonElement operations,
        out string? expectation
    )
    {
        operations = default;
        expectation = null;
        if (
            batch.ValueKind != JsonValueKind.Object
            || !batch.TryGetProperty("operations", out operations)
            || operations.ValueKind != JsonValueKind.Array
        )
        {
            return false;
        }

        if (!batch.TryGetProperty("expectHash", out var expected))
            return true;

        expectation = expected.ValueKind == JsonValueKind.String ? expected.GetString() : null;
        return expectation is { Length: 64 } && expectation.All(Uri.IsHexDigit);
    }

    private static EditorDiagnostic[][] CheckImport(IReadOnlyList<ImportRequest> requests) =>
        JsonSerializer.Deserialize<EditorDiagnostic[][]>(
            EditorScriptHost.CheckImport(JsonSerializer.Serialize(requests, BridgeJson)),
            BridgeJson
        )
        ?? throw new InvalidOperationException(
            "The CLI editor returned invalid import diagnostics."
        );

    private static string[] SourceChanges(IEnumerable<EditorProjectChange> changes) =>
        changes
            .Where(change => change.Path.StartsWith(SourcePrefix, StringComparison.Ordinal))
            .Select(change => change.Path)
            .ToArray();

    private static bool NeedsProjectLanguages(JsonElement operation)
    {
        if (
            operation.ValueKind != JsonValueKind.Object
            || !operation.TryGetProperty("op", out var name)
            || name.ValueKind != JsonValueKind.String
        )
        {
            return false;
        }

        if (name.GetString() is "setItemTexts" or "setItemFonts")
            return true;
        if (!name.ValueEquals("addItem"))
            return false;

        return operation.TryGetProperty("text", out _)
            || (
                operation.TryGetProperty("type", out var type)
                && type.ValueKind == JsonValueKind.String
                && type.ValueEquals("HmiCheckBoxGroup")
            );
    }

    private static string[]? ReadProjectLanguages(EditorProject project, JsonElement operations)
    {
        if (
            !operations.EnumerateArray().Any(NeedsProjectLanguages)
            || project.CloneManifest()["languages"] is not JsonArray { Count: > 0 } languages
        )
        {
            return null;
        }

        return languages
            .Select(language =>
                EditorProject.String(language)
                ?? throw new InvalidDataException("A project language is not a culture name.")
            )
            .ToArray();
    }

    private static bool CommitEdit(
        EditorProject project,
        EditorProjectTransaction transaction,
        IReadOnlyList<EditorProjectChange> changes,
        IReadOnlyList<EditorProjectGuard> guards,
        bool dryRun
    )
    {
        if (changes.Count == 0 || dryRun)
            return false;

        var written = changes.Select(change => change.Path).ToHashSet(StringComparer.Ordinal);
        var unchanged = guards.Where(guard => !written.Contains(guard.Path)).ToArray();
        transaction.Commit(
            [.. changes, EditorProjectHistory.Record(project, changes, unchanged)],
            unchanged
        );
        return true;
    }

    private static bool IsScreenFile(EditorProjectScreen screen, string path)
    {
        var main = SourcePrefix + screen.SourcePath;
        var stem = main[..^ScreenSuffix.Length];
        return main.Equals(path, StringComparison.OrdinalIgnoreCase)
            || path.StartsWith(stem + ".screen.", StringComparison.OrdinalIgnoreCase);
    }

    private static ScreenPackage ReadScreen(
        EditorProject project,
        EditorProjectScreen screen,
        IReadOnlyDictionary<string, VciSource>? inspected = null
    )
    {
        var path = SourcePrefix + screen.SourcePath;
        var directory = Path.GetDirectoryName(project.Resolve(path))!;
        var occupied = Directory.EnumerateFiles(directory)
            .Select(file => Path.GetRelativePath(project.Root, file).Replace('\\', '/'));
        return ScreenPackage.Read(
            path,
            project.SourceFiles,
            project.ResourcePaths,
            ReadMember,
            occupied
        );

        EditorFile ReadMember(string member)
        {
            if (inspected is null)
                return EditorFile.Read(project.Resolve(member)) with { Name = member };
            if (!inspected.TryGetValue(member, out var file))
                throw new IOException($"The project is missing '{member}'.");
            return EditorFile.FromBytes(member, file.Content.ToArray());
        }
    }

    private byte[] ProjectView(EditorProject project, ScreenDraftProjection input)
    {
        using var stage = workspaces.Open();
        foreach (var (path, content) in input.SourceFiles)
        {
            var stagedPath = EditorProjectPaths.Resolve(stage.Payload.FullName, path);
            Directory.CreateDirectory(Path.GetDirectoryName(stagedPath)!);
            File.WriteAllBytes(stagedPath, content);
        }

        var candidate = VciWorkspaceReader.Read(stage.Payload.FullName).Screens.SingleOrDefault()
            ?? throw new InvalidDataException(
                "The edited source does not contain a readable VCI screen."
            );
        var projected = VciScreenProjector.Project(candidate);
        var previous = input.Previous?.View;
        var links = EditorProjectInventory.CapturedFaceplateLinks(project);
        if (previous is not null)
            CollectLinks(previous.Root, links);
        var view = projected with
        {
            SourcePath = input.SourcePath,
            Root = ApplyLinks(projected.Root, links),
            Diagnostics = projected
                .Diagnostics.Concat(previous?.Diagnostics ?? [])
                .Distinct(StringComparer.Ordinal)
                .ToArray(),
        };
        var after = Encoding.UTF8.GetBytes(ProtocolJson.Serialize(view));
        if (after.Length > 16 * 1024 * 1024)
        {
            throw new IOException("The edited screen exceeds the 16 MiB viewer projection limit.");
        }

        return after;
    }

    private static void CollectLinks(VciScreenNode node, Dictionary<string, VciFaceplateLink> links)
    {
        if (node.FaceplateType is { } type && node.Faceplate is { } link)
        {
            links.TryAdd(type, link);
        }

        foreach (var child in node.Children)
        {
            CollectLinks(child, links);
        }
    }

    private static VciScreenNode ApplyLinks(
        VciScreenNode node,
        Dictionary<string, VciFaceplateLink> links
    ) =>
        node with
        {
            Faceplate = node.FaceplateType is { } type ? links.GetValueOrDefault(type) : null,
            Children = node.Children.Select(child => ApplyLinks(child, links)).ToArray(),
        };

    private static IEnumerable<EditorDiagnostic> CheckEditReferences(
        EditorProject project,
        EditorProjectScreen target,
        JsonElement operations,
        IReadOnlyList<ClipboardTagReference> pastedTags,
        IReadOnlyList<ClipboardTagReference> seriesTags,
        IReadOnlyList<FaceplateInterfaceBinding> faceplateBindings,
        IReadOnlyDictionary<string, byte[]?>? pending,
        IReadOnlyDictionary<string, string>? eventImports
    )
    {
        VciWorkspace? workspace = null;
        string? device = null;
        foreach (var operation in operations.EnumerateArray())
        {
            var name = operation.GetProperty("op").GetString();
            if (
                name == "setEvent"
                && operation.TryGetProperty("action", out var action)
                && action.ValueKind == JsonValueKind.Object
            )
            {
                var actionKind = ReadString(action, "kind");
                var item = ReadString(operation, "item");
                if (
                    actionKind == "changeScreen"
                    && ReadString(action, "screen") is { } destination
                    && !HasScreen(destination)
                )
                {
                    yield return Missing("screen", "screen", destination, item);
                }
                else if (
                    actionKind == "setTag"
                    && ReadString(action, "tag") is { } tag
                    && FindCapturedTag(tag) is null
                )
                {
                    yield return TagNotFound(target, item, "tag", tag);
                }
                else if (actionKind == "script"
                    && action.TryGetProperty("imports", out var imports)
                    && imports.ValueKind == JsonValueKind.Array)
                {
                    LoadWorkspace();
                    foreach (var import in imports.EnumerateArray())
                    {
                        var alias = ReadString(import, "alias");
                        var module = (alias is null ? null : eventImports?.GetValueOrDefault(alias))
                            ?? ReadString(import, "module");
                        if (module is not null
                            && (workspace is null || !EditorProjectInventory.HasScript(workspace, device, module)))
                            yield return Missing("script", "imports", module, item,
                                $"Choose a unique global script named '{module}' on the screen's device.");
                    }
                }
                continue;
            }
            if (name == "addItem" && operation.TryGetProperty("set", out var properties))
            {
                foreach (var (property, kind) in ReferenceProperties)
                {
                    if (ReadString(properties, property) is not { Length: > 0 } value)
                        continue;
                    var captured = kind switch
                    {
                        "screen" => HasScreen(value),
                        "faceplate" => EditorProjectInventory.ReadFaceplateDefinition(
                            project,
                            value
                        )
                            is not null,
                        _ => EditorProjectInventory.HasResource(project, kind, value),
                    };
                    if (!captured)
                        yield return Missing(kind, property, value, ReadString(operation, "name"));
                }
                continue;
            }
            if (
                name is "setProperty" or "setTypedProperty"
                && ReadString(operation, "value") is { Length: > 0 } reference
            )
            {
                var nameOfProperty =
                    name == "setProperty"
                        ? ReadString(operation, "property")
                        : DirectTypedPath(operation);
                var (property, kind) = Array.Find(ReferenceProperties, entry =>
                    entry.Property == nameOfProperty
                );
                if (kind is null)
                    continue;

                var typedGraphic = kind == "graphic" && name == "setTypedProperty";
                var captured = kind switch
                {
                    "graphic" when typedGraphic => EditorProjectInventory.HasRetainedGraphic(
                        project,
                        reference
                    ),
                    "screen" => HasScreen(reference),
                    _ => EditorProjectInventory.HasResource(project, kind, reference),
                };
                if (!captured)
                    yield return Missing(
                        kind,
                        property,
                        reference,
                        ReadString(operation, "item"),
                        typedGraphic
                            ? "This graphic has no unique retained image file in the project."
                            : null
                    );
                continue;
            }
            if (name == "setItemBinding")
            {
                if (CheckItemBinding(project, target, operation, FindCapturedTag) is { } problem)
                    yield return problem;
                continue;
            }

            if (name != "bindTag")
                continue;

            if (
                CheckTagReference(
                    operation.GetProperty("tag").GetString()!,
                    operation.GetProperty("item").GetString(),
                    operation.GetProperty("property").GetString()
                ) is
                { } missing
            )
            {
                yield return missing;
            }
        }

        foreach (var tag in pastedTags.Distinct())
        {
            if (CheckTagReference(tag.Tag, tag.Item, tag.Property ?? "Tag") is { } missing)
                yield return missing;
        }

        foreach (var tag in seriesTags.Distinct())
        {
            var property = tag.Property ?? "Tag";
            var captured = FindCapturedTag(tag.Tag);
            if (captured is null || (captured.Name != tag.Tag && captured.ExportName != tag.Tag))
            {
                yield return ReferenceError(
                    target,
                    tag.Item,
                    property,
                    "tag_not_found",
                    tag.Tag,
                    "The screen's device needs a unique captured match for this exact tag name.",
                    "Choose a captured tag from project inspect --kind tags."
                );
            }
            else if (!IsDirectTagType(captured.DataType?.ToUpperInvariant(), property))
            {
                yield return TagTypeMismatch(
                    target,
                    tag.Item,
                    property,
                    tag.Tag,
                    captured.DataType
                );
            }
        }

        foreach (var binding in faceplateBindings.Distinct())
        {
            if (CheckFaceplateBinding(project, target, binding, FindCapturedTag) is { } problem)
                yield return problem;
        }

        void LoadWorkspace()
        {
            workspace ??= project.ReadWorkspace(pending);
            device ??= workspace
                ?.Screens.FirstOrDefault(screen =>
                    screen.Screen.Path.Equals(target.SourcePath, StringComparison.OrdinalIgnoreCase)
                )
                ?.DevicePath;
        }

        EditorProjectInventory.Tag? FindCapturedTag(string tag)
        {
            LoadWorkspace();
            return workspace is null
                ? null
                : EditorProjectInventory.FindTag(workspace, device, tag);
        }

        EditorDiagnostic? CheckTagReference(string tag, string? item, string? property)
        {
            if (property == "IsAlternateState")
            {
                var captured = FindCapturedTag(tag);
                if (captured is null)
                    return TagNotFound(target, item, property, tag);
                return string.Equals(captured.DataType, "Bool", StringComparison.OrdinalIgnoreCase)
                    ? null
                    : TagTypeMismatch(target, item, property, tag, captured.DataType);
            }

            LoadWorkspace();
            return workspace is not null && EditorProjectInventory.HasTag(workspace, device, tag)
                ? null
                : TagNotFound(target, item, property, tag);
        }

        bool HasScreen(string value) =>
            project.Screens.Count(candidate =>
                candidate.View.Name == value
                && string.Equals(
                    ScreenDirectory(candidate.SourcePath),
                    ScreenDirectory(target.SourcePath),
                    StringComparison.OrdinalIgnoreCase
                )
            ) == 1;

        EditorDiagnostic Missing(
            string kind,
            string property,
            string value,
            string? item,
            string? message = null
        ) =>
            new(
                "error",
                $"{kind}_not_found",
                message ?? $"This {kind} was not captured for the project.",
                target.View.Name,
                item,
                property,
                JsonSerializer.SerializeToElement(value),
                "Choose an existing resource from project inspect."
            );

        static string? DirectTypedPath(JsonElement operation) =>
            operation.TryGetProperty("path", out var path)
            && path.ValueKind == JsonValueKind.Array
            && path.GetArrayLength() == 1
            && path[0].ValueKind == JsonValueKind.String
                ? path[0].GetString()
                : null;

        static string ScreenDirectory(string path)
        {
            var marker = ("/" + path).IndexOf("/Screens/", StringComparison.OrdinalIgnoreCase);
            return marker <= 0 ? "" : path[..marker];
        }
    }

    private static EditorDiagnostic? CheckItemBinding(
        EditorProject project,
        EditorProjectScreen screen,
        JsonElement operation,
        Func<string, EditorProjectInventory.Tag?> findTag
    )
    {
        var binding = operation.GetProperty("binding");
        var kind = binding.GetProperty("kind").GetString()!;
        var tag = binding.GetProperty("tag").GetString()!;
        var property = operation.GetProperty("property").GetString();
        var item = operation.GetProperty("item").GetString();
        var captured = findTag(tag);
        if (captured is null)
            return TagNotFound(screen, item, property, tag);

        var type = captured.DataType?.ToUpperInvariant();
        var bits = TagBits(type);
        var numeric = bits > 1 || type is "REAL" or "LREAL";
        string? listMode = null;
        if (kind is "graphicList" or "textList")
        {
            var list = binding.GetProperty("list").GetString()!;
            var index = kind == "graphicList" ? "graphicLists" : "textLists";
            listMode = EditorProjectInventory.ReadListMode(project, list, index);
            if (listMode is not ("value" or "bit" or "bit-number"))
            {
                return ReferenceError(
                    screen,
                    item,
                    property,
                    "list_not_found",
                    list,
                    kind == "graphicList"
                        ? "This graphic list was not captured for the project."
                        : "This text list was not captured for the project.",
                    "Choose a captured list from project inspect --kind lists."
                );
            }
        }

        var compatible = kind switch
        {
            "tag" => IsDirectTagType(type, property),
            "range" when binding.GetProperty("inputType").GetString() == "DInt" => type
                is "SINT"
                    or "USINT"
                    or "BYTE"
                    or "INT"
                    or "UINT"
                    or "WORD"
                    or "DINT",
            "range" => (bits is > 1 and <= 32) || type is "REAL" or "LREAL",
            "bit" => binding.GetProperty("bit").GetInt32() < bits,
            "graphicList" or "textList" when listMode == "value" => numeric || bits == 1,
            "graphicList" or "textList" => bits > 0,
            _ => false,
        };
        return compatible ? null : TagTypeMismatch(screen, item, property, tag, captured.DataType);
    }

    private static EditorDiagnostic? CheckFaceplateBinding(
        EditorProject project,
        EditorProjectScreen screen,
        FaceplateInterfaceBinding binding,
        Func<string, EditorProjectInventory.Tag?> findTag
    )
    {
        if (binding.BindingKind == "structureTag")
        {
            return ReferenceError(
                screen,
                binding.Item,
                binding.InterfaceName,
                "faceplate_structure_unverified",
                binding.InterfaceName,
                "The captured definition does not establish a matching structured tag type.",
                "Connect this structured interface in TIA Portal."
            );
        }

        var definition = EditorProjectInventory.ReadFaceplateDefinition(
            project,
            binding.FaceplateType
        );
        if (definition is null)
        {
            return ReferenceError(
                screen,
                binding.Item,
                binding.InterfaceName,
                "faceplate_not_found",
                binding.FaceplateType,
                "This faceplate has no unique captured definition with a matching type.",
                "Choose a captured faceplate from project inspect --kind faceplates."
            );
        }

        var port = EditorProjectInventory.FindFaceplatePort(definition, binding.InterfaceName);
        if (port is null)
        {
            return ReferenceError(
                screen,
                binding.Item,
                binding.InterfaceName,
                "faceplate_interface_not_found",
                binding.InterfaceName,
                "This interface is missing or ambiguous in the captured faceplate definition.",
                "Choose a named interface from the captured definition."
            );
        }

        var expectedType = port.DataType?.ToUpperInvariant();
        if (
            port.Kind != binding.BindingKind
            || !IsScalarTagType(expectedType)
            || (
                port.Kind == "simple"
                && !string.Equals(
                    binding.DataType,
                    port.DataType,
                    StringComparison.OrdinalIgnoreCase
                )
            )
        )
        {
            return ReferenceError(
                screen,
                binding.Item,
                binding.InterfaceName,
                "faceplate_interface_incompatible",
                binding.InterfaceName,
                "The assignment does not match the captured interface kind or scalar type.",
                "Use the captured interface's scalar type or connect it in TIA Portal."
            );
        }

        if (binding.Tag is not { } tag)
            return null;
        var captured = findTag(tag);
        if (captured is null)
            return TagNotFound(screen, binding.Item, binding.InterfaceName, tag);
        return string.Equals(captured.DataType, port.DataType, StringComparison.OrdinalIgnoreCase)
            ? null
            : TagTypeMismatch(screen, binding.Item, binding.InterfaceName, tag, captured.DataType);
    }

    private static int TagBits(string? type) =>
        type switch
        {
            "BOOL" => 1,
            "BYTE" or "SINT" or "USINT" => 8,
            "WORD" or "INT" or "UINT" => 16,
            "DWORD" or "DINT" or "UDINT" => 32,
            "LWORD" or "LINT" or "ULINT" => 64,
            _ => 0,
        };

    private static bool IsScalarTagType(string? type) =>
        TagBits(type) > 0
        || type is "REAL" or "LREAL" or "CHAR" or "WCHAR" or "STRING" or "WSTRING" or "COLOR";

    private static bool IsDirectTagType(string? type, string? property) =>
        property is "Visible" or "Enabled" or "IsAlternateState"
            ? type == "BOOL"
            : IsScalarTagType(type);

    private static EditorDiagnostic TagNotFound(
        EditorProjectScreen screen,
        string? item,
        string? property,
        string tag
    ) =>
        ReferenceError(
            screen,
            item,
            property,
            "tag_not_found",
            tag,
            "This tag was not captured for the screen's device.",
            "Choose a captured tag from project inspect --kind tags."
        );

    private static EditorDiagnostic TagTypeMismatch(
        EditorProjectScreen screen,
        string? item,
        string? property,
        string tag,
        string? type
    ) =>
        ReferenceError(
            screen,
            item,
            property,
            "tag_type_incompatible",
            tag,
            type is null
                ? "The captured tag has no type information for this binding."
                : $"The captured {type} tag is incompatible with this binding.",
            "Choose a captured tag whose type matches the binding."
        );

    private static EditorDiagnostic ReferenceError(
        EditorProjectScreen screen,
        string? item,
        string? property,
        string code,
        string value,
        string message,
        string suggestion
    ) =>
        new(
            "error",
            code,
            message,
            screen.View.Name,
            item,
            property,
            JsonSerializer.SerializeToElement(value),
            suggestion
        );

    private static readonly (string Property, string Kind)[] ReferenceProperties =
    [
        ("Screen", "screen"),
        ("ContainedType", "faceplate"),
        ("ResourceList", "list"),
        ("Graphic", "graphic"),
        ("AlternateGraphic", "graphic"),
    ];

    private static object DiffLines(string before, string after)
    {
        var original = EditorFile.Read(before).Text.ReplaceLineEndings("\n").Split('\n');
        var current = EditorFile.Read(after).Text.ReplaceLineEndings("\n").Split('\n');
        var first = 0;
        while (
            first < Math.Min(original.Length, current.Length) && original[first] == current[first]
        )
        {
            first++;
        }

        var lastBefore = original.Length;
        var lastAfter = current.Length;
        while (
            lastBefore > first
            && lastAfter > first
            && original[lastBefore - 1] == current[lastAfter - 1]
        )
        {
            lastBefore--;
            lastAfter--;
        }

        return new
        {
            firstLine = first + 1,
            before = Clip(original, lastBefore - first),
            after = Clip(current, lastAfter - first),
            truncated = Math.Max(lastBefore, lastAfter) - first > MaximumDiffLines
                || original
                    .Skip(first)
                    .Take(lastBefore - first)
                    .Any(line => line.Length > MaximumDiffCharacters)
                || current
                    .Skip(first)
                    .Take(lastAfter - first)
                    .Any(line => line.Length > MaximumDiffCharacters),
        };

        IEnumerable<string> Clip(string[] lines, int count) =>
            lines
                .Skip(first)
                .Take(Math.Min(count, MaximumDiffLines))
                .Select(line => line[..Math.Min(MaximumDiffCharacters, line.Length)]);
    }

    private sealed record ImportRequest(string Kind, ImportFiles Files, ImportOptions Options);

    private sealed record ImportFiles(string Source);

    private sealed record ImportOptions(
        string? Screen,
        string[] RetainedFiles,
        ImportProfile? Profile = null
    );

    private sealed record ImportProfile(string? TiaVersion, string? DeviceType);
}
