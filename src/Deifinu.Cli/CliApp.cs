using System.Text.Json;
using Deifinu.Contracts.Protocol;
using Deifinu.Core.Hosting;
using Deifinu.Core.HostMessages;
using Deifinu.Core.Rdf;
using Deifinu.Core.Worker;
using static Deifinu.Cli.CliExit;

namespace Deifinu.Cli;

/// <summary>Parses the arguments and hands them to the command that owns them.</summary>
public sealed class CliApp
{
    private static readonly string Usage = $"""
        Usage:
          deifinu-cli doctor [--json]       Check whether this computer is ready for Deifinu.
          deifinu-cli worker ping           Start the TIA Portal worker and ask for its version.
          deifinu-cli worker list-portals   List the running TIA Portal instances (read only).
          deifinu-cli vci inventory <workspace> [--json]   Inspect an exported Unified VCI folder offline.
          deifinu-cli vci bundle <workspace> <destination> [--screen <name-or-relative-path>]...
              [--exclude <name-or-relative-path>]... [--registry <registry-directory>]
              {CompiledBundleOptions} [--zip] [--json]
              Write an offline session bundle.
          deifinu-cli vci bundle --live --pid <process-id> [--project <path>] --device <name> <destination>
              [--screen <name>]... [--exclude <name>]... [--registry <registry-directory>]
              [--compiled <Saved> | --vci-only] [--zip] [--json] [--keep-export <folder>]
              Export the device's screens from a running TIA Portal (read only), then write the bundle.
          deifinu-cli graphics probe <Saved>   Inspect a compiled Unified HMI device offline.
          deifinu-cli faceplates add <registry-directory> <capture-directory>
          deifinu-cli faceplates list <registry-directory> [--json]
          deifinu-cli faceplates select <registry-directory> <contained-type> <content-hash>{NativeFaceplateUsage}
          deifinu-cli edit screen-file <source> --ops <batch.json> (--out <new-directory> | --dry-run)
              Edit a copy of one exported VCI screen offline, including its text library if present.
          deifinu-cli project create <destination.deifinu> [--from <vci-export-or-bundle-folder>]
          deifinu-cli project inspect <project.deifinu> [--screen <name-or-source-path>]
              [--kind screens|objects|tags|faceplates|scripts|lists|graphics]
          deifinu-cli edit apply <project.deifinu> --ops <batch.json> [--dry-run] [--live]
              Apply screen, global script or internal tag operations. Use project inspect to find source paths.
              With --live, send the batch to the open Deifinu app after enabling its live link.
          deifinu-cli edit undo <project.deifinu>
              Undo the previous edit batch.
          deifinu-cli diff <project.deifinu> [--screen <name-or-source-path>]
          deifinu-cli check <project.deifinu> [--screen <name-or-source-path>]
          deifinu-cli check <source.screen.hmi.yml>
          deifinu-cli render <project.deifinu> --screen <name-or-source-path> --out <new-image.png>
          deifinu-cli tia plan <project.deifinu> --target-export <folder> --device <path>
              --out <new-plan.json> [--screen <name-or-source-path>]
          deifinu-cli tia verify <approved-handoff-folder> --target-export <fresh-folder>
          deifinu-cli tia verify <expected.screen.hmi.yml> --actual <fresh.screen.hmi.yml>
          deifinu-cli describe item-type <VCI-object-type>
              List the catalogue properties and events for a WinCC Unified item type.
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
        Use --vci-only to explicitly bundle the VCI export alone.
        With --json, the bundle command writes one result to stdout and progress to stderr.
        {CompiledBundleHelp}
        A live bundle exports the selected screens and the screens they show, plus tag tables and
        scripts. Use --compiled <Saved> to supply the selected device's {CompiledBundleResources}.
        --keep-export keeps the exported VCI workspace in a new or empty folder.
        Live commands attach to the project already open in that TIA Portal (default) or check that
        --project is the one open. They never open, save or close a project.

        Exit codes: 0 ok, 1 a check or command failed, 2 usage error.
        """;

    private static string CompiledBundleOptions =>
        CompiledRdfAdapter.NativeBuild
            ? "[--compiled <project-or-Saved> | --vci-only] [--confirm-unverified-compiled]"
            : "[--compiled <project-or-Saved> | --vci-only]";

