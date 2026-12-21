using System.Globalization;
using System.Xml;
using Deifinu.Core.Graphics;
using Deifinu.Core.Vci;
using Deifinu.Rdf;

namespace Deifinu.Core.Rdf;

internal static class NativeRdfGraphics
{
    public static async Task<CompiledGraphicsExport> ProbeAsync(
        string path,
        CancellationToken cancellationToken = default
    )
    {
        var budget = new RdfReadBudget(cancellationToken);
        var adapter = new CompiledRdfAdapter(new RdfNativeReader());
        var selection = await NativeRdfSelection
            .ProbeAsync(adapter, path, cancellationToken, budget)
            .ConfigureAwait(false);
        var export = await ExportAsync(adapter, budget, selection, [], [], cancellationToken)
            .ConfigureAwait(false);
        await selection.VerifyUnchangedAsync(cancellationToken).ConfigureAwait(false);
        return export;
    }

    public static async Task<CompiledGraphicsExport> ReadAsync(
        VciCompiledGraphicsOptions options,
        IReadOnlyList<VciScreenPackage> packages,
        IReadOnlyList<VciScreenPackage> selected,
        IReadOnlyList<string> screenNames,
        DateTimeOffset? exportedAt,
        NativeRdfExpectedIdentity? expectedIdentity,
        CancellationToken cancellationToken
    )
    {
        var budget = new RdfReadBudget(cancellationToken);
        var adapter = new CompiledRdfAdapter(new RdfNativeReader());
        var selection = await NativeRdfSelection
            .LocateAsync(
                adapter,
                options.InputPath,
                screenNames,
                expectedIdentity,
                options.ConfirmUnverified,
                exportedAt,
                cancellationToken,
                budget
            )
            .ConfigureAwait(false)
            ?? throw new InvalidDataException("Choose a Saved compile for compiled graphics.");
        var export = await ExportAsync(
                adapter,
                budget,
                selection,
                packages,
                selected,
                cancellationToken
            )
            .ConfigureAwait(false);
        await selection.VerifyUnchangedAsync(cancellationToken).ConfigureAwait(false);
        return export with { VerifyInputs = selection.VerifyUnchangedAsync };
    }

    private static async Task<CompiledGraphicsExport> ExportAsync(
        CompiledRdfAdapter adapter,
        RdfReadBudget budget,
        NativeRdfSelection selection,
        IReadOnlyList<VciScreenPackage> packages,
        IReadOnlyList<VciScreenPackage> selected,
        CancellationToken cancellationToken
    )
    {
        var device = selection.Device;
        var collection = device.GraphicCollectionId
            ?? throw new InvalidDataException(
                "The selected compile has no unique graphic collection."
            );
        var files = ImageLibraryFiles.Discover(selection.SavedDirectory, inspectEmptyFiles: true);
        var neutral = files.NeutralPath
            ?? throw new InvalidDataException("The selected compile has no neutral image library.");
        var library = await ReadLibraryAsync(
                adapter,
                neutral,
                collection,
                budget,
                cancellationToken
            )
            .ConfigureAwait(false);
        if (library.LocaleId != RdfGraphicsLibrary.NeutralLocaleId)
            throw new InvalidDataException("The neutral image library has a different locale ID.");

        var images = new List<DecodedGraphic>();
        var diagnostics = new List<GraphicsDiagnostic>();
        long expandedBytes = 0;
        foreach (var entry in library.Entries)
        {
            budget.Check();
            var format = entry.FormatCode switch
            {
                RdfGraphicsLibrary.PngFormatCode => "png",
                RdfGraphicsLibrary.SvgFormatCode => "svg",
                _ => null,
            };
            if (format is null || !entry.HasSupportedPayload)
            {
                diagnostics.Add(
                    new(
                        "unsupported-graphic",
                        "The compiled graphic format or payload is unsupported.",
                        entry.Id
                    )
                );
                continue;
            }

            var imageLimit = Math.Min(
                ImageLibraryDecoder.DefaultMaximumImageBytes,
                ImageLibraryDecoder.DefaultMaximumTotalImageBytes - expandedBytes
            );
            try
            {
                var image = ImageLibraryDecoder.ValidateGraphic(
                    entry.Id,
                    format,
                    entry.Bytes.ToArray(),
                    (int)imageLimit,
                    cancellationToken,
                    allowGzip: format == "svg"
                );
                images.Add(image);
                expandedBytes += image.Data.Length;
            }
            catch (Exception exception) when (exception is InvalidDataException or XmlException)
            {
                diagnostics.Add(new("invalid-graphic", exception.Message, entry.Id));
            }
        }

        var locales = new HashSet<uint> { RdfGraphicsLibrary.NeutralLocaleId };
        foreach (var languagePath in files.LanguagePaths)
        {
            budget.Check();
            var localized = await ReadLibraryAsync(
                    adapter,
                    languagePath,
                    collection,
                    budget,
                    cancellationToken
                )
                .ConfigureAwait(false);
            if (!locales.Add(localized.LocaleId))
                throw new InvalidDataException("Multiple image libraries use the same locale ID.");
            InspectLocale(languagePath, localized, diagnostics);
        }

        var compiled = new CompiledHmiDevice(
            selection.SavedDirectory,
            device.Name,
            device.CompiledAt,
            device.Screens ?? new Dictionary<int, string>()
        )
        {
            GraphicCollectionId = collection,
            GraphicNames = device
                .ElementNames.Where(pair => pair.Key.CollectionId == collection)
                .Select(pair => new CompiledGraphicName(pair.Key.ElementId, pair.Value))
                .ToArray(),
        };
        var ids = library.Entries.Select(entry => entry.Id).ToHashSet();
        var joined = await RdfGraphicNameJoin
            .Create(budget)
            .JoinAsync(compiled, packages, ids, cancellationToken)
            .ConfigureAwait(false);
        budget.Check();
        diagnostics.AddRange(joined.Diagnostics);
        var indexDiagnostics = diagnostics
            .Select(issue => new GraphicsIndexDiagnostic(
                issue.Code,
                issue.Message,
                issue.Id,
                issue.GraphicName
                    ?? (issue.Id is { } id ? joined.Names.GetValueOrDefault(id) : null)
            ))
            .Concat(
                selection.Diagnostics.Select(issue => new GraphicsIndexDiagnostic(
                    issue.Code,
                    issue.Message
                ))
            )
            .ToArray();
        var export = CompiledGraphicsExport.Build(
            new("compiled", device.Name, device.CompiledAt, "Native RDF"),
            images,
            joined.Names,
            indexDiagnostics,
            library.Entries.Count - images.Count,
            truncated: false
        );
        RequireSelectedGraphics(selected, export.Index);
        return export with
        {
            Report = export.Report with
            {
                Identity = selection.IdentityLabel,
                Freshness = selection.FreshnessLabel,
            },
            InventoryDiagnostics = selection
                .Diagnostics.Select(issue => new VciDiagnostic(
                    issue.Code,
                    GraphicsIndex.RelativePath,
                    issue.Message
                ))
                .ToArray(),
        };
    }

