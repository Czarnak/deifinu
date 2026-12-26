using System.Globalization;
using System.Text.Json;
using Deifinu.Core.Faceplates;
using Deifinu.Core.Graphics;
using Deifinu.Rdf;
using YamlDotNet.Core;
using YamlDotNet.RepresentationModel;

namespace Deifinu.Core.Vci;

/// <summary>Finds required gaps independently of the Saved device's inventory diagnostics.</summary>
internal static class NativeRdfDependencies
{
    public static IReadOnlyList<VciDiagnostic> Resolve(
        IReadOnlyList<VciScreenPackage> packages,
        IReadOnlyList<VciScreenPackage> selected,
        GraphicsIndex graphics,
        CompiledListIndex? lists,
        FaceplateRegistry? registry = null
    ) => Resolve(packages, selected, graphics, lists, token => registry?.Resolve(token).Entry);

    internal static IReadOnlyList<VciDiagnostic> Resolve(
        IReadOnlyList<VciScreenPackage> packages,
        IReadOnlyList<VciScreenPackage> selected,
        GraphicsIndex graphics,
        CompiledListIndex? lists,
        Func<string, FaceplateEntry?> faceplate,
        NativeFaceplateBundlePlan? plan = null,
        uint resourceSystemId = RdfDeviceIdentity.LegacyResourceSystemId
    )
    {
        if (selected.Count == 0)
        {
            return [];
        }

        var catalog = VciScreenDependencyResolver.Resolve(packages);
        var byPath = catalog.ToDictionary(screen => screen.Path, StringComparer.OrdinalIgnoreCase);
        var chosen = selected
            .Select(package => package.Screen.Path)
            .ToHashSet(StringComparer.OrdinalIgnoreCase);
        var screenNames = packages
            .Where(package => byPath.ContainsKey(package.Screen.Path))
            .ToLookup(package =>
                (
                    VciScreenDependencyResolver.Scope(package).ToUpperInvariant(),
                    byPath[package.Screen.Path].Name
                )
            );

        var issues = new HashSet<VciDiagnostic>();
        var keys = graphics.ResolveKeys();
        var paths = graphics.Graphics.Select(entry => entry.File).ToHashSet(StringComparer.Ordinal);
        var lookup = new CompiledListLookup(lists);
        foreach (var package in selected)
        {
            var path = package.Screen.Path;
            if (
                !byPath.TryGetValue(path, out var screen)
                || VciSourceReader.ScreenRoot(package.Screen) is not { } root
            )
            {
                issues.Add(new("required-screen", path, "The selected screen is unreadable."));
                continue;
            }

            var scope = VciScreenDependencyResolver.Scope(package).ToUpperInvariant();
            var walker = new Walker(
                path,
                keys,
                paths,
                resourceSystemId,
                faceplate,
                plan,
                name =>
                {
                    var exact = screenNames[(scope, name)].Take(2).ToArray();
                    return exact.Length == 1 && chosen.Contains(exact[0].Screen.Path);
                },
                issues
            );
            foreach (var diagnostic in screen.Diagnostics)
            {
                issues.Add(new("required-screen", path, diagnostic));
            }
            foreach (
                var dependency in screen.Dependencies.Where(link => !chosen.Contains(link.Path))
            )
            {
                issues.Add(
                    new(
                        "required-screen",
                        path,
                        $"{dependency.Reason} requires '{dependency.Path}'."
                    )
                );
            }
            walker.VisitVci(
                lookup,
                root.Screen,
                VciSourceReader.Mapping(root.Screen, "ValueConverters"),
                root.Name
            );
        }
        return issues
            .OrderBy(issue => issue.Path, StringComparer.Ordinal)
            .ThenBy(issue => issue.Code, StringComparer.Ordinal)
            .ThenBy(issue => issue.Message, StringComparer.Ordinal)
            .ToArray();
    }

    internal static (IReadOnlyList<VciDiagnostic> Gaps, NativeFaceplateBundlePlan Faceplates) ResolveForBundle(
        IReadOnlyList<VciScreenPackage> packages,
        IReadOnlyList<VciScreenPackage> selected,
        CompiledGraphicsExport export,
        FaceplateRegistry? registry
    )
    {
        var snapshot = registry?.Snapshot();
        var plan = new NativeFaceplateBundlePlan(token => snapshot?.Resolve(token));
        var gaps = Resolve(
            packages, selected, export.Index, export.Lists, _ => null, plan, export.ResourceSystemId
        ).ToList();
        if (plan.Entries.Any())
        {
            var catalog = plan.Catalog(NativeFaceplateBundlePlan.Resources(export));
            gaps.AddRange(plan.Verify(catalog, hash => snapshot?.GetDependencyEvidence(hash) ?? []));
        }
        return (gaps, plan);
    }

