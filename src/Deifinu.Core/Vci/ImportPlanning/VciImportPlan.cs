using System.Security.Cryptography;
using System.Text.Json.Serialization;
using YamlDotNet.RepresentationModel;

namespace Deifinu.Core.Vci.ImportPlanning;

/// <summary>SHA-256 of every source stream in the package. A null companion was absent.</summary>
public sealed record VciImportFileHashes(
    string Screen,
    string? TextLibrary = null,
    string? FontLibrary = null,
    string? EventModule = null,
    string? TriggerModule = null
)
{
    public static string Digest(ReadOnlySpan<byte> bytes) =>
        Convert.ToHexStringLower(SHA256.HashData(bytes));
}

public sealed record VciImportFileVersion(string Path, string? Sha256);

public sealed record VciImportScreenStamp(
    string Name,
    string SourcePath,
    VciImportFileHashes Files,
    bool HasKnownUnexportedContent = false,
    bool HasNestedGroups = false
)
{
    public const string ScreenSuffix = ".screen.hmi.yml";
    public const string TextSuffix = ".screen.TextLibrary.hmi.yml";
    public const string FontSuffix = ".screen.FontLibrary.hmi.yml";
    public const string EventSuffix = ".screen.VirtualEventModule.hmi.js";
    public const string TriggerSuffix = ".screen.VirtualTriggerModule.hmi.js";

    /// <summary>Returns all five canonical paths, including companions expected to be absent.</summary>
    public IReadOnlyList<VciImportFileVersion> PackageFiles()
    {
        if (!SourcePath.EndsWith(ScreenSuffix, StringComparison.Ordinal))
            throw new InvalidDataException("A screen package has an invalid source filename.");

        var stem = SourcePath[..^ScreenSuffix.Length];
        return
        [
            new(SourcePath, Files.Screen),
            new(stem + TextSuffix, Files.TextLibrary),
            new(stem + FontSuffix, Files.FontLibrary),
            new(stem + EventSuffix, Files.EventModule),
            new(stem + TriggerSuffix, Files.TriggerModule),
        ];
    }

    public static VciImportScreenStamp FromExport(VciScreenPackage package)
    {
        var path = package.Screen.Path;
        if (
            !path.EndsWith(ScreenSuffix, StringComparison.Ordinal)
            || VciSourceReader.ScreenRoot(package.Screen) is not { } root
            || VciSourceReader.Property(root.Screen, "ObjectType")
                is not YamlScalarNode { Value: "HmiScreen" }
        )
        {
            throw new InvalidDataException(
                $"Screen '{path}' is not a named SIMATIC SD screen package."
            );
        }

        var stem = path[..^ScreenSuffix.Length];
        if (VciSourceReader.Mapping(root.Screen, "ScriptModules") is { } modules)
        {
            foreach (var (key, node) in modules.Children)
            {
                var name = (key as YamlScalarNode)?.Value;
                var companion = name switch
                {
                    "VirtualEventModule" => package.EventModule,
                    "VirtualTriggerModule" => package.TriggerModule,
                    _ => null,
                };
                if (
                    companion is null
                    || node is not YamlMappingNode module
                    || VciSourceReader.Property(module, "ScriptFile") is not YamlScalarNode file
                    || file.Value != Path.GetFileName(companion.Path)
                )
                    throw new InvalidDataException(
                        $"Screen '{path}' declares a script file that does not match its packaged module."
                    );
            }
        }
        return new(
            root.Name,
            path,
            new(
                VciImportFileHashes.Digest(package.Screen.Content.Span),
                CompanionHash(package.TextLibrary, TextSuffix),
                CompanionHash(package.FontLibrary, FontSuffix),
                CompanionHash(package.EventModule, EventSuffix),
                CompanionHash(package.TriggerModule, TriggerSuffix)
            ),
            HasResponsiveContainer(root.Screen),
            ContainsNestedGroup(root.Screen)
        );

        string? CompanionHash(VciSource? source, string suffix)
        {
            if (source is null)
                return null;
            if (!source.Path.Equals(stem + suffix, StringComparison.Ordinal))
                throw new InvalidDataException(
                    $"A companion for screen '{path}' has the wrong filename."
                );
            return VciImportFileHashes.Digest(source.Content.Span);
        }
    }

    private static bool ContainsNestedGroup(YamlMappingNode screen)
    {
        var layers = VciSourceReader.Mapping(screen, "Layers");
        foreach (var layer in layers?.Children.Values.OfType<YamlMappingNode>() ?? [])
        {
            var items = VciSourceReader.Mapping(layer, "Items");
            foreach (var group in items?.Children.Values.OfType<YamlMappingNode>() ?? [])
            {
                if (!IsGroup(group) || VciSourceReader.Mapping(group, "Items") is not { } children)
                    continue;
                if (children.Children.Values.OfType<YamlMappingNode>().Any(IsGroup))
                    return true;
            }
        }
        return false;

        static bool IsGroup(YamlMappingNode item) =>
            VciSourceReader.Property(item, "ObjectType") is YamlScalarNode { Value: "HmiGroup" };
    }

    private static bool HasResponsiveContainer(YamlMappingNode screen)
    {
        // TIA V21.1 exports the grid identity and geometry while omitting its responsive layout.
        var remaining = new Stack<YamlNode>();
        var seen = new HashSet<YamlNode>(ReferenceEqualityComparer.Instance);
        remaining.Push(screen);
        while (remaining.TryPop(out var node))
        {
            if (!seen.Add(node))
                continue;

            switch (node)
            {
                case YamlMappingNode mapping:
                    if (
                        VciSourceReader.Property(mapping, "ObjectType") is YamlScalarNode
                        {
                            Value: "HmiGridContainer"
                        }
                    )
                        return true;
                    foreach (var value in mapping.Children.Values)
                        remaining.Push(value);
                    break;
                case YamlSequenceNode sequence:
                    foreach (var value in sequence.Children)
                        remaining.Push(value);
                    break;
            }
        }

        return false;
    }
}

