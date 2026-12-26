using System.Text.Json;
using Deifinu.Core.Faceplates;
using Deifinu.Core.Vci;
using Deifinu.Rdf;

namespace Deifinu.Core.Rdf;

internal sealed record NativeRdfFaceplateStage(
    FaceplateCapture Capture,
    IReadOnlyList<FaceplateDependencyEvidence> Dependencies,
    string SourceDirectory
);

internal static class NativeRdfFaceplateCapture
{
    public static async Task<NativeRdfFaceplateStage> StageAsync(
        string savedDirectory,
        CancellationToken cancellationToken,
        string? containedType = null
    )
    {
        var budget = new RdfReadBudget(cancellationToken);
        var adapter = new CompiledRdfAdapter(new RdfNativeReader());
        var selection = await NativeRdfSelection
            .ProbeAsync(adapter, savedDirectory, cancellationToken, budget)
            .ConfigureAwait(false);
        var entries = new List<FaceplateEntry>();
        var diagnostics = new List<FaceplateDiagnostic>();
        var evidence = new List<FaceplateDependencyEvidence>();
        var identities = selection.Device.Faceplates;
        if (identities.Count == 0)
        {
            diagnostics.Add(new(".", "The Saved identification catalog contains no faceplates.")
            {
                Code = "rdf-no-faceplates",
            });
            return Result();
        }
        var sourceIds = identities
            .Where(pair => containedType is null || pair.Value == containedType)
            .Select(pair => pair.Key)
            .Order()
            .ToArray();
        if (sourceIds.Length == 0)
        {
            diagnostics.Add(new(".", "The requested exact faceplate type and version are absent from this Saved compile.")
            {
                Code = "rdf-type-absent",
                ContainedType = containedType,
            });
            return Result();
        }

        var export = await NativeRdfGraphics
            .ExportAsync(adapter, budget, selection, [], cancellationToken)
            .ConfigureAwait(false);
        var assets = new NativeRdfFaceplateResources(export, selection.Device);
        await assets.ReadTextAsync(selection.SavedDirectory, budget).ConfigureAwait(false);
        var sourceTypes = identities.ToLookup(pair => pair.Value, pair => pair.Key, StringComparer.Ordinal);
        var pending = new Queue<int>(sourceIds);
        var discovered = sourceIds.ToHashSet();
        long remaining = FaceplateFileReader.MaximumCatalogBytes;
        while (pending.TryDequeue(out var id))
        {
            budget.Check();
            var token = identities[id];
            var file = FormattableString.Invariant($"faceplate_{id}.rdf");
            if (sourceTypes[token].Skip(1).Any() || !TryIdentity(token, out var type, out var version))
            {
                diagnostics.Add(new(file, "The faceplate lacks a unique exact compiled identity.")
                {
                    Code = "rdf-faceplate-identity",
                    ContainedType = token,
                });
                continue;
            }

            var input = Path.Combine(selection.SavedDirectory, "faceplates", file);
            if (!File.Exists(input))
            {
                budget.VerifyMissing?.Invoke(input);
                diagnostics.Add(new(file, "The faceplate identified by the Saved catalog is missing.")
                {
                    Code = "rdf-faceplate-missing",
                    ContainedType = token,
                });
                continue;
            }

            var issues = new HashSet<string>(StringComparer.Ordinal);
            var warnings = new HashSet<FaceplateDiagnostic>();
            try
            {
                var read = await adapter
                    .ReadAsync(
                        new(input, RdfFeature.Faceplates)
                        {
                            Budget = budget,
                            Device = selection.Device,
                            FaceplateObjectId = (uint)id,
                            FaceplateType = type,
                            FaceplateVersion = version,
                        },
                        cancellationToken
                    )
                    .ConfigureAwait(false);
                foreach (var issue in read.Diagnostics)
                    diagnostics.Add(new(file, issue.Message) { Code = issue.Code, ContainedType = token });
                if (read.Snapshot?.Faceplates is not [var faceplate])
                {
                    issues.Add("The native reader could not decode this faceplate.");
                    continue;
                }

                var entry = assets.Map(
                    faceplate,
                    issues,
                    ResolveFaceplate,
                    cancellationToken,
                    (code, message) => warnings.Add(new(file, message)
                    {
                        Code = code,
                        ContainedType = token,
                        Severity = FaceplateDiagnosticSeverity.Warning,
                    })
                );
                var size = entry.Files.Sum(asset => (long)asset.Content.Length);
                if (
                    size > remaining
                    || entry.Files.Any(asset => asset.Content.Length > FaceplateFileReader.MaximumFileBytes)
                )
                {
                    issues.Add("The capture exceeds its file or catalog byte limit.");
                    continue;
                }
                remaining -= size;
                var ordered = warnings.OrderBy(issue => issue.Code, StringComparer.Ordinal)
                    .ThenBy(issue => issue.Message, StringComparer.Ordinal).ToArray();
                diagnostics.AddRange(ordered);
                entries.Add(entry with { Warnings = Array.AsReadOnly(ordered) });
            }
            catch (InvalidDataException exception)
            {
                issues.Add(exception.Message);
            }
            catch (Exception exception) when (exception is IOException or UnauthorizedAccessException or JsonException)
            {
                issues.Add("This compiled faceplate could not be staged as a supported definition.");
            }
            finally
            {
                diagnostics.AddRange(
                    issues.Order(StringComparer.Ordinal).Select(issue => new FaceplateDiagnostic(file, issue)
                    {
                        Code = "rdf-faceplate-invalid",
                        ContainedType = token,
                    })
                );
            }
        }

        CheckDependencies(entries, export, budget, diagnostics, evidence);
        await selection.VerifyUnchangedAsync(cancellationToken).ConfigureAwait(false);
        return Result();

        NativeRdfFaceplateStage Result() => new(
            new(entries.AsReadOnly(), diagnostics.AsReadOnly()),
            evidence.AsReadOnly(),
            selection.SavedDirectory
        );

        string? ResolveFaceplate(RdfCompiledId reference)
        {
            if (
                reference is not { Flags: 3, SystemId: 1, ObjectId: <= int.MaxValue and { } target }
                || !identities.TryGetValue((int)target, out var token)
            )
                return null;

            if (discovered.Add((int)target))
                pending.Enqueue((int)target);
            return token;
        }
    }