    internal sealed class Capture(
        CompiledGraphicsExport export,
        IReadOnlyList<FaceplateEntry> staged,
        FaceplateRegistry? registry = null
    )
    {
        private readonly FaceplateRegistrySnapshot? _snapshot = registry?.Snapshot();
        private readonly ILookup<string, FaceplateEntry> _types =
            staged.ToLookup(entry => entry.ContainedType, StringComparer.Ordinal);
        private readonly FaceplateDependencyResources _resources = NativeFaceplateBundlePlan.Resources(export);
        private readonly uint _systemId = export.ResourceSystemId;

        private FaceplateResolution? ResolveType(string token) =>
            _types.Contains(token)
                ? FaceplateResolution.Find(_types[token].ToArray(), token, null)
                : _snapshot?.Resolve(token);

        public IReadOnlyList<VciDiagnostic> Check(
            FaceplateEntry entry,
            out IReadOnlyList<FaceplateDependencyReference> requirements,
            out FaceplateDependencyCatalog catalog
        )
        {
            // A child can be valid on its own but too deep under a different root.
            var plan = new NativeFaceplateBundlePlan(ResolveType);
            var issues = new HashSet<VciDiagnostic>();
            if (plan.Plan(entry, message => issues.Add(new("required-faceplate-link", entry.ContainedType, message))))
            {
                var walker = new Walker(entry.ContainedType, [], [], _systemId, _ => null, plan, _ => false, issues);
                walker.VisitEntry(entry, entry.ContainedType);
            }
            requirements = plan.Requirements(entry);
            catalog = plan.Catalog(_resources);
            foreach (var requirement in requirements)
            {
                if (catalog.Resolve(requirement) is null)
                    issues.Add(new("required-faceplate-dependency", entry.ContainedType, $"A {requirement.Kind} dependency is unavailable or ambiguous."));
            }
            return issues.OrderBy(issue => issue.Code, StringComparer.Ordinal)
                .ThenBy(issue => issue.Message, StringComparer.Ordinal).ToArray();
        }
    }

