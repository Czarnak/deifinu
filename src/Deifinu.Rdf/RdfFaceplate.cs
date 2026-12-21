namespace Deifinu.Rdf;

internal sealed record RdfFaceplate(
    string Type,
    string Version,
    RdfFaceplateElement? Faceplate = null,
    IReadOnlyList<RdfFaceplateElement>? ScreenItems = null,
    IReadOnlyList<RdfFaceplateNamedEntry>? Interface = null,
    IReadOnlyList<RdfFaceplateNamedEntry>? LocalTags = null
)
{
    internal RdfCompiledFaceplateVisual? Visual { get; init; }
    internal RdfFaceplateInterfaceData? InterfaceData { get; init; }
    internal RdfFaceplateDynamics? Dynamics { get; init; }
    internal IReadOnlyList<RdfCompiledScreenEvent>? Events { get; init; }
    internal IReadOnlyList<RdfCompiledScriptModule>? ScriptModules { get; init; }
    internal IReadOnlyList<RdfDiagnostic> Diagnostics { get; init; } = [];
}

internal sealed record RdfFaceplateElement(
    string? Type = null,
    long? ElementId = null,
    IReadOnlyDictionary<string, RdfFaceplateValue?>? Properties = null
);

internal sealed record RdfFaceplateNamedEntry(string? Name = null, string? DataType = null);

internal abstract record RdfFaceplateValue
{
    private RdfFaceplateValue() { }

    internal sealed record Boolean(bool Value) : RdfFaceplateValue;

    internal sealed record Integer(long Value) : RdfFaceplateValue;

    internal sealed record Number(double Value) : RdfFaceplateValue;

    internal sealed record Text(string Value) : RdfFaceplateValue;
    internal sealed record Reference(RdfCompiledId Id) : RdfFaceplateValue;

    internal sealed record Array(IReadOnlyList<RdfFaceplateValue?> Values) : RdfFaceplateValue;

    internal sealed record Object(IReadOnlyDictionary<string, RdfFaceplateValue?> Members)
        : RdfFaceplateValue;
}
