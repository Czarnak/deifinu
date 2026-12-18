using System.Text.Json;
using Deifinu.Contracts.Host;
using Deifinu.Contracts.Protocol;
using Deifinu.Contracts.Worker;
using Deifinu.Core.Faceplates;
using Deifinu.Core.Graphics;
using Deifinu.Core.Hosting;
using Deifinu.Core.Vci;
using Deifinu.Core.Worker;

namespace Deifinu.Cli;

public sealed class CliApp(
    Func<DoctorResult> runDoctor,
    IWorkerConnectionFactory workers,
    TextWriter output,
    TextWriter error,
    TextReader? input = null,
    TemporaryWorkspaceStore? workspaces = null
)
{
    private const int Success = 0;
    private const int Failure = 1;
    private const int UsageError = 2;
    private readonly TemporaryWorkspaceStore _workspaces = workspaces
        ?? TemporaryWorkspaceStore.Default;

    // Long enough for the user to notice and answer TIA Portal's Openness access prompt on the first attach.

    private const string Usage = """
        Usage:
          deifinu-cli doctor [--json]       Check whether this computer is ready for Deifinu.
          deifinu-cli worker ping           Start the TIA Portal worker and ask for its version.
          deifinu-cli worker list-portals   List the running TIA Portal instances (read only).
          deifinu-cli vci inventory <workspace> [--json]   Inspect an exported Unified VCI folder offline.
          deifinu-cli vci bundle <workspace> <destination> [--screen <name-or-relative-path>]...
              [--exclude <name-or-relative-path>]... [--registry <registry-directory>]
              [--compiled <project-or-Saved>] [--zip]
              Write an offline session bundle.
          deifinu-cli vci bundle --live --pid <process-id> [--project <path>] --device <name> <destination>
              [--screen <name>]... [--exclude <name>]... [--registry <registry-directory>]
              [--compiled <Saved>] [--zip] [--keep-export <folder>]
              Export the device's screens from a running TIA Portal (read only), then write the bundle.
          deifinu-cli graphics probe <Saved>   Inspect a compiled Unified HMI device offline.
          deifinu-cli faceplates add <registry-directory> <capture-directory>
          deifinu-cli faceplates list <registry-directory> [--json]
          deifinu-cli faceplates select <registry-directory> <contained-type> <content-hash>
          deifinu-cli live devices --pid <process-id> [--project <path>] [--json]
              Attach to a running TIA Portal (read only) and list its WinCC Unified devices.
          deifinu-cli live probe-defaults --pid <process-id> [--project <path>] --device <name>
              --allow-project-changes <destination>
              CHANGES THE PROJECT: creates a scratch screen with one item of each type, writes their
              default properties to <destination>/defaults.json and deletes the screen. Use a
              disposable project and close it without saving afterwards. Asks for confirmation.
          deifinu-cli live compile --pid <process-id> [--project <path>] --device <name> --allow-project-changes
              [--save]
              CHANGES COMPILED OUTPUT: compiles the device's HMI software and lists the compiler messages.
              With --save it then saves the project, unless the compile has errors; it refuses to run
              when the project already has unsaved changes. Asks for confirmation.

        VCI bundles include all screens by default. Use --screen to select specific screens.
        With --screen, use --exclude to omit automatically added screens.
        Use --zip with a new .deifinu file path. Folder export is the default.
        Use --compiled to include graphics and resource lists for the selected VCI HMI device.
        A live bundle exports the selected screens and the screens they show, plus tag tables and
        scripts. Use --compiled <Saved> to supply the selected device's compiled graphics and lists.
        --keep-export keeps the exported VCI workspace in a new or empty folder.
        Live commands attach to the project already open in that TIA Portal (default) or check that
        --project is the one open. They never open, save or close a project.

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
            case CliCommandKind.VciBundleLive
                when command is { LiveOptions: { Device: { } } live, BundleOptions: { } options }:
                return await LiveBundleAsync(live, options);
            case CliCommandKind.GraphicsProbe when command.CompiledPath is { } compiledPath:
                return await GraphicsProbeAsync(compiledPath);
            case CliCommandKind.FaceplatesAdd
                when command.FaceplateOptions is { CaptureDirectory: { } capture } add:
                return WithFaceplateRegistry(
                    add.RegistryDirectory,
                    registry => AddFaceplates(registry, capture),
                    writes: true
                );
            case CliCommandKind.FaceplatesList when command.FaceplateOptions is { } list:
                return WithFaceplateRegistry(list.RegistryDirectory, registry =>
                    ListFaceplates(registry, command.Json)
                );
            case CliCommandKind.FaceplatesSelect
                when command.FaceplateOptions
                    is { ContainedType: { } type, ContentHash: { } hash } select:
                return WithFaceplateRegistry(
                    select.RegistryDirectory,
                    registry => SelectFaceplate(registry, type, hash),
                    writes: true
                );
            case CliCommandKind.LiveDevices when command.LiveOptions is { } live:
                return await WithWorkerAsync(client =>
                    LiveDevicesAsync(client, live, command.Json)
                );
            case CliCommandKind.LiveProbeDefaults when command.LiveOptions is { } probe:
                return await ProbeDefaultsAsync(probe);
            case CliCommandKind.LiveCompile when command.LiveOptions is { } compile:
                return await CompileAsync(compile);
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

    private int WriteVciBundle(string workspacePath, VciBundleOptions options) =>
        WriteVciBundle(() => VciSessionDocument.Read(workspacePath), options);

    private int WriteVciBundle(
        Func<VciSessionDocument> readWorkspace,
        VciBundleOptions options,
        string? liveTarget = null
    )
    {
        try
        {
            RequireExternalOutputPath(options.Destination);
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
                        new Rdf2XmlDecoder(workspaces: _workspaces)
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
                compiled = new(path, new Rdf2XmlDecoder(workspaces: _workspaces));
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

    private async Task<int> GraphicsProbeAsync(string savedPath)
    {
        try
        {
            var decoder = new Rdf2XmlDecoder(workspaces: _workspaces);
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

    private void RequireExternalOutputPath(string path)
    {
        if (_workspaces.IsInternalDestination(path))
        {
            throw new IOException(
                "Choose an output path outside Deifinu's temporary workspace folder."
            );
        }
    }

    private static bool IsFileError(Exception exception) =>
        exception
            is IOException
                or UnauthorizedAccessException
                or ArgumentException
                or NotSupportedException
                or InvalidDataException
                or JsonException;

    private int WithFaceplateRegistry(
        string directory,
        Func<FaceplateRegistry, int> run,
        bool writes = false
    )
    {
        try
        {
            if (writes)
            {
                RequireExternalOutputPath(directory);
            }
            return run(FaceplateRegistry.Open(directory));
        }
        catch (Exception exception) when (IsFileError(exception))
        {
            error.WriteLine($"Error managing faceplate registry: {exception.Message}");
            return Failure;
        }
    }

    private int AddFaceplates(FaceplateRegistry registry, string captureDirectory)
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

    private int ListFaceplates(FaceplateRegistry registry, bool json)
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

    private int SelectFaceplate(
        FaceplateRegistry registry,
        string containedType,
        string contentHash
    )
    {
        registry.Select(containedType, contentHash);
        output.WriteLine($"Selected {containedType} at {contentHash}.");
        return Success;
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

    private async Task LiveDevicesAsync(WorkerClient client, LiveOptions live, bool json)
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
            output.WriteLine(ProtocolJson.Serialize(new
            {
                attached.ProcessId,
                attached.ProjectPath,
                attached.IsModified,
                attached.Devices,
                attached.Warnings,
            }));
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

    private async Task<int> LiveBundleAsync(LiveOptions live, VciBundleOptions options)
    {
        using var client = new WorkerClient(workers);
        try
        {
            RequireExternalOutputPath(options.Destination);
            if (live.KeepExport is { } keep)
            {
                RequireExternalOutputPath(keep);
            }
            var projectPath = live.ProjectPath
                ?? await LiveTia.OpenProjectAsync(client, live.ProcessId);
            output.WriteLine(
                $"Attaching to TIA Portal {live.ProcessId}. If TIA Portal asks whether to allow access, answer there."
            );
            var attached = await LiveTia.AttachAsync(client, live.ProcessId, projectPath);
            var device = attached.Devices.FirstOrDefault(candidate =>
                candidate.DeviceName == live.Device || candidate.SoftwareName == live.Device
            );
            if (device is null)
            {
                var devices = attached.Devices.Select(d => $"{d.DeviceName} ({d.SoftwareName})");
                error.WriteLine(
                    $"Error: No WinCC Unified device or HMI software named '{live.Device}'. Devices: {string.Join(", ", devices)}."
                );
                return Failure;
            }

            using var scratch = live.KeepExport is null ? _workspaces.Open() : null;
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
                workspaces: _workspaces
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
            return WriteVciBundle(
                () =>
                    VciSessionDocument.ReadLive(
                        export.WorkspacePath,
                        projectPath,
                        export.AvailableScreens.Select(screen => screen.Name).ToArray()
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

    private async Task<int> CompileAsync(LiveOptions compile)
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

    private async Task<int> ProbeDefaultsAsync(LiveOptions probe)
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
            RequireExternalOutputPath(destination);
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

    /// <summary>
    /// Writes each progress step as it arrives. Progress&lt;T&gt; would post it to the thread pool, where a step
    /// could print after the command's result.
    /// </summary>
    private sealed class StepWriter(Action<WorkerProgress> write) : IProgress<WorkerProgress>
    {
        public void Report(WorkerProgress value) => write(value);
    }
}