    private sealed class Walker(
        string path,
        Dictionary<string, GraphicsIndexEntry> graphicKeys,
        HashSet<string> graphicPaths,
        uint resourceSystemId,
        Func<string, FaceplateEntry?> faceplate,
        NativeFaceplateBundlePlan? plan,
        Func<string, bool> selectedScreen,
        HashSet<VciDiagnostic> issues
    )
    {
        private const string GraphicPrefix = "GraphicCollection.";
        private readonly HashSet<string> _visiting = new(StringComparer.Ordinal);
        private readonly HashSet<string> _visited = new(StringComparer.Ordinal);
        private readonly Dictionary<string, FaceplatePorts> _ports = new(StringComparer.Ordinal);
        private FaceplateEntry? _owner;

        public void VisitVci(CompiledListLookup lists, YamlMappingNode node, YamlMappingNode? converters, string location)
        {
            foreach (var graphicProperty in new[] { "Graphic", "AlternateGraphic" })
            {
                if (TryVciTarget(Field(node, graphicProperty), graphicProperty, out var graphic))
                {
                    Graphic(graphic, location);
                }
                else
                {
                    Unknown(location, graphicProperty);
                }
            }
            var type = Read(node, "ObjectType");
            if (type == "HmiSymbolicIOField" && Field(node, "ResourceList") is { } reference)
            {
                CheckVciList(lists, reference, "Text", location, optional: true);
            }
            if (type == "HmiFaceplateContainer")
            {
                VisitFaceplate(Read(node, "ContainedType"), location, nested: false);
            }

            foreach (var (key, value) in Children(VciSourceReader.Mapping(node, "Dynamics")))
            {
                if (value is not YamlMappingNode definition)
                {
                    continue;
                }
                var name = Read(definition, "Property")?.TrimStart('.')
                    ?? (key as YamlScalarNode)?.Value;
                if (name is null)
                {
                    continue;
                }
                var binding = Read(definition, "ObjectType");
                if (binding == "HmiResourceListDynamic")
                {
                    CheckVciList(lists, Field(definition, "ResourceList"), name, location);
                }
                else if (IsTarget(type, name))
                {
                    foreach (
                        var candidate in VciTargets(definition, converters, binding, location, name)
                    )
                    {
                        CheckTarget(name, candidate, location, faceplateFiles: null);
                    }
                }
            }

            foreach (var group in new[] { "Layers", "Items" })
            {
                foreach (var (childKey, child) in Children(VciSourceReader.Mapping(node, group)))
                {
                    if (child is YamlMappingNode item)
                    {
                        VisitVci(
                            lists,
                            item,
                            converters,
                            $"{location}/{(childKey as YamlScalarNode)?.Value}"
                        );
                    }
                    else
                    {
                        Gap("unverified-dependency", location, $"A {group} entry is unreadable.");
                    }
                }
            }
        }

        private IEnumerable<string> VciTargets(
            YamlMappingNode definition,
            YamlMappingNode? converters,
            string? type,
            string location,
            string property
        )
        {
            if (type == "HmiFlashingDynamic")
            {
                var first = Field(definition, "Value");
                var alternate = Field(definition, "AlternateValue");
                foreach (var value in new[] { first, alternate })
                {
                    if (!TryVciTarget(value, property, out var candidate))
                    {
                        Unknown(location, property);
                    }
                    else if (!string.IsNullOrEmpty(candidate))
                    {
                        yield return candidate;
                    }
                }
                yield break;
            }

            var converter = Field(definition, "ValueConverter") switch
            {
                YamlMappingNode inline => inline,
                YamlScalarNode { Value: { } reference } => VciSourceReader.Mapping(
                    converters,
                    reference
                ),
                _ => null,
            };
            if (type is not ("HmiTagDynamic" or "HmiExpressionDynamic") || converter is null)
            {
                Unknown(location, property);
                yield break;
            }
            if (
                VciSourceReader.Property(converter, "Expression") is not null
                || VciSourceReader.Mapping(converter, "Entries") is not { } entries
            )
            {
                Unknown(location, property);
                yield break;
            }

            foreach (
                var value in entries
                    .Children.Values.SelectMany(row =>
                        new[]
                        {
                            Field(row as YamlMappingNode, "Value"),
                            Field(row as YamlMappingNode, "AlternateValue"),
                        }
                    )
                    .Append(Field(converter, "Default"))
            )
            {
                if (!TryVciTarget(value, property, out var candidate))
                {
                    Unknown(location, property);
                }
                else if (!string.IsNullOrEmpty(candidate))
                {
                    yield return candidate;
                }
            }
        }

        private void CheckVciList(
            CompiledListLookup lists,
            YamlNode? value,
            string property,
            string location,
            bool optional = false
        )
        {
            var kind = ListKind(property);
            if (value is YamlScalarNode { Value: { Length: > 0 } reference })
            {
                CheckList(lists.Find(kind, reference), kind, reference, location);
            }
            else if (
                value is YamlMappingNode qualified
                && Id(Read(qualified, "objectId")) is { } objectId
                && Id(Read(qualified, "elementId")) is { } elementId
            )
            {
                CheckList(
                    lists.Find(kind, objectId, elementId),
                    kind,
                    FormattableString.Invariant($"list-{objectId}-{elementId}"),
                    location
                );
            }
            else if (!optional || value is not YamlScalarNode)
            {
                Unknown(location, property);
            }
        }

        private void CheckList(
            (string Name, CompiledListDefinition Definition)? match,
            CompiledListKind kind,
            string reference,
            string location
        )
        {
            var name = kind == CompiledListKind.Graphic ? "graphic" : "text";
            if (match is not { } list)
            {
                Gap(
                    $"required-{name}-list",
                    location,
                    $"The {name} list '{reference}' is unavailable or ambiguous."
                );
                return;
            }
            foreach (
                var row in list
                    .Definition.Entries.Append(list.Definition.Default)
                    .OfType<CompiledListEntry>()
            )
            {
                if (kind == CompiledListKind.Graphic && row.Graphic is { Length: > 0 } graphic)
                {
                    if (!graphicKeys.ContainsKey(graphic))
                    {
                        Gap(
                            "required-graphic",
                            location,
                            $"Graphic list '{list.Name}' needs '{graphic}'."
                        );
                    }
                }
                else if (kind == CompiledListKind.Graphic || row.Text is not { Count: > 0 })
                {
                    Gap(
                        $"required-{name}-list",
                        location,
                        $"A row or default of list '{list.Name}' is unavailable."
                    );
                }
            }
        }

        private void Graphic(string? value, string location, HashSet<string>? faceplateFiles = null)
        {
            if (string.IsNullOrEmpty(value))
            {
                return;
            }
            if (
                faceplateFiles is not null
                && value.StartsWith(GraphicPrefix, StringComparison.Ordinal)
            )
            {
                if (plan is not null && _owner is { } owner)
                {
                    plan.AddRequirement(owner, new(FaceplateDependencyKind.Graphic, value[GraphicPrefix.Length..]));
                    return;
                }
                Gap(
                    "faceplate-dependency-recapture",
                    location,
                    $"Graphic '{value}' requires a capture with Saved dependency evidence."
                );
                return;
            }

            var available = value.StartsWith(GraphicPrefix, StringComparison.Ordinal)
                ? graphicKeys.ContainsKey(value[GraphicPrefix.Length..])
                : (faceplateFiles ?? graphicPaths).Contains(value);
            if (!available)
            {
                Gap(
                    "required-graphic",
                    location,
                    $"Graphic '{value}' is unavailable or ambiguous."
                );
            }
        }

        private void CheckTarget(
            string property,
            string candidate,
            string location,
            HashSet<string>? faceplateFiles
        )
        {
            switch (property)
            {
                case "Screen":
                    if (!selectedScreen(candidate))
                    {
                        Gap(
                            "required-screen",
                            location,
                            $"Screen target '{candidate}' is not uniquely included."
                        );
                    }
                    break;
                case "ContainedType":
                    if (plan is null)
                        VisitFaceplate(candidate, location, nested: true);
                    else
                        Unknown(location, property);
                    break;
                default:
                    Graphic(candidate, location, faceplateFiles);
                    break;
            }
        }

        private void VisitFaceplate(string? token, string location, bool nested)
        {
            FaceplateEntry? entry = string.IsNullOrWhiteSpace(token)
                ? null
                : plan is null
                    ? faceplate(token)
                    : plan.Root(token, message => Gap("required-faceplate-link", location, message)).Entry;
            if (entry is null)
            {
                Gap(
                    "required-faceplate",
                    location,
                    $"Faceplate '{token}' is missing or ambiguous."
                );
                return;
            }
            if (nested)
            {
                Gap(
                    "required-faceplate-link",
                    location,
                    $"Faceplate link '{token}' requires a validated nested capture."
                );
            }
            VisitEntry(entry, $"{location}/{token}");
        }

        public void VisitEntry(FaceplateEntry entry, string location)
        {
            if (!_visiting.Add(entry.ContentHash))
            {
                Gap(
                    "unverified-dependency",
                    location,
                    $"Faceplate '{entry.ContainedType}' has a cyclic dependency."
                );
                return;
            }
            var enclosing = _owner;
            try
            {
                if (!_visited.Add(entry.ContentHash))
                {
                    return;
                }
                _owner = entry;
                ReadFaceplate(entry, location);
                foreach (var child in plan?.Children(entry) ?? [])
                {
                    plan!.AddRequirement(entry, new(FaceplateDependencyKind.Faceplate, child.Entry.ContainedType));
                    VisitEntry(child.Entry, $"{location}/{child.ItemId}/{child.Entry.ContainedType}");
                }
            }
            finally
            {
                _visiting.Remove(entry.ContentHash);
                _owner = enclosing;
            }
        }

        private void ReadFaceplate(FaceplateEntry entry, string location)
        {
            if (
                entry.Files.FirstOrDefault(file =>
                    file.RelativePath == FaceplateEntry.DefinitionPath
                )
                is not { } definition
            )
            {
                Gap("required-faceplate", location, "The faceplate definition is missing.");
                return;
            }
            foreach (var missing in entry.MissingGraphics)
            {
                Gap("required-graphic", location, $"Faceplate asset '{missing}' is unavailable.");
            }
            try
            {
                using var document = FaceplatePackage.Parse(definition.Content);
                var root = document.RootElement;
                FaceplateDefinitionContract.Validate(root);
                var files = entry
                    .Files.Select(file => file.RelativePath)
                    .ToHashSet(StringComparer.Ordinal);
                VisitCompiledElement(JsonField(root, "faceplate"), files, location);
                foreach (var element in Array(JsonField(root, "screenItems")))
                {
                    VisitCompiledElement(element, files, location);
                }
                if (plan is not null)
                {
                    CheckNamedParts(JsonField(root, "faceplate"), location);
                    var children = plan.Children(entry).ToDictionary(child => child.ItemId, child => child.Entry);
                    foreach (var element in Array(JsonField(root, "screenItems")))
                    {
                        var id = JsonField(element, "elementId").ToString();
                        CheckNamedParts(element, location, root, children.GetValueOrDefault(id));
                    }
                }
                foreach (var module in Array(JsonField(root, "scriptModules")))
                {
                    CheckFaceplateScript(JsonText(JsonField(module, "globalSection")), location);
                    var scripts = JsonField(module, "scripts");
                    if (scripts.ValueKind == JsonValueKind.Object)
                    {
                        CheckFaceplateScript(JsonText(JsonField(scripts, "code")), location);
                    }
                    foreach (var script in Array(scripts))
                    {
                        CheckFaceplateScript(JsonText(JsonField(script, "code")), location);
                    }
                }
            }
            catch (Exception exception) when (exception is IOException or JsonException)
            {
                Gap("required-faceplate", location, "The faceplate definition is unreadable.");
            }
        }

        private void CheckNamedParts(
            JsonElement owner,
            string location,
            JsonElement definition = default,
            FaceplateEntry? child = null
        )
        {
            var targets = new HashSet<string>(StringComparer.Ordinal);
            foreach (var part in Array(JsonField(owner, "parts")))
            {
                var events = JsonField(part, "events");
                var dynamics = JsonField(part, "dynamics");
                var aliases = Array(JsonField(part, "parts"))
                    .Where(nested => JsonText(JsonField(nested, "type")) == "HmiTagInterfacePart");
                var hasBindings = (dynamics.ValueKind == JsonValueKind.Object && dynamics.EnumerateObject().Any())
                    || aliases.Any();
                if (
                    events.ValueKind == JsonValueKind.Object
                    || Array(events).Any()
                    || dynamics.ValueKind is not (JsonValueKind.Undefined or JsonValueKind.Null or JsonValueKind.Object)
                    || JsonText(JsonField(part, "type")) == "HmiFaceplateContainer"
                    || (hasBindings && (
                        child is null
                        || JsonText(JsonField(owner, "type")) != "HmiFaceplateContainer"
                        || !IsInterfacePart(part)
                        || !CanReplayInterface(definition, owner, child, dynamics, aliases, targets)
                    ))
                )
                {
                    Gap(
                        "required-faceplate-part",
                        location,
                        "A named faceplate part uses behavior that the viewer cannot replay."
                    );
                }
                CheckNamedParts(part, location);
            }
        }

        private static bool IsInterfacePart(JsonElement part) =>
            JsonText(JsonField(part, "type")) == "HmiDynamicPropertyPart" && JsonId(part, "property") == 52;

        // Only a direct child container can receive a link from the containing
        // faceplate's own interface. Other parts still go through the full guard.
        private bool CanReplayInterface(
            JsonElement definition,
            JsonElement container,
            FaceplateEntry child,
            JsonElement dynamics,
            IEnumerable<JsonElement> aliases,
            HashSet<string> targets
        )
        {
            var parent = Ports(_owner!, definition);
            var nested = Ports(child);
            var custom = JsonField(JsonField(container, "properties"), ".CustomProperties");
            if (dynamics.ValueKind == JsonValueKind.Object)
            {
                foreach (var property in dynamics.EnumerateObject())
                {
                    var target = property.Name;
                    var binding = property.Value;
                    var link = JsonField(binding, "propertyLinkDynamic");
                    if (
                        !targets.Add(target) || string.IsNullOrWhiteSpace(target)
                        || JsonField(custom, "." + target).ValueKind != JsonValueKind.Undefined
                        || JsonText(JsonField(binding, "dynamicType")) != "PropertyLinkDynamic"
                        || JsonId(binding, "flags") != 1
                        || JsonText(JsonField(JsonField(binding, "optionalName"), "name")) != target
                        || JsonField(binding, "valueConverter").ValueKind is not (JsonValueKind.Null or JsonValueKind.Undefined)
                        || JsonText(JsonField(link, "sourcePropertyId")) != "_NAMED_PROPERTY_"
                        || JsonId(link, "flags") != 1
                        || JsonId(link, "sourceScreenItemElemtId") is not { } id
                        || !parent.InterfaceParts.Contains(id)
                        || JsonText(JsonField(JsonField(link, "optionalName"), "name")) is not { Length: > 0 } source
                        || parent.ScalarType(source) is not { } type
                        || nested.ScalarType(target) != type
                    )
                        return false;
                }
            }
            foreach (var alias in aliases)
            {
                var reference = JsonField(JsonField(alias, "properties"), "Tag");
                if (
                    JsonId(alias, "property") != 0
                    || JsonText(JsonField(alias, "propertyName")) is not { Length: > 0 } target
                    || !targets.Add(target)
                    || JsonText(JsonField(JsonField(custom, "." + target), "Tag")) is not { Length: > 0 } source
                    || !IsLocalTagReference(reference)
                    || parent.LocalType(source, JsonId(reference, "objectId")) is not { } type
                    || nested.TagType(target) != type
                )
                    return false;
            }
            return true;
        }

        private static bool IsLocalTagReference(JsonElement reference) =>
            JsonText(JsonField(reference, "$type")) == "ChromID"
            && JsonId(reference, "flags") == 7
            && JsonField(reference, "systemId") is { ValueKind: JsonValueKind.Number } system
            && system.TryGetUInt32(out var id) && id == uint.MaxValue
            && JsonId(reference, "elementId") == 1
            && JsonField(reference, "detailId").ValueKind == JsonValueKind.Undefined;

        // A definition can be instantiated many times. Retain only its port
        // metadata, keyed by the exact entry resolved in the nested bundle plan.
        private FaceplatePorts Ports(FaceplateEntry entry, JsonElement definition = default)
        {
            if (_ports.TryGetValue(entry.ContentHash, out var ports))
                return ports;
            if (definition.ValueKind == JsonValueKind.Object)
                return _ports[entry.ContentHash] = new(definition);
            var file = entry.Files.First(item => item.RelativePath == FaceplateEntry.DefinitionPath);
            using var document = FaceplatePackage.Parse(file.Content);
            return _ports[entry.ContentHash] = new(document.RootElement);
        }

        private sealed class FaceplatePorts(JsonElement root)
        {
            private readonly Dictionary<string, JsonElement> _properties = Named(root, "interface");
            private readonly Dictionary<string, JsonElement> _tags = Named(root, "localTags");

            public HashSet<int> InterfaceParts { get; } = Array(JsonField(JsonField(root, "faceplate"), "parts"))
                .GroupBy(part => JsonId(part, "elementId"))
                .Where(group => group.Key.HasValue && group.Count() == 1 && IsInterfacePart(group.First()))
                .Select(group => group.Key!.Value).ToHashSet();

            private static Dictionary<string, JsonElement> Named(JsonElement definition, string field) =>
                Array(JsonField(definition, field))
                    .GroupBy(item => JsonText(JsonField(item, "name")), StringComparer.Ordinal)
                    .Where(group => !string.IsNullOrWhiteSpace(group.Key) && group.Count() == 1)
                    .ToDictionary(group => group.Key!, group => group.Single().Clone(), StringComparer.Ordinal);

            public string? ScalarType(string name)
            {
                var property = _properties.GetValueOrDefault(name);
                var type = JsonText(JsonField(property, "typeSpecifier"));
                return JsonText(JsonField(property, "$type")) == "VCS20FaceplateProperty"
                    && JsonField(property, "isArray").ValueKind == JsonValueKind.False
                    && type is "Bool, 0x1" or "Int, 0x3" or "DInt, 0x4" or "USInt, 0x6" or "UInt, 0x7"
                        or "UDInt, 0x8" or "Real, 0xA" or "LReal, 0xB" or "String, 0xE" or "Color, 0x502"
                    ? type : null;
            }

            public string? LocalType(string name, int? id)
            {
                var tag = _tags.GetValueOrDefault(name);
                var type = JsonText(JsonField(tag, "dataType"));
                return id.HasValue && JsonId(tag, "objectId") == id
                    && JsonText(JsonField(tag, "$type")) == "VCS20LocalSimpleTag"
                    && type is "ChromDataType_Bool" or "ChromDataType_Int" or "ChromDataType_DInt"
                        or "ChromDataType_USInt" or "ChromDataType_UInt" or "ChromDataType_UDInt"
                        or "ChromDataType_Real" or "ChromDataType_LReal" or "ChromDataType_String"
                    ? type : null;
            }

            public string? TagType(string name)
            {
                var property = _properties.GetValueOrDefault(name);
                return JsonText(JsonField(property, "$type")) == "VCS20FaceplateTagProperty"
                    && JsonText(JsonField(property, "tagPropertyType")) == "SimpleTag"
                    && JsonText(JsonField(property, "localTagName")) is { Length: > 0 } local
                    && JsonText(JsonField(property, "tagType")) is { Length: > 0 } type
                    && LocalType(local, JsonId(property, "localTag")) == type
                    ? type : null;
            }
        }

        private void VisitCompiledElement(
            JsonElement element,
            HashSet<string> files,
            string location
        )
        {
            var props = JsonField(element, "properties");
            var type = JsonText(JsonField(element, "type"));
            foreach (var property in new[] { "Graphic", "AlternateGraphic" })
            {
                Graphic(JsonTarget(JsonField(props, property)), location, files);
            }
            if (plan is null && type == "HmiFaceplateContainer")
            {
                VisitFaceplate(JsonText(JsonField(props, "ContainedType")), location, nested: true);
            }
            if (
                type == "HmiScreenWindow"
                && JsonText(JsonField(props, "Screen")) is { Length: > 0 } target
            )
            {
                CheckTarget("Screen", target, location, files);
            }
            if (
                type == "HmiSymbolicIOField"
                && JsonField(props, "ResourceList") is { ValueKind: not (JsonValueKind.Undefined or JsonValueKind.Null) } resourceList
                && JsonText(resourceList) != ""
            )
            {
                CheckCompiledList(resourceList, "Text", location);
            }

            var dynamics = JsonField(element, "dynamics");
            if (dynamics.ValueKind == JsonValueKind.Object)
            {
                foreach (var binding in dynamics.EnumerateObject())
                {
                    VisitCompiledBinding(binding, type, files, location);
                }
            }
            var events = JsonField(element, "events");
            CheckFaceplateScript(JsonText(JsonField(events, "script")), location);
            foreach (var entry in Array(events))
            {
                CheckFaceplateScript(JsonText(JsonField(entry, "script")), location);
            }
        }

        private void VisitCompiledBinding(
            JsonProperty binding,
            string? type,
            HashSet<string> files,
            string location
        )
        {
            var dynamicType = JsonText(JsonField(binding.Value, "dynamicType"));
            if (dynamicType is "ResourceListDynamic" or "HmiResourceListDynamic")
            {
                CheckCompiledList(JsonField(JsonField(binding.Value, "resourceListDynamic"), "resourceList"), binding.Name, location);
                return;
            }
            if (!IsTarget(type, binding.Name))
            {
                return;
            }

            var values = new List<JsonElement>();
            var converter = JsonField(JsonField(binding.Value, "valueConverter"), "mappingTable");
            if (dynamicType is "FlashingDynamic" or "HmiFlashingDynamic")
            {
                var flashing = JsonField(binding.Value, "flashingDynamic");
                values.Add(JsonField(flashing, "value"));
                values.Add(JsonField(flashing, "alternateValue"));
            }
            else if (converter.ValueKind == JsonValueKind.Object)
            {
                values.Add(JsonField(converter, "defaultValue"));
                var rows = JsonField(converter, "mappingEntry");
                foreach (var row in rows.ValueKind == JsonValueKind.Object ? [rows] : Array(rows))
                {
                    values.Add(JsonField(row, "value"));
                    values.Add(JsonField(row, "alternateValue"));
                }
            }
            else
            {
                Unknown(location, binding.Name);
            }
            foreach (var value in values)
            {
                if (JsonTarget(value) is { Length: > 0 } candidate)
                {
                    CheckTarget(binding.Name, candidate, location, files);
                }
                else if (
                    value.ValueKind
                    is not (JsonValueKind.Undefined or JsonValueKind.Null or JsonValueKind.String)
                )
                {
                    Unknown(location, binding.Name);
                }
            }
        }

        private void CheckCompiledList(JsonElement value, string property, string location)
        {
            if (plan is null || _owner is not { } owner)
            {
                RequireRecapture(property, location);
                return;
            }
            var kind = ListKind(property) == CompiledListKind.Graphic
                ? FaceplateDependencyKind.GraphicList
                : FaceplateDependencyKind.TextList;
            var reference = value.ValueKind switch
            {
                JsonValueKind.String when JsonText(value) is { Length: > 0 } name => new FaceplateDependencyReference(kind, name),
                JsonValueKind.Number when value.TryGetInt32(out var id) && id >= 0 => new(kind, ElementId: id),
                JsonValueKind.Object when HasQualifiedListIdentity(value)
                    && JsonId(value, "objectId") is { } objectId
                    && JsonId(value, "elementId") is { } elementId => new(kind, ObjectId: objectId, ElementId: elementId),
                _ => null,
            };
            if (reference is null)
                Unknown(location, property);
            else
                plan.AddRequirement(owner, reference);
        }

        private bool HasQualifiedListIdentity(JsonElement value) =>
            JsonField(value, "detailId").ValueKind == JsonValueKind.Undefined
            && MatchesOptionalNumber(value, "flags", 7)
            && MatchesOptionalNumber(value, "systemId", resourceSystemId);

        private static bool MatchesOptionalNumber(JsonElement value, string name, uint expected)
        {
            var field = JsonField(value, name);
            return field.ValueKind == JsonValueKind.Undefined
                || (field.ValueKind == JsonValueKind.Number && field.TryGetUInt32(out var id) && id == expected);
        }

        private static int? JsonId(JsonElement owner, string property) =>
            JsonField(owner, property) is { ValueKind: JsonValueKind.Number } number
                && number.TryGetInt32(out var id) && id >= 0 ? id : null;

        private void CheckFaceplateScript(string? script, string location)
        {
            if (script is null)
            {
                return;
            }
            foreach (var (target, reason) in VciScreenDependencyResolver.ScriptTargets(script))
            {
                if (target is null)
                {
                    Unknown(location, reason);
                }
                else
                {
                    CheckTarget("Screen", target, location, faceplateFiles: null);
                }
            }
        }

        private void RequireRecapture(string property, string location) =>
            Gap(
                "faceplate-dependency-recapture",
                location,
                $"'{property}' uses a resource list that requires a capture with Saved dependency evidence."
            );

        private void Gap(string code, string location, string message) =>
            issues.Add(new(code, path, $"{location}: {message}"));

        private void Unknown(string location, string property) =>
            Gap(
                "unverified-dependency",
                location,
                $"Cannot bound the resource targets of '{property}'."
            );
    }

