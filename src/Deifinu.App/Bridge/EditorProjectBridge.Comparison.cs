using Deifinu.Contracts.Protocol;
using Deifinu.Core.Editor;

namespace Deifinu.App.Bridge;

internal sealed partial class EditorProjectBridge
{
    public const string PickImportComparisonMethod = "host.editor.pickImportComparison";
    public const string ReadImportComparisonMethod = "host.editor.readImportComparison";

    private ImportComparison? _importComparison;

    private object? PickImportComparison(RpcRequest request)
    {
        PublishedHandoff? handoff = null;
        if (request.Params is not null)
        {
            var parameters = Parameters(request);
            if (parameters.TryGetProperty("handoffId", out _))
            {
                if (!Guid.TryParse(RequireString(parameters, "handoffId"), out var requested))
                    throw Invalid("Choose an approved handoff before comparing.");
                handoff = RequireApprovedHandoff(requested);
            }
        }

        var pickHandoff = _options.PickApprovedHandoff
            ?? throw Invalid("The desktop handoff folder picker is unavailable.");
        var pickExport = _options.PickComparisonExport
            ?? throw Invalid("The desktop comparison export picker is unavailable.");
        var approved = handoff?.Root ?? pickHandoff();
        if (approved is null || pickExport() is not { } export)
            return null;

        var input = EditorImportComparison.ReadHandoff(
            approved,
            export,
            handoff?.Receipt.PlanDigest
        );
        var comparison = new ImportComparison(Guid.NewGuid(), input);
        lock (_gate)
        {
            _importComparison = comparison;
        }
        return new
        {
            ComparisonId = comparison.Id,
            input.PlanId,
            input.Screens,
            input.Assets,
        };
    }

    private object ReadImportComparison(RpcRequest request)
    {
        var parameters = Parameters(request);
        var path = RequireString(parameters, "sourcePath");
        ImportComparison comparison;
        lock (_gate)
        {
            if (
                _importComparison is not { } active
                || !Guid.TryParse(RequireString(parameters, "comparisonId"), out var requested)
                || active.Id != requested
            )
                throw Invalid("Choose the approved handoff and the fresh export again.");
            comparison = active;
        }

        if (comparison.Input.IsAsset(path))
            return new
            {
                CanCompare = true,
                Diagnostics = comparison.Input.ReadAsset(path),
            };

        var screen = comparison.Input.ReadScreen(path);
        return new
        {
            screen.Expected,
            screen.Actual,
            screen.Diagnostics,
            screen.CanCompare,
        };
    }

    private sealed record ImportComparison(Guid Id, EditorImportComparison Input);
}