    internal static void CheckDependencies(
        IReadOnlyList<FaceplateEntry> entries,
        CompiledGraphicsExport export,
        RdfReadBudget budget,
        List<FaceplateDiagnostic> diagnostics,
        List<FaceplateDependencyEvidence> evidence
    )
    {
        if (entries.Count == 0)
            return;
        budget.Check();
        var capture = new NativeRdfDependencies.Capture(export, entries);
        foreach (var entry in entries)
        {
            budget.Check();
            var gaps = capture.Check(entry, out var requirements, out var catalog);
            diagnostics.AddRange(gaps.Select(gap => new FaceplateDiagnostic(entry.ContainedType, gap.Message)
            {
                Code = gap.Code,
                ContainedType = entry.ContainedType,
            }));
            if (gaps.Count != 0)
                continue;

            var record = FaceplateDependencyReuse.Capture(entry.ContentHash, catalog, requirements);
            if (record is null)
                diagnostics.Add(new(entry.ContainedType, "A captured dependency could not be verified.")
                {
                    Code = "rdf-dependency-unverified",
                    ContainedType = entry.ContainedType,
                });
            else
                evidence.Add(record);
        }
    }

    internal static bool TryIdentity(string token, out string type, out string version)
    {
        var separator = token.LastIndexOf("_V_", StringComparison.Ordinal);
        type = separator > 0 ? token[..separator] : "";
        version = separator > 0 ? token[(separator + 3)..].Replace('_', '.') : "";
        return token == FaceplatePackage.ExpectedCompiledName(type, version);
    }
}
