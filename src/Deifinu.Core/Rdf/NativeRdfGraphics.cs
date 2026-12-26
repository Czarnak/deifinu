using System.Globalization;
using System.Xml;
using Deifinu.Core.Faceplates;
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
        var export = await ExportAsync(adapter, budget, selection, [], cancellationToken)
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
        FaceplateRegistry? registry,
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
        var export = await ExportAsync(adapter, budget, selection, packages, cancellationToken)
            .ConfigureAwait(false);
        await selection.VerifyUnchangedAsync(cancellationToken).ConfigureAwait(false);
        var (gaps, faceplates) = NativeRdfDependencies.ResolveForBundle(
            packages,
            selected,
            export,
            registry
        );
        return export with
        {
            RequiredGaps = gaps,
            Faceplates = faceplates,
            VerifyInputs = selection.VerifyUnchangedAsync,
        };
    }

    internal static async Task<CompiledGraphicsExport> ExportAsync(
        CompiledRdfAdapter adapter,
        RdfReadBudget budget,
        NativeRdfSelection selection,
        IReadOnlyList<VciScreenPackage> packages,
        CancellationToken cancellationToken
    )
    {
        var device = selection.Device;
        var graphics = await ReadGraphicsAsync(
                adapter,
                budget,
                selection,
                packages,
                cancellationToken
            )
            .ConfigureAwait(false);
        var read = await adapter
            .ReadAsync(
                new(selection.SavedDirectory, RdfFeature.Lists)
                {
                    Budget = budget,
                    Device = device,
                },
                cancellationToken
            )
            .ConfigureAwait(false);
        var export = NativeRdfLists.Attach(graphics, device, read, cancellationToken);
        return export with
        {
            ResourceSystemId = device.ResourceSystemId,
            Report = export.Report with
            {
                Identity = selection.IdentityLabel,
                Freshness = selection.FreshnessLabel,
                SavedContentId = selection.Snapshot.SavedContentId(selection.SavedDirectory),
            },
            InventoryDiagnostics = export
                .InventoryDiagnostics.Concat(
                    selection.Diagnostics.Select(issue => new VciDiagnostic(
                        issue.Code,
                        GraphicsIndex.RelativePath,
                        issue.Message
                    ))
                )
                .ToArray(),
        };
    }

    private static async Task<CompiledGraphicsExport> ReadGraphicsAsync(
        CompiledRdfAdapter adapter,
        RdfReadBudget budget,
        NativeRdfSelection selection,
        IReadOnlyList<VciScreenPackage> packages,
        CancellationToken cancellationToken
    )
    {
        var device = selection.Device;
        var source = new GraphicsSource("compiled", device.Name, device.CompiledAt, "Native RDF");
        var files = ImageLibraryFiles.Discover(selection.SavedDirectory, inspectEmptyFiles: true);
        if (
            files.NeutralPath is not { } neutral
            || device.GraphicCollectionId is not { } collection
        )
        {
            return Unavailable(
                "The selected compile has no uniquely identified neutral image library."
            );
        }
        var library = await ReadLibraryAsync(adapter, neutral, budget, cancellationToken)
            .ConfigureAwait(false);
        if (library is null)
            return Unavailable("The selected compile's neutral image library is unreadable.");
        RequireCollection(library, collection);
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
        var localizedIds = new HashSet<int>();
        var unknownLocalizedIds = false;
        foreach (var languagePath in files.LanguagePaths)
        {
            budget.Check();
            var localized = await ReadLibraryAsync(adapter, languagePath, budget, cancellationToken)
                .ConfigureAwait(false);
            if (localized is null)
            {
                diagnostics.Add(
                    new("invalid-image-locale", "A localized image library is unreadable.")
                );
                unknownLocalizedIds = true;
                continue;
            }
            RequireCollection(localized, collection);
            if (!locales.Add(localized.LocaleId))
                throw new InvalidDataException("Multiple image libraries use the same locale ID.");
            RequireLocaleHeader(languagePath, localized);
            foreach (var entry in localized.Entries)
                localizedIds.Add(entry.Id);
        }
        foreach (var id in localizedIds.Order())
        {
            diagnostics.Add(
                new("unsupported-image-locale", "This graphic has unsupported localized data.", id)
            );
        }
        // Join against the complete library so exclusions retain the name even if an
        // unrelated unnamed graphic can generate the same key.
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
        images.RemoveAll(image => unknownLocalizedIds || localizedIds.Contains(image.Id));
        var collidingKeys = images
            .GroupBy(
                image =>
                    GraphicsIndex.Key(
                        image.Id,
                        joined.Names.GetValueOrDefault(image.Id)
                    ),
                StringComparer.Ordinal
            )
            .Where(group => group.Count() > 1)
            .Select(group => group.Key)
            .ToHashSet(StringComparer.Ordinal);
        foreach (var key in collidingKeys)
            diagnostics.Add(
                new(
                    "graphic-name-conflict",
                    "Compiled graphics share a renderer key.",
                    GraphicName: key
                )
            );
        images.RemoveAll(image =>
            collidingKeys.Contains(
                GraphicsIndex.Key(
                    image.Id,
                    joined.Names.GetValueOrDefault(image.Id)
                )
            )
        );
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
        return CompiledGraphicsExport.Build(
            source,
            images,
            joined.Names,
            indexDiagnostics,
            library.Entries.Count - images.Count,
            truncated: false
        );
        CompiledGraphicsExport Unavailable(string message) =>
            CompiledGraphicsExport.Build(
                source,
                [],
                new Dictionary<int, string>(),
                [new("graphic-library-unavailable", message)],
                0,
                truncated: false
            ) with
            {
                OmitGraphicsIndex = true,
            };
    }

    private static async Task<RdfGraphicsLibrary?> ReadLibraryAsync(
        CompiledRdfAdapter adapter,
        string path,
        RdfReadBudget budget,
        CancellationToken cancellationToken
    )
    {
        try
        {
            var read = await adapter
                .ReadAsync(new(path, RdfFeature.Graphics) { Budget = budget }, cancellationToken)
                .ConfigureAwait(false);
            return read.GraphicsLibrary;
        }
        catch (InvalidDataException)
        {
            // The input fingerprint still invalidates the run if the read observed a file change.
            return null;
        }
    }

    private static void RequireCollection(RdfGraphicsLibrary library, int collection)
    {
        if (library.CollectionId != collection)
            throw new InvalidDataException(
                "The image library belongs to a different graphic collection."
            );
    }

    private static void RequireLocaleHeader(string path, RdfGraphicsLibrary library)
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
    }
}