public sealed record VciImportCandidate(
    VciImportScreenStamp Edited,
    VciImportScreenStamp? Baseline = null
);

/// <summary>A complete screen inventory for one selected TIA device, obtained by the caller.</summary>
public sealed record VciImportTarget(
    string Identity,
    string DevicePath,
    IReadOnlyList<VciImportScreenStamp> Screens
);

public enum VciImportScreenAction
{
    Blocked,
    Create,
    Replace,
}

public sealed record VciImportDiagnostic(string Code, string Message, string? SourcePath = null);

public sealed record VciImportScreenPlan(
    VciImportScreenStamp Edited,
    VciImportScreenStamp? Baseline,
    VciImportScreenStamp? Target,
    bool ReplaceRequested,
    VciImportScreenAction Action,
    IReadOnlyList<VciImportDiagnostic> Diagnostics,
    IReadOnlyList<string> ChangedTargetFiles
);

public sealed record VciImportAssetStamp(
    string Kind,
    string Name,
    string SourcePath,
    IReadOnlyList<VciImportFileVersion> Files
);

public sealed record VciImportAssetPlan(
    VciImportAssetStamp Edited,
    VciImportAssetStamp? Baseline,
    VciImportAssetStamp? Target,
    bool ReplaceRequested,
    VciImportScreenAction Action,
    IReadOnlyList<VciImportDiagnostic> Diagnostics,
    IReadOnlyList<string> Changes
);

/// <summary>A read-only proposal. Its identity does not authorize an export or import.</summary>
public sealed record VciImportPlan(
    int Version,
    string PlanId,
    string ProjectIdentity,
    string TargetIdentity,
    string DevicePath,
    IReadOnlyList<VciImportScreenPlan> Screens,
    IReadOnlyList<VciImportDiagnostic> Diagnostics,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
        IReadOnlyList<VciImportAssetPlan>? Assets = null
)
{
    public bool CanApprove =>
        Diagnostics is { Count: 0 }
        && Screens is not null
        && (Screens.Count > 0 || Assets is { Count: > 0 })
        && Screens.All(screen =>
            screen is { Diagnostics.Count: 0, Action: VciImportScreenAction.Create or VciImportScreenAction.Replace }
        )
        && (Assets?.All(asset =>
                asset is { Diagnostics.Count: 0, Action: VciImportScreenAction.Create or VciImportScreenAction.Replace }
            ) ?? true);
}
