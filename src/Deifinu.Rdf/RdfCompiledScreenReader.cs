namespace Deifinu.Rdf;

internal sealed record RdfCompiledScreenProperty(uint Id, RdfCompiledValue Value, string? OptionalName);

internal sealed record RdfCompiledScreenItem(
    uint TypeId,
    byte Flags,
    uint ElementId,
    IReadOnlyList<RdfCompiledScreenProperty> Properties
);

internal sealed record RdfCompiledScreenPart(
    uint ParentItemId,
    uint ParentPropertyId,
    string? ParentPropertyName,
    RdfCompiledScreenItem Item
);

internal sealed record RdfCompiledFaceplateVisual(
    IReadOnlyList<RdfCompiledScreenItem> Items,
    IReadOnlyList<RdfCompiledScreenPart> Parts
);

internal static class RdfCompiledScreenReader
{
    internal const uint ScreenCatalog = 273;
    internal const uint ItemsCatalog = 274;
    internal const uint PartsCatalog = 288;
    internal const uint NameProperty = 2;
    private const uint ContainedItemsProperty = 135;
    private const uint GroupType = 6000;
    private const uint ScreenType = 20001;
    private const int MaximumRecords = 65_536;
    private const int MaximumProperties = 4_096;

    internal static RdfFaceplate Read(
        RdfCatalogFile file,
        string type,
        string version,
        CancellationToken cancellationToken,
        uint? expectedObjectId = null
    )
    {
        var screen = file.RequireRoot(ScreenCatalog);
        if (expectedObjectId is { } objectId && screen.Key.InstanceId != objectId)
        {
            throw new InvalidDataException("The compiled screen instance ID does not match the Saved faceplate identification.");
        }
        var visual = ReadVisual(screen, cancellationToken);
        var name = visual.Items[0].Properties.FirstOrDefault(property =>
            property.Id == NameProperty && property.OptionalName is null);
        var compiledName = type + "_V_" + version.Replace('.', '_');
        if (name?.Value.Value is not RdfFaceplateValue.Text rootName ||
            !string.Equals(rootName.Value, compiledName, StringComparison.Ordinal))
        {
            throw new InvalidDataException("The compiled screen name does not match the requested faceplate type and version.");
        }

        return new(type, version)
        {
            Visual = visual,
            InterfaceData = RdfFaceplateInterfaceReader.Read(file, screen),
            Dynamics = RdfFaceplateDynamics.Read(screen),
            Events = RdfCompiledScreenScripts.ReadEvents(screen),
            ScriptModules = RdfCompiledScreenScripts.ReadModules(screen),
            Diagnostics = screen.Children.Keys
                .Where(key => key.CatalogId is not (ItemsCatalog or PartsCatalog or 275 or 276 or 277 or 293 or 336))
                .OrderBy(key => key.CatalogId)
                .ThenBy(key => key.InstanceId)
                .Select(key => new RdfDiagnostic(
                    RdfDiagnosticSeverity.Warning,
                    "rdf-screen-catalog-unmapped",
                    $"Compiled screen catalog {key.CatalogId} has no faceplate mapping."
                ))
                .ToArray(),
        };
    }

    internal static RdfCompiledFaceplateVisual ReadVisual(
        RdfCatalogRecord screen,
        CancellationToken cancellationToken
    )
    {
        cancellationToken.ThrowIfCancellationRequested();
        var ids = new HashSet<uint>();
        var itemReader = screen.RequireChild(ItemsCatalog).PayloadReader();
        var items = new RdfCompiledScreenItem[itemReader.ReadCount(MaximumRecords, 13)];
        for (var index = 0; index < items.Length; index++)
        {
            items[index] = ReadItem(itemReader, ids);
        }
        itemReader.RequireEnd();
        if (items.Length == 0 || items[0] is not { TypeId: ScreenType, ElementId: 0 } ||
            items.Skip(1).Any(item => item.TypeId == ScreenType))
        {
            throw new InvalidDataException("The compiled faceplate has no unique screen root.");
        }

        var partReader = screen.RequireChild(PartsCatalog).PayloadReader();
        var parts = new RdfCompiledScreenPart[partReader.ReadCount(MaximumRecords, 22)];
        for (var index = 0; index < parts.Length; index++)
        {
            parts[index] = new(
                partReader.ReadUInt32(),
                partReader.ReadUInt32(),
                RdfCompiledScreenValues.ReadOptionalName(partReader),
                ReadItem(partReader, ids)
            );
        }
        partReader.RequireEnd();

        ValidateParents(parts, ids, cancellationToken);
        ValidateGroups(items, cancellationToken);
        return new(Array.AsReadOnly(items), Array.AsReadOnly(parts));
    }

