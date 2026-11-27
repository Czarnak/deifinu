using Deifinu.Contracts.Host;
using Deifinu.Contracts.Protocol;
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

        Exit codes: 0 ok, 1 a check failed or the worker reported an error, 2 usage error.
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