    private static string CompiledBundleHelp =>
        CompiledRdfAdapter.NativeBuild
            ? """
                Use --compiled to include graphics and resource lists from a saved compile.
                For an explicit offline Saved folder whose
                identity cannot be verified, use --confirm-unverified-compiled to confirm the pairing.
                """
            : "Use --compiled to include graphics and resource lists for the selected VCI HMI device.";

    private const string CompiledBundleResources = "compiled graphics and lists";

    private static string NativeFaceplateUsage =>
        CompiledRdfAdapter.NativeBuild
            ? Environment.NewLine + """
                  deifinu-cli faceplates inspect <registry-directory> <Saved> [--type <contained-type>] [--json]
                      Review definitions, dependencies and registry differences without applying changes.
                  deifinu-cli faceplates register <registry-directory> <Saved> --review <token>
                      [--type <contained-type>] [--select <contained-type> <content-hash>]...
                      Register the inspected capture and apply the requested conflict choices.
                """
            : "";

    private readonly TextWriter _output;
    private readonly TextWriter _error;
    private readonly DoctorCommand _doctor;
    private readonly WorkerCommands _worker;
    private readonly VciCommands _vci;
    private readonly LiveBundleCommand _liveBundle;
    private readonly FaceplateCommands _faceplates;
    private readonly ProjectChangeCommands _projectChanges;
    private readonly ScreenFileCommands _screenFiles;
    private readonly EditorProjectCommands _editorProjects;
    private readonly RenderScreenCommands _renderer;
    private readonly TiaPlanCommands _tiaPlan;
    private readonly TiaVerifyCommands _tiaVerify;

    public CliApp(
        Func<DoctorResult> runDoctor,
        IWorkerConnectionFactory workers,
        TextWriter output,
        TextWriter error,
        TextReader? input = null,
        TemporaryWorkspaceStore? workspaces = null
    )
    {
        var store = workspaces ?? TemporaryWorkspaceStore.Default;
        _output = output;
        _error = error;
        _doctor = new(runDoctor, output);
        _worker = new(workers, output, error);
        _vci = new(output, error, store);
        _liveBundle = new(workers, store, _vci);
        _faceplates = new(output, error, store);
        _projectChanges = new(workers, output, error, input, store);
        _screenFiles = new(output, store);
        _editorProjects = new(output, store);
        _renderer = new(output, store);
        _tiaPlan = new(output, store);
        _tiaVerify = new(output);
    }