    private static RdfCompiledScreenItem ReadItem(RdfBinaryReader reader, HashSet<uint> ids)
    {
        var type = reader.ReadUInt32();
        var flags = reader.ReadByte();
        var id = reader.ReadUInt32();
        if (!ids.Add(id))
        {
            throw new InvalidDataException($"Duplicate compiled screen element ID {id}.");
        }

        var properties = new RdfCompiledScreenProperty[reader.ReadCount(MaximumProperties, 6)];
        var propertyIds = new HashSet<(uint, string?)>();
        for (var index = 0; index < properties.Length; index++)
        {
            var property = reader.ReadUInt32();
            var value = RdfCompiledScreenValues.ReadValue(reader);
            var name = RdfCompiledScreenValues.ReadOptionalName(reader);
            if (!propertyIds.Add((property, name)))
            {
                throw new InvalidDataException($"Duplicate compiled screen property {property} on element {id}.");
            }
            properties[index] = new(property, value, name);
        }
        return new(type, flags, id, Array.AsReadOnly(properties));
    }

    private static void ValidateParents(
        IReadOnlyList<RdfCompiledScreenPart> parts,
        IReadOnlySet<uint> itemIds,
        CancellationToken cancellationToken
    )
    {
        var parents = new Dictionary<uint, uint>(parts.Count);
        foreach (var part in parts)
        {
            cancellationToken.ThrowIfCancellationRequested();
            if (!itemIds.Contains(part.ParentItemId))
            {
                throw new InvalidDataException($"Compiled screen part {part.Item.ElementId} has an unknown parent.");
            }
            parents.Add(part.Item.ElementId, part.ParentItemId);
        }
        ValidateParentDepth(parents, cancellationToken);
    }

    private static void ValidateGroups(
        IReadOnlyList<RdfCompiledScreenItem> items,
        CancellationToken cancellationToken
    )
    {
        var itemIds = items.Skip(1).Select(item => item.ElementId).ToHashSet();
        var parents = new Dictionary<uint, uint>();
        foreach (var item in items)
        {
            cancellationToken.ThrowIfCancellationRequested();
            foreach (var property in item.Properties)
            {
                if (property.Id != ContainedItemsProperty)
                {
                    continue;
                }
                if (item.TypeId != GroupType || property.Value is not { Type: 40, Value: RdfFaceplateValue.Array children })
                {
                    throw new InvalidDataException("A compiled screen group uses an unsupported child list.");
                }
                foreach (var child in children.Values)
                {
                    if (child is not RdfFaceplateValue.Integer number ||
                        !itemIds.Contains((uint)number.Value) ||
                        !parents.TryAdd((uint)number.Value, item.ElementId))
                    {
                        throw new InvalidDataException("A compiled screen group has an unknown or duplicate child.");
                    }
                }
            }
        }
        ValidateParentDepth(parents, cancellationToken);
    }

    private static void ValidateParentDepth(
        IReadOnlyDictionary<uint, uint> parents,
        CancellationToken cancellationToken
    )
    {
        foreach (var element in parents.Keys)
        {
            cancellationToken.ThrowIfCancellationRequested();
            var current = element;
            var depth = 0;
            while (parents.TryGetValue(current, out current))
            {
                if (++depth > RdfReadBudget.MaxDepth)
                {
                    throw new InvalidDataException("The compiled screen hierarchy is cyclic or exceeds its nesting limit.");
                }
            }
        }
    }
}
