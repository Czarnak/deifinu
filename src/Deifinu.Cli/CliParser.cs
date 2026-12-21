namespace Deifinu.Cli;

public enum CliCommandKind
{
    Doctor,
    WorkerPing,
    WorkerListPortals,
    VciInventory,
    VciBundle,
    VciBundleLive,
    GraphicsProbe,
    FaceplatesAdd,
    FaceplatesList,
    FaceplatesSelect,
    FaceplatesInspect,
    FaceplatesRegister,
    LiveDevices,
    LiveProbeDefaults,
    LiveCompile,
    EditScreenFile,
    ProjectCreate,
    ProjectInspect,
    ProjectApply,
    ProjectUndo,
    ProjectDiff,
    ProjectCheck,
    RenderScreen,
    TiaPlan,
    TiaVerify,
    DescribeItemType,
    Help,
    Invalid,
}

public sealed record CliCommand(
    CliCommandKind Kind,
    bool Json = false,
    string? WorkspacePath = null,
    VciBundleOptions? BundleOptions = null,
    FaceplateOptions? FaceplateOptions = null,
    string? CompiledPath = null,
    LiveOptions? LiveOptions = null,
    ScreenFileOptions? ScreenFileOptions = null,
    EditorProjectOptions? ProjectOptions = null,
    string? ItemType = null,
    RenderScreenOptions? RenderOptions = null,
    TiaPlanOptions? TiaPlanOptions = null,
    TiaVerifyOptions? TiaVerifyOptions = null
);

public sealed record ScreenFileOptions(
    string ScreenFile,
    string BatchFile,
    string? OutputDirectory
);

/// <summary>Which running TIA Portal to attach to; without a project path, the one it has open.</summary>
/// <param name="Device">For a live bundle: the Unified device or HMI software name.</param>
/// <param name="KeepExport">For a live bundle: where to keep the exported VCI workspace.</param>
/// <param name="Destination">For the defaults probe: the new or empty folder for its results.</param>
/// <param name="AllowProjectChanges">For the defaults probe and compile: the user allowed them to change the project.</param>
/// <param name="Save">For compile: save the project after a compile without errors (Q67).</param>
public sealed record LiveOptions(
    int ProcessId,
    string? ProjectPath = null,
    string? Device = null,
    string? KeepExport = null,
    string? Destination = null,
    bool AllowProjectChanges = false,
    bool Save = false
);

public sealed record VciBundleOptions(
    string Destination,
    IReadOnlyList<string> Selected,
    IReadOnlyList<string> Excluded,
    bool Zip = false,
    string? RegistryDirectory = null,
    string? CompiledPath = null
)
{
    public bool ConfirmUnverifiedCompiled { get; init; }
}

public sealed record FaceplateOptions(
    string RegistryDirectory,
    string? CaptureDirectory = null,
    string? ContainedType = null,
    string? ContentHash = null,
    string? CompiledDirectory = null,
    string? ReviewToken = null,
    IReadOnlyDictionary<string, string>? Choices = null
);

