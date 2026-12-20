using System.Text.Json;
using Deifinu.Contracts.Protocol;
using Deifinu.Core.Editor;
using Deifinu.Core.Vci.ImportPlanning;
using static Deifinu.Cli.CliExit;

namespace Deifinu.Cli;

public sealed record TiaVerifyOptions(
    string Expected,
    string? TargetExport = null,
    string? Actual = null
)
{
    internal static TiaVerifyOptions? Parse(string[] args)
    {
        if (
            args is not [var expected, var option, var value]
            || !IsValue(expected)
            || !IsValue(value)
        )
            return null;

        return option switch
        {
            "--target-export" => new(expected, TargetExport: value),
            "--actual"
                when expected.EndsWith(
                    VciImportScreenStamp.ScreenSuffix,
                    StringComparison.OrdinalIgnoreCase
                )
                    && value.EndsWith(
                        VciImportScreenStamp.ScreenSuffix,
                        StringComparison.OrdinalIgnoreCase
                    ) => new(expected, Actual: value),
            _ => null,
        };
    }

    private static bool IsValue(string value) =>
        !string.IsNullOrWhiteSpace(value) && !value.StartsWith('-');
}

internal sealed class TiaVerifyCommands(TextWriter output)
{
    private static readonly JsonSerializerOptions ComparisonJson = new(JsonSerializerDefaults.Web)
    {
        RespectRequiredConstructorParameters = true,
    };

    public int Run(TiaVerifyOptions? options)
    {
        if (options is null || (options.TargetExport is null) == (options.Actual is null))
            return Report(
                UsageError,
                [
                    new(
                        "invalid_arguments",
                        "Use tia verify <approved-folder> --target-export <folder> or tia verify <expected.screen.hmi.yml> --actual <fresh.screen.hmi.yml>."
                    ),
                ]
            );

        try
        {
            if (options.Actual is not null)
            {
                var expected = EditorProjectPaths.FullPath(options.Expected);
                var actual = EditorProjectPaths.FullPath(options.Actual);
                var expectedFiles = EditorImportComparison.ReadPackage(expected, required: true)!;
                var actualFiles = EditorImportComparison.ReadPackage(actual, required: false);
                var sourcePath = Path.GetFileName(expected);
                EditorImportComparison.RequirePairSize(expectedFiles, actualFiles);
                var result = Compare(sourcePath, expectedFiles, actualFiles);
                return Report(
                    result.Diagnostics.Count == 0 ? Success : Failure,
                    result.Diagnostics,
                    screens: [result.Summary]
                );
            }

            return VerifyHandoff(options.Expected, options.TargetExport!);
        }
        catch (Exception exception) when (EditorProjectPaths.IsFileError(exception))
        {
            return Report(Failure, [new("tia_verify_failed", exception.Message)]);
        }
    }

    private int VerifyHandoff(string path, string exportPath)
    {
        var comparison = EditorImportComparison.ReadHandoff(path, exportPath);
        var diagnostics = new List<EditorImportVerificationDiagnostic>();
        var screens = new List<ScreenSummary>();
        var assets = new List<AssetSummary>();
        foreach (var screen in comparison.Screens)
        {
            var pair = comparison.ReadScreen(screen.SourcePath);
            var before = diagnostics.Count;
            diagnostics.AddRange(pair.Diagnostics);
            if (pair.Expected is { } expected)
            {
                var result = Compare(screen.SourcePath, expected, pair.Actual, screen.Name);
                diagnostics.AddRange(result.Diagnostics);
            }
            screens.Add(new(screen.Name, screen.SourcePath, diagnostics.Count == before));
        }
        foreach (var asset in comparison.Assets)
        {
            var issues = comparison.ReadAsset(asset.SourcePath);
            diagnostics.AddRange(issues);
            assets.Add(new(asset.Name, asset.SourcePath, asset.Kind, issues.Count == 0));
        }

        return Report(
            diagnostics.Count == 0 ? Success : Failure,
            diagnostics,
            screens,
            comparison.PlanId,
            assets.Count == 0 ? null : assets
        );
    }

    private static ScreenComparison Compare(
        string path,
        EditorImportVerificationFiles expected,
        EditorImportVerificationFiles? actual,
        string? screen = null
    )
    {
        try
        {
            var result = JsonSerializer.Deserialize<BridgeResult>(
                EditorScriptHost.VerifyScreen(ProtocolJson.Serialize(new { expected, actual })),
                ComparisonJson
            );
            if (
                result?.Differences is null
                || result.Equal != (result.Differences.Length == 0)
                || result.Differences.Any(difference =>
                    difference is null
                    || string.IsNullOrWhiteSpace(difference.Code)
                    || string.IsNullOrWhiteSpace(difference.Message)
                )
            )
                throw new InvalidDataException("The screen comparison returned an invalid result.");

            var name = screen ?? result.Screen;
            var diagnostics = result
                .Differences.Select(difference =>
                    difference with
                    {
                        Screen = name,
                        SourcePath = path,
                    }
                )
                .ToArray();
            return new(new(name, path, result.Equal), diagnostics);
        }
        catch (Exception exception)
            when (exception is InvalidOperationException or JsonException or InvalidDataException)
        {
            return new(
                new(screen, path, false),
                [new("screen_compare_failed", exception.Message, screen, path)]
            );
        }
    }

    private int Report(
        int exitCode,
        IReadOnlyList<EditorImportVerificationDiagnostic> diagnostics,
        IReadOnlyList<ScreenSummary>? screens = null,
        string? planId = null,
        IReadOnlyList<AssetSummary>? assets = null
    )
    {
        output.WriteLine(
            ProtocolJson.Serialize(
                new
                {
                    contract = "1.0",
                    command = "tia verify",
                    ok = exitCode == Success,
                    changed = Array.Empty<string>(),
                    hash = planId,
                    diagnostics,
                    data = assets is not null ? (object)new { screens, assets }
                        : screens is null ? null : new { screens },
                }
            )
        );
        return exitCode;
    }

    private sealed record BridgeResult(
        bool Equal,
        EditorImportVerificationDiagnostic[] Differences,
        string? Screen = null
    );

    private sealed record ScreenComparison(
        ScreenSummary Summary,
        IReadOnlyList<EditorImportVerificationDiagnostic> Diagnostics
    );

    private sealed record ScreenSummary(string? Name, string SourcePath, bool Equal);
    private sealed record AssetSummary(string Name, string SourcePath, string Kind, bool Equal);
}
