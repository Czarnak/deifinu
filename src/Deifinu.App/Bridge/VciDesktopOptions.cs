using Deifinu.Core.Graphics;

namespace Deifinu.App.Bridge;

public sealed record VciDesktopOptions(
    Func<string?> PickRegistryFolder,
    Func<string?> PickCaptureFolder,
    Func<string?> PickArchivePath,
    string? DefaultRegistryFile = null,
    Func<string?>? PickCompiledGraphicsFolder = null,
    Rdf2XmlDecoder? CompiledGraphicsDecoder = null
);
