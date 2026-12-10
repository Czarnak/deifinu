namespace Deifinu.Cli;

public enum CliCommandKind
{
    Doctor,
    WorkerPing,
    WorkerListPortals,
    VciInventory,
    VciBundle,
    GraphicsProbe,
    FaceplatesAdd,
    FaceplatesList,
    FaceplatesSelect,
    LiveDevices,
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
    LiveOptions? LiveOptions = null
);

/// <summary>Which running TIA Portal to attach to; without a project path, the one it has open.</summary>
public sealed record LiveOptions(int ProcessId, string? ProjectPath = null);

public sealed record VciBundleOptions(
    string Destination,
    IReadOnlyList<string> Selected,
    IReadOnlyList<string> Excluded,
    bool Zip = false,
    string? RegistryDirectory = null,
    string? CompiledPath = null
);

public sealed record FaceplateOptions(
    string RegistryDirectory,
    string? CaptureDirectory = null,
    string? ContainedType = null,
    string? ContentHash = null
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
            ["--help" or "-h" or "help"] => new(CliCommandKind.Help),
            _ => new(CliCommandKind.Invalid),
        };

    private static bool IsPathArgument(string path) =>
        !string.IsNullOrWhiteSpace(path) && !path.StartsWith('-');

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

    private static CliCommand ParseVciBundle(
        string source,
        string destination,
        IReadOnlyList<string> options
    )
    {
        var selected = new List<string>();
        var excluded = new List<string>();
        var zip = false;
        string? registry = null;
        string? compiled = null;
        for (var i = 0; i < options.Count; i++)
        {
            var option = options[i];
            if (option == "--zip")
            {
                if (zip)
                {
                    return new(CliCommandKind.Invalid);
                }
                zip = true;
                continue;
            }

            if (++i == options.Count)
            {
                return new(CliCommandKind.Invalid);
            }
            var value = options[i];
            if (
                string.IsNullOrWhiteSpace(value)
                || value is "--screen" or "--exclude" or "--zip" or "--registry" or "--compiled"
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

        return selected.Count == 0 && excluded.Count != 0
            ? new(CliCommandKind.Invalid)
            : new(
                CliCommandKind.VciBundle,
                WorkspacePath: source,
                BundleOptions: new(destination, selected, excluded, zip, registry, compiled)
            );
    }
}
