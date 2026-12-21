namespace Deifinu.Rdf;

internal static class RdfListLibrary
{
    internal const int TextCatalog = 514;
    internal const int GraphicCatalog = 521;
    internal const string TextPath = "general/textListLibrary.rdf";
    internal const string GraphicPath = "graphics/graphicListLibrary.rdf";

    internal static async Task<RdfReadResult> ReadSavedAsync(
        string directory,
        RdfDeviceIdentity device,
        RdfReadBudget budget
    )
    {
        var diagnostics = new List<RdfDiagnostic>();
        var textLists = await ReadListsAsync(directory, RdfListKind.Text, diagnostics, budget)
            .ConfigureAwait(false);
        var graphicLists = await ReadListsAsync(directory, RdfListKind.Graphic, diagnostics, budget)
            .ConfigureAwait(false);
        var collections = textLists.Select(list => list.ResourceCollection).ToHashSet();
        var texts = await RdfTextResources
            .ReadAsync(Path.Combine(directory, "general"), collections, budget)
            .ConfigureAwait(false);

        var lists = new List<RdfResourceList>();
        foreach (var list in textLists.Concat(graphicLists))
        {
            budget.Check();
            if (Resolve(list, device, texts, diagnostics, budget) is { } resolved)
            {
                lists.Add(resolved);
            }
        }
        return new(
            new(
                device,
                [
                    new(TextCatalog, "text-lists", textLists.Count),
                    new(GraphicCatalog, "graphic-lists", graphicLists.Count),
                ],
                Lists: lists
            ),
            diagnostics
        );
    }

    private static async Task<IReadOnlyList<ListRecord>> ReadListsAsync(
        string directory,
        RdfListKind kind,
        List<RdfDiagnostic> diagnostics,
        RdfReadBudget budget
    )
    {
        var path = Path.Combine(directory, kind == RdfListKind.Text ? TextPath : GraphicPath);
        if (!File.Exists(path))
        {
            budget.VerifyMissing?.Invoke(path);
            return [];
        }

        var bytes = await budget.ReadFileAsync(path).ConfigureAwait(false);
        var parsed = new List<ListRecord>();
        try
        {
            var file = RdfCatalogFile.Parse(bytes, budget);
            var catalogId = CatalogId(kind);
            if (file.Roots.Keys.Any(key => key.CatalogId != (uint)catalogId))
            {
                throw new InvalidDataException(
                    "The RDF list file contains an unexpected root catalog."
                );
            }
            foreach (var collection in file.Roots.Values)
            {
                ReadCollection(collection, kind, parsed, diagnostics);
            }
        }
        catch (InvalidDataException exception)
        {
            diagnostics.Add(Diagnostic(kind, "list-catalog-invalid", exception.Message));
        }
        return parsed;
    }

    private static void ReadCollection(
        RdfCatalogRecord catalog,
        RdfListKind kind,
        List<ListRecord> parsed,
        List<RdfDiagnostic> diagnostics
    )
    {
        int? collection = null;
        try
        {
            collection = ReadId(catalog.Key.InstanceId);
            var table = catalog.PayloadReader();
            if (table.ReadUInt32() != RdfTextResources.RecordMetadata)
            {
                throw new InvalidDataException(
                    "The RDF list collection uses unsupported metadata."
                );
            }
            var count = table.ReadCount(RdfReadBudget.MaxTableEntries, minimumRecordSize: 26);
            var ids = new HashSet<int>();
            var duplicates = new HashSet<int>();
            var records = new List<ListRecord>();
            for (var index = 0; index < count; index++)
            {
                var row = table.ReadFrame();
                int? id = null;
                try
                {
                    id = ReadId(row.ReadUInt32());
                    if (!ids.Add(id.Value))
                    {
                        duplicates.Add(id.Value);
                        diagnostics.Add(
                            Diagnostic(
                                kind,
                                "list-id-duplicate",
                                "An RDF list ID is repeated in its collection.",
                                collection,
                                id
                            )
                        );
                        continue;
                    }
                    records.Add(ReadList(row, kind, collection.Value, id.Value));
                }
                catch (InvalidDataException exception)
                {
                    diagnostics.Add(
                        Diagnostic(kind, "list-record-invalid", exception.Message, collection, id)
                    );
                }
            }
            table.RequireEnd();
            parsed.AddRange(records.Where(record => !duplicates.Contains(record.Id)));
        }
        catch (InvalidDataException exception)
        {
            diagnostics.Add(
                Diagnostic(kind, "list-collection-invalid", exception.Message, collection)
            );
        }
    }

