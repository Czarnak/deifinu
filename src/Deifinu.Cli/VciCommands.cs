using Deifinu.Contracts.Protocol;
using Deifinu.Core.Faceplates;
using Deifinu.Core.Hosting;
using Deifinu.Core.Rdf;
using Deifinu.Core.Vci;
using static Deifinu.Cli.CliExit;
using static Deifinu.Cli.CliFiles;

namespace Deifinu.Cli;

/// <summary>Commands that work on exported or compiled files, without TIA Portal.</summary>
internal sealed class VciCommands(
    TextWriter output,
    TextWriter error,
    TemporaryWorkspaceStore workspaces
)
{
    public int VciInventory(string workspacePath, bool json)
    {
        VciWorkspace workspace;
        try
        {
            workspace = VciWorkspaceReader.Read(workspacePath);
        }
        catch (Exception exception) when (IsFileError(exception))
        {
            error.WriteLine($"Error reading VCI workspace: {exception.Message}");
            return Failure;
        }

        if (json)
        {
            output.WriteLine(
                ProtocolJson.Serialize(
                    new
                    {
                        workspace.Language,
                        workspace.Inventory,
                        workspace.Diagnostics,
                    }
                )
            );
        }
        else
        {
            var inventory = workspace.Inventory;
            output.WriteLine($"Workspace language: {workspace.Language ?? "(unspecified)"}");
            output.WriteLine($"Devices: {inventory.Devices}");
            output.WriteLine($"Screens: {inventory.Screens}");
            output.WriteLine($"Screen text libraries: {inventory.TextLibraries}");
            output.WriteLine($"Screen font libraries: {inventory.FontLibraries}");
            output.WriteLine($"Screen event modules: {inventory.EventModules}");
            output.WriteLine($"Screen trigger modules: {inventory.TriggerModules}");
            output.WriteLine($"Tag tables: {inventory.TagTables}");
            output.WriteLine($"Global script packages: {inventory.GlobalScripts}");

            foreach (var diagnostic in workspace.Diagnostics)
            {
                error.WriteLine(
                    $"Error ({diagnostic.Code}) in {diagnostic.Path}: {diagnostic.Message}"
                );
            }
        }

        return workspace.Diagnostics.Count == 0 ? Success : Failure;
    }

    public int WriteVciBundle(
        string workspacePath,
        VciBundleOptions options,
        VciBundleOutput result
    ) => WriteVciBundle(() => VciSessionDocument.Read(workspacePath), options, result);

    public int WriteVciBundle(
        Func<VciSessionDocument> readWorkspace,
        VciBundleOptions options,
        VciBundleOutput result,
        string? liveTarget = null,
        Func<CancellationToken, Task>? verifySelectedInput = null
    )
    {
        try
        {
            workspaces.RequireExternalOutputPath(options.Destination);
            if (options.CompiledPath is { } inputPath && verifySelectedInput is null)
            {
                verifySelectedInput = VciSessionDocument.PinCompiledSelectionAsync(inputPath, default)
                    .GetAwaiter()
                    .GetResult();
            }
            var document = readWorkspace();
            var selected =
                options.Selected.Count > 0
                    ? options.Selected
                    : document.Screens.Select(screen => screen.Path).ToArray();
            var registry = options.RegistryDirectory is { } directory
                ? FaceplateRegistry.Open(directory)
                : null;
            VciCompiledGraphicsOptions? compiled = null;
            if (document.IsLive)
            {
                var warning = VciSessionDocument.LiveCompiledDeviceUnconfirmed;
                if (options.CompiledPath is { } saved)
                {
                    compiled = document.SelectLiveCompiledFolder(saved) with
                    {
                        VerifySelectedInput = verifySelectedInput,
                    };
                    result.Progress.WriteLine(
                        $"Using the selected Saved folder '{compiled.InputPath}' for {liveTarget}."
                    );
                    warning = VciSessionDocument.CompiledFreshnessUnverified;
                }
                result.Warning($"Warning ({warning.Code}): {warning.Message}");
            }
            else if (options.CompiledPath is { } path)
            {
                compiled = new(path)
                {
                    ConfirmUnverified = options.ConfirmUnverifiedCompiled,
                    VerifySelectedInput = verifySelectedInput,
                };
            }
            string destination;
            VciGraphicsReport? graphics;
            if (options.Zip)
            {
                (destination, graphics) = VciBundleArchive.WriteWithReport(
                    document,
                    options.Destination,
                    selected,
                    options.Excluded,
                    registry,
                    compiled
                );
            }
            else
            {
                var bundle = document.Write(
                    options.Destination,
                    selected,
                    options.Excluded,
                    registry,
                    compiled
                );
                (destination, graphics) = (bundle.DirectoryPath, bundle.Graphics);
            }
            return result.Published(destination, graphics, screenOnly: compiled is null);
        }
        catch (VciIncompleteSelectionException exception)
        {
            return result.Fail(
                Failure,
                "compiled-dependencies-incomplete",
                $"Error creating VCI bundle: {exception.Message}",
                exception.RequiredGaps
            );
        }
        catch (Exception exception) when (IsFileError(exception))
        {
            return result.Fail(Failure, "bundle-failed", $"Error creating VCI bundle: {exception.Message}");
        }
    }

    public async Task<int> GraphicsProbeAsync(string savedPath)
    {
        try
        {
            var graphics = await NativeRdfGraphics.ProbeAsync(savedPath);
            var source = graphics.Index.Source;
            output.WriteLine($"Device: {source.Device}");
            output.WriteLine($"Compiled at: {source.CompiledAt?.ToString("O") ?? "(unknown)"}");
            output.WriteLine("Reader: Native RDF");
            output.WriteLine($"Images: {graphics.Report.Written}");
            output.WriteLine($"Images skipped: {graphics.Report.Skipped}");
            if (graphics.Report.Lists is { } lists)
            {
                output.WriteLine(
                    $"Resource lists: {lists.TextLists} text, {lists.GraphicLists} graphic."
                );
            }
            output.WriteLine("Use faceplates inspect to review compiled faceplate definitions.");
            foreach (var diagnostic in graphics.Index.Diagnostics ?? [])
            {
                error.WriteLine($"Warning ({diagnostic.Code}): {diagnostic.Message}");
            }
            foreach (var diagnostic in graphics.ListDiagnostics)
            {
                error.WriteLine($"Warning ({diagnostic.Code}): {diagnostic.Message}");
            }
            return Success;
        }
        catch (Exception exception)
            when (IsFileError(exception) || exception is System.Xml.XmlException or TimeoutException
            )
        {
            error.WriteLine($"Error probing compiled graphics: {exception.Message}");
            return Failure;
        }
    }
}
