namespace Deifinu.Cli;

public enum CliCommandKind
{
    Doctor,
    WorkerPing,
    WorkerListPortals,
    VciInventory,
    VciBundle,
    Help,
    Invalid,
}

public sealed record CliCommand(
    CliCommandKind Kind,
    bool Json = false,
    string? WorkspacePath = null,
    VciBundleOptions? BundleOptions = null
);

public sealed record VciBundleOptions(
    string Destination,
    IReadOnlyList<string> Selected,
    IReadOnlyList<string> Excluded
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
            ["vci", "inventory", var path] when IsWorkspacePath(path) =>
                new(CliCommandKind.VciInventory, WorkspacePath: path),
            ["vci", "inventory", var path, "--json"] when IsWorkspacePath(path) =>
                new(CliCommandKind.VciInventory, Json: true, WorkspacePath: path),
            ["vci", "bundle", var source, var destination, .. var options]
                when IsWorkspacePath(source) && IsWorkspacePath(destination) =>
                    ParseVciBundle(source, destination, options),
            ["--help" or "-h" or "help"] => new(CliCommandKind.Help),
            _ => new(CliCommandKind.Invalid),
        };

    private static bool IsWorkspacePath(string path) =>
        !string.IsNullOrWhiteSpace(path) && !path.StartsWith('-');

    private static CliCommand ParseVciBundle(
        string source,
        string destination,
        IReadOnlyList<string> options
    )
    {
        var selected = new List<string>();
        var excluded = new List<string>();
        for (var i = 0; i < options.Count; i += 2)
        {
            if (i + 1 == options.Count)
            {
                return new(CliCommandKind.Invalid);
            }

            var selector = options[i + 1];
            if (string.IsNullOrWhiteSpace(selector) || selector is "--screen" or "--exclude")
            {
                return new(CliCommandKind.Invalid);
            }

            switch (options[i])
            {
                case "--screen":
                    selected.Add(selector);
                    break;
                case "--exclude":
                    excluded.Add(selector);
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
                BundleOptions: new(destination, selected, excluded)
            );
    }
}
