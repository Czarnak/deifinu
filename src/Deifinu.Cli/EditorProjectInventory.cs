using System.Text.Json.Nodes;
using Deifinu.Core.Vci;
using YamlDotNet.RepresentationModel;

namespace Deifinu.Cli;

internal static class EditorProjectInventory
{
    private const int MaximumIndexBytes = 16 * 1024 * 1024;
    private static readonly string[] TagGroups = ["SimpleTags", "StructureTags", "ArrayTags"];

    public static object Inspect(
        EditorProject project,
        VciWorkspace? workspace,
        EditorProjectScreen? screen,
        string? kind,
        Func<EditorProjectScreen, string> fingerprint
    )
    {
        IReadOnlyList<EditorProjectScreen> screens = screen is null ? project.Screens : [screen];
        var device = screen is null
            ? null
            : workspace
                ?.Screens.FirstOrDefault(package =>
                    package.Screen.Path.Equals(
                        screen.SourcePath,
                        StringComparison.OrdinalIgnoreCase
                    )
                )
                ?.DevicePath;

        object BuildScreens() =>
            screens
                .Select(candidate => new
                {
                    candidate.View.Name,
                    candidate.SourcePath,
                    Hash = fingerprint(candidate),
                    Origin = project.IsDraft(candidate) ? "draft" : "capture",
                    candidate.View.Width,
                    candidate.View.Height,
                })
                .ToArray();

        object[] BuildObjects() =>
            screens
                .SelectMany(candidate => Objects(candidate, candidate.View.Root, null, null))
                .ToArray();

        TagTable[] BuildTags() =>
            TagTables(workspace, device, sameDeviceOnly: screen is not null).ToArray();

        ScriptModule[] BuildScripts() =>
            Scripts(workspace, device, sameDeviceOnly: screen is not null).ToArray();

        var name = project.Name;
        switch (kind)
        {
            case "screens":
                return new { Name = name, Screens = BuildScreens() };
            case "objects":
                return new { Name = name, Objects = BuildObjects() };
            case "tags":
                return new { Name = name, TagTables = BuildTags() };
            case "faceplates":
                return new { Name = name, Faceplates = Faceplates(project) };
            case "scripts":
                return new { Name = name, Scripts = BuildScripts() };
            case "lists":
                return new { Name = name, Lists = Lists(project).ToArray() };
            case "graphics":
                return new { Name = name, Graphics = Graphics(project) };
            case null:
                return new
                {
                    Name = name,
                    Summary = new
                    {
                        Screens = screens.Count,
                        TagTables = BuildTags().Length,
                        Faceplates = Faceplates(project).Count,
                        Scripts = BuildScripts().Length,
                        Lists = Lists(project).Count(),
                        Graphics = Graphics(project).Count,
                    },
                    Screens = BuildScreens(),
                    Objects = screen is null ? null : BuildObjects(),
                };
            default:
                throw new ArgumentException($"Unsupported project inventory kind '{kind}'.");
        }
    }

    public static bool HasTag(VciWorkspace workspace, string? devicePath, string tagName) =>
        MatchingTags(workspace, devicePath, tagName).Any();

    public static Tag? FindTag(VciWorkspace workspace, string? devicePath, string tagName) =>
        MatchingTags(workspace, devicePath, tagName).Take(2).ToArray() is [var tag] ? tag : null;

    private static IEnumerable<Tag> MatchingTags(
        VciWorkspace workspace,
        string? devicePath,
        string tagName
    ) =>
        TagTables(workspace, devicePath, sameDeviceOnly: true)
            .SelectMany(table => table.Tags)
            .Where(tag =>
                tag.Name.Equals(tagName, StringComparison.OrdinalIgnoreCase)
                || tag.ExportName.Equals(tagName, StringComparison.OrdinalIgnoreCase)
            );

    public static bool HasResource(EditorProject project, string kind, string value) =>
        kind switch
        {
            "faceplate" => CapturedFaceplateLinks(project).ContainsKey(value),
            "graphic" => Graphics(project)
                .OfType<JsonObject>()
                .Any(graphic =>
                    EditorProject.String(graphic["name"]) is { } name
                    && (name == value || "GraphicCollection." + name == value)
                ),
            "list" => HasResourceList(project, value),
            _ => false,
        };