    private static bool IsTarget(string? type, string property) =>
        GraphicPropertyKey.IsGraphicProperty(property)
        || (type, property)
            is
                ("HmiScreenWindow", "Screen")
                or
                ("HmiFaceplateContainer", "ContainedType");

    private static CompiledListKind ListKind(string property) =>
        property.EndsWith("graphic", StringComparison.OrdinalIgnoreCase)
            ? CompiledListKind.Graphic
            : CompiledListKind.Text;

    private static string? Read(YamlMappingNode? node, string key) =>
        (Field(node, key) as YamlScalarNode)?.Value;

    private static bool TryVciTarget(YamlNode? value, string property, out string? target)
    {
        target = null;
        if (value is YamlMappingNode mapping && GraphicPropertyKey.IsGraphicProperty(property))
        {
            value = VciSourceReader.Property(mapping, "graphic");
            if (value is null)
            {
                return false;
            }
        }
        if (value is null)
        {
            return true;
        }
        if (value is not YamlScalarNode scalar)
        {
            return false;
        }
        target =
            scalar.Style == ScalarStyle.Plain
            && (
                scalar.Value == "~"
                || string.Equals(scalar.Value, "null", StringComparison.OrdinalIgnoreCase)
            )
                ? null
                : scalar.Value;
        return true;
    }

    private static IEnumerable<KeyValuePair<YamlNode, YamlNode>> Children(YamlMappingNode? node) =>
        node is null ? [] : node.Children;

    private static YamlNode? Field(YamlMappingNode? node, string key) =>
        VciSourceReader.Property(node, key)
        ?? node?.Children.FirstOrDefault(pair =>
            (pair.Key as YamlScalarNode)?.Value?.StartsWith(key + " AS ", StringComparison.Ordinal)
            == true
        ).Value;

    private static int? Id(string? text) =>
        int.TryParse(text, NumberStyles.None, CultureInfo.InvariantCulture, out var result)
            ? result
            : null;

    private static string? JsonTarget(JsonElement value) =>
        JsonText(value) ?? JsonText(JsonField(value, "graphic"));

    private static string? JsonText(JsonElement value) =>
        value.ValueKind == JsonValueKind.String ? value.GetString() : null;

    private static JsonElement JsonField(JsonElement value, string name) =>
        value.ValueKind == JsonValueKind.Object && value.TryGetProperty(name, out var field)
            ? field
            : default;

    private static IEnumerable<JsonElement> Array(JsonElement value) =>
        value.ValueKind == JsonValueKind.Array ? value.EnumerateArray() : [];
}
