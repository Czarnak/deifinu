using Deifinu.Contracts.Protocol;
using Deifinu.Core.Faceplates;
using Deifinu.Core.Hosting;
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
