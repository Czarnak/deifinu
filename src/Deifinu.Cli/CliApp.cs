using Deifinu.Contracts.Host;
using Deifinu.Contracts.Protocol;
using Deifinu.Core.Vci;
using Deifinu.Core.Worker;

namespace Deifinu.Cli;

public sealed class CliApp(
    Func<DoctorResult> runDoctor,
    IWorkerConnectionFactory workers,
    TextWriter output,
    TextWriter error
)
{
    private const int Success = 0;
    private const int Failure = 1;
    private const int UsageError = 2;

    private const string Usage = """
        Usage:
          deifinu-cli doctor [--json]       Check whether this computer is ready for Deifinu.
          deifinu-cli worker ping           Start the TIA Portal worker and ask for its version.
          deifinu-cli worker list-portals   List the running TIA Portal instances (read only).
          deifinu-cli vci inventory <workspace> [--json]   Inspect an exported Unified VCI folder offline.
          deifinu-cli vci bundle <workspace> <destination> [--screen <name-or-relative-path>]...
              [--exclude <name-or-relative-path>]...       Write an offline session bundle.

        VCI bundles include all screens by default. Use --screen to select specific screens.
        With --screen, use --exclude to omit automatically added screens.

        Exit codes: 0 ok, 1 a check or command failed, 2 usage error.
        """;

    public async Task<int> RunAsync(IReadOnlyList<string> args)
    {
        var command = CliParser.Parse(args);
        switch (command.Kind)
        {
            case CliCommandKind.Doctor:
                return Doctor(command.Json);
            case CliCommandKind.WorkerPing:
                return await WithWorkerAsync(PingAsync);
            case CliCommandKind.WorkerListPortals:
                return await WithWorkerAsync(ListPortalsAsync);
            case CliCommandKind.VciInventory when command.WorkspacePath is { } workspacePath:
                return VciInventory(workspacePath, command.Json);
            case CliCommandKind.VciBundle
                when command is { WorkspacePath: { } source, BundleOptions: { } options }:
                return WriteVciBundle(source, options);
            case CliCommandKind.Help:
                output.WriteLine(Usage);
                return Success;
            default:
                error.WriteLine(Usage);
                return UsageError;
        }
    }

    private int Doctor(bool json)
    {
        var report = runDoctor();
        if (json)
        {
            output.WriteLine(ProtocolJson.Serialize(report));
        }
        else
        {
            foreach (var check in report.Checks)
            {
                var status = check.Status.ToString().ToUpperInvariant();
                output.WriteLine($"[{status}] {check.Title}: {check.Detail}");
                if (check.Fix is not null)
                {
                    output.WriteLine($"       Fix: {check.Fix}");
                }
            }
        }

        return report.Checks.Any(check => check.Status == DoctorStatus.Fail) ? Failure : Success;
    }

    private int VciInventory(string workspacePath, bool json)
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
                ProtocolJson.Serialize(new { workspace.Language, workspace.Inventory, workspace.Diagnostics })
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
                error.WriteLine($"Error ({diagnostic.Code}) in {diagnostic.Path}: {diagnostic.Message}");
            }
        }

        return workspace.Diagnostics.Count == 0 ? Success : Failure;
    }

    private int WriteVciBundle(string workspacePath, VciBundleOptions options)
    {
        try
        {
            var document = VciSessionDocument.Read(workspacePath);
            var selected = options.Selected.Count > 0
                ? options.Selected
                : document.Screens.Select(screen => screen.Path).ToArray();
            var bundle = document.Write(options.Destination, selected, options.Excluded);
            output.WriteLine($"Bundle written to {bundle.DirectoryPath}");
            return Success;
        }
        catch (Exception exception) when (IsFileError(exception))
        {
            error.WriteLine($"Error creating VCI bundle: {exception.Message}");
            return Failure;
        }
    }

    private static bool IsFileError(Exception exception) =>
        exception is IOException or UnauthorizedAccessException or ArgumentException or NotSupportedException;

    private async Task<int> WithWorkerAsync(Func<WorkerClient, Task> run)
    {
        using var client = new WorkerClient(workers);
        try
        {
            await run(client);
            return Success;
        }
        catch (WorkerException exception)
        {
            error.WriteLine($"Error ({exception.Code}): {exception.Message}");
            return Failure;
        }
    }

    private async Task PingAsync(WorkerClient client)
    {
        var ping = await client.PingAsync();
        var bits = ping.Is64Bit ? "64-bit" : "32-bit";
        output.WriteLine(
            $"Worker {ping.WorkerVersion} (protocol {ping.ProtocolVersion}), {ping.Framework}, {bits}."
        );
    }

    private async Task ListPortalsAsync(WorkerClient client)
    {
        var portals = (await client.ListPortalsAsync()).Portals;
        if (portals.Count == 0)
        {
            output.WriteLine("No running TIA Portal was found.");
        }

        foreach (var portal in portals)
        {
            var project = portal.ProjectPath ?? "(no project open)";
            output.WriteLine($"{portal.ProcessId}  {portal.Mode}  {project}");
        }
    }
}