    private static async Task<RdfGraphicsLibrary> ReadLibraryAsync(
        CompiledRdfAdapter adapter,
        string path,
        int collection,
        RdfReadBudget budget,
        CancellationToken cancellationToken
    )
    {
        var read = await adapter
            .ReadAsync(new(path, RdfFeature.Graphics) { Budget = budget }, cancellationToken)
            .ConfigureAwait(false);
        var library = read.GraphicsLibrary
            ?? throw new InvalidDataException("The image library could not be decoded.");
        if (library.CollectionId != collection)
            throw new InvalidDataException(
                "The image library belongs to a different graphic collection."
            );
        return library;
    }

    private static void InspectLocale(
        string path,
        RdfGraphicsLibrary library,
        ICollection<GraphicsDiagnostic> diagnostics
    )
    {
        const string prefix = "imageLibrary_";
        var stem = Path.GetFileNameWithoutExtension(path);
        if (
            !uint.TryParse(
                stem.AsSpan(prefix.Length),
                NumberStyles.None,
                CultureInfo.InvariantCulture,
                out var locale
            )
            || library.LocaleId != locale
        )
            throw new InvalidDataException(
                "An image library header does not match the file's locale ID."
            );
        if (library.Entries.Count != 0)
            diagnostics.Add(
                new(
                    "unsupported-image-locale",
                    $"Localized graphic data for locale {locale} is unavailable."
                )
            );
    }

    private static void RequireSelectedGraphics(
        IReadOnlyList<VciScreenPackage> selected,
        GraphicsIndex index
    )
    {
        var keys = index
            .Graphics.Select(entry => CompiledGraphicsExport.GraphicKey(entry.Id, entry.Name))
            .ToHashSet(StringComparer.Ordinal);
        foreach (var issue in index.Diagnostics ?? [])
        {
            if (issue.Code == "graphic-name-conflict" && issue.Name is { } name)
                keys.Remove(name);
        }
        var missing = new List<string>();
        foreach (var package in selected)
        {
            if (VciGraphicReferences.Read(package) is not { } references)
                continue;
            foreach (
                var name in references
                    .Static.Select(item => item.Name)
                    .Concat(
                        references.Converters.SelectMany(item =>
                            item.Entries.Prepend(item.Default).OfType<string>()
                        )
                    )
                    .Distinct(StringComparer.Ordinal)
                    .Where(name => !keys.Contains(name))
            )
            {
                missing.Add($"{references.ScreenName}: {name}");
            }
        }
        if (missing.Count > 0)
        {
            throw new InvalidDataException(
                "The Saved compile has unavailable graphics required by the selected screens: "
                    + string.Join(", ", missing.Take(10))
                    + (missing.Count > 10 ? $" and {missing.Count - 10} more." : ".")
            );
        }
    }
}
