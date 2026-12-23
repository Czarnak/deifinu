using Deifinu.Contracts.Protocol;
using Deifinu.Core.Faceplates;
using Deifinu.Core.Hosting;
using Deifinu.Core.Rdf;
using static Deifinu.Cli.CliExit;
using static Deifinu.Cli.CliFiles;

namespace Deifinu.Cli;

internal sealed class FaceplateCommands(
    TextWriter output,
    TextWriter error,
    TemporaryWorkspaceStore workspaces
)
{
    public int WithFaceplateRegistry(
        string directory,
        Func<FaceplateRegistry, int> run,
        bool writes = false
    )
    {
        try
        {
            if (writes)
            {
                workspaces.RequireExternalOutputPath(directory);
            }
            return run(FaceplateRegistry.Open(directory));
        }
        catch (Exception exception) when (IsFileError(exception))
        {
            error.WriteLine($"Error managing faceplate registry: {exception.Message}");
            return Failure;
        }
    }

    public int AddFaceplates(FaceplateRegistry registry, string captureDirectory)
    {
        var result = registry.Import(FaceplateCapture.Read(captureDirectory));
        output.WriteLine(
            $"Registry {registry.Name}: {result.Added} added, {result.Existing} already present, {result.Conflicts} conflicts."
        );
        foreach (var diagnostic in result.Diagnostics)
        {
            error.WriteLine($"Error in {diagnostic.Path}: {diagnostic.Message}");
        }
        return result.Diagnostics.Count == 0 ? Success : Failure;
    }

    public async Task<int> InspectCompiledAsync(FaceplateOptions options, bool json)
    {
        try
        {
            var staged = await NativeRdfFaceplateCapture.StageAsync(options.CompiledDirectory!, default, options.ContainedType);
            FaceplateCaptureInspection.RequireSeparateRegistry(staged.SourceDirectory, options.RegistryDirectory);
            var registry = FaceplateRegistry.Open(options.RegistryDirectory);
            var inspection = FaceplateCaptureInspection.Create(
                registry,
                staged.Capture,
                staged.Dependencies,
                options.ContainedType
            );
            if (json)
                output.WriteLine(ProtocolJson.Serialize(inspection));
            else
                WriteInspection(inspection);
            return staged.Capture.CanRegister ? Success : Failure;
        }
        catch (Exception exception) when (IsFileError(exception) || exception is TimeoutException)
        {
            error.WriteLine($"Error inspecting compiled faceplates: {exception.Message}");
            return Failure;
        }
    }

    public async Task<int> RegisterCompiledAsync(FaceplateOptions options)
    {
        try
        {
            workspaces.RequireExternalOutputPath(options.RegistryDirectory);
            var staged = await NativeRdfFaceplateCapture.StageAsync(options.CompiledDirectory!, default, options.ContainedType);
            FaceplateCaptureInspection.RequireSeparateRegistry(staged.SourceDirectory, options.RegistryDirectory);
            var registry = FaceplateRegistry.Open(options.RegistryDirectory);
            var result = registry.Register(
                staged.Capture,
                options.ReviewToken!.ToLowerInvariant(),
                options.Choices?.ToDictionary(pair => pair.Key, pair => pair.Value.ToLowerInvariant(), StringComparer.Ordinal),
                staged.Dependencies,
                selectedType: options.ContainedType
            );
            output.WriteLine(
                $"Registry {registry.Name}: {result.Added} added, {result.Existing} already present, {result.Conflicts} conflicts."
            );
            WriteDiagnostics(result.Diagnostics);
            return Success;
        }
        catch (Exception exception) when (IsFileError(exception) || exception is TimeoutException)
        {
            error.WriteLine($"Error registering compiled faceplates: {exception.Message}");
            return Failure;
        }
    }

    private void WriteInspection(FaceplateCaptureInspection inspection)
    {
        var review = inspection.Review;
        output.WriteLine($"Review token: {review.Token}");
        if (inspection.SelectedType is { } selected)
            output.WriteLine($"Selected compiled faceplate: {selected}");
        for (var index = 0; index < review.Definitions.Count; index++)
        {
            var definition = review.Definitions[index];
            var difference = inspection.Differences[index];
            output.WriteLine($"{definition.Type} {definition.Version}  {definition.ContentHash}");
            if (difference.BaselineHash is null)
                output.WriteLine("  New definition");
            else if (difference.BaselineHash == definition.ContentHash)
                output.WriteLine("  Matching definition already in registry");
            else
            {
                output.WriteLine($"  Compared with {difference.BaselineHash}");
                if (difference.ChangedSections.Count != 0)
                    output.WriteLine($"  Changed sections: {string.Join(", ", difference.ChangedSections)}");
                if (difference.ChangedGraphics != 0)
                    output.WriteLine($"  Changed graphics: {difference.ChangedGraphics}");
            }
            if (definition.RequiresSelection)
            {
                output.WriteLine($"  Choose a definition for {definition.ContainedType}:");
                foreach (var hash in definition.CandidateHashes)
                    output.WriteLine($"    {hash}{(hash == definition.SelectedHash ? " (selected)" : "")}");
            }
            foreach (var dependency in inspection.Dependencies
                .Where(evidence => evidence.DefinitionHash == definition.ContentHash)
                .SelectMany(evidence => evidence.Dependencies))
            {
                var reference = dependency.Reference;
                var name = reference.Name ?? (reference.ObjectId is { } id
                    ? $"ID {id}, element {reference.ElementId}"
                    : "");
                output.WriteLine($"  {reference.Kind} {name}  {dependency.Sha256}");
            }
        }
        WriteDiagnostics(review.Diagnostics);
    }

    private void WriteDiagnostics(IEnumerable<FaceplateDiagnostic> diagnostics)
    {
        foreach (var issue in diagnostics)
        {
            var level = issue.IsSimulationWarning ? "Warning" : "Error";
            var type = issue.ContainedType is { } token && token != issue.Path ? $" ({token})" : "";
            error.WriteLine($"{level} [{issue.Code}] {issue.Path}{type}: {issue.Message}");
        }
    }

    public int ListFaceplates(FaceplateRegistry registry, bool json)
    {
        var entries = registry
            .Entries.Select(entry => new
            {
                entry.Type,
                entry.Version,
                entry.ContainedType,
                entry.ContentHash,
                entry.VersionGuid,
                entry.MissingGraphics,
                entry.Warnings,
            })
            .ToArray();
        if (json)
        {
            output.WriteLine(ProtocolJson.Serialize(new { registry.Name, Entries = entries }));
            return Success;
        }

        output.WriteLine($"Registry {registry.Name}: {entries.Length} entries.");
        foreach (var entry in entries)
        {
            output.WriteLine($"{entry.ContainedType}  {entry.ContentHash}");
            WriteDiagnostics(entry.Warnings);
        }
        return Success;
    }

    public int SelectFaceplate(FaceplateRegistry registry, string containedType, string contentHash)
    {
        registry.Select(containedType, contentHash);
        output.WriteLine($"Selected {containedType} at {contentHash}.");
        return Success;
    }
}
