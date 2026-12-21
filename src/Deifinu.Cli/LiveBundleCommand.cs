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
    TemporaryWorkspaceStore workspaces,
    VciCommands vci
)
{
    public async Task<int> RunAsync(
        LiveOptions live,
        VciBundleOptions options,
        VciBundleOutput result
    )
    {
        using var client = new WorkerClient(workers);
        try
        {
            workspaces.RequireExternalOutputPath(options.Destination);
            if (live.KeepExport is { } keep)
            {
                workspaces.RequireExternalOutputPath(keep);
            }
            Func<CancellationToken, Task>? verifySelectedInput = null;
            if (CompiledRdfAdapter.NativeBuild && options.CompiledPath is { } saved)
            {
                try
                {
                    verifySelectedInput = await VciSessionDocument.PinCompiledSelectionAsync(saved, default);
                }
                catch (Exception exception) when (IsFileError(exception) || exception is TimeoutException)
                {
                    return result.Fail(
                        Failure,
                        "compiled-selection-invalid",
                        $"Error reading selected Saved compile: {exception.Message}"
                    );
                }
            }
            var projectPath = live.ProjectPath
                ?? await LiveTia.OpenProjectAsync(client, live.ProcessId);
            result.Progress.WriteLine(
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
                return result.Fail(
                    Failure,
                    "live-device-ambiguous",
                    $"Error: '{live.Device}' identifies multiple attached HMI devices. Choose a unique station or software name for the compiled export."
                );
            }
            var device = matches.FirstOrDefault();
            if (device is null)
            {
                var devices = attached.Devices.Select(d => $"{d.DeviceName} ({d.SoftwareName})");
                return result.Fail(
                    Failure,
                    "live-device-missing",
                    $"Error: No WinCC Unified device or HMI software named '{live.Device}'. Devices: {string.Join(", ", devices)}."
                );
            }

            using var scratch = live.KeepExport is null ? workspaces.Open() : null;
            var workspace = live.KeepExport ?? Path.Combine(scratch!.Payload.FullName, "workspace");

            var progress = new StepWriter(step =>
            {
                if (step.Message is { } message)
                {
                    result.Progress.WriteLine($"  {step.Done + 1}/{step.Total}: {message}");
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
                result.Warning($"Warning: {warning}");
            }

            if (export.RejectionMessage is { } rejection)
            {
                return result.Fail(Failure, "live-export-rejected", $"Error: {rejection}");
            }

            var count = export.ExportedScreens.Count;
            result.Progress.WriteLine(
                $"Exported {count} screen{(count == 1 ? "" : "s")} of {export.DeviceName} ({export.SoftwareName})."
            );
            if (live.KeepExport is not null)
            {
                result.Progress.WriteLine($"VCI workspace kept in {export.WorkspacePath}");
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
                result,
                $"{export.DeviceName} ({export.SoftwareName}) in '{projectPath}'",
                verifySelectedInput
            );
        }
        catch (WorkerException exception)
        {
            return result.Fail(
                Failure,
                "live-worker-failed",
                $"Error ({exception.Code}): {exception.Message}"
            );
        }
        catch (Exception exception) when (IsFileError(exception))
        {
            return result.Fail(
                Failure,
                "live-export-failed",
                $"Error exporting from TIA Portal: {exception.Message}"
            );
        }
    }
}