public static class CliParser
{
    public static CliCommand Parse(IReadOnlyList<string> args) =>
        args.ToArray() switch
        {
            ["doctor"] => new(CliCommandKind.Doctor),
            ["doctor", "--json"] => new(CliCommandKind.Doctor, Json: true),
            ["worker", "ping"] => new(CliCommandKind.WorkerPing),
            ["worker", "list-portals"] => new(CliCommandKind.WorkerListPortals),
            ["vci", "inventory", var path] when IsPathArgument(path) => new(
                CliCommandKind.VciInventory,
                WorkspacePath: path
            ),
            ["vci", "inventory", var path, "--json"] when IsPathArgument(path) => new(
                CliCommandKind.VciInventory,
                Json: true,
                WorkspacePath: path
            ),
            ["vci", "bundle", "--live", .. var options] => ParseLiveBundle(options),
            ["vci", "bundle", var source, var destination, .. var options]
                when IsPathArgument(source) && IsPathArgument(destination) => ParseVciBundle(
                source,
                destination,
                options
            ),
            ["graphics", "probe", var path] when IsPathArgument(path) => new(
                CliCommandKind.GraphicsProbe,
                CompiledPath: path
            ),
            ["faceplates", "add", var registry, var capture]
                when IsPathArgument(registry) && IsPathArgument(capture) => new(
                CliCommandKind.FaceplatesAdd,
                FaceplateOptions: new(registry, CaptureDirectory: capture)
            ),
            ["faceplates", "list", var registry] when IsPathArgument(registry) => new(
                CliCommandKind.FaceplatesList,
                FaceplateOptions: new(registry)
            ),
            ["faceplates", "list", var registry, "--json"] when IsPathArgument(registry) => new(
                CliCommandKind.FaceplatesList,
                Json: true,
                FaceplateOptions: new(registry)
            ),
            ["faceplates", "inspect", var registry, var saved, .. var options]
                when IsPathArgument(registry) && IsPathArgument(saved) =>
                ParseFaceplateInspection(registry, saved, options),
            ["faceplates", "register", var registry, var saved, "--review", var token, .. var options]
                when IsPathArgument(registry) && IsPathArgument(saved) && IsDigest(token) =>
                ParseFaceplateRegistration(registry, saved, token, options),
            ["faceplates", "select", var registry, var containedType, var contentHash]
                when IsPathArgument(registry)
                    && IsPathArgument(containedType)
                    && IsPathArgument(contentHash) => new(
                CliCommandKind.FaceplatesSelect,
                FaceplateOptions: new(
                    registry,
                    ContainedType: containedType,
                    ContentHash: contentHash
                )
            ),
            ["live", "devices", .. var options] => ParseLive(CliCommandKind.LiveDevices, options),
            ["live", "probe-defaults", .. var options] => ParseProjectChange(
                CliCommandKind.LiveProbeDefaults,
                options,
                withDestination: true,
                withSave: false
            ),
            ["live", "compile", .. var options] => ParseProjectChange(
                CliCommandKind.LiveCompile,
                options,
                withDestination: false,
                withSave: true
            ),
            ["edit", "screen-file", .. var options] => new(
                CliCommandKind.EditScreenFile,
                ScreenFileOptions: ParseScreenFile(options)
            ),
            ["project", "create", .. var options] => ParseProject(
                CliCommandKind.ProjectCreate,
                options
            ),
            ["project", "inspect", .. var options] => ParseProject(
                CliCommandKind.ProjectInspect,
                options
            ),
            ["edit", "apply", .. var options] => ParseProject(CliCommandKind.ProjectApply, options),
            ["edit", "undo", .. var options] => ParseProject(CliCommandKind.ProjectUndo, options),
            ["diff", .. var options] => ParseProject(CliCommandKind.ProjectDiff, options),
            ["check", .. var options] => ParseProject(CliCommandKind.ProjectCheck, options),
            ["render", .. var options] => new(
                CliCommandKind.RenderScreen,
                RenderOptions: RenderScreenOptions.Parse(options)
            ),
            ["tia", "plan", .. var options] => new(
                CliCommandKind.TiaPlan,
                TiaPlanOptions: TiaPlanOptions.Parse(options)
            ),
            ["tia", "verify", .. var options] => new(
                CliCommandKind.TiaVerify,
                TiaVerifyOptions: TiaVerifyOptions.Parse(options)
            ),
            ["describe", "item-type", var type] when IsPathArgument(type) => new(
                CliCommandKind.DescribeItemType,
                ItemType: type
            ),
            ["describe", "item-type", ..] => new(CliCommandKind.DescribeItemType),
            ["--help" or "-h" or "help"] => new(CliCommandKind.Help),
            _ => new(CliCommandKind.Invalid),
        };

    private static bool IsPathArgument(string path) =>
        !string.IsNullOrWhiteSpace(path) && !path.StartsWith('-');

    private static bool IsDigest(string value) =>
        value.Length == 64 && value.All(char.IsAsciiHexDigit);

    private static CliCommand ParseFaceplateInspection(string registry, string saved, string[] options)
    {
        (string? type, bool json) = options switch
        {
            [] => (null, false),
            ["--json"] => (null, true),
            ["--type", var value] when IsPathArgument(value) => (value, false),
            ["--type", var value, "--json"] when IsPathArgument(value) => (value, true),
            ["--json", "--type", var value] when IsPathArgument(value) => (value, true),
            _ => ("", false),
        };
        return type == ""
            ? new(CliCommandKind.Invalid)
            : new(
                CliCommandKind.FaceplatesInspect,
                Json: json,
                FaceplateOptions: new(registry, ContainedType: type, CompiledDirectory: saved)
            );
    }

