using System.Globalization;
using System.Reflection;
using System.Text.Json;
using System.Text.Json.Serialization;
using System.Text.RegularExpressions;
using Deifinu.Core.Faceplates;
using Deifinu.Core.Graphics;
using Deifinu.Core.Rdf;
using YamlDotNet.RepresentationModel;

namespace Deifinu.Core.Vci;

public sealed record VciScreenDependency(string Path, string Reason);

public sealed record VciSessionScreen(
    string Path,
    string Name,
    IReadOnlyList<VciScreenDependency> Dependencies,
    IReadOnlyList<string> Diagnostics
);

public sealed record VciSelectionReason(string SourcePath, string Reason);

public sealed record VciSelectedScreen(
    string Path,
    string Name,
    bool Explicit,
    IReadOnlyList<VciSelectionReason> Reasons
);

public sealed record VciSessionSelection(IReadOnlyList<VciSelectedScreen> Screens);

public sealed record VciSessionBundle(string DirectoryPath, IReadOnlyList<string> Entries)
{
    public VciGraphicsReport? Graphics { get; init; }
    public bool Incomplete => RequiredGaps.Count > 0;
    public IReadOnlyList<VciDiagnostic> RequiredGaps { get; init; } = [];
    internal Func<CancellationToken, Task>? VerifyCompiledInputs { get; init; }
}

public sealed class VciIncompleteSelectionException(IReadOnlyList<VciDiagnostic> requiredGaps)
    : IOException(
        "The selected screens have unavailable compiled dependencies. "
            + string.Join(" ", requiredGaps.Take(3).Select(gap => gap.Message))
    )
{
    public IReadOnlyList<VciDiagnostic> RequiredGaps { get; } = requiredGaps;
    internal Func<CancellationToken, Task>? VerifyCompiledInputs { get; init; }
}

