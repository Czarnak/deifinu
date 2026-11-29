namespace Deifinu.Cli;

public enum CliCommandKind
{
    Doctor,
    WorkerPing,
    WorkerListPortals,
    VciInventory,
    Help,
    Invalid,
}

public sealed record CliCommand(
    CliCommandKind Kind,
    bool Json = false,
    string? WorkspacePath = null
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
            ["--help" or "-h" or "help"] => new(CliCommandKind.Help),
            _ => new(CliCommandKind.Invalid),
        };

    private static bool IsWorkspacePath(string path) =>
        !string.IsNullOrWhiteSpace(path) && !path.StartsWith('-');
}
