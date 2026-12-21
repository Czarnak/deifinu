namespace Deifinu.Core.Graphics;

public sealed record CompiledHmiDevice(
    string SavedDirectory,
    string Device,
    DateTimeOffset? CompiledAt,
    IReadOnlyDictionary<int, string> Screens
)
{
    public IReadOnlyList<CompiledGraphicName> GraphicNames { get; init; } = [];

    /// <summary>
    /// True when the device's <c>Context</c> folder holds a compile that was never saved: a file that is not in
    /// <c>Saved</c> or differs from it. TIA Portal leaves it behind when it closes without saving, so it may be
    /// discarded work; only <c>Saved</c> is read. Right after a compile with nothing changed, Context equals Saved
    /// apart from <c>config/config.levelDelta</c>, which does not count (live-Openness Q63).
    /// </summary>
    public bool HasUnsavedCompile { get; init; }

    /// <summary>The object ID of the device's GraphicCollection, which differs between devices.</summary>
    public int GraphicCollectionId { get; init; } = DefaultGraphicCollectionId;

    // The ID found on a PC Runtime device; used unless the identification lists exactly one GraphicLibrary.
    internal const int DefaultGraphicCollectionId = 257;
    internal IReadOnlyList<CompiledElementName> ElementNames { get; init; } = [];

    public string ScreenPath(int id) =>
        Path.Combine(SavedDirectory, "screens", FormattableString.Invariant($"screen_{id}.rdf"));
}

public sealed record CompiledGraphicName(int Id, string Name);

internal sealed record CompiledElementName(int ObjectId, int ElementId, string Name);
