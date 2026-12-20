using System.Text;
using System.Text.Json;
using Deifinu.Contracts.Protocol;
using Deifinu.Core.Hosting;
using Deifinu.Core.Vci;
using static Deifinu.Cli.CliExit;
using static Deifinu.Cli.CliFiles;
using static Deifinu.Cli.ScreenFileCommands;

namespace Deifinu.Cli;

internal sealed class EditorProjectCommands(TextWriter output, TemporaryWorkspaceStore workspaces)
{
    private const string SourcePrefix = "source/";
    private const int MaximumDiffLines = 100;
    private const int MaximumDiffCharacters = 400;

    public int Run(CliCommandKind kind, EditorProjectOptions? options)
    {
        var command = kind switch
        {
            CliCommandKind.ProjectCreate => "project create",
            CliCommandKind.ProjectInspect => "project inspect",
            CliCommandKind.ProjectApply => "edit apply",
            CliCommandKind.ProjectCheck => "check",
            CliCommandKind.ProjectDiff => "diff",
            _ => throw new ArgumentOutOfRangeException(nameof(kind)),
        };
        var hash = (string?)null;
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
                var created = EditorProject.Create(options.Path, options.From);
                return Report(
                    Success,
                    data: new
                    {
                        path = created.Root,
                        created.Name,
                        screens = created.Screens.Count,
                    }
                );
            }

            var root = EditorProject.RequireProjectRoot(options.Path);
            using var transaction = EditorProjectTransaction.Open(root);
            var project = EditorProject.Open(root);
            var screen = options.Screen is { } selector ? project.FindScreen(selector) : null;
            switch (kind)
            {
                case CliCommandKind.ProjectInspect:
                    return Report(
                        Success,
                        data: EditorProjectInventory.Inspect(
                            project,
                            project.ReadWorkspace(),
                            screen,
                            options.Kind,
                            target => ReadScreen(project, target).Hash
                        )
                    );
                case CliCommandKind.ProjectDiff:
                    return RunDiff(project, screen);
                case CliCommandKind.ProjectCheck:
                    return RunCheck(project, screen);
                case CliCommandKind.ProjectApply:
                    return RunApply(project, transaction, options);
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
        )
        {
            output.WriteLine(
                ProtocolJson.Serialize(
                    new
                    {
                        contract = "1.0",
                        command,
                        ok = exitCode == Success,
                        changed = changed ?? [],
                        hash,
                        diagnostics = diagnostics ?? [],
                        data,
                    }
                )
            );
            return exitCode;
        }