    public async Task<int> RunAsync(IReadOnlyList<string> args)
    {
        var command = CliParser.Parse(args);
        switch (command.Kind)
        {
            case CliCommandKind.Doctor:
                return _doctor.Run(command.Json);
            case CliCommandKind.WorkerPing:
                return await _worker.WithWorkerAsync(_worker.PingAsync);
            case CliCommandKind.WorkerListPortals:
                return await _worker.WithWorkerAsync(_worker.ListPortalsAsync);
            case CliCommandKind.VciInventory when command.WorkspacePath is { } workspacePath:
                return _vci.VciInventory(workspacePath, command.Json);
            case CliCommandKind.VciBundle
                when command is { WorkspacePath: { } source, BundleOptions: { } options }:
                return _vci.WriteVciBundle(source, options, new(_output, _error, command.Json));
            case CliCommandKind.VciBundleLive
                when command is { LiveOptions: { Device: { } } live, BundleOptions: { } options }:
                return await _liveBundle.RunAsync(live, options, new(_output, _error, command.Json));
            case CliCommandKind.GraphicsProbe when command.CompiledPath is { } compiledPath:
                return await _vci.GraphicsProbeAsync(compiledPath);
            case CliCommandKind.FaceplatesAdd
                when command.FaceplateOptions is { CaptureDirectory: { } capture } add:
                return _faceplates.WithFaceplateRegistry(
                    add.RegistryDirectory,
                    registry => _faceplates.AddFaceplates(registry, capture),
                    writes: true
                );
            case CliCommandKind.FaceplatesList when command.FaceplateOptions is { } list:
                return _faceplates.WithFaceplateRegistry(list.RegistryDirectory, registry =>
                    _faceplates.ListFaceplates(registry, command.Json)
                );
            case CliCommandKind.FaceplatesInspect when command.FaceplateOptions is { } inspect:
                return await _faceplates.InspectCompiledAsync(inspect, command.Json);
            case CliCommandKind.FaceplatesRegister when command.FaceplateOptions is { } registration:
                return await _faceplates.RegisterCompiledAsync(registration);
            case CliCommandKind.FaceplatesSelect
                when command.FaceplateOptions
                    is { ContainedType: { } type, ContentHash: { } hash } select:
                return _faceplates.WithFaceplateRegistry(
                    select.RegistryDirectory,
                    registry => _faceplates.SelectFaceplate(registry, type, hash),
                    writes: true
                );
            case CliCommandKind.LiveDevices when command.LiveOptions is { } live:
                return await _worker.WithWorkerAsync(client =>
                    _worker.LiveDevicesAsync(client, live, command.Json)
                );
            case CliCommandKind.LiveProbeDefaults when command.LiveOptions is { } probe:
                return await _projectChanges.ProbeDefaultsAsync(probe);
            case CliCommandKind.LiveCompile when command.LiveOptions is { } compile:
                return await _projectChanges.CompileAsync(compile);
            case CliCommandKind.EditScreenFile:
                return _screenFiles.Run(command.ScreenFileOptions);
            case CliCommandKind.ProjectCreate
            or CliCommandKind.ProjectInspect
            or CliCommandKind.ProjectApply
            or CliCommandKind.ProjectUndo
            or CliCommandKind.ProjectDiff
            or CliCommandKind.ProjectCheck:
                return await _editorProjects.RunAsync(command.Kind, command.ProjectOptions);
            case CliCommandKind.RenderScreen:
                return await _renderer.RunAsync(command.RenderOptions);
            case CliCommandKind.TiaPlan:
                return _tiaPlan.Run(command.TiaPlanOptions);
            case CliCommandKind.TiaVerify:
                return _tiaVerify.Run(command.TiaVerifyOptions);
            case CliCommandKind.DescribeItemType:
                return DescribeItemType(command.ItemType);
            case CliCommandKind.Help:
                _output.WriteLine(Usage);
                return Success;
            default:
                if (
                    args.Count > 2
                    && args[0] == "vci"
                    && args[1] == "bundle"
                    && args.Contains("--json", StringComparer.Ordinal)
                )
                {
                    return new VciBundleOutput(_output, _error, json: true).Fail(
                        UsageError,
                        "invalid-arguments",
                        Usage
                    );
                }
                _error.WriteLine(Usage);
                return UsageError;
        }
    }

    private int DescribeItemType(string? itemType)
    {
        if (itemType is null)
        {
            return Report(
                UsageError,
                diagnostic: new(
                    "error",
                    "invalid_arguments",
                    "Use describe item-type <VCI-object-type>."
                )
            );
        }

        try
        {
            using var description = JsonDocument.Parse(EditorScriptHost.DescribeItemType(itemType));
            return description.RootElement.ValueKind switch
            {
                JsonValueKind.Object => Report(Success, description.RootElement),
                JsonValueKind.Null => Report(
                    Failure,
                    diagnostic: new(
                        "error",
                        "unknown_item_type",
                        "Choose a VCI object type from the catalogue, such as HmiButton."
                    )
                ),
                _ => Report(
                    Failure,
                    diagnostic: new(
                        "error",
                        "editor_failed",
                        "The CLI editor returned an invalid item description."
                    )
                ),
            };
        }
        catch (InvalidOperationException exception)
        {
            return Report(Failure, diagnostic: new("error", "editor_failed", exception.Message));
        }
        catch (JsonException)
        {
            return Report(
                Failure,
                diagnostic: new(
                    "error",
                    "editor_failed",
                    "The CLI editor returned an invalid item description."
                )
            );
        }

        int Report(
            int exitCode,
            JsonElement? data = null,
            ScreenFileCommands.EditorDiagnostic? diagnostic = null
        )
        {
            _output.WriteLine(
                ProtocolJson.Serialize(
                    new
                    {
                        contract = "1.0",
                        command = "describe item-type",
                        ok = exitCode == Success,
                        changed = Array.Empty<string>(),
                        hash = (string?)null,
                        diagnostics = diagnostic is null ? [] : new[] { diagnostic },
                        data,
                    }
                )
            );
            return exitCode;
        }
    }
}