    public static bool HasRetainedGraphic(EditorProject project, string reference)
    {
        const string prefix = "GraphicCollection.";
        if (!reference.StartsWith(prefix, StringComparison.Ordinal))
            return false;

        var name = reference[prefix.Length..];
        var paths = Graphics(project)
            .OfType<JsonObject>()
            .Where(graphic => EditorProject.String(graphic["name"]) == name)
            .Select(graphic => EditorProject.String(graphic["file"]))
            .Distinct(StringComparer.Ordinal)
            .Take(2)
            .ToArray();
        return paths is [{ Length: > 0 } path] && File.Exists(project.Resolve(path));
    }

    public static Dictionary<string, VciFaceplateLink> CapturedFaceplateLinks(
        EditorProject project
    ) =>
        Faceplates(project)
            .OfType<JsonObject>()
            .Select(faceplate =>
                (
                    Name: EditorProject.String(faceplate["containedType"]),
                    Path: EditorProject.String(faceplate["path"]),
                    Hash: EditorProject.String(faceplate["contentHash"])
                )
            )
            .Where(item => item.Name is not null && item.Path is not null && item.Hash is not null)
            .GroupBy(item => item.Name!, StringComparer.Ordinal)
            .Where(group => group.Count() == 1)
            .ToDictionary(
                group => group.Key,
                group => new VciFaceplateLink("resolved", group.Single().Path, group.Single().Hash),
                StringComparer.Ordinal
            );

    public static JsonObject? ReadFaceplateDefinition(EditorProject project, string token)
    {
        if (
            !CapturedFaceplateLinks(project).TryGetValue(token, out var link)
            || link.Path is not { } path
            || !File.Exists(project.Resolve(path))
        )
        {
            return null;
        }

        var definition = EditorProject.ReadJson<JsonObject>(project.Resolve(path));
        return EditorProject.String(definition["compiledName"]) == token ? definition : null;
    }

    public static FaceplatePort? FindFaceplatePort(JsonObject definition, string interfaceName)
    {
        if (
            definition["interface"] is not JsonArray members
            || members
                .OfType<JsonObject>()
                .Where(entry => EditorProject.String(entry["name"]) == interfaceName)
                .Take(2)
                .ToArray()
                is not [var member]
        )
        {
            return null;
        }

        if (
            member["isArray"] is { } array
            && (
                array is not JsonValue value || !value.TryGetValue<bool>(out var isArray) || isArray
            )
        )
            return new("array", null);

        var encodedKind = EditorProject.String(member["tagPropertyType"]);
        if (encodedKind == "ComplexTag")
            return new("structureTag", null);
        if (encodedKind is not null && encodedKind != "SimpleTag")
            return new("unsupported", null);

        var definitionType = EditorProject.String(member["$type"]);
        var kind = (definitionType, encodedKind) switch
        {
            ("VCS20FaceplateProperty", null) => "simple",
            ("VCS20FaceplateTagProperty", _) or (null, "SimpleTag") => "tag",
            (null, null) when EditorProject.String(member["localTagName"]) is { Length: > 0 } =>
                "tag",
            (null, null) => "simple",
            _ => "unsupported",
        };
        var type = EditorProject.String(member["tagType"])
            ?? EditorProject.String(member["dataType"])
            ?? EditorProject.String(member["typeSpecifier"]);
        var normalized = type?.Split(',', 2)[0].Trim();
        const string compiledTypePrefix = "ChromDataType_";
        if (normalized?.StartsWith(compiledTypePrefix, StringComparison.Ordinal) == true)
            normalized = normalized[compiledTypePrefix.Length..];
        return new(kind, normalized);
    }