        int RunApply(
            EditorProject project,
            EditorProjectTransaction transaction,
            EditorProjectOptions options
        )
        {
            using var batchDocument = JsonDocument.Parse(EditorFile.Read(options.Batch!).Text);
            var batch = batchDocument.RootElement;
            if (!IsValidBatch(batch))
            {
                return Fail(
                    "invalid_batch",
                    "Supply a screen name, an operations array, and optionally a 64-digit hexadecimal expectHash."
                );
            }

            var selected = batch.GetProperty("screen").GetString()!;
            var target = project.FindScreen(selected);
            var files = ReadScreen(project, target);
            hash = files.Hash;
            if (
                batch.TryGetProperty("expectHash", out var expected)
                && !hash.Equals(expected.GetString(), StringComparison.OrdinalIgnoreCase)
            )
            {
                return Fail(
                    "stale_hash",
                    "The source screen or its text library changed. Read it again before editing."
                );
            }

            var operations = batch.GetProperty("operations");
            var request = new BridgeRequest(
                files.Source.Text,
                files.Library?.Text,
                JsonSerializer.SerializeToElement(new { screen = target.View.Name, operations })
            );
            var result = Edit(request);
            if (result.Diagnostics?.Any(diagnostic => diagnostic.Severity == "error") == true)
            {
                return Report(Failure, diagnostics: result.Diagnostics);
            }

            if (
                result.Source is null
                || result.Diagnostics is null
                || (files.Library is null) != (result.TextLibrary is null)
            )
            {
                return Fail("editor_failed", "The CLI editor returned an invalid response.");
            }

            var missingTags = CheckBindings(project, target, operations).ToArray();
            if (missingTags.Length > 0)
            {
                return Report(Failure, diagnostics: missingTags);
            }

            var changes = new List<EditorProjectChange>(3);
            var guards = new List<EditorProjectGuard>(2);
            var names = new List<string>(2);
            var source = files.Source.WithText(result.Source, names);
            var library = files.Library?.WithText(result.TextLibrary!, names);
            if (source != files.Source)
            {
                changes.Add(new(files.Path, files.Source.Bytes, source.Bytes));
            }
            else
            {
                guards.Add(new(files.Path, files.Source.Bytes));
            }

            if (library is not null && files.Library is not null)
            {
                if (library == files.Library)
                {
                    guards.Add(new(files.LibraryPath, files.Library.Bytes));
                }
                else
                {
                    changes.Add(new(files.LibraryPath, files.Library.Bytes, library.Bytes));
                }
            }

            var changed = changes.Select(change => change.Path).ToArray();
            if (changes.Count > 0)
            {
                changes.Add(ProjectView(project, target, source.Bytes, library?.Bytes));
                if (!options.DryRun)
                {
                    transaction.Commit(changes, guards);
                }
            }

            hash = Fingerprint(source.Bytes, library?.Bytes);
            return Report(Success, changed, result.Diagnostics, new { dryRun = options.DryRun });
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
                }
            }

            return Report(diagnostics.Count == 0 ? Success : Failure, diagnostics: diagnostics);
        }
    }

    private static bool IsScreenFile(EditorProjectScreen screen, string path)
    {
        var main = SourcePrefix + screen.SourcePath;
        var stem = main[..^ScreenSuffix.Length];
        return main.Equals(path, StringComparison.OrdinalIgnoreCase)
            || path.StartsWith(stem + ".screen.", StringComparison.OrdinalIgnoreCase);
    }

    private static ScreenInputs ReadScreen(EditorProject project, EditorProjectScreen screen)
    {
        var path = SourcePrefix + screen.SourcePath;
        var libraryPath = path[..^ScreenSuffix.Length] + TextSuffix;
        var source = EditorFile.Read(project.Resolve(path));
        var library = project.SourceFiles.FirstOrDefault(file =>
            file.Equals(libraryPath, StringComparison.OrdinalIgnoreCase)
        );
        return new(
            path,
            library ?? libraryPath,
            source,
            library is null ? null : EditorFile.Read(project.Resolve(library))
        );
    }

    private EditorProjectChange ProjectView(
        EditorProject project,
        EditorProjectScreen screen,
        byte[] source,
        byte[]? library
    )
    {
        using var stage = workspaces.Open();
        var stagedSource = EditorProjectPaths.Resolve(stage.Payload.FullName, screen.SourcePath);
        Directory.CreateDirectory(Path.GetDirectoryName(stagedSource)!);
        File.WriteAllBytes(stagedSource, source);
        if (library is not null)
        {
            File.WriteAllBytes(stagedSource[..^ScreenSuffix.Length] + TextSuffix, library);
        }

        var candidate = VciWorkspaceReader.Read(stage.Payload.FullName).Screens.Single();
        var projected = VciScreenProjector.Project(candidate);
        var viewPath = project.Resolve(screen.ViewPath);
        var before = File.ReadAllBytes(viewPath);
        var previous = JsonSerializer.Deserialize<VciScreenView>(before, BridgeJson)
            ?? throw new InvalidDataException("A bundle screen view is empty.");
        var links = new Dictionary<string, VciFaceplateLink>(StringComparer.Ordinal);
        CollectLinks(previous.Root, links);
        var view = projected with
        {
            Root = ApplyLinks(projected.Root, links),
            Diagnostics = projected
                .Diagnostics.Concat(previous.Diagnostics)
                .Distinct(StringComparer.Ordinal)
                .ToArray(),
        };
        var after = Encoding.UTF8.GetBytes(ProtocolJson.Serialize(view));
        if (after.Length > 16 * 1024 * 1024)
        {
            throw new IOException("The edited screen exceeds the 16 MiB viewer projection limit.");
        }

        return new(screen.ViewPath, before, after);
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

    private static IEnumerable<EditorDiagnostic> CheckBindings(
        EditorProject project,
        EditorProjectScreen target,
        JsonElement operations
    )
    {
        VciWorkspace? workspace = null;
        foreach (var operation in operations.EnumerateArray())
        {
            if (operation.GetProperty("op").GetString() != "bindTag")
            {
                continue;
            }

            workspace ??= project.ReadWorkspace();
            var device = workspace
                ?.Screens.FirstOrDefault(screen =>
                    screen.Screen.Path.Equals(target.SourcePath, StringComparison.OrdinalIgnoreCase)
                )
                ?.DevicePath;
            var tag = operation.GetProperty("tag").GetString()!;
            if (workspace is null || !EditorProjectInventory.HasTag(workspace, device, tag))
            {
                yield return new(
                    "error",
                    "tag_not_found",
                    "This tag was not captured for the screen's device.",
                    target.View.Name,
                    operation.GetProperty("item").GetString(),
                    operation.GetProperty("property").GetString(),
                    operation.GetProperty("tag"),
                    "Choose a captured tag from project inspect --kind tags."
                );
            }
        }
    }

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

    private sealed record ScreenInputs(
        string Path,
        string LibraryPath,
        EditorFile Source,
        EditorFile? Library
    )
    {
        public string Hash => Fingerprint(Source.Bytes, Library?.Bytes);
    }
}
