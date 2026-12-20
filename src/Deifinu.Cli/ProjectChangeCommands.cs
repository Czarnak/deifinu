using Deifinu.Contracts.Worker;
using Deifinu.Core.Hosting;
using Deifinu.Core.Vci;
using Deifinu.Core.Worker;
using static Deifinu.Cli.CliExit;
using static Deifinu.Cli.CliFiles;

namespace Deifinu.Cli;

/// <summary>Commands that change the open TIA Portal project or its compiled output. Each one asks first.</summary>
internal sealed class ProjectChangeCommands(
    IWorkerConnectionFactory workers,
    TextWriter output,
    TextWriter error,
    TextReader? input,
    TemporaryWorkspaceStore workspaces
)
{
    /// <summary>Says what a project change does and asks for "yes"; anything else cancels it.</summary>
    private bool Confirm(string what)
    {
        output.WriteLine(what);
        output.Write("Type yes to continue: ");
        if (input?.ReadLine()?.Trim() == "yes")
        {
            return true;
        }

        output.WriteLine();
        error.WriteLine("Cancelled. The project was not changed.");
        return false;
    }

    private const int PrintedCompileMessages = 100;

    public async Task<int> CompileAsync(LiveOptions compile)
    {
        if (!compile.AllowProjectChanges)
        {
            error.WriteLine(
                "Error: compile rewrites the device's compiled output in the project folder. "
                    + "Pass --allow-project-changes to run it."
            );
            return UsageError;
        }

        using var client = new WorkerClient(workers);
        try
        {
            var projectPath = compile.ProjectPath
                ?? await LiveTia.OpenProjectAsync(client, compile.ProcessId);
            var what =
                $"This compiles {compile.Device} in '{projectPath}'. It rewrites the device's compiled output in the project folder.";
            if (compile.Save)
            {
                what +=
                    " Then it saves the project, unless the compile has errors. It refuses to run if the project "
                    + "already has unsaved changes.";
            }

            if (!Confirm(what))
            {
                return Failure;
            }

            output.WriteLine(
                $"Attaching to TIA Portal {compile.ProcessId}. If TIA Portal asks whether to allow access, answer there."
            );
            await LiveTia.AttachAsync(client, compile.ProcessId, projectPath);
            var progress = new StepWriter(step =>
            {
                if (step.Message is { } message)
                {
                    output.WriteLine($"  {message}");
                }
            });
            var result = await LiveTia.CompileAsync(
                client,
                compile.ProcessId,
                projectPath,
                compile.Device!,
                compile.Save,
                progress
            );
            foreach (var warning in result.Warnings)
            {
                error.WriteLine($"Warning: {warning}");
            }

            var origin = result.CompiledWith switch
            {
                "deviceItem" => "its device item",
                "device" => "its device",
                _ => "its software",
            };
            var seconds = (result.DurationMs / 1000.0).ToString(
                "0.0",
                System.Globalization.CultureInfo.InvariantCulture
            );
            output.WriteLine(
                $"Compiled {result.DeviceName} ({result.SoftwareName}) through {origin} in {seconds} s: {result.State}, "
                    + $"{Count(result.ErrorCount, "error")}, {Count(result.WarningCount, "warning")}."
            );
            foreach (var message in result.Messages.Take(PrintedCompileMessages))
            {
                var text = string.IsNullOrEmpty(message.Description)
                    ? message.Path
                    : $"{message.Path}: {message.Description}";
                output.WriteLine(
                    $"{new string(' ', 2 + 2 * message.Depth)}{message.State}  {text}"
                );
            }

            if (result.MessagesTruncated || result.Messages.Count > PrintedCompileMessages)
            {
                error.WriteLine(
                    "Warning: There are more messages; see the compiler output in TIA Portal."
                );
            }

            if (result.Saved)
            {
                output.WriteLine("Compiled and saved.");
                return Success;
            }

            if (result.NotSavedReason is { } reason)
            {
                error.WriteLine($"Error: {reason}");
                return Failure;
            }

            if (result.BecameModified)
            {
                error.WriteLine("Warning: Compiling made the project modified.");
            }

            if (result.State == "Error")
            {
                return Failure;
            }

            output.WriteLine("Save the project in TIA Portal so Deifinu reads this compile.");
            return Success;
        }
        catch (WorkerException exception)
        {
            error.WriteLine($"Error ({exception.Code}): {exception.Message}");
            return Failure;
        }
    }

    private static string Count(int count, string noun) =>
        $"{count} {noun}{(count == 1 ? "" : "s")}";

    // Creating items and reading every attribute takes a few seconds each; attaching may wait for the access prompt.
    private static readonly TimeSpan ProbeTimeout = TimeSpan.FromMinutes(10);

    public async Task<int> ProbeDefaultsAsync(LiveOptions probe)
    {
        if (!probe.AllowProjectChanges)
        {
            error.WriteLine(
                "Error: probe-defaults creates and deletes a screen, which leaves the project modified. "
                    + "Run it only in a disposable project, and pass --allow-project-changes."
            );
            return UsageError;
        }

        var destination = Path.GetFullPath(probe.Destination!);
        if (
            File.Exists(destination)
            || Directory.Exists(destination)
                && Directory.EnumerateFileSystemEntries(destination).Any()
        )
        {
            error.WriteLine($"Error: '{destination}' must be a new or empty folder.");
            return Failure;
        }

        using var client = new WorkerClient(workers);
        var created = false;
        try
        {
            workspaces.RequireExternalOutputPath(destination);
            var projectPath = probe.ProjectPath
                ?? await LiveTia.OpenProjectAsync(client, probe.ProcessId);
            if (
                !Confirm(
                    $"This creates a screen in '{projectPath}' on {probe.Device}, reads its items and deletes it again. "
                        + "The project stays modified: close it without saving afterwards."
                )
            )
            {
                return Failure;
            }

            output.WriteLine(
                $"Attaching to TIA Portal {probe.ProcessId}. If TIA Portal asks whether to allow access, answer there."
            );
            await LiveTia.AttachAsync(client, probe.ProcessId, projectPath);
            created = !Directory.Exists(destination);
            Directory.CreateDirectory(destination);
            var progress = new StepWriter(step =>
            {
                if (step.Message is { } message)
                {
                    output.WriteLine($"  {step.Done + 1}/{step.Total}: {message}");
                }
            });
            var result = await client.CallAsync<HmiDefaultsProbeResult>(
                WorkerMethods.HmiProbeDefaults,
                new HmiDefaultsProbeParams
                {
                    ProcessId = probe.ProcessId,
                    ProjectPath = projectPath,
                    Device = probe.Device!,
                    AllowProjectChanges = true,
                    WorkFolder = destination,
                },
                ProbeTimeout,
                progress
            );
            created = false;
            foreach (var warning in result.Warnings.Concat(result.Failed))
            {
                error.WriteLine($"Warning: {warning}");
            }

            foreach (var problem in result.Manifest.Check(destination))
            {
                error.WriteLine($"Warning: {problem}");
            }

            var count = result.Probed.Count;
            output.WriteLine(
                $"Read {count} item type{(count == 1 ? "" : "s")} of {result.DeviceName} ({result.SoftwareName}) into {Path.Combine(destination, "defaults.json")}."
            );
            if (result.ScreenDeleted)
            {
                output.WriteLine($"Scratch screen {result.ScreenName} deleted.");
            }

            output.WriteLine("The project is modified now: close it in TIA Portal without saving.");
            return result.ScreenDeleted ? Success : Failure;
        }
        catch (WorkerException exception)
        {
            error.WriteLine($"Error ({exception.Code}): {exception.Message}");
            error.WriteLine(
                "If the probe started, check the project for a DeifinuDefaultsProbe screen and close it without saving."
            );
            return Failure;
        }
        catch (Exception exception) when (IsFileError(exception))
        {
            error.WriteLine($"Error probing defaults: {exception.Message}");
            return Failure;
        }
        finally
        {
            if (created && Directory.Exists(destination))
            {
                Directory.Delete(destination, recursive: true);
            }
        }
    }
}
