using System.Text.Json;
using System.Threading;
using Deifinu.Contracts.Protocol;
using Deifinu.Core.Faceplates;
using Deifinu.Core.Rdf;

namespace Deifinu.App.Bridge;

internal sealed partial class VciSessionBridge
{
    private CaptureReview? _captureReview;

    public RpcResponse InspectCompiledCapture(RpcRequest request) =>
        Respond(
            request,
            () =>
            {
                RequireNativeCapture();
                var parameters = RequireParams(request.Params);
                var registryId = RequireId(parameters, "registryId");
                var selectedType = parameters.TryGetProperty("containedType", out _)
                    ? RequireString(parameters, "containedType")
                    : null;
                var cancellationToken = CaptureToken(registryId);
                var directory = PickSavedFolder();
                if (directory is null)
                {
                    lock (_gate)
                        return new { Selection = _registry.Snapshot(), Preview = (object?)null };
                }

                var staged = NativeRdfFaceplateCapture.StageAsync(directory, cancellationToken, selectedType)
                    .GetAwaiter().GetResult();
                lock (_gate)
                {
                    RequirePublication();
                    var registry = _registry.Require(registryId);
                    FaceplateCaptureInspection.RequireSeparateRegistry(staged.SourceDirectory, _registry.RequireDirectory(registryId));
                    var inspection = FaceplateCaptureInspection.Create(
                        registry,
                        staged.Capture,
                        staged.Dependencies,
                        selectedType
                    );
                    var review = new CaptureReview(Guid.NewGuid(), registryId, directory, inspection.Review.Token, selectedType);
                    _captureReview = review;
                    return new
                    {
                        Selection = _registry.Snapshot(),
                        Preview = new { ReviewId = review.Id, Inspection = inspection },
                    };
                }
            },
            DesktopText.Get("CompiledFaceplateInspectFailed")
        );

    public RpcResponse RegisterCompiledCapture(RpcRequest request) =>
        Respond(
            request,
            () =>
            {
                RequireNativeCapture();
                var parameters = RequireParams(request.Params);
                var registryId = RequireId(parameters, "registryId");
                var reviewId = RequireId(parameters, "reviewId");
                var choices = ReadReviewChoices(parameters);

                CaptureReview review;
                CancellationToken cancellationToken;
                lock (_gate)
                {
                    RequirePublication();
                    _registry.Require(registryId);
                    cancellationToken = _closing.Token;
                    review = RequireCaptureReview(registryId, reviewId);
                }
                var staged = NativeRdfFaceplateCapture.StageAsync(review.Directory, cancellationToken, review.SelectedType)
                    .GetAwaiter().GetResult();

                lock (_gate)
                {
                    RequirePublication();
                    RequireCaptureReview(registryId, reviewId);
                    FaceplateCaptureInspection.RequireSeparateRegistry(staged.SourceDirectory, _registry.RequireDirectory(registryId));
                    var result = _registry.Require(registryId).Register(
                        staged.Capture,
                        review.Token,
                        choices,
                        staged.Dependencies,
                        cancellationToken,
                        review.SelectedType
                    );
                    _captureReview = null;
                    _previewConsent = null;
                    return new { Selection = _registry.Snapshot(), Import = result };
                }
            },
            DesktopText.Get("CompiledFaceplateRegisterFailed")
        );

    public RpcResponse DiscardCompiledCapture(RpcRequest request) =>
        Respond(request, () =>
        {
            RequireNativeCapture();
            var parameters = RequireParams(request.Params);
            var registryId = RequireId(parameters, "registryId");
            var reviewId = RequireId(parameters, "reviewId");
            lock (_gate)
            {
                _registry.Require(registryId);
                if (_captureReview is { } review && review.Id == reviewId && review.RegistryId == registryId)
                    _captureReview = null;
                return _registry.Snapshot();
            }
        });

    private CancellationToken CaptureToken(Guid registryId)
    {
        lock (_gate)
        {
            RequirePublication();
            _registry.Require(registryId);
            return _closing.Token;
        }
    }

    private CaptureReview RequireCaptureReview(Guid registryId, Guid reviewId) =>
        _captureReview is { } review && review.RegistryId == registryId && review.Id == reviewId
            ? review
            : throw Invalid(DesktopText.Get("CompiledFaceplateReviewExpired"));

    private static void RequireNativeCapture()
    {
        if (!CompiledRdfAdapter.NativeBuild)
            throw Invalid(DesktopText.Get("CompiledFaceplateUnavailable"));
    }

    private static IReadOnlyDictionary<string, string> ReadReviewChoices(JsonElement parameters)
    {
        var choices = new Dictionary<string, string>(StringComparer.Ordinal);
        if (!parameters.TryGetProperty("choices", out var value))
            return choices;
        if (value.ValueKind != JsonValueKind.Object)
            throw Invalid(DesktopText.Get("CompiledFaceplateChoiceInvalid"));

        foreach (var choice in value.EnumerateObject())
        {
            var hash = choice.Value.ValueKind == JsonValueKind.String ? choice.Value.GetString() : null;
            if (string.IsNullOrWhiteSpace(choice.Name)
                || !FaceplateDependencyFingerprint.IsDigest(hash)
                || !choices.TryAdd(choice.Name, hash!.ToLowerInvariant()))
            {
                throw Invalid(DesktopText.Get("CompiledFaceplateChoiceInvalid"));
            }
        }
        return choices;
    }

    private sealed record CaptureReview(
        Guid Id,
        Guid RegistryId,
        string Directory,
        string Token,
        string? SelectedType
    );
}
