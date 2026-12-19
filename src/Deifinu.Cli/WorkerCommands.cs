using Deifinu.Contracts.Protocol;
using Deifinu.Core.Vci;
using Deifinu.Core.Worker;
using static Deifinu.Cli.CliExit;

namespace Deifinu.Cli;

/// <summary>Read-only commands that ask the TIA Portal worker.</summary>
internal sealed class WorkerCommands(
    IWorkerConnectionFactory workers,
    TextWriter output,
    TextWriter error
)
{
    public async Task<int> WithWorkerAsync(Func<WorkerClient, Task> run)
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

    public async Task PingAsync(WorkerClient client)
    {
        var ping = await client.PingAsync();
        var bits = ping.Is64Bit ? "64-bit" : "32-bit";
        output.WriteLine(
            $"Worker {ping.WorkerVersion} (protocol {ping.ProtocolVersion}), {ping.Framework}, {bits}."
        );
    }

    public async Task LiveDevicesAsync(WorkerClient client, LiveOptions live, bool json)
    {
        var projectPath = live.ProjectPath
            ?? await LiveTia.OpenProjectAsync(client, live.ProcessId);
        if (!json)
        {
            output.WriteLine(
                $"Attaching to TIA Portal {live.ProcessId}. If TIA Portal asks whether to allow access, answer there."
            );
        }

        var attached = await LiveTia.AttachAsync(client, live.ProcessId, projectPath);
        if (json)
        {
            output.WriteLine(
                ProtocolJson.Serialize(
                    new
                    {
                        attached.ProcessId,
                        attached.ProjectPath,
                        attached.IsModified,
                        attached.Devices,
                        attached.Warnings,
                    }
                )
            );
            return;
        }

        output.WriteLine($"Project: {attached.ProjectPath}");
        foreach (var warning in attached.Warnings)
        {
            error.WriteLine($"Warning: {warning}");
        }

        output.WriteLine($"WinCC Unified devices: {attached.Devices.Count}");
        foreach (var device in attached.Devices)
        {
            output.WriteLine(
                $"{device.DeviceName}  {device.SoftwareName}  {device.TypeIdentifier ?? "(type unknown)"}  {device.ScreenCount} screens"
            );
        }
    }

    public async Task ListPortalsAsync(WorkerClient client)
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
