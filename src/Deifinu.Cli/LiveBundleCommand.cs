using Deifinu.Core.Hosting;
using Deifinu.Core.Rdf;
using Deifinu.Core.Vci;
using Deifinu.Core.Worker;
using static Deifinu.Cli.CliExit;
using static Deifinu.Cli.CliFiles;

namespace Deifinu.Cli;

/// <summary>Exports screens from a running TIA Portal (read only), then writes the bundle.</summary>
internal sealed class LiveBundleCommand(
    IWorkerConnectionFactory workers,
    TextWriter output,
    TextWriter error,
    TemporaryWorkspaceStore workspaces,
    VciCommands vci
)
{
    public async Task<int> RunAsync(LiveOptions live, VciBundleOptions options)
    {
        using var client = new WorkerClient(workers);
        try
        {
            workspaces.RequireExternalOutputPath(options.Destination);
            if (live.KeepExport is { } keep)
            {
                workspaces.RequireExternalOutputPath(keep);
            }
            var projectPath = live.ProjectPath
                ?? await LiveTia.OpenProjectAsync(client, live.ProcessId);
            output.WriteLine(
                $"Attaching to TIA Portal {live.ProcessId}. If TIA Portal asks whether to allow access, answer there."
            );
            var attached = await LiveTia.AttachAsync(client, live.ProcessId, projectPath);
            var matches = attached
                .Devices.Where(candidate =>
                    candidate.DeviceName == live.Device || candidate.SoftwareName == live.Device
                )
                .ToArray();
            if (
                CompiledRdfAdapter.NativeBuild
                && options.CompiledPath is not null
                && matches.Length > 1
            )
            {
                error.WriteLine(
                    $"Error: '{live.Device}' identifies multiple attached HMI devices. Choose a unique station or software name for the compiled export."
                );
                return Failure;
            }
            var device = matches.FirstOrDefault();
            if (device is null)
            {
                var devices = attached.Devices.Select(d => $"{d.DeviceName} ({d.SoftwareName})");
                error.WriteLine(
                    $"Error: No WinCC Unified device or HMI software named '{live.Device}'. Devices: {string.Join(", ", devices)}."
                );
                return Failure;
            }

            using var scratch = live.KeepExport is null ? workspaces.Open() : null;
            var workspace = live.KeepExport ?? Path.Combine(scratch!.Payload.FullName, "workspace");

            var progress = new StepWriter(step =>
            {
                if (step.Message is { } message)
                {
                    output.WriteLine($"  {step.Done + 1}/{step.Total}: {message}");
                }
            });
            var export = await LiveVciExport.ExportAsync(
                client,
                new LiveVciExportOptions(
                    live.ProcessId,
                    projectPath,
                    live.Device!,
                    options.Selected,
                    options.Excluded,
                    device.ScreenCount
                )
                {
                    ExpectedDevice = device,
                },
                workspace,
                progress,
                workspaces: workspaces
            );
            foreach (var warning in attached.Warnings.Union(export.Warnings))
            {
                error.WriteLine($"Warning: {warning}");
            }

            if (export.RejectionMessage is { } rejection)
            {
                error.WriteLine($"Error: {rejection}");
                return Failure;
            }

            var count = export.ExportedScreens.Count;
            output.WriteLine(
                $"Exported {count} screen{(count == 1 ? "" : "s")} of {export.DeviceName} ({export.SoftwareName})."
            );
            if (live.KeepExport is not null)
            {
                output.WriteLine($"VCI workspace kept in {export.WorkspacePath}");
            }

            var exported = export.ExportedScreens.ToHashSet(StringComparer.Ordinal);
            return vci.WriteVciBundle(
                () =>
                    VciSessionDocument.ReadLive(
                        export.WorkspacePath,
                        projectPath,
                        export.AvailableScreens.Select(screen => screen.Name).ToArray(),
                        device.TypeIdentifier,
                        export.DeviceName,
                        export.SoftwareName
                    ),
                options with
                {
                    Selected = export.ConfirmedRoots,
                    Excluded = options.Excluded.Where(exported.Contains).ToArray(),
                },
                $"{export.DeviceName} ({export.SoftwareName}) in '{projectPath}'"
            );
        }
        catch (WorkerException exception)
        {
            error.WriteLine($"Error ({exception.Code}): {exception.Message}");
            return Failure;
        }
        catch (Exception exception) when (IsFileError(exception))
        {
            error.WriteLine($"Error exporting from TIA Portal: {exception.Message}");
            return Failure;
        }
    }
}
