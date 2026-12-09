using YamlDotNet.RepresentationModel;

namespace Deifinu.Core.Vci;

public sealed record VciSource(
    string Path,
    ReadOnlyMemory<byte> Content,
    string? FormatVersion,
    bool DirectExport,
    YamlMappingNode? Document
);

public sealed record VciScreenPackage(
    string? DevicePath,
    VciSource Screen,
    VciSource? TextLibrary,
    VciSource? FontLibrary,
    VciSource? EventModule,
    VciSource? TriggerModule
);

public sealed record VciScriptPackage(VciSource Metadata, VciSource? Module);

public sealed record VciDiagnostic(string Code, string Path, string Message);

public sealed record VciInventory(
    int Devices,
    int Screens,
    int TextLibraries,
    int FontLibraries,
    int EventModules,
    int TriggerModules,
    int TagTables,
    int GlobalScripts
);

public sealed record VciWorkspace(
    string? Language,
    IReadOnlyList<string> DevicePaths,
    IReadOnlyList<VciScreenPackage> Screens,
    IReadOnlyList<VciSource> TagTables,
    IReadOnlyList<VciScriptPackage> GlobalScripts,
    IReadOnlyList<VciSource> Sources,
    IReadOnlyList<VciDiagnostic> Diagnostics
)
{
    public VciInventory Inventory =>
        new(
            DevicePaths.Count,
            Screens.Count,
            Screens.Count(screen => screen.TextLibrary is not null),
            Screens.Count(screen => screen.FontLibrary is not null),
            Screens.Count(screen => screen.EventModule is not null),
            Screens.Count(screen => screen.TriggerModule is not null),
            TagTables.Sum(file =>
                VciSourceReader.Mapping(file.Document, "TagTables")?.Children.Count ?? 0
            ),
            GlobalScripts.Count
        );
}
