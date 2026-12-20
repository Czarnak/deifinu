using Deifinu.Contracts.Protocol;
using Deifinu.Core.Faceplates;
using Deifinu.Core.Graphics;
using Deifinu.Core.Hosting;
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

    public int WriteVciBundle(string workspacePath, VciBundleOptions options) =>
        WriteVciBundle(() => VciSessionDocument.Read(workspacePath), options);

    public int WriteVciBundle(
        Func<VciSessionDocument> readWorkspace,
        VciBundleOptions options,
        string? liveTarget = null
    )
    {
        try
        {
            workspaces.RequireExternalOutputPath(options.Destination);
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
                    compiled = document.SelectLiveCompiledFolder(
                        saved,
                        new Rdf2XmlDecoder(workspaces: workspaces)
                    );
                    output.WriteLine(
                        $"Using the selected Saved folder '{compiled.InputPath}' for {liveTarget}."
                    );
                    warning = VciSessionDocument.CompiledFreshnessUnverified;
                }
                error.WriteLine($"Warning ({warning.Code}): {warning.Message}");
            }
            else if (options.CompiledPath is { } path)
            {
                compiled = new(path, new Rdf2XmlDecoder(workspaces: workspaces));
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
            output.WriteLine($"Bundle written to {destination}");
            if (graphics is not null)
            {
                var skipped = graphics.Truncated
                    ? $"at least {graphics.Skipped}"
                    : $"{graphics.Skipped}";
                output.WriteLine(
                    $"Graphics: {graphics.Written} written, {graphics.Named} named, {graphics.Unnamed} unnamed, {skipped} skipped, {graphics.Diagnostics} diagnostics."
                );
            }
            if (graphics?.Lists is { } lists)
            {
                output.WriteLine(
                    $"Resource lists: {lists.TextLists} text, {lists.GraphicLists} graphic, {lists.Diagnostics} diagnostics."
                );
            }
            return Success;
        }
        catch (Exception exception) when (IsFileError(exception))
        {
            error.WriteLine($"Error creating VCI bundle: {exception.Message}");
            return Failure;
        }
    }

    public async Task<int> GraphicsProbeAsync(string savedPath)
    {
        try
        {
            var decoder = new Rdf2XmlDecoder(workspaces: workspaces);
            var probe = await new CompiledHmiLocator(decoder).ProbeAsync(savedPath);
            output.WriteLine($"Device: {probe.Device.Device}");
            output.WriteLine(
                $"Compiled at: {probe.Device.CompiledAt?.ToString("O") ?? "(unknown)"}"
            );
            output.WriteLine($"Tool: RDF2XML {decoder.Version}");
            output.WriteLine($"Images: {probe.ImageCount}");
            return Success;
        }
        catch (Exception exception)
            when (IsFileError(exception) || exception is System.Xml.XmlException)
        {
            error.WriteLine($"Error probing compiled graphics: {exception.Message}");
            return Failure;
        }
    }
}
