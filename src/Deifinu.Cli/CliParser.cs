namespace Deifinu.Cli;

public enum CliCommandKind
{
    Doctor,
    WorkerPing,
    WorkerListPortals,
    Help,
    Invalid,
}

public sealed record CliCommand(CliCommandKind Kind, bool Json = false);

public static class CliParser
{
    public static CliCommand Parse(IReadOnlyList<string> args) =>
        args.ToArray() switch
        {
            ["doctor"] => new(CliCommandKind.Doctor),
            ["doctor", "--json"] => new(CliCommandKind.Doctor, Json: true),
            ["worker", "ping"] => new(CliCommandKind.WorkerPing),
            ["worker", "list-portals"] => new(CliCommandKind.WorkerListPortals),
            ["--help" or "-h" or "help"] => new(CliCommandKind.Help),
            _ => new(CliCommandKind.Invalid),
        };
}