    public static string? ReadListMode(EditorProject project, string value, string kind)
    {
        var name = ListName(value);
        var entry = (ReadIndex(project, "lists")?[kind] as JsonObject)?[name] as JsonObject;
        if (
            entry?["id"] is JsonValue idValue
            && idValue.TryGetValue<int>(out var id)
            && (
                name == FormattableString.Invariant($"list-{id}")
                || (
                    entry["objectId"] is JsonValue objectIdValue
                    && objectIdValue.TryGetValue<int>(out var objectId)
                    && name == FormattableString.Invariant($"list-{objectId}-{id}")
                )
            )
        )
        {
            return null;
        }

        return EditorProject.String(entry?["mode"]);
    }

    private static bool HasResourceList(EditorProject project, string value)
    {
        var index = ReadIndex(project, "lists");
        var withoutDefault = ListName(value);
        return (index?["textLists"] as JsonObject)?.ContainsKey(withoutDefault) == true
            || (index?["graphicLists"] as JsonObject)?.ContainsKey(withoutDefault) == true;
    }

    private static string ListName(string value) =>
        value.StartsWith("@Default.", StringComparison.Ordinal) ? value[9..] : value;

    private static IEnumerable<object> Objects(
        EditorProjectScreen screen,
        VciScreenNode node,
        string? layer,
        string? parentId
    )
    {
        if (node.Kind is "item" or "group")
        {
            yield return new
            {
                Screen = screen.View.Name,
                screen.SourcePath,
                node.Id,
                ParentId = parentId,
                Layer = layer,
                node.Name,
                node.ObjectType,
                node.Visible,
                node.FaceplateType,
                node.Geometry,
            };
        }

        foreach (var child in node.Children)
        {
            foreach (
                var item in Objects(
                    screen,
                    child,
                    node.Kind == "layer" ? node.Name : layer,
                    node.Id
                )
            )
            {
                yield return item;
            }
        }
    }

    private static IEnumerable<TagTable> TagTables(
        VciWorkspace? workspace,
        string? device,
        bool sameDeviceOnly
    )
    {
        foreach (var source in workspace?.TagTables ?? [])
        {
            var sourceDevice = DevicePath(source.Path, "HMI tags");
            if (sameDeviceOnly && !InDevice(sourceDevice, device))
            {
                continue;
            }

            foreach (var (name, table) in Mappings(Property(source.Document, "TagTables")))
            {
                var tags = TagGroups.SelectMany(group =>
                    Mappings(Property(table, group))
                        .SelectMany(tag => Tags(tag.Name, tag.Name, tag.Data))
                );
                yield return new(name, source.Path, sourceDevice, tags.ToArray());
            }
        }
    }

    private static IEnumerable<Tag> Tags(string name, string exportName, YamlMappingNode data)
    {
        var objectType = Scalar(data, "ObjectType");
        yield return new(
            name,
            exportName,
            objectType,
            Scalar(data, "DataType") ?? Scalar(data, "StructureType"),
            Scalar(data, "InitialValue") ?? Scalar(data, "StartValue"),
            Scalar(data, "Address"),
            Scalar(data, "SymbolicAddress"),
            Scalar(data, "PlcTag"),
            Scalar(data, "Connection")
        );

        var members = Mappings(Property(data, "Members"))
            .ToDictionary(member => member.Name, member => member.Data, StringComparer.Ordinal);
        foreach (var (member, memberData) in Mappings(data))
        {
            if (member.Length > 1 && member.StartsWith('.'))
            {
                // Explicit .Member and .Index entries are the native SIMATIC SD spelling.
                members[member[1..]] = memberData;
            }
        }

        foreach (var (member, memberData) in members)
        {
            var isIndex =
                objectType?.Contains("Array", StringComparison.Ordinal) == true
                && member.All(char.IsAsciiDigit);
            var childName = isIndex ? $"{name}[{member}]" : $"{name}.{member}";
            foreach (var tag in Tags(childName, $"{exportName}.{member}", memberData))
            {
                yield return tag;
            }
        }
    }

    internal static bool HasScript(VciWorkspace workspace, string? device, string name) =>
        Scripts(workspace, device, sameDeviceOnly: true).Count(script =>
            script.Name == name && script.ModulePath is not null
        ) == 1;

