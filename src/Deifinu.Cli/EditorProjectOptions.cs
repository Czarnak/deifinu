namespace Deifinu.Cli;

public sealed record EditorProjectOptions(
    string Path,
    string? From = null,
    string? Screen = null,
    string? Kind = null,
    string? Batch = null,
    bool DryRun = false,
    bool Live = false
)
{
    internal static EditorProjectOptions? Parse(CliCommandKind command, string[] arguments)
    {
        if (arguments is not [var path, ..] || !IsValue(path))
        {
            return null;
        }

        string? from = null;
        string? screen = null;
        string? kind = null;
        string? batch = null;
        var dryRun = false;
        var live = false;
        for (var index = 1; index < arguments.Length; index++)
        {
            switch (arguments[index])
            {
                case "--from"
                    when command == CliCommandKind.ProjectCreate && from is null && HasValue():
                    from = arguments[++index];
                    break;
                case "--screen"
                    when command
                        is CliCommandKind.ProjectInspect
                            or CliCommandKind.ProjectDiff
                            or CliCommandKind.ProjectCheck
                        && screen is null
                        && HasValue():
                    screen = arguments[++index];
                    break;
                case "--kind"
                    when command == CliCommandKind.ProjectInspect && kind is null && HasValue():
                    kind = arguments[++index];
                    break;
                case "--ops"
                    when command == CliCommandKind.ProjectApply && batch is null && HasValue():
                    batch = arguments[++index];
                    break;
                case "--dry-run" when command == CliCommandKind.ProjectApply && !dryRun:
                    dryRun = true;
                    break;
                case "--live" when command == CliCommandKind.ProjectApply && !live:
                    live = true;
                    break;
                default:
                    return null;
            }

            bool HasValue() => index + 1 < arguments.Length && IsValue(arguments[index + 1]);
        }

        if (
            (command == CliCommandKind.ProjectApply && batch is null)
            || kind
                is not (
                    null
                    or "screens"
                    or "objects"
                    or "tags"
                    or "faceplates"
                    or "scripts"
                    or "lists"
                    or "graphics"
                )
        )
        {
            return null;
        }

        return new(path, from, screen, kind, batch, dryRun, live);
    }

    private static bool IsValue(string value) =>
        !string.IsNullOrWhiteSpace(value) && !value.StartsWith('-');
}
