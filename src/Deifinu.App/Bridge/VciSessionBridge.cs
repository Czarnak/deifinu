using System.IO;
using System.Text.Json;
using System.Threading;
using Deifinu.Contracts.Protocol;
using Deifinu.Core.Faceplates;
using Deifinu.Core.Graphics;
using Deifinu.Core.Hosting;
using Deifinu.Core.Vci;

namespace Deifinu.App.Bridge;

internal sealed record LiveWorkspaceTarget(
    Guid Attachment,
    string ProjectPath,
    string DeviceName,
    string SoftwareName
);

/// <summary>Opens one native-picked workspace and serves the renderable bundle entries to the app origin.</summary>
internal sealed partial class VciSessionBridge(
    Func<string?> pickFolder,
    VciDesktopOptions? options,
    TemporaryWorkspaceStore? workspaces = null
) : IDisposable
{
    private const int MaximumTextBytes = 16 * 1024 * 1024;
    private const int MaximumGraphicBytes = 32 * 1024 * 1024;

    private readonly object _gate = new();
    private readonly object _viewerGate = new();
    private readonly CancellationTokenSource _closing = new();
    private readonly TemporaryWorkspaceStore _workspaces = workspaces
        ?? TemporaryWorkspaceStore.Default;
    private readonly VciRegistrySelection _registry = new(
        options?.DefaultRegistryFile,
        (workspaces ?? TemporaryWorkspaceStore.Default).IsInternalDestination
    );
    private int _picking;
    private int _closeStarted;
    private IDisposable? _liveWorkspaceLease;
    private TemporaryWorkspaceLease? _viewerLease;
    private Guid _workspaceId;
    private VciSessionDocument? _workspace;
    private CompiledFolderSelection? _compiledFolder;
    private LiveWorkspaceTarget? _liveTarget;
    private Guid _liveAttachment;
    private Guid _sessionId;
    private VciSessionBundle? _session;
    private PreviewConsent? _previewConsent;
    private Dictionary<string, ViewerFileKind> _viewerPaths = new(StringComparer.Ordinal);

    public RpcResponse PickWorkspace(RpcRequest request) => Respond(request, () =>
        {
            RequireNoParams(request);
            var folder = PickLocalPath(pickFolder);
            if (folder is null)
            {
                return new { Workspace = (object?)null };
            }

            return new { Workspace = Open(VciSessionDocument.Read(folder)) };
        });

    public void ChangeLiveAttachment(Guid attachment)
    {
        lock (_gate)
        {
            RequirePublication();
            _liveAttachment = attachment;
            if (_liveTarget is not null)
            {
                _compiledFolder = null;
                _previewConsent = null;
            }
        }
    }

    public Guid? ReleaseLiveAttachment()
    {
        lock (_gate)
        {
            RequirePublication();
            _liveAttachment = Guid.Empty;
            _liveTarget = null;
            if (_workspace is not { IsLive: true } workspace)
            {
                return null;
            }

            _compiledFolder = null;
            _previewConsent = null;
            _workspace = workspace.AsOffline();
            return _workspaceId;
        }
    }

    /// <summary>Makes an export from the active native attachment the current workspace.</summary>
    public object OpenHostWorkspace(
        VciSessionDocument workspace,
        LiveWorkspaceTarget target,
        IDisposable? lease = null
    ) => Open(workspace, target, lease);

    private object Open(
        VciSessionDocument workspace,
        LiveWorkspaceTarget? target = null,
        IDisposable? lease = null
    )
    {
        lock (_gate)
            lock (_viewerGate)
            {
                RequirePublication();
                if (target is not null && target.Attachment != _liveAttachment)
                {
                    throw Invalid(DesktopText.Get("TiaAttachmentChangedDuringRead"));
                }
                var workspaceId = Guid.NewGuid();
                var response = new
                {
                    WorkspaceId = workspaceId,
                    workspace.Screens,
                    Diagnostics = target is null
                        ? workspace.Diagnostics
                        :
                        [
                            .. workspace.Diagnostics,
                            VciSessionDocument.LiveCompiledDeviceUnconfirmed,
                        ],
                    LiveTarget = target is null
                        ? null
                        : new
                        {
                            target.ProjectPath,
                            target.DeviceName,
                            target.SoftwareName,
                        },
                };

                ClearSession();
                _liveWorkspaceLease?.Dispose();
                _liveWorkspaceLease = lease;
                _compiledFolder = null;
                _previewConsent = null;
                _liveTarget = target;
                _workspace = workspace;
                _workspaceId = workspaceId;
                return response;
            }
    }

    public RpcResponse PickCompiledGraphicsFolder(RpcRequest request) =>
        Respond(
            request,
            () =>
            {
                var workspaceId = RequireId(RequireParams(request.Params), "workspaceId");
                VciSessionDocument queuedWorkspace;
                CompiledFolderSelection? queuedFolder;
                lock (_gate)
                {
                    queuedWorkspace = GetWorkspace(workspaceId);
                    queuedFolder = _compiledFolder;
                    RequireCurrentLiveTarget();
                }
                var folder = PickSavedFolder();
                lock (_gate)
                {
                    var workspace = GetWorkspace(workspaceId);
                    RequireCurrentLiveTarget();
                    if (folder is not null)
                    {
                        if (!ReferenceEquals(workspace, queuedWorkspace))
                            throw Invalid(DesktopText.Get("SelectedVciWorkspaceUnavailable"));
                        if (!ReferenceEquals(_compiledFolder, queuedFolder))
                            throw Invalid(DesktopText.Get("VciCompiledSelectionChanged"));
                        var inputPath = Path.TrimEndingDirectorySeparator(Path.GetFullPath(folder));
                        if (workspace.IsLive)
                            ResolveLiveCompiledFolder(workspace, inputPath);
                        var verifyInputs = VciSessionDocument
                            .PinCompiledSelectionAsync(inputPath, _closing.Token)
                            .GetAwaiter().GetResult();
                        _compiledFolder = new(inputPath, verifyInputs);
                        _previewConsent = null;
                    }
                    return new { Folder = folder is null ? null : _compiledFolder?.InputPath };
                }
            },
            DesktopText.Get("CompiledProjectOpenFailed")
        );

    public RpcResponse ClearCompiledGraphicsFolder(RpcRequest request) => Respond(request, () =>
        {
            var workspaceId = RequireId(RequireParams(request.Params), "workspaceId");
            lock (_gate)
            {
                GetWorkspace(workspaceId);
                _compiledFolder = null;
                _previewConsent = null;
                return new { Cleared = true };
            }
        });

    public RpcResponse GetRegistry(RpcRequest request) => Respond(request, () =>
        {
            RequireNoParams(request);
            lock (_gate)
            {
                return _registry.Snapshot();
            }
        });

    public RpcResponse PickRegistry(RpcRequest request) =>
        Respond(
            request,
            () =>
            {
                RequireNoParams(request);
                var directory = PickLocalPath(options?.PickRegistryFolder);
                lock (_gate)
                {
                    if (directory is not null)
                    {
                        _registry.Open(directory);
                        _captureReview = null;
                        _previewConsent = null;
                    }
                    return _registry.Snapshot();
                }
            },
            DesktopText.Get("RegistryOpenFailed")
        );

    public RpcResponse ImportCapture(RpcRequest request) =>
        Respond(
            request,
            () =>
            {
                var registryId = RequireId(RequireParams(request.Params), "registryId");
                lock (_gate)
                {
                    _registry.Require(registryId);
                }
                var directory = PickLocalPath(options?.PickCaptureFolder);
                var capture = directory is null ? null : FaceplateCapture.Read(directory);
                lock (_gate)
                {
                    var registry = _registry.Require(registryId);
                    var result = capture is null ? null : registry.Import(capture);
                    if (result is not null)
                    {
                        _captureReview = null;
                        _previewConsent = null;
                    }
                    return new { Selection = _registry.Snapshot(), Import = result };
                }
            },
            DesktopText.Get("FaceplateCaptureImportFailed")
        );

    public RpcResponse RememberRegistry(RpcRequest request) =>
        Respond(
            request,
            () =>
            {
                var registryId = RequireId(RequireParams(request.Params), "registryId");
                lock (_gate)
                {
                    _registry.Remember(registryId);
                    return _registry.Snapshot();
                }
            },
            DesktopText.Get("DefaultRegistrySaveFailed")
        );

    public RpcResponse ClearRegistry(RpcRequest request) => Respond(request, () =>
        {
            var registryId = RequireId(RequireParams(request.Params), "registryId");
            lock (_gate)
            {
                _registry.Clear(registryId);
                _captureReview = null;
                _previewConsent = null;
                return _registry.Snapshot();
            }
        });

    public RpcResponse ChooseFaceplateContent(RpcRequest request) =>
        Respond(
            request,
            () =>
            {
                var parameters = RequireParams(request.Params);
                var registryId = RequireId(parameters, "registryId");
                var containedType = RequireString(parameters, "containedType");
                var contentHash = RequireString(parameters, "contentHash");
                lock (_gate)
                {
                    _registry.Require(registryId).Select(containedType, contentHash);
                    _captureReview = null;
                    _previewConsent = null;
                    return _registry.Snapshot();
                }
            },
            DesktopText.Get("FaceplatePreferenceSaveFailed")
        );

    public RpcResponse ReadFaceplatePackage(RpcRequest request) =>
        Respond(
            request,
            () =>
            {
                var parameters = RequireParams(request.Params);
                var registryId = RequireId(parameters, "registryId");
                var containedType = RequireString(parameters, "containedType");
                string? contentHash = null;
                if (parameters.TryGetProperty("contentHash", out var hashElement) && hashElement.ValueKind != JsonValueKind.Null)
                {
                    contentHash = RequireString(parameters, "contentHash");
                }
                lock (_gate)
                {
                    RequirePublication();
                    var registry = _registry.Require(registryId);
                    var snapshot = registry.Snapshot();
                    var plan = new NativeFaceplateBundlePlan(token =>
                        snapshot.Resolve(token, string.Equals(token, containedType, StringComparison.Ordinal) ? contentHash : null));
                    string? problem = null;
                    var root = plan.Root(containedType, message => problem ??= message);
                    if (root.Status == FaceplateResolutionStatus.Conflict)
                    {
                        throw Invalid($"Faceplate '{containedType}' has conflicting definitions in the registry. Choose a preferred version first.");
                    }
                    if (root.Entry is null)
                    {
                        throw Invalid(problem ?? $"Faceplate '{containedType}' is not available in the active registry.");
                    }

                    var ordered = plan.Entries
                        .OrderByDescending(entry => string.Equals(entry.ContentHash, root.Entry.ContentHash, StringComparison.Ordinal))
                        .ToArray();
                    var entries = ordered.Select(entry =>
                    {
                        var files = new List<object>();
                        foreach (var file in entry.Files)
                        {
                            var isDefinition = file.RelativePath == FaceplateEntry.DefinitionPath;
                            if (!isDefinition && !file.RelativePath.StartsWith("graphics/", StringComparison.Ordinal))
                            {
                                continue;
                            }
                            var limit = isDefinition ? MaximumTextBytes : MaximumGraphicBytes;
                            if (file.Content.Length > limit)
                            {
                                throw Invalid(DesktopText.Get("VciFileTooLarge"));
                            }
                            files.Add(new
                            {
                                file.RelativePath,
                                Base64 = Convert.ToBase64String(file.Content.Span),
                            });
                        }

                        var children = plan.Children(entry).Select(child => new
                        {
                            child.ItemId,
                            child.Entry.Type,
                            child.Entry.Version,
                            child.Entry.ContainedType,
                            child.Entry.ContentHash,
                        }).ToArray();

                        return new
                        {
                            entry.Type,
                            entry.Version,
                            entry.ContainedType,
                            entry.ContentHash,
                            VersionGuid = entry.VersionGuid?.ToString(),
                            Children = children,
                            Files = files,
                        };
                    }).ToArray();

                    return new
                    {
                        RegistryName = registry.Name,
                        Root = new { root.Entry.ContainedType, root.Entry.ContentHash },
                        Entries = entries,
                    };
                }
            }
        );

    public RpcResponse Plan(RpcRequest request) => Respond(request, () =>
        {
            var selection = ParseSelection(request.Params);
            lock (_gate)
            {
                return GetWorkspace(selection.WorkspaceId)
                    .Select(selection.Selected, selection.Excluded);
            }
        });

    public RpcResponse Build(RpcRequest request) => Respond(request, () =>
        {
            var parameters = RequireParams(request.Params);
            var selection = ParseSelection(parameters);
            var token = parameters.TryGetProperty("previewConsentToken", out _)
                ? RequireId(parameters, "previewConsentToken")
                : (Guid?)null;
            lock (_gate)
            {
                var workspace = GetWorkspace(selection.WorkspaceId);
                var consent = _previewConsent;
                _previewConsent = null;
                var sessionId = Guid.NewGuid();
                var selectedFolder = selection.IncludeCompiledGraphics ? _compiledFolder : null;
                var compiled = Compiled(workspace, selection);
                if (token is not null)
                {
                    if (consent is null || consent.Token != token || !consent.Matches(selection, selectedFolder))
                        throw Invalid(DesktopText.Get("VciPreviewConsentExpired"));
                    consent.VerifyInputs(_closing.Token).GetAwaiter().GetResult();
                }
                var allowIncomplete = token is not null;
                TemporaryWorkspaceLease? lease = _workspaces.Open();
                try
                {
                    var session = workspace.WritePreview(
                        Path.Combine(lease.Payload.FullName, "viewer"),
                        selection.Selected,
                        selection.Excluded,
                        _registry.Active,
                        compiled,
                        allowIncomplete
                    );
                    if (allowIncomplete && session.Incomplete
                        && !consent!.RequiredGaps.ToHashSet().SetEquals(session.RequiredGaps))
                    {
                        return OfferPartialPreview(
                            selection,
                            selectedFolder!,
                            session.RequiredGaps,
                            session.VerifyCompiledInputs!
                        );
                    }
                    var viewerPaths = ViewerPaths(session);
                    var entrySizes = viewerPaths.Keys.ToDictionary(
                        path => path,
                        path => new FileInfo(Path.Combine(session.DirectoryPath, path)).Length,
                        StringComparer.Ordinal
                    );
                    session.VerifyCompiledInputs?.Invoke(_closing.Token).GetAwaiter().GetResult();
                    lock (_viewerGate)
                    {
                        RequirePublication();
                        ClearSession();
                        _viewerLease = lease;
                        lease = null;
                        _session = session;
                        _sessionId = sessionId;
                        _viewerPaths = viewerPaths;
                    }
                    return new
                    {
                        SessionId = sessionId,
                        session.Entries,
                        EntrySizes = entrySizes,
                        session.RequiredGaps,
                    };
                }
                catch (VciIncompleteSelectionException exception)
                    when (!allowIncomplete
                        && selectedFolder is not null
                        && exception.VerifyCompiledInputs is not null
                    )
                {
                    return OfferPartialPreview(
                        selection,
                        selectedFolder,
                        exception.RequiredGaps,
                        exception.VerifyCompiledInputs
                    );
                }
                finally
                {
                    lease?.Dispose();
                }
            }
        });

    private object OfferPartialPreview(
        Selection selection,
        CompiledFolderSelection folder,
        IReadOnlyList<VciDiagnostic> gaps,
        Func<CancellationToken, Task> verifyInputs
    )
    {
        var consent = new PreviewConsent(Guid.NewGuid(), selection, folder, gaps, verifyInputs);
        _previewConsent = consent;
        return new
        {
            PreviewConsentRequired = true,
            PreviewConsentToken = consent.Token,
            consent.RequiredGaps,
        };
    }

    public RpcResponse ReadFile(RpcRequest request) => Respond(request, () =>
        {
            var parameters = RequireParams(request.Params);
            var sessionId = RequireId(parameters, "sessionId");
            var path = RequireString(parameters, "path");
            var encoding = parameters.TryGetProperty("encoding", out _)
                ? RequireString(parameters, "encoding")
                : "text";
            if (encoding is not ("text" or "base64"))
            {
                throw Invalid(DesktopText.Get("VciFileEncodingInvalid"));
            }
            lock (_viewerGate)
            {
                if (_session is not { } session || sessionId != _sessionId)
                {
                    throw Invalid(DesktopText.Get("VciSessionUnavailable"));
                }
                if (!_viewerPaths.TryGetValue(path, out var kind))
                {
                    throw Invalid(DesktopText.Get("VciFileOutsideSession"));
                }
                if (kind == ViewerFileKind.Graphic && encoding != "base64")
                {
                    throw Invalid(DesktopText.Get("VciGraphicRequiresBase64"));
                }

                var fullPath = Path.GetFullPath(path, session.DirectoryPath);
                var relative = Path.GetRelativePath(session.DirectoryPath, fullPath)
                    .Replace(Path.DirectorySeparatorChar, '/');
                if (!string.Equals(relative, path, StringComparison.Ordinal))
                {
                    throw Invalid(DesktopText.Get("VciFilePathInvalid"));
                }
                using var file = File.OpenRead(fullPath);
                var length = file.Length;
                var limit = kind == ViewerFileKind.Graphic ? MaximumGraphicBytes : MaximumTextBytes;
                if (length > limit)
                {
                    throw Invalid(DesktopText.Get("VciFileTooLarge"));
                }
                if (encoding == "base64")
                {
                    var bytes = new byte[(int)length];
                    file.ReadExactly(bytes);
                    return new { Content = Convert.ToBase64String(bytes) };
                }

                using var reader = new StreamReader(file);
                return new { Content = reader.ReadToEnd() };
            }
        });

    public RpcResponse Export(RpcRequest request) =>
        Respond(
            request,
            () =>
            {
                var selection = ParseSelection(request.Params);
                CompiledFolderSelection? selectedFolder = null;
                lock (_gate)
                {
                    if (
                        GetWorkspace(selection.WorkspaceId)
                            .Select(selection.Selected, selection.Excluded)
                            .Screens.Count == 0
                    )
                    {
                        throw Invalid(DesktopText.Get("VciChooseScreensBeforeExport"));
                    }
                    if (selection.IncludeCompiledGraphics)
                        selectedFolder = RequireCompiledFolder();
                }
                var output = PickLocalPath(options?.PickArchivePath);
                if (output is null)
                {
                    return new { Archive = (object?)null };
                }
                if (_workspaces.IsInternalDestination(output))
                {
                    throw Invalid(DesktopText.Get("BundleOutsideWorkspace"));
                }
                if (File.Exists(output) || Directory.Exists(output))
                {
                    throw Invalid(DesktopText.Get("BundleDestinationExists"));
                }

                lock (_gate)
                {
                    RequirePublication();
                    var workspace = GetWorkspace(selection.WorkspaceId);
                    if (selectedFolder is not null && !ReferenceEquals(selectedFolder, _compiledFolder))
                        throw Invalid(DesktopText.Get("VciCompiledSelectionChanged"));
                    var compiled = Compiled(workspace, selection);
                    var archive = VciBundleArchive.WriteWithReceipt(
                        workspace,
                        output,
                        selection.Selected,
                        selection.Excluded,
                        _registry.Active,
                        compiled,
                        _closing.Token
                    );
                    return new
                    {
                        Archive = new
                        {
                            FileName = Path.GetFileName(archive.Path),
                            archive.Graphics,
                            ArchiveSha256 = workspace.IsLive ? archive.ArchiveSha256 : null,
                        },
                    };
                }
            },
            DesktopText.Get("BundleExportFailed")
        );

    public void PreventPublication() => _closing.Cancel();

    public void Dispose()
    {
        if (Interlocked.Exchange(ref _closeStarted, 1) != 0)
        {
            return;
        }
        PreventPublication();
        lock (_gate)
            lock (_viewerGate)
            {
                _workspace = null;
                _compiledFolder = null;
                _previewConsent = null;
                _captureReview = null;
                _liveTarget = null;
                ClearSession();
                _liveWorkspaceLease?.Dispose();
                _liveWorkspaceLease = null;
                _closing.Dispose();
            }
    }

    private VciSessionDocument GetWorkspace(Guid workspaceId) =>
        _workspace is { } workspace && workspaceId == _workspaceId
            ? workspace
            : throw Invalid(DesktopText.Get("SelectedVciWorkspaceUnavailable"));

    private string? PickSavedFolder() => PickLocalPath(options?.PickCompiledGraphicsFolder);

    private void RequirePublication()
    {
        if (_closing.IsCancellationRequested)
        {
            throw new OperationCanceledException(DesktopText.Get("DesktopHostClosed"));
        }
    }

    private VciCompiledGraphicsOptions? Compiled(
        VciSessionDocument workspace,
        Selection selection
    )
    {
        if (!selection.IncludeCompiledGraphics)
        {
            return null;
        }
        RequireCurrentLiveTarget();
        var folder = RequireCompiledFolder();
        if (!Directory.Exists(folder.InputPath))
            throw Invalid(DesktopText.Get("SavedFolderUnusable"));
        if (!workspace.IsLive)
        {
            return new(folder.InputPath, _closing.Token)
            {
                ConfirmUnverified = selection.ConfirmUnverifiedCompiled,
                VerifySelectedInput = folder.VerifyInputs,
            };
        }
        var compiled = ResolveLiveCompiledFolder(workspace, folder.InputPath);
        return compiled with { VerifySelectedInput = folder.VerifyInputs };
    }

    private CompiledFolderSelection RequireCompiledFolder() =>
        _compiledFolder ?? throw Invalid(DesktopText.Get("ChooseCompiledProjectFirst"));

    private VciCompiledGraphicsOptions ResolveLiveCompiledFolder(
        VciSessionDocument workspace,
        string folder
    ) => workspace.SelectLiveCompiledFolder(folder, _closing.Token);

    private void RequireCurrentLiveTarget()
    {
        if (_liveTarget is { } target && target.Attachment != _liveAttachment)
        {
            throw Invalid(DesktopText.Get("ReadFromTiaBeforeSavedFolder"));
        }
    }

    private void ClearSession()
    {
        _session = null;
        _sessionId = Guid.Empty;
        _viewerPaths.Clear();
        _viewerLease?.Dispose();
        _viewerLease = null;
    }

    private string? PickLocalPath(Func<string?>? picker)
    {
        if (picker is null)
        {
            throw Invalid(DesktopText.Get("DesktopPickerUnavailable"));
        }
        if (Interlocked.Exchange(ref _picking, 1) != 0)
        {
            throw Invalid(DesktopText.Get("DesktopPickerAlreadyOpen"));
        }

        try
        {
            // The callback invokes a native dialog on the UI thread. Keep it outside the lock.
            return picker();
        }
        finally
        {
            Interlocked.Exchange(ref _picking, 0);
        }
    }

    private static Dictionary<string, ViewerFileKind> ViewerPaths(VciSessionBundle session)
    {
        const string manifestPath = "bundle.json";
        using var manifest = JsonDocument.Parse(
            File.ReadAllText(Path.Combine(session.DirectoryPath, manifestPath))
        );
        var contents = manifest.RootElement.GetProperty("contents");
        var entries = session.Entries.ToHashSet(StringComparer.Ordinal);
        var paths = new Dictionary<string, ViewerFileKind>(StringComparer.Ordinal);
        void Add(string path, ViewerFileKind kind = ViewerFileKind.Text)
        {
            if (entries.Contains(path))
            {
                paths.TryAdd(path, kind);
            }
        }

        Add(manifestPath);
        if (
            contents.TryGetProperty("lists", out var lists)
            && lists.GetString() == ResourceListsIndex.RelativePath
        )
        {
            Add(ResourceListsIndex.RelativePath);
        }
        if (
            contents.TryGetProperty("graphics", out var graphics)
            && graphics.GetString() == GraphicsIndex.RelativePath
        )
        {
            Add(GraphicsIndex.RelativePath);
            foreach (var path in session.Entries)
            {
                if (
                    path.StartsWith("graphics/", StringComparison.Ordinal)
                    && (
                        path.EndsWith(".png", StringComparison.Ordinal)
                        || path.EndsWith(".svg", StringComparison.Ordinal)
                    )
                )
                {
                    Add(path, ViewerFileKind.Graphic);
                }
            }
        }
        foreach (var screen in contents.GetProperty("screens").EnumerateArray())
        {
            if (
                screen.GetString() is { } path
                && path.StartsWith("screens/", StringComparison.Ordinal)
            )
            {
                Add(path);
            }
        }
        foreach (var faceplate in contents.GetProperty("faceplates").EnumerateArray())
        {
            if (
                faceplate.GetProperty("path").GetString() is { } path
                && path.StartsWith("faceplates/", StringComparison.Ordinal)
                && path.EndsWith("/definition.json", StringComparison.Ordinal)
            )
            {
                Add(path);
                var faceplateGraphics = path[..^"definition.json".Length] + "graphics/";
                if (faceplate.TryGetProperty("files", out var assets))
                {
                    foreach (var asset in assets.EnumerateArray())
                    {
                        if (
                            asset.GetString() is { } graphic
                            && graphic.StartsWith(faceplateGraphics, StringComparison.Ordinal)
                        )
                        {
                            Add(graphic, ViewerFileKind.Graphic);
                        }
                    }
                }
            }
        }
        if (contents.TryGetProperty("sources", out var sources))
        {
            foreach (var source in sources.EnumerateArray())
            {
                if (
                    source.GetString() is { } path
                    && path.StartsWith("source/", StringComparison.Ordinal)
                    && (
                        path.EndsWith(
                            ".screen.TextLibrary.hmi.yml",
                            StringComparison.OrdinalIgnoreCase
                        )
                        || path.EndsWith(
                            ".screen.FontLibrary.hmi.yml",
                            StringComparison.OrdinalIgnoreCase
                        )
                    )
                )
                {
                    Add(path);
                }
            }
        }
        if (contents.TryGetProperty("resources", out var resources))
        {
            foreach (var resource in resources.EnumerateArray())
            {
                if (
                    resource.GetString() is { } path
                    && path.StartsWith("source/", StringComparison.Ordinal)
                    && path.EndsWith(".hmi.yml", StringComparison.OrdinalIgnoreCase)
                )
                {
                    Add(path);
                }
            }
        }
        if (
            contents.TryGetProperty("inventory", out var inventory)
            && inventory.GetString() == "reports/inventory.json"
        )
        {
            Add("reports/inventory.json");
        }

        return paths;
    }

    private static RpcResponse Respond(
        RpcRequest request,
        Func<object> action,
        string? failureMessage = null
    )
    {
        try
        {
            return RpcResponse.Success(request.Id, action());
        }
        catch (ProtocolException exception)
        {
            return RpcResponse.Failure(request.Id, exception.Code, exception.Message);
        }
        catch (OperationCanceledException)
        {
            return RpcResponse.Failure(
                request.Id,
                ErrorCodes.Cancelled,
                DesktopText.Get("WorkspaceOperationCancelled")
            );
        }
        catch (InvalidDataException exception)
        {
            return RpcResponse.Failure(request.Id, ErrorCodes.InvalidRequest, exception.Message);
        }
        catch (VciIncompleteSelectionException exception)
        {
            return RpcResponse.Failure(request.Id, ErrorCodes.InvalidRequest, exception.Message);
        }
        catch (ArgumentException)
        {
            return RpcResponse.Failure(
                request.Id,
                ErrorCodes.InvalidRequest,
                DesktopText.Get("VciSelectionInvalid")
            );
        }
        catch (Exception exception)
            when (exception
                    is IOException
                        or UnauthorizedAccessException
                        or InvalidOperationException
                        or JsonException
                        or KeyNotFoundException
                        or TimeoutException
            )
        {
            return RpcResponse.Failure(
                request.Id,
                ErrorCodes.InternalError,
                failureMessage ?? DesktopText.Get("VciWorkspaceOpenFailed")
            );
        }
    }

    private static void RequireNoParams(RpcRequest request)
    {
        if (request.Params is not null)
        {
            throw Invalid(DesktopText.Get("DesktopUnexpectedParameters"));
        }
    }

    private static Selection ParseSelection(JsonElement? value)
    {
        var parameters = RequireParams(value);
        return new(
            RequireId(parameters, "workspaceId"),
            RequireStrings(parameters, "selected"),
            RequireStrings(parameters, "excluded"),
            parameters.TryGetProperty("includeCompiledGraphics", out var include)
                && (
                    include.ValueKind switch
                    {
                        JsonValueKind.True => true,
                        JsonValueKind.False => false,
                        _ => throw Invalid(DesktopText.Get("CompiledGraphicsOptionInvalid")),
                    }
                ),
            OptionalFlag(parameters, "confirmUnverifiedCompiled")
        );
    }

    private static JsonElement RequireParams(JsonElement? value) =>
        value ?? throw Invalid(DesktopText.Get("VciParametersRequired"));

    private static bool OptionalFlag(JsonElement parameters, string key) =>
        parameters.TryGetProperty(key, out var value)
        && (value.ValueKind switch
            {
                JsonValueKind.True => true,
                JsonValueKind.False => false,
                _ => throw Invalid(DesktopText.Format("RequestNeedsBoolean", key)),
            });

    private static Guid RequireId(JsonElement parameters, string key) =>
        Guid.TryParse(RequireString(parameters, key), out var id) && id != Guid.Empty
            ? id
            : throw Invalid(DesktopText.Format("RequestNeedsValidParameter", key));

    private static string RequireString(JsonElement parameters, string key) =>
        parameters.TryGetProperty(key, out var element)
        && element.ValueKind == JsonValueKind.String
        && element.GetString() is { Length: > 0 } value
            ? value
            : throw Invalid(DesktopText.Format("RequestNeedsString", key));

    private static string[] RequireStrings(JsonElement parameters, string key)
    {
        if (
            !parameters.TryGetProperty(key, out var values)
            || values.ValueKind != JsonValueKind.Array
        )
        {
            throw Invalid(DesktopText.Format("VciRequestNeedsScreens", key));
        }
        return values
            .EnumerateArray()
            .Select(value =>
                value.ValueKind == JsonValueKind.String && value.GetString() is { Length: > 0 } path
                    ? path
                    : throw Invalid(DesktopText.Format("VciScreenPathsMustBeNonEmpty", key))
            )
            .ToArray();
    }

    private static ProtocolException Invalid(string message) =>
        new(ErrorCodes.InvalidRequest, message);

    private enum ViewerFileKind
    {
        Text,
        Graphic,
    }

    private sealed record Selection(
        Guid WorkspaceId,
        string[] Selected,
        string[] Excluded,
        bool IncludeCompiledGraphics,
        bool ConfirmUnverifiedCompiled
    );

    private sealed record CompiledFolderSelection(
        string InputPath,
        Func<CancellationToken, Task> VerifyInputs
    );

    private sealed record PreviewConsent(
        Guid Token,
        Selection Request,
        CompiledFolderSelection Folder,
        IReadOnlyList<VciDiagnostic> RequiredGaps,
        Func<CancellationToken, Task> VerifyInputs
    )
    {
        public bool Matches(Selection current, CompiledFolderSelection? folder) =>
            Request.WorkspaceId == current.WorkspaceId
            && Request.IncludeCompiledGraphics == current.IncludeCompiledGraphics
            && Request.ConfirmUnverifiedCompiled == current.ConfirmUnverifiedCompiled
            && Request.Selected.SequenceEqual(current.Selected, StringComparer.OrdinalIgnoreCase)
            && Request.Excluded.SequenceEqual(current.Excluded, StringComparer.OrdinalIgnoreCase)
            && ReferenceEquals(Folder, folder);
    }
}