    private static IEnumerable<ScriptModule> Scripts(
        VciWorkspace? workspace,
        string? device,
        bool sameDeviceOnly
    )
    {
        foreach (var package in workspace?.GlobalScripts ?? [])
        {
            var metadata = package.Metadata;
            var sourceDevice = DevicePath(metadata.Path, "Scripts");
            if (sameDeviceOnly && !InDevice(sourceDevice, device))
            {
                continue;
            }

            foreach (var (name, module) in Mappings(Property(metadata.Document, "ScriptModules")))
            {
                yield return new(
                    name,
                    metadata.Path,
                    sourceDevice,
                    package.Module?.Path,
                    Scalar(module, "ScriptFile")
                );
            }
        }
    }

    private static JsonArray Faceplates(EditorProject project) =>
        project.Contents["faceplates"] as JsonArray ?? [];

    private static JsonArray Graphics(EditorProject project) =>
        ReadIndex(project, "graphics")?["graphics"] as JsonArray ?? [];

    private static IEnumerable<object> Lists(EditorProject project)
    {
        var index = ReadIndex(project, "lists");
        foreach (var (field, kind) in new[] { ("textLists", "text"), ("graphicLists", "graphic") })
        {
            if (index?[field] is not JsonObject lists)
            {
                continue;
            }

            foreach (var (name, node) in lists)
            {
                if (node is JsonObject list)
                {
                    yield return new
                    {
                        Name = name,
                        Kind = kind,
                        Id = list["id"],
                        Mode = list["mode"],
                    };
                }
            }
        }
    }

    private static JsonObject? ReadIndex(EditorProject project, string resource)
    {
        if (project.Contents[resource] is null)
        {
            return null;
        }

        if (
            project.Contents[resource] is not JsonValue value
            || !value.TryGetValue<string>(out var path)
        )
        {
            throw new InvalidDataException(
                $"The project manifest has an invalid {resource} index path."
            );
        }

        using var stream = File.OpenRead(project.Resolve(path));
        if (stream.Length > MaximumIndexBytes)
        {
            throw new InvalidDataException(
                $"The project {resource} index exceeds the 16 MiB file limit."
            );
        }

        return JsonNode.Parse(stream) as JsonObject
            ?? throw new InvalidDataException(
                $"Expected an object in the project {resource} index."
            );
    }

    private static bool InDevice(string? path, string? device) =>
        device is not null && device.Equals(path, StringComparison.OrdinalIgnoreCase);

    private static string? DevicePath(string path, string section)
    {
        var parts = path.Split('/');
        var index = Array.FindIndex(parts, 0, parts.Length - 1, part =>
            part.Equals(section, StringComparison.OrdinalIgnoreCase)
        );
        return index switch
        {
            < 0 => null,
            0 => ".",
            _ => string.Join('/', parts[..index]),
        };
    }

    private static IEnumerable<(string Name, YamlMappingNode Data)> Mappings(YamlNode? node)
    {
        if (node is not YamlMappingNode mapping)
        {
            yield break;
        }

        foreach (var (key, value) in mapping.Children)
        {
            if (
                key is YamlScalarNode { Value: { Length: > 0 } name }
                && value is YamlMappingNode fields
            )
            {
                yield return (name, fields);
            }
        }
    }

    private static YamlNode? Property(YamlMappingNode? map, string name) =>
        map?.Children.TryGetValue(new YamlScalarNode(name), out var value) == true ? value : null;

    private static string? Scalar(YamlMappingNode map, string name) =>
        (Property(map, name) as YamlScalarNode)?.Value;

    private sealed record TagTable(
        string Name,
        string SourcePath,
        string? DevicePath,
        IReadOnlyList<Tag> Tags
    );

    internal sealed record Tag(
        string Name,
        string ExportName,
        string? ObjectType,
        string? DataType,
        string? StartValue,
        string? Address,
        string? SymbolicAddress,
        string? PlcTag,
        string? Connection
    );

    internal sealed record FaceplatePort(string Kind, string? DataType);

    private sealed record ScriptModule(
        string Name,
        string SourcePath,
        string? DevicePath,
        string? ModulePath,
        string? ScriptFile
    );
}