    private static ListRecord ReadList(
        RdfBinaryReader row,
        RdfListKind kind,
        int collection,
        int id
    )
    {
        var resourceCollection = ReadId(row.ReadUInt32());
        if (row.ReadBytes(5).Span.IndexOfAnyExcept((byte)0) >= 0)
        {
            throw new InvalidDataException("The RDF list uses unsupported header flags.");
        }
        var mode = row.ReadByte() switch
        {
            0 => RdfListMode.Value,
            1 when kind == RdfListKind.Text => RdfListMode.BitNumber,
            2 when kind == RdfListKind.Text => RdfListMode.Bit,
            _ => throw new InvalidDataException("The RDF list uses an unsupported mode."),
        };
        if (
            row.ReadBytes(3).Span.IndexOfAnyExcept((byte)0) >= 0
            || row.ReadUInt32() != row.Remaining
        )
        {
            throw new InvalidDataException("The RDF list row block has invalid bounds or flags.");
        }
        var count = row.ReadCount(RdfReadBudget.MaxTableEntries, minimumRecordSize: 10);
        var entries = new List<ListSlot>(count);
        ListSlot? fallback = null;
        for (var index = 0; index < count; index++)
        {
            row.ReadUInt32(); // The entry ID has no lookup role within a list.
            var flags = row.ReadByte();
            var resource = ReadId(row.ReadUInt32());
            switch (flags)
            {
                case 0:
                    entries.Add(new(resource, Value: row.ReadInt32()));
                    break;
                case 1 when mode == RdfListMode.Value:
                    var alternate = row.ReadInt32();
                    var from = row.ReadInt32();
                    var to = row.ReadInt32();
                    // The observed compiler emits the lower bound in both fields.
                    // Their distinct meanings have yet to be verified on a divergent range.
                    if (alternate != from || from > to)
                    {
                        throw new InvalidDataException(
                            "The RDF list range is inverted or has an ambiguous lower bound."
                        );
                    }
                    entries.Add(new(resource, From: from, To: to));
                    break;
                case 128 when fallback is null:
                    fallback = new(resource);
                    break;
                case 128:
                    throw new InvalidDataException("The RDF list has more than one default row.");
                default:
                    throw new InvalidDataException(
                        "The RDF list contains an unsupported row type."
                    );
            }
            if (row.ReadByte() != 0)
            {
                throw new InvalidDataException("The RDF list row uses unsupported trailing flags.");
            }
        }
        row.RequireEnd();
        return new(collection, id, resourceCollection, kind, mode, entries, fallback);
    }

    private static RdfResourceList? Resolve(
        ListRecord list,
        RdfDeviceIdentity device,
        RdfTextResources texts,
        List<RdfDiagnostic> diagnostics,
        RdfReadBudget budget
    )
    {
        RdfListEntry? fallback = null;
        var entries = new List<RdfListEntry>(list.Entries.Count);
        foreach (var slot in list.Entries)
        {
            if (ResolveSlot(slot) is not { } entry)
            {
                return null;
            }
            entries.Add(entry);
        }
        if (list.Default is { } defaultSlot)
        {
            fallback = ResolveSlot(defaultSlot);
            if (fallback is null)
            {
                return null;
            }
        }
        var name = device.ElementNames.GetValueOrDefault((list.Collection, list.Id))
            ?? string.Empty;
        return new(list.Collection, list.Id, name, list.Kind, list.Mode, entries, fallback);

        RdfListEntry? ResolveSlot(ListSlot slot)
        {
            budget.Check();
            if (list.Kind == RdfListKind.Text)
            {
                if (
                    texts.TryGetTranslations(
                        list.ResourceCollection,
                        slot.Resource,
                        out var translation,
                        out var issue
                    )
                )
                {
                    return new(slot.Value, slot.From, slot.To, Text: translation);
                }
                diagnostics.Add(
                    Diagnostic(
                        list.Kind,
                        issue!,
                        "A referenced text entry has missing, unsupported or malformed translations.",
                        list.Collection,
                        list.Id
                    )
                );
                return null;
            }

            if (list.ResourceCollection != device.GraphicCollectionId)
            {
                diagnostics.Add(
                    Diagnostic(
                        list.Kind,
                        "list-image-collection",
                        "An RDF list references a graphic collection outside the Saved device.",
                        list.Collection,
                        list.Id
                    )
                );
                return null;
            }
            var graphic = device.ElementNames.GetValueOrDefault(
                (list.ResourceCollection, slot.Resource)
            );
            if (string.IsNullOrWhiteSpace(graphic))
            {
                graphic = FormattableString.Invariant($"graphic-{slot.Resource}");
            }
            return new(
                slot.Value,
                slot.From,
                slot.To,
                Graphic: graphic,
                GraphicId: slot.Resource,
                GraphicCollectionId: list.ResourceCollection
            );
        }
    }

    internal static int ReadId(uint value) =>
        value <= int.MaxValue
            ? (int)value
            : throw new InvalidDataException(
                "An RDF list resource identifier exceeds its supported range."
            );

    private static int CatalogId(RdfListKind kind) =>
        kind == RdfListKind.Text ? TextCatalog : GraphicCatalog;

    private static RdfDiagnostic Diagnostic(
        RdfListKind kind,
        string code,
        string message,
        int? collection = null,
        int? id = null
    ) =>
        new(
            RdfDiagnosticSeverity.Error,
            code,
            message,
            CatalogId(kind),
            id,
            CollectionId: collection,
            ListKind: kind
        );

    private sealed record ListRecord(
        int Collection,
        int Id,
        int ResourceCollection,
        RdfListKind Kind,
        RdfListMode Mode,
        IReadOnlyList<ListSlot> Entries,
        ListSlot? Default
    );

    private sealed record ListSlot(
        int Resource,
        int? Value = null,
        int? From = null,
        int? To = null
    );
}