    private static CliCommand ParseFaceplateRegistration(
        string registry,
        string saved,
        string token,
        string[] options
    )
    {
        string? type = null;
        var choices = new Dictionary<string, string>(StringComparer.Ordinal);
        for (var index = 0; index < options.Length;)
        {
            if (options[index] == "--type"
                && type is null
                && index + 1 < options.Length
                && IsPathArgument(options[index + 1]))
            {
                type = options[index + 1];
                index += 2;
                continue;
            }
            if (index + 2 >= options.Length
                || options[index] != "--select"
                || !IsPathArgument(options[index + 1])
                || !IsDigest(options[index + 2])
                || !choices.TryAdd(options[index + 1], options[index + 2]))
            {
                return new(CliCommandKind.Invalid);
            }
            index += 3;
        }
        return new(
            CliCommandKind.FaceplatesRegister,
            FaceplateOptions: new(
                registry,
                ContainedType: type,
                CompiledDirectory: saved,
                ReviewToken: token,
                Choices: choices
            )
        );
    }

    private static CliCommand ParseProject(CliCommandKind command, string[] options) =>
        new(command, ProjectOptions: EditorProjectOptions.Parse(command, options));

    private static ScreenFileOptions? ParseScreenFile(string[] options)
    {
        if (options is not [var screen, ..] || !IsPathArgument(screen))
        {
            return null;
        }

        string? batch = null;
        string? destination = null;
        var dryRun = false;
        for (var index = 1; index < options.Length; index++)
        {
            switch (options[index])
            {
                case "--ops" when batch is null && HasPath():
                    batch = options[++index];
                    break;
                case "--out" when destination is null && HasPath():
                    destination = options[++index];
                    break;
                case "--dry-run" when !dryRun:
                    dryRun = true;
                    break;
                default:
                    return null;
            }

            bool HasPath() => index + 1 < options.Length && IsPathArgument(options[index + 1]);
        }

        return batch is not null && dryRun == (destination is null)
            ? new(screen, batch, destination)
            : null;
    }

    private static CliCommand ParseLive(CliCommandKind kind, IReadOnlyList<string> options)
    {
        int? processId = null;
        string? project = null;
        var json = false;
        for (var i = 0; i < options.Count; i++)
        {
            switch (options[i])
            {
                case "--json" when !json:
                    json = true;
                    break;
                case "--pid"
                    when processId is null
                        && i + 1 < options.Count
                        && int.TryParse(
                            options[i + 1],
                            System.Globalization.NumberStyles.None,
                            System.Globalization.CultureInfo.InvariantCulture,
                            out var parsed
                        )
                        && parsed > 0:
                    processId = parsed;
                    i++;
                    break;
                case "--project"
                    when project is null && i + 1 < options.Count && IsPathArgument(options[i + 1]):
                    project = options[++i];
                    break;
                default:
                    return new(CliCommandKind.Invalid);
            }
        }

        return processId is { } pid
            ? new(kind, Json: json, LiveOptions: new(pid, project))
            : new(CliCommandKind.Invalid);
    }

    /// <summary>
    /// A live command that changes the project: --pid, --device, --allow-project-changes, maybe a folder or --save.
    /// </summary>
    private static CliCommand ParseProjectChange(
        CliCommandKind kind,
        IReadOnlyList<string> options,
        bool withDestination,
        bool withSave
    )
    {
        int? processId = null;
        string? project = null;
        string? device = null;
        string? destination = null;
        var allow = false;
        var save = false;
        for (var i = 0; i < options.Count; i++)
        {
            var option = options[i];
            var value = i + 1 < options.Count ? options[i + 1] : null;
            switch (option)
            {
                case "--pid"
                    when processId is null
                        && int.TryParse(
                            value,
                            System.Globalization.NumberStyles.None,
                            System.Globalization.CultureInfo.InvariantCulture,
                            out var parsed
                        )
                        && parsed > 0:
                    processId = parsed;
                    i++;
                    break;
                case "--project" when project is null && value is not null && IsPathArgument(value):
                    project = value;
                    i++;
                    break;
                case "--device" when device is null && value is not null && IsPathArgument(value):
                    device = value;
                    i++;
                    break;
                case "--allow-project-changes" when !allow:
                    allow = true;
                    break;
                case "--save" when withSave && !save:
                    save = true;
                    break;
                case var path when withDestination && destination is null && IsPathArgument(path):
                    destination = path;
                    break;
                default:
                    return new(CliCommandKind.Invalid);
            }
        }

        return
            processId is { } pid
            && device is not null
            && (destination is not null || !withDestination)
            ? new(
                kind,
                LiveOptions: new(
                    pid,
                    project,
                    device,
                    Destination: destination,
                    AllowProjectChanges: allow,
                    Save: save
                )
            )
            : new(CliCommandKind.Invalid);
    }

