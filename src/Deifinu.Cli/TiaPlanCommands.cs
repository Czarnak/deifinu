using System.Text.Json;
using Deifinu.Contracts.Protocol;
using Deifinu.Core.Hosting;
using Deifinu.Core.Vci.ImportPlanning;
using static Deifinu.Cli.CliExit;
using static Deifinu.Cli.CliFiles;

namespace Deifinu.Cli;

public sealed record TiaPlanOptions(
    string Project,
    string Export,
    string Device,
    string Output,
    string[] Screens
)
{
    internal static TiaPlanOptions? Parse(string[] args)
    {
        if (args is not [var project, ..] || !IsValue(project) || args.Length % 2 == 0)
            return null;

        string? export = null;
        string? device = null;
        string? output = null;
        var screens = new List<string>();
        for (var index = 1; index < args.Length; index += 2)
        {
            var value = args[index + 1];
            if (!IsValue(value))
                return null;
            switch (args[index])
            {
                case "--target-export" when export is null:
                    export = value;
                    break;
                case "--device" when device is null:
                    device = value;
                    break;
                case "--out" when output is null:
                    output = value;
                    break;
                case "--screen":
                    screens.Add(value);
                    break;
                default:
                    return null;
            }
        }
        return export is not null && device is not null && output is not null
            ? new(project, export, device, output, [.. screens])
            : null;
    }

    private static bool IsValue(string value) =>
        !string.IsNullOrWhiteSpace(value) && !value.StartsWith('-');
}

internal sealed class TiaPlanCommands(TextWriter output, TemporaryWorkspaceStore workspaces)
{
    public int Run(TiaPlanOptions? options)
    {
        if (
            options is null
            || !options.Output.EndsWith(".json", StringComparison.OrdinalIgnoreCase)
        )
            return Report(
                UsageError,
                [
                    new(
                        "invalid_arguments",
                        "Use tia plan <project.deifinu> --target-export <folder> --device <path> --out <new-plan.json> [--screen <name-or-source-path>]."
                    ),
                ]
            );

        try
        {
            workspaces.RequireExternalOutputPath(options.Output);
            var session = EditorImportPlanSession.Read(
                new(options.Project, options.Export, options.Device, options.Screens)
            );
            var plan = session.Document.Review;
            var diagnostics = plan
                .Diagnostics.Concat(plan.Screens.SelectMany(screen => screen.Diagnostics))
                .Concat((plan.Assets ?? []).SelectMany(asset => asset.Diagnostics))
                .ToArray();
            session.WritePlanFile(options.Output);
            return Report(
                diagnostics.Any(issue => !NeedsApproval(issue))
                    ? Failure
                    : Success,
                diagnostics,
                plan,
                Path.GetFullPath(options.Output)
            );
        }
        catch (EditorProjectException exception)
        {
            return Report(Failure, [new(exception.Code, exception.Message)]);
        }
        catch (Exception exception) when (IsFileError(exception) || exception is JsonException)
        {
            return Report(Failure, [new("tia_plan_failed", exception.Message)]);
        }
    }

    private int Report(
        int exitCode,
        IReadOnlyList<VciImportDiagnostic> diagnostics,
        VciImportPlan? plan = null,
        string? path = null
    )
    {
        output.WriteLine(
            ProtocolJson.Serialize(
                new
                {
                    contract = "1.0",
                    command = "tia plan",
                    ok = exitCode == Success,
                    changed = path is null ? [] : new[] { path },
                    hash = plan?.PlanId,
                    diagnostics = diagnostics.Select(issue => new
                    {
                        severity = NeedsApproval(issue) ? "warning" : "error",
                        issue.Code,
                        issue.Message,
                        issue.SourcePath,
                    }),
                    data = plan is null ? null : new { planFile = path, plan },
                }
            )
        );
        return exitCode;
    }

    private static bool NeedsApproval(VciImportDiagnostic issue) =>
        issue.Code == "screen_replace_required" || EditorImportAssets.NeedsApproval(issue);
}
