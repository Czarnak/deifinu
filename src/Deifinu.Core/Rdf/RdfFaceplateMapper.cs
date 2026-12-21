using System.Text.Json;
using System.Text.Json.Serialization;
using Deifinu.Core.Faceplates;
using Deifinu.Rdf;

namespace Deifinu.Core.Rdf;

internal static class RdfFaceplateMapper
{
    private static readonly JsonSerializerOptions DefinitionJson = new(JsonSerializerDefaults.Web)
    {
        DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull,
    };

    internal static JsonElement Map(RdfFaceplate faceplate, CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();
        var compiledName = FaceplatePackage.ExpectedCompiledName(faceplate.Type, faceplate.Version)
            ?? throw new IOException("Definition lacks an exact type and version.");
        var definition = JsonSerializer.SerializeToElement(
            new
            {
                faceplate.Type,
                faceplate.Version,
                CompiledName = compiledName,
                Faceplate = faceplate.Faceplate is { } root
                    ? MapElement(root, cancellationToken)
                    : null,
                ScreenItems = MapEntries(
                    faceplate.ScreenItems,
                    item => MapElement(item, cancellationToken),
                    cancellationToken
                ),
                @interface = MapEntries(faceplate.Interface, MapNamedEntry, cancellationToken),
                LocalTags = MapEntries(faceplate.LocalTags, MapNamedEntry, cancellationToken),
            },
            DefinitionJson
        );
        cancellationToken.ThrowIfCancellationRequested();
        FaceplateDefinitionContract.Validate(definition);
        return definition;
    }

    private static object MapElement(
        RdfFaceplateElement element,
        CancellationToken cancellationToken
    ) =>
        new
        {
            element.Type,
            element.ElementId,
            Properties = element.Properties is { } properties
                ? MapProperties(properties, cancellationToken)
                : null,
        };

    private static object MapNamedEntry(RdfFaceplateNamedEntry entry) =>
        new { entry.Name, entry.DataType };

    private static object[]? MapEntries<T>(
        IReadOnlyList<T>? entries,
        Func<T, object> map,
        CancellationToken cancellationToken
    ) =>
        entries
            ?.Select(entry =>
            {
                cancellationToken.ThrowIfCancellationRequested();
                return map(entry);
            })
            .ToArray();

    private static Dictionary<string, object?> MapProperties(
        IReadOnlyDictionary<string, RdfFaceplateValue?> properties,
        CancellationToken cancellationToken
    ) => properties.ToDictionary(pair => pair.Key, pair => MapValue(pair.Value, cancellationToken));

    private static object? MapValue(RdfFaceplateValue? value, CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();
        return value switch
        {
            null => null,
            RdfFaceplateValue.Boolean boolean => boolean.Value,
            RdfFaceplateValue.Integer integer => integer.Value,
            RdfFaceplateValue.Number number => number.Value,
            RdfFaceplateValue.Text text => text.Value,
            RdfFaceplateValue.Array array => array
                .Values.Select(item => MapValue(item, cancellationToken))
                .ToArray(),
            RdfFaceplateValue.Object obj => MapProperties(obj.Members, cancellationToken),
            _ => throw new InvalidDataException("Unrecognized faceplate property value."),
        };
    }
}