    private static CliCommand ParseLiveBundle(IReadOnlyList<string> options)
    {
        int? processId = null;
        string? project = null;
        string? device = null;
        string? keep = null;
        string? destination = null;
        var rest = new List<string>();
        for (var i = 0; i < options.Count; i++)
        {
            var option = options[i];
            var value = i + 1 < options.Count ? options[i + 1] : null;
            switch (option)
            {
                case "--pid"
                    when processId is null
                        && int.TryParse(
                            value,
                            System.Globalization.NumberStyles.None,
                            System.Globalization.CultureInfo.InvariantCulture,
                            out var parsed
                        )
                        && parsed > 0:
                    processId = parsed;
                    i++;
                    break;
                case "--project" when project is null && value is not null && IsPathArgument(value):
                    project = value;
                    i++;
                    break;
                case "--device" when device is null && value is not null && IsPathArgument(value):
                    device = value;
                    i++;
                    break;
                case "--keep-export"
                    when keep is null && value is not null && IsPathArgument(value):
                    keep = value;
                    i++;
                    break;
                case "--pid" or "--project" or "--device" or "--keep-export":
                    return new(CliCommandKind.Invalid);
                case "--zip" or "--json" or "--vci-only":
                    rest.Add(option);
                    break;
                case "--screen" or "--exclude" or "--registry" or "--compiled":
                    rest.Add(option);
                    if (value is not null)
                    {
                        rest.Add(value);
                        i++;
                    }
                    break;
                default:
                    if (destination is not null || !IsPathArgument(option))
                    {
                        return new(CliCommandKind.Invalid);
                    }
                    destination = option;
                    break;
            }
        }

        if (processId is not { } pid || device is null || destination is null)
        {
            return new(CliCommandKind.Invalid);
        }

        var bundle = ParseVciBundle("(live)", destination, rest);
        return bundle.Kind == CliCommandKind.Invalid
            ? bundle
            : bundle with
            {
                Kind = CliCommandKind.VciBundleLive,
                WorkspacePath = null,
                LiveOptions = new(pid, project, device, keep),
            };
    }

    private static CliCommand ParseVciBundle(
        string source,
        string destination,
        IReadOnlyList<string> options
    )
    {
        var selected = new List<string>();
        var excluded = new List<string>();
        var zip = false;
        var json = false;
        var vciOnly = false;
        var confirmUnverifiedCompiled = false;
        string? registry = null;
        string? compiled = null;
        for (var i = 0; i < options.Count; i++)
        {
            var option = options[i];
            switch (option)
            {
                case "--zip" when !zip:
                    zip = true;
                    continue;
                case "--json" when !json:
                    json = true;
                    continue;
                case "--vci-only" when !vciOnly:
                    vciOnly = true;
                    continue;
                case "--confirm-unverified-compiled" when !confirmUnverifiedCompiled:
                    confirmUnverifiedCompiled = true;
                    continue;
                case "--zip" or "--json" or "--vci-only" or "--confirm-unverified-compiled":
                    return new(CliCommandKind.Invalid);
            }

            if (++i == options.Count)
            {
                return new(CliCommandKind.Invalid);
            }
            var value = options[i];
            if (
                string.IsNullOrWhiteSpace(value)
                || value
                    is "--screen"
                        or "--exclude"
                        or "--zip"
                        or "--json"
                        or "--vci-only"
                        or "--registry"
                        or "--compiled"
                        or "--confirm-unverified-compiled"
            )
            {
                return new(CliCommandKind.Invalid);
            }
            switch (option)
            {
                case "--screen":
                    selected.Add(value);
                    break;
                case "--exclude":
                    excluded.Add(value);
                    break;
                case "--registry" when registry is null && IsPathArgument(value):
                    registry = value;
                    break;
                case "--compiled" when compiled is null && IsPathArgument(value):
                    compiled = value;
                    break;
                default:
                    return new(CliCommandKind.Invalid);
            }
        }

        return
            (selected.Count == 0 && excluded.Count != 0)
            || (confirmUnverifiedCompiled && compiled is null)
            || (vciOnly && compiled is not null)
            ? new(CliCommandKind.Invalid)
            : new(
                CliCommandKind.VciBundle,
                Json: json,
                WorkspacePath: source,
                BundleOptions: new(destination, selected, excluded, zip, registry, compiled)
                {
                    ConfirmUnverifiedCompiled = confirmUnverifiedCompiled,
                }
            );
    }
}