/// <summary>Catalog and selection of a file-only Unified VCI workspace.</summary>
public sealed class VciSessionDocument
{
    // Keep the published bundle readable by the browser and the desktop entry adapter.
    private const int MaximumViewerFileBytes = 16 * 1024 * 1024;
    private const int MaximumViewerGroupBytes = 64 * 1024 * 1024;
    private static readonly StringComparer PathComparer = StringComparer.OrdinalIgnoreCase;
    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web)
    {
        MaxDepth = 256,
    };
    private static readonly Regex LanguageCode = new(
        @"\A[a-z]{2,3}(-[A-Z][a-z]{3})?(-([A-Z]{2}|[0-9]{3}))?\z",
        RegexOptions.CultureInvariant | RegexOptions.NonBacktracking
    );

    private readonly string _workspacePath;
    private readonly VciWorkspace _workspace;
    private readonly Dictionary<string, VciSessionScreen> _catalog;
    private readonly Dictionary<string, VciScreenPackage> _packages;
    private readonly string? _liveProjectFolder;
    private readonly IReadOnlyList<string> _liveScreenNames;
    private readonly string? _deviceType;
    private readonly NativeRdfExpectedIdentity? _liveIdentity;

    private VciSessionDocument(
        string workspacePath,
        VciWorkspace workspace,
        string? liveProjectFolder = null,
        IReadOnlyList<string>? liveScreenNames = null,
        string? deviceType = null,
        NativeRdfExpectedIdentity? liveIdentity = null
    )
    {
        _workspacePath = workspacePath;
        _workspace = workspace;
        _liveProjectFolder = liveProjectFolder;
        _liveScreenNames = liveScreenNames ?? [];
        _deviceType = deviceType;
        _liveIdentity = liveIdentity;
        Screens = VciScreenDependencyResolver.Resolve(workspace.Screens);
        _catalog = Screens.ToDictionary(screen => screen.Path, PathComparer);
        _packages = workspace.Screens.ToDictionary(package => package.Screen.Path, PathComparer);
    }

    public IReadOnlyList<VciSessionScreen> Screens { get; }

    public IReadOnlyList<VciDiagnostic> Diagnostics => _workspace.Diagnostics;
    public bool IsLive => _liveProjectFolder is not null;

    /// <summary>Keeps the exported content while dropping access to its live project.</summary>
    public VciSessionDocument AsOffline() =>
        IsLive ? new(_workspacePath, _workspace, deviceType: _deviceType) : this;

    public static VciDiagnostic LiveCompiledDeviceUnconfirmed { get; } =
        new(
            "live-compiled-device-unconfirmed",
            "reports/inventory.json",
            "The live bundle has no compiled graphics or lists. Choose the Saved folder for the selected HMI device to include them."
        );

    public static VciDiagnostic CompiledFreshnessUnverified { get; } =
        new(
            "compiled-freshness-unverified",
            "reports/inventory.json",
            "The selected Saved compile may differ from the live export. A live read cannot verify its freshness from export file timestamps."
        );

    public static VciSessionDocument Read(string workspacePath)
    {
        var fullPath = Path.GetFullPath(workspacePath);
        return new VciSessionDocument(fullPath, VciWorkspaceReader.Read(fullPath));
    }

    public static VciSessionDocument ReadLive(
        string workspacePath,
        string projectPath,
        IReadOnlyList<string> screenNames
    ) => ReadLive(workspacePath, projectPath, screenNames, liveDeviceTypeIdentifier: null);

    public static VciSessionDocument ReadLive(
        string workspacePath,
        string projectPath,
        IReadOnlyList<string> screenNames,
        string? liveDeviceTypeIdentifier,
        string? stationName = null,
        string? softwareName = null
    )
    {
        var fullPath = Path.GetFullPath(workspacePath);
        var projectFolder = Path.GetDirectoryName(Path.GetFullPath(projectPath))
            ?? throw new ArgumentException("The live project must have a project folder.");
        return new VciSessionDocument(
            fullPath,
            VciWorkspaceReader.Read(fullPath),
            ResolveDirectoryLinks(projectFolder),
            screenNames.ToArray(),
            LiveDeviceType(liveDeviceTypeIdentifier),
            new NativeRdfExpectedIdentity(
                ProjectPath: Path.GetFullPath(projectPath),
                StationName: stationName,
                SoftwareName: softwareName,
                IsLive: true
            )
        );
    }

    private static string? LiveDeviceType(string? typeIdentifier)
    {
        const string pcStation = "System:Device.PC";
        // Siemens uses this exact article code for the configured Unified PC Runtime.
        const string pcRuntimeOrderNumber = "OrderNumber:6AV2 155-xxxxx-xxxx";
        if (typeIdentifier is pcStation or pcRuntimeOrderNumber)
        {
            return "PcRuntime";
        }
        return
            typeIdentifier?.StartsWith(pcRuntimeOrderNumber + "/", StringComparison.Ordinal) == true
            && Version.TryParse(typeIdentifier[(pcRuntimeOrderNumber.Length + 1)..], out _)
            ? "PcRuntime"
            : null;
    }

    /// <summary>Resolves an explicit user choice. Catalog overlap is a sanity check, never device identity.</summary>
    public VciCompiledGraphicsOptions SelectLiveCompiledFolder(
        string path,
        Rdf2XmlDecoder? decoder = null,
        CancellationToken cancellationToken = default
    )
    {
        var projectFolder = _liveProjectFolder
            ?? throw new InvalidOperationException("This workspace is not a live export.");
        var requested = Path.TrimEndingDirectorySeparator(Path.GetFullPath(path));
        var saved = ResolveDirectoryLinks(requested);
        var compiledRoot = Path.Combine(projectFolder, "IM", "HMI", "I");
        var relative = Path.GetRelativePath(compiledRoot, saved).Split(Path.DirectorySeparatorChar);
        if (
            relative.Length != 2
            || relative[0].Length == 0
            || !relative[0].All(char.IsAsciiDigit)
            || !PathComparer.Equals(relative[1], "Saved")
        )
        {
            throw new InvalidDataException(
                "Choose this project's IM/HMI/I/<device>/Saved folder for the selected live HMI device."
            );
        }

        if (CompiledRdfAdapter.NativeBuild)
        {
            return new VciCompiledGraphicsOptions(requested, CancellationToken: cancellationToken);
        }

        var tool = decoder ?? new Rdf2XmlDecoder();
        try
        {
            var device = new CompiledHmiLocator(tool)
                .LocateAsync(saved, _liveScreenNames, cancellationToken)
                .GetAwaiter()
                .GetResult();
            return new VciCompiledGraphicsOptions(saved, tool, cancellationToken)
            {
                LiveSelection = (this, device),
            };
        }
        catch (System.Xml.XmlException exception)
        {
            throw new InvalidDataException(
                "The selected Saved HMI catalog is unreadable.",
                exception
            );
        }
    }

    internal static async Task<Func<CancellationToken, Task>> PinCompiledSelectionAsync(
        string path,
        CancellationToken cancellationToken
    )
    {
        try
        {
            var snapshot = await NativeRdfSelection.PinInputAsync(path, cancellationToken)
                .ConfigureAwait(false);
            return async token =>
            {
                try
                {
                    await snapshot.VerifyUnchangedAsync(token).ConfigureAwait(false);
                }
                catch (TimeoutException exception)
                {
                    throw new InvalidDataException(exception.Message, exception);
                }
            };
        }
        catch (TimeoutException exception)
        {
            throw new InvalidDataException(exception.Message, exception);
        }
    }

    public VciSessionSelection Select(
        IReadOnlyList<string> selected,
        IReadOnlyList<string> excluded
    )
    {
        var explicitPaths = selected.Select(Resolve).Distinct(PathComparer).ToArray();
        var explicitSet = explicitPaths.ToHashSet(PathComparer);
        var excludedSet = excluded.Select(Resolve).ToHashSet(PathComparer);
        var chosen = explicitPaths.ToList();
        var seen = explicitPaths.ToHashSet(PathComparer);
        var reasons = new Dictionary<string, List<VciSelectionReason>>(PathComparer);

        // Append each dependency once, even when several windows reference it or the graph cycles.
        // An explicit choice takes precedence if the same screen was previously excluded.
        for (var index = 0; index < chosen.Count; index++)
        {
            var path = chosen[index];
            foreach (var dependency in _catalog[path].Dependencies)
            {
                if (explicitSet.Contains(dependency.Path) || excludedSet.Contains(dependency.Path))
                {
                    continue;
                }
                if (seen.Add(dependency.Path))
                {
                    chosen.Add(dependency.Path);
                    reasons.Add(dependency.Path, []);
                }
                var reason = new VciSelectionReason(path, dependency.Reason);
                if (!reasons[dependency.Path].Contains(reason))
                {
                    reasons[dependency.Path].Add(reason);
                }
            }
        }

        return new VciSessionSelection(
            chosen
                .Select(path => new VciSelectedScreen(
                    path,
                    _catalog[path].Name,
                    explicitSet.Contains(path),
                    reasons.TryGetValue(path, out var source) ? source.AsReadOnly() : []
                ))
                .ToArray()
        );
    }

    public VciSessionBundle Write(
        string outputDirectory,
        IReadOnlyList<string> selected,
        IReadOnlyList<string> excluded,
        FaceplateRegistry? registry = null,
        VciCompiledGraphicsOptions? compiled = null
    ) =>
        WriteSession(
            outputDirectory,
            selected,
            excluded,
            registry,
            compiled,
            allowIncomplete: false
        );

    public VciSessionBundle WritePreview(
        string outputDirectory,
        IReadOnlyList<string> selected,
        IReadOnlyList<string> excluded,
        FaceplateRegistry? registry,
        VciCompiledGraphicsOptions? compiled,
        bool allowIncomplete
    ) => WriteSession(outputDirectory, selected, excluded, registry, compiled, allowIncomplete);

    private VciSessionBundle WriteSession(
        string outputDirectory,
        IReadOnlyList<string> selected,
        IReadOnlyList<string> excluded,
        FaceplateRegistry? registry,
        VciCompiledGraphicsOptions? compiled,
        bool allowIncomplete
    )
    {
        var selection = Select(selected, excluded);
        if (selection.Screens.Count == 0)
        {
            throw new ArgumentException(
                "Select at least one screen for the bundle.",
                nameof(selected)
            );
        }

        if (
            compiled is not null
            && IsLive
            && !CompiledRdfAdapter.NativeBuild
            && (
                compiled.LiveSelection is not { } choice
                || !ReferenceEquals(choice.Workspace, this)
                || !PathComparer.Equals(compiled.InputPath, choice.Device.SavedDirectory)
            )
        )
        {
            compiled = SelectLiveCompiledFolder(
                compiled.InputPath,
                compiled.Decoder,
                compiled.CancellationToken
            );
        }

        var output = Path.TrimEndingDirectorySeparator(Path.GetFullPath(outputDirectory));
        ValidateOutput(output, compiled);
        var graphics = compiled is null ? null : PrepareGraphics(selection, compiled, registry);
        var gaps = graphics?.RequiredGaps ?? [];
        if (gaps.Count > 0 && !allowIncomplete)
        {
            graphics!.VerifyInputs?.Invoke(compiled!.CancellationToken).GetAwaiter().GetResult();
            throw new VciIncompleteSelectionException(gaps)
            {
                VerifyCompiledInputs = graphics.VerifyInputs,
            };
        }
        var parent = Path.GetDirectoryName(output)!;
        Directory.CreateDirectory(parent);
        var stage = Directory.CreateDirectory(Path.Combine(parent, $".deifinu-{Guid.NewGuid():N}"));
        try
        {
            var entries = WriteBundle(stage.FullName, selection, registry, graphics);
            if (graphics?.VerifyInputs is { } verify && compiled is not null)
            {
                verify(compiled.CancellationToken).GetAwaiter().GetResult();
            }
            Directory.Move(stage.FullName, output);
            return new VciSessionBundle(output, entries)
            {
                Graphics = graphics?.Report,
                RequiredGaps = gaps,
                VerifyCompiledInputs = graphics?.VerifyInputs,
            };
        }
        finally
        {
            // This unique directory was created above beside the requested destination.
            if (
                Directory.Exists(stage.FullName)
                && PathComparer.Equals(Path.GetDirectoryName(stage.FullName), parent)
            )
            {
                stage.Delete(recursive: true);
            }
        }
    }

    private IReadOnlyList<string> WriteBundle(
        string stage,
        VciSessionSelection selection,
        FaceplateRegistry? registry,
        CompiledGraphicsExport? graphics
    )
    {
        const string inventoryPath = "reports/inventory.json";
        const string manifestPath = "bundle.json";
        var budget = new ViewerBudget();
        var views = new List<string>();
        var rawPaths = new List<string>();
        var diagnostics = new List<VciDiagnostic>();
        if (IsLive)
        {
            diagnostics.Add(
                graphics is null ? LiveCompiledDeviceUnconfirmed : CompiledFreshnessUnverified
            );
        }
        var languages = new SortedSet<string>(StringComparer.Ordinal);
        var devices = new HashSet<string>(PathComparer);
        var selectedPackages = selection.Screens.Select(picked => _packages[picked.Path]).ToArray();
        var resources = VciDeviceResources.Collect(
            _workspace,
            selectedPackages
                .Select(VciDeviceResources.ScreenDevice)
                .Distinct(PathComparer)
                .ToArray(),
            selectedPackages,
            graphics?.Lists,
            graphics is { OmitGraphicsIndex: false } ? graphics.Index : null
        );
        languages.UnionWith(
            resources.Report.Languages.Where(language => LanguageCode.IsMatch(language))
        );
        var resourcePaths = resources
            .Sources.Select(source =>
            {
                var path = "source/" + source.Path;
                // The viewer attempts to parse every .hmi.yml resource entry.
                if (path.EndsWith(".hmi.yml", StringComparison.OrdinalIgnoreCase))
                {
                    budget.AddSource(path, source.Content.Length);
                }
                using var file = CreateFile(stage, path);
                file.Write(source.Content.Span);
                return path;
            })
            .ToArray();
        var diagnosticPaths = resources
            .Sources.Select(source => source.Path)
            .ToHashSet(PathComparer);
        var selectedScopes = selectedPackages
            .Select(VciScreenDependencyResolver.Scope)
            .ToHashSet(PathComparer);
        diagnosticPaths.UnionWith(
            _workspace
                .Screens.Where(package =>
                    !_catalog.ContainsKey(package.Screen.Path)
                    && selectedScopes.Contains(VciScreenDependencyResolver.Scope(package))
                )
                .Select(package => package.Screen.Path)
        );
        diagnostics.AddRange(
            Diagnostics.Where(diagnostic => diagnosticPaths.Contains(diagnostic.Path))
        );
        var faceplates = new FaceplateBundle(stage, registry, budget, diagnostics, graphics?.Faceplates);
        foreach (var picked in selection.Screens)
        {
            var package = _packages[picked.Path];
            if (package.DevicePath is { } device)
            {
                devices.Add(device);
            }
            ReadLanguages(package.TextLibrary, "TextLibraries", languages);
            ReadLanguages(package.FontLibrary, "FontDescLibraries", languages);
            var packagePaths = new HashSet<string>(PathComparer);
            foreach (var source in Sources(package))
            {
                var path = "source/" + source.Path;
                if (source == package.TextLibrary || source == package.FontLibrary)
                {
                    budget.AddSource(path, source.Content.Length);
                }
                using var file = CreateFile(stage, path);
                file.Write(source.Content.Span);
                rawPaths.Add(path);
                packagePaths.Add(source.Path);
            }

            var fileDiagnostics = Diagnostics
                .Where(diagnostic => packagePaths.Contains(diagnostic.Path))
                .ToArray();
            diagnostics.AddRange(fileDiagnostics);
            var view = VciScreenProjector.Project(package);
            var viewPath =
                $"screens/{(views.Count + 1).ToString("D4", CultureInfo.InvariantCulture)}.json";
            WriteJson(
                stage,
                viewPath,
                view with
                {
                    Root = faceplates.Link(view.Root, picked.Path),
                    Diagnostics = view
                        .Diagnostics.Concat(_catalog[picked.Path].Diagnostics)
                        .Concat(fileDiagnostics.Select(diagnostic => diagnostic.Message))
                        .ToArray(),
                },
                budget
            );
            views.Add(viewPath);
        }

        var contents = new Dictionary<string, object>
        {
            ["screens"] = views,
            ["sources"] = rawPaths,
            ["resources"] = resourcePaths,
            ["inventory"] = inventoryPath,
            ["faceplates"] = faceplates.References,
            ["scenarios"] = Array.Empty<string>(),
        };
        var compiledPaths = new List<string>();
        if (graphics is not null)
        {
            diagnostics.AddRange(graphics.ListDiagnostics);
            diagnostics.AddRange(graphics.InventoryDiagnostics);
            diagnostics.AddRange(graphics.RequiredGaps);
            if (graphics.OmitGraphicsIndex)
            {
                diagnostics.AddRange(
                    (graphics.Index.Diagnostics ?? []).Select(diagnostic => new VciDiagnostic(
                        diagnostic.Code,
                        GraphicsIndex.RelativePath,
                        diagnostic.Message
                    ))
                );
            }
        }
        foreach (
            var issue in resources.Report.ReferenceIssues.Where(issue =>
                issue.Kind == "Resource list"
            )
        )
        {
            diagnostics.Add(
                new(
                    "resource-list-" + issue.Status,
                    ResourceListsIndex.RelativePath,
                    $"Could not resolve resource list '{issue.Reference}' ({issue.Count} references)."
                )
            );
        }
        var report = new Dictionary<string, object>
        {
            ["screens"] = selection.Screens,
            ["diagnostics"] = diagnostics,
            ["resources"] = resources.Report,
            ["faceplates"] = faceplates.Report,
        };
        if (graphics is not null)
        {
            report.Add("graphics", graphics.Report);
            if (graphics.RequiredGaps.Count > 0)
                report.Add("incomplete", true);
        }
        WriteJson(stage, inventoryPath, report, budget);
        if (graphics is { OmitGraphicsIndex: false })
        {
            WriteJson(stage, GraphicsIndex.RelativePath, graphics.Index, budget);
            compiledPaths.Add(GraphicsIndex.RelativePath);
            contents.Add("graphics", GraphicsIndex.RelativePath);
            foreach (var (asset, data) in graphics.Assets)
            {
                using var file = CreateFile(stage, asset.File);
                file.Write(data);
                compiledPaths.Add(asset.File);
            }
        }
        if (graphics?.Lists is { } lists)
        {
            WriteJson(stage, ResourceListsIndex.RelativePath, lists, budget);
            contents.Add("lists", ResourceListsIndex.RelativePath);
            compiledPaths.Add(ResourceListsIndex.RelativePath);
        }
        var productVersion = typeof(VciSessionDocument)
            .Assembly.GetCustomAttribute<AssemblyInformationalVersionAttribute>()
            ?.InformationalVersion
            ?? throw new InvalidOperationException(
                "The product version is missing from this build."
            );
        WriteJson(
            stage,
            manifestPath,
            new
            {
                SchemaVersion = graphics?.Faceplates is { } plan
                    && (plan.HasChildren || plan.HasRemappings) ? "0.6" : "0.5",
                Name = "Unified VCI session",
                CreatedAt = DateTimeOffset.UtcNow,
                Producer = new { Name = "Deifinu", Version = productVersion.Split('+', 2)[0] },
                Source = new
                {
                    TiaVersion = "V21.1",
                    Project = (string?)null,
                    HmiDevice = devices.Count == 1 && devices.Single() != "."
                        ? devices.Single().Split('/')[^1]
                        : null,
                    DeviceType = _deviceType,
                },
                Languages = languages,
                Registry = registry?.Name,
                Contents = contents,
            }
        );
        return
        [
            manifestPath,
            .. views,
            .. rawPaths,
            .. resourcePaths,
            .. faceplates.Paths,
            .. compiledPaths,
            inventoryPath,
        ];
    }

    private CompiledGraphicsExport PrepareGraphics(
        VciSessionSelection selection,
        VciCompiledGraphicsOptions options,
        FaceplateRegistry? registry
    )
    {
        var scopes = selection
            .Screens.Select(screen => VciScreenDependencyResolver.Scope(_packages[screen.Path]))
            .Distinct(PathComparer)
            .ToArray();
        if (scopes.Length != 1)
        {
            throw new InvalidDataException(
                "Choose screens from one VCI HMI device when including compiled graphics."
            );
        }
        var packages = _workspace
            .Screens.Where(package =>
                _catalog.ContainsKey(package.Screen.Path)
                && PathComparer.Equals(VciScreenDependencyResolver.Scope(package), scopes[0])
            )
            .ToArray();
        var screenNames = packages.Select(package => _catalog[package.Screen.Path].Name).ToArray();
        DateTimeOffset? exportedAt =
            IsLive || CompiledRdfAdapter.NativeBuild
                ? null
                : packages.Max(package =>
                    File.GetLastWriteTimeUtc(Path.Combine(_workspacePath, package.Screen.Path))
                );
        using var limit = CancellationTokenSource.CreateLinkedTokenSource(
            options.CancellationToken
        );
        limit.CancelAfter(TimeSpan.FromMinutes(10));
        try
        {
            if (CompiledRdfAdapter.NativeBuild)
            {
                return PrepareNativeGraphics(
                        selection,
                        options,
                        packages,
                        screenNames,
                        registry,
                        limit.Token
                    )
                    .GetAwaiter()
                    .GetResult();
            }
            return CompiledGraphicsExport
                .ReadAsync(
                    options,
                    packages,
                    screenNames,
                    exportedAt,
                    IsLive ? options.LiveSelection?.Device : null,
                    limit.Token
                )
                .GetAwaiter()
                .GetResult();
        }
        catch (TimeoutException exception) when (CompiledRdfAdapter.NativeBuild)
        {
            throw new InvalidDataException(exception.Message, exception);
        }
        catch (OperationCanceledException exception)
            when (limit.IsCancellationRequested
                && !options.CancellationToken.IsCancellationRequested
            )
        {
            throw new InvalidDataException(
                "Compiled graphics did not finish within ten minutes.",
                exception
            );
        }
    }

    private async Task<CompiledGraphicsExport> PrepareNativeGraphics(
        VciSessionSelection selection,
        VciCompiledGraphicsOptions options,
        IReadOnlyList<VciScreenPackage> packages,
        IReadOnlyList<string> screenNames,
        FaceplateRegistry? registry,
        CancellationToken cancellationToken
    )
    {
        if (options.VerifySelectedInput is { } verifySelection)
            await verifySelection(cancellationToken).ConfigureAwait(false);
        var selected = selection.Screens.Select(screen => _packages[screen.Path]).ToArray();
        var workspace = await NativeRdfInputFingerprint
            .CaptureWorkspaceAsync(_workspacePath, _workspace.Sources, cancellationToken)
            .ConfigureAwait(false);
        DateTimeOffset? exportedAt = IsLive
            ? null
            : packages.Max(package => workspace.GetLastWriteUtc(package.Screen.Path));
        var export = await NativeRdfGraphics
            .ReadAsync(
                options,
                packages,
                selected,
                screenNames,
                exportedAt,
                _liveIdentity,
                registry,
                cancellationToken
            )
            .ConfigureAwait(false);
        return export with { VerifyInputs = VerifyInputs };

        async Task VerifyInputs(CancellationToken token)
        {
            using var linked = CancellationTokenSource.CreateLinkedTokenSource(
                token,
                options.CancellationToken
            );
            try
            {
                await workspace.VerifyUnchangedAsync(linked.Token).ConfigureAwait(false);
                if (export.VerifyInputs is { } verifyCompile)
                    await verifyCompile(linked.Token).ConfigureAwait(false);
                if (options.VerifySelectedInput is { } verifySelectedInput)
                    await verifySelectedInput(linked.Token).ConfigureAwait(false);
            }
            catch (TimeoutException exception)
            {
                throw new InvalidDataException(exception.Message, exception);
            }
        }
    }

    internal void ValidateOutput(string output, VciCompiledGraphicsOptions? compiled = null)
    {
        var parent = Path.GetDirectoryName(output);
        if (parent is null)
        {
            throw new ArgumentException("Choose a bundle destination outside the VCI workspace.");
        }
        var sourceFolder = ResolveDirectoryLinks(_workspacePath);
        var targetFolder = Path.Combine(ResolveDirectoryLinks(parent), Path.GetFileName(output));
        if (IsInside(sourceFolder, targetFolder))
        {
            throw new ArgumentException("Choose a bundle destination outside the VCI workspace.");
        }
        if (_liveProjectFolder is { } projectFolder && IsInside(projectFolder, targetFolder))
        {
            throw new ArgumentException(
                "Choose a bundle destination outside the live TIA Portal project."
            );
        }
        if (compiled is not null)
        {
            var input = Path.GetFullPath(compiled.InputPath);
            var directory = File.Exists(input) ? Path.GetDirectoryName(input)! : input;
            var resolvedInput = ResolveDirectoryLinks(directory);
            var requestedRoot = ResolveDirectoryLinks(CompiledGraphicsExport.InputRoot(directory));
            var canonicalRoot = CompiledGraphicsExport.InputRoot(resolvedInput);
            if (IsInside(requestedRoot, targetFolder) || IsInside(canonicalRoot, targetFolder))
            {
                throw new ArgumentException(
                    "Choose a bundle destination outside the compiled project."
                );
            }
        }
        if (Directory.Exists(output) || File.Exists(output))
        {
            throw new IOException("The bundle destination already exists. Choose a new folder.");
        }
    }

    internal static bool IsInside(string parent, string target)
    {
        var relative = Path.GetRelativePath(parent, target);
        return !Path.IsPathRooted(relative)
            && relative != ".."
            && !relative.StartsWith(".." + Path.DirectorySeparatorChar, StringComparison.Ordinal);
    }

    internal static string ResolveDirectoryLinks(string fullPath)
    {
        var root = Path.GetPathRoot(fullPath)!;
        var resolved = root;
        foreach (
            var segment in fullPath[root.Length..]
                .Split(Path.DirectorySeparatorChar, StringSplitOptions.RemoveEmptyEntries)
        )
        {
            resolved = Path.Combine(resolved, segment);
            var directory = new DirectoryInfo(resolved);
            if (
                directory.Exists
                && directory.ResolveLinkTarget(returnFinalTarget: true) is { } target
            )
            {
                resolved = ResolveDirectoryLinks(target.FullName);
            }
        }
        return resolved;
    }

    private string Resolve(string selection)
    {
        if (string.IsNullOrWhiteSpace(selection))
        {
            throw new ArgumentException(
                "Choose a screen name or a workspace-relative screen path."
            );
        }
        var path = selection.Replace('\\', '/');
        if (_catalog.TryGetValue(path, out var byPath))
        {
            return byPath.Path;
        }
        if (_packages.ContainsKey(path))
        {
            throw new ArgumentException(
                $"The selected screen '{path}' is invalid. See the workspace diagnostics."
            );
        }
        var names = Screens
            .Where(screen => PathComparer.Equals(screen.Name, selection))
            .Take(2)
            .ToArray();
        return names.Length switch
        {
            1 => names[0].Path,
            0 => throw new ArgumentException(
                "A selected screen was not found in the workspace catalog. See the workspace diagnostics for invalid sources."
            ),
            _ => throw new ArgumentException(
                "A selected screen name is ambiguous. Use its workspace-relative path."
            ),
        };
    }

    private static IEnumerable<VciSource> Sources(VciScreenPackage package) =>
        new[]
        {
            package.Screen,
            package.TextLibrary,
            package.FontLibrary,
            package.EventModule,
            package.TriggerModule,
        }.OfType<VciSource>();

    private static void ReadLanguages(VciSource? source, string root, SortedSet<string> languages)
    {
        if (VciSourceReader.Mapping(source?.Document, root) is not { } libraries)
        {
            return;
        }
        foreach (var library in libraries.Children.Values.OfType<YamlMappingNode>())
        {
            if (VciSourceReader.Property(library, "Languages") is YamlSequenceNode values)
            {
                foreach (var scalar in values.Children.OfType<YamlScalarNode>())
                {
                    if (scalar.Value is { } code && LanguageCode.IsMatch(code))
                    {
                        languages.Add(code);
                    }
                }
            }
        }
    }

    private static FileStream CreateFile(string folder, string relativePath)
    {
        var segments = relativePath.Split('/');
        if (
            segments.Any(segment =>
                segment.Length == 0
                || segment is "." or ".."
                || segment.IndexOfAny(Path.GetInvalidFileNameChars()) >= 0
            )
        )
        {
            throw new IOException(
                "A source file name cannot be represented in the portable bundle."
            );
        }
        var full = Path.Combine(folder, Path.Combine(segments));
        Directory.CreateDirectory(Path.GetDirectoryName(full)!);
        return new FileStream(full, FileMode.CreateNew, FileAccess.Write, FileShare.None);
    }

    private static void WriteJson<T>(
        string folder,
        string path,
        T content,
        ViewerBudget? budget = null
    )
    {
        using var file = CreateFile(folder, path);
        JsonSerializer.Serialize(file, content, Json);
        CheckJsonSize(path, file.Length);
        budget?.AddProjection(path, file.Length);
    }

    private static void CheckJsonSize(string path, long length)
    {
        if (length > MaximumViewerFileBytes)
        {
            throw new IOException(
                $"Bundle JSON '{path}' exceeds the 16 MiB file limit. Choose fewer screens or resources."
            );
        }
    }

    private sealed class ViewerBudget
    {
        private long _projectionBytes;
        private long _sourceBytes;

        public void AddProjection(string path, long bytes)
        {
            _projectionBytes += bytes;
            if (_projectionBytes > MaximumViewerGroupBytes)
            {
                throw new IOException(
                    $"Bundle JSON '{path}' exceeds the bundle's 64 MiB projection limit. Choose fewer screens or resources."
                );
            }
        }

        public void AddSource(string path, int bytes)
        {
            if (bytes > MaximumViewerFileBytes)
            {
                throw new IOException(
                    $"Renderer source '{path}' exceeds the 16 MiB YAML file limit."
                );
            }
            _sourceBytes += bytes;
            if (_sourceBytes > MaximumViewerGroupBytes)
            {
                throw new IOException(
                    $"Renderer source '{path}' exceeds the bundle's 64 MiB YAML limit. Choose fewer screens or resources."
                );
            }
        }
    }

    private sealed record FaceplateReference(
        string Type,
        string Version,
        string ContainedType,
        string ContentHash,
        string? VersionGuid,
        string Path,
        IReadOnlyList<string> Files
    )
    {
        [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
        public IReadOnlyList<FaceplateChildReference>? Children { get; init; }

        [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
        public IReadOnlyList<FaceplateListRemapping>? ListRemappings { get; init; }
    }

    private sealed record FaceplateListRemapping(
        string Kind,
        FaceplateListReference Source,
        FaceplateListReference Target
    );

    private sealed record FaceplateListReference(
        [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? Name,
        [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] int? ObjectId,
        [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] int? ElementId
    )
    {
        public FaceplateListReference(FaceplateDependencyReference reference)
            : this(reference.Name, reference.ObjectId, reference.ElementId) { }
    }

    private sealed record FaceplateChildReference(
        string ItemId,
        string Type,
        string Version,
        string ContainedType,
        string ContentHash,
        string Path
    );

    private sealed record FaceplateReport(
        int Resolved,
        int Missing,
        int Conflicts,
        int Types,
        int MissingGraphics
    );

    private sealed class FaceplateBundle(
        string stage,
        FaceplateRegistry? registry,
        ViewerBudget budget,
        List<VciDiagnostic> diagnostics,
        NativeFaceplateBundlePlan? plan
    )
    {
        private readonly Dictionary<string, VciFaceplateLink> _links = new(StringComparer.Ordinal);
        private readonly Dictionary<string, VciFaceplateLink> _embedded = new(StringComparer.Ordinal);
        private readonly List<FaceplateReference> _references = [];
        private int _resolved;
        private int _missing;
        private int _conflicts;
        private int _missingGraphics;

        public IReadOnlyList<FaceplateReference> References => _references;

        public IEnumerable<string> Paths =>
            _references.SelectMany(reference => reference.Files.Prepend(reference.Path));

        public FaceplateReport Report =>
            new(_resolved, _missing, _conflicts, _references.Count, _missingGraphics);

        public VciScreenNode Link(VciScreenNode node, string sourcePath)
        {
            var link = node.FaceplateType is { } token ? Resolve(token, sourcePath) : null;
            switch (link?.Status)
            {
                case "resolved":
                    _resolved++;
                    break;
                case "conflict":
                    _conflicts++;
                    break;
                case "missing":
                    _missing++;
                    break;
            }
            return node with
            {
                Faceplate = link,
                Children =
                    node.Children.Count == 0
                        ? node.Children
                        : node.Children.Select(child => Link(child, sourcePath)).ToArray(),
            };
        }

        private VciFaceplateLink Resolve(string token, string sourcePath)
        {
            if (_links.TryGetValue(token, out var existing))
            {
                return existing;
            }

            var resolution = plan is null ? registry?.Resolve(token) : plan.PlannedRoot(token);
            var link = resolution?.Entry is { } entry
                ? Embed(entry)
                : new VciFaceplateLink(
                    resolution?.Status == FaceplateResolutionStatus.Conflict
                        ? "conflict"
                        : "missing",
                    null,
                    null
                );
            _links.Add(token, link);
            if (link.Status == "missing")
            {
                diagnostics.Add(
                    new("faceplate-missing", sourcePath, MissingFaceplateMessage(token))
                );
            }
            return link;
        }

        private string MissingFaceplateMessage(string token)
        {
            var message = $"Could not resolve faceplate '{token}'.";
            if (registry is null)
            {
                return message + " No faceplate registry is configured.";
            }

            var versionSeparator = token.LastIndexOf("_V_", StringComparison.Ordinal);
            var type = versionSeparator > 0 ? token[..versionSeparator] : token;
            var versions = registry
                .Entries.Where(entry => entry.Type == type)
                .Select(entry => entry.Version)
                .Distinct(StringComparer.Ordinal)
                .Order(StringComparer.Ordinal)
                .ToArray();
            return versions.Length > 0
                ? $"{message} Available versions: {string.Join(", ", versions)}."
                : message + " The registry has no versions of this faceplate type.";
        }

        private VciFaceplateLink Embed(FaceplateEntry entry)
        {
            if (_embedded.TryGetValue(entry.ContentHash, out var existing))
                return existing;
            var index = (_references.Count + 1).ToString("D4", CultureInfo.InvariantCulture);
            var folder = $"faceplates/{index}/{entry.ContentHash}";
            var definition = $"{folder}/definition.json";
            var assets = new List<string>();
            foreach (var source in entry.Files)
            {
                var isDefinition = source.RelativePath == FaceplateEntry.DefinitionPath;
                if (
                    !isDefinition
                    && !source.RelativePath.StartsWith("graphics/", StringComparison.Ordinal)
                )
                {
                    continue;
                }
                var path = $"{folder}/{source.RelativePath}";
                if (isDefinition)
                {
                    CheckJsonSize(path, source.Content.Length);
                    try
                    {
                        using var document = FaceplatePackage.Parse(source.Content);
                        FaceplateDefinitionContract.Validate(document.RootElement);
                    }
                    catch (Exception exception) when (exception is IOException or JsonException)
                    {
                        throw new IOException(
                            $"Faceplate '{entry.ContainedType}' (registry content {entry.ContentHash}) cannot be published. {exception.Message} Reimport a valid definition and choose it in the registry.",
                            exception
                        );
                    }
                    budget.AddProjection(path, source.Content.Length);
                }
                using var file = CreateFile(stage, path);
                file.Write(source.Content.Span);
                if (!isDefinition)
                {
                    assets.Add(path);
                }
            }
            if (!File.Exists(Path.Combine(stage, definition)))
            {
                throw new IOException(
                    $"Faceplate '{entry.ContainedType}' is missing its registry definition. Reimport a valid definition."
                );
            }
            var referenceIndex = _references.Count;
            _references.Add(
                new FaceplateReference(
                    entry.Type,
                    entry.Version,
                    entry.ContainedType,
                    entry.ContentHash,
                    entry.VersionGuid?.ToString(),
                    definition,
                    assets
                )
            );
            _missingGraphics += entry.MissingGraphics.Count;
            var link = new VciFaceplateLink("resolved", definition, entry.ContentHash);
            _embedded.Add(entry.ContentHash, link);
            if (plan?.Children(entry) is { Count: > 0 } children)
            {
                var references = children.Select(child =>
                {
                    var target = Embed(child.Entry);
                    return new FaceplateChildReference(
                        child.ItemId,
                        child.Entry.Type,
                        child.Entry.Version,
                        child.Entry.ContainedType,
                        child.Entry.ContentHash,
                        target.Path!
                    );
                }).ToArray();
                _references[referenceIndex] = _references[referenceIndex] with { Children = references };
            }
            if (plan?.ListRemappings(entry) is { Count: > 0 } remappings)
            {
                _references[referenceIndex] = _references[referenceIndex] with
                {
                    ListRemappings = remappings.Select(remapping => new FaceplateListRemapping(
                        remapping.Source.Kind == FaceplateDependencyKind.TextList ? "text" : "graphic",
                        new(remapping.Source),
                        new(remapping.Target)
                    )).ToArray(),
                };
            }
            return link;
        }
    }
}
