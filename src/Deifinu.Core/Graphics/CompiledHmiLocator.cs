using System.Globalization;
using System.Xml;
using System.Xml.Linq;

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

public sealed record CompiledGraphicsProbe(CompiledHmiDevice Device, int ImageCount);

/// <summary>Finds the compiled HMI device corresponding to a VCI workspace.</summary>
public sealed class CompiledHmiLocator(Rdf2XmlDecoder decoder)
{
    private const string RdfNamespace = "http://www.siemens.com/rdf";

    public async Task<CompiledHmiDevice> LocateAsync(
        string compiledPath,
        IEnumerable<string> workspaceScreenNames,
        CancellationToken cancellationToken = default
    )
    {
        var path = Path.TrimEndingDirectorySeparator(Path.GetFullPath(compiledPath));
        var names = workspaceScreenNames.ToHashSet(StringComparer.Ordinal);
        if (names.Count == 0)
        {
            throw new InvalidDataException(
                "The VCI workspace has no screen names with which to identify the compiled HMI device."
            );
        }

        if (Path.GetFileName(path).Equals("Saved", StringComparison.OrdinalIgnoreCase))
        {
            var explicitDevice = await ReadDeviceAsync(path, cancellationToken)
                .ConfigureAwait(false);
            if (!names.Overlaps(explicitDevice.Screens.Values))
            {
                throw new InvalidDataException(
                    "The VCI workspace and selected Saved folder have no matching screen names."
                );
            }
            return explicitDevice;
        }

        if (IsProjectFile(path))
        {
            path = Path.GetDirectoryName(path)!;
        }
        var devicesPath = Path.Combine(path, "IM", "HMI", "I");
        if (!Directory.Exists(devicesPath))
        {
            throw new DirectoryNotFoundException(
                "Choose a compiled TIA project or its IM/HMI/I/<device>/Saved folder."
            );
        }

        var exact = new List<CompiledHmiDevice>();
        var containing = new List<CompiledHmiDevice>();
        var contained = new List<CompiledHmiDevice>();
        foreach (
            var devicePath in Directory
                .EnumerateDirectories(devicesPath)
                .Order(StringComparer.Ordinal)
        )
        {
            cancellationToken.ThrowIfCancellationRequested();
            var savedDirectory = Path.Combine(devicePath, "Saved");
            if (
                !IsDeviceNumber(Path.GetFileName(devicePath))
                || !File.Exists(ChromIdentificationPath(savedDirectory))
            )
            {
                continue;
            }
            var candidate = await ReadDeviceAsync(savedDirectory, cancellationToken)
                .ConfigureAwait(false);
            var compiledNames = candidate.Screens.Values.ToHashSet(StringComparer.Ordinal);
            if (names.SetEquals(compiledNames))
            {
                exact.Add(candidate);
            }
            else if (names.IsSubsetOf(compiledNames))
            {
                containing.Add(candidate);
            }
            else if (compiledNames.Count > 0 && compiledNames.IsSubsetOf(names))
            {
                contained.Add(candidate);
            }
        }

        var matches = exact.Count > 0 ? exact : containing;
        if (matches.Count == 0)
        {
            // A compile may predate screens added to the workspace.
            matches = contained;
        }
        return matches.Count switch
        {
            1 => matches[0],
            0 => throw new InvalidDataException(
                "No compiled HMI device has a matching set of VCI screen names. If screen names changed since the compile, select its Saved folder directly."
            ),
            _ => throw new InvalidDataException(
                $"More than one compiled HMI device matches the VCI screen names ({string.Join(", ", matches.Select(device => device.Device))}). Select its Saved folder directly."
            ),
        };
    }

    public async Task<CompiledGraphicsProbe> ProbeAsync(
        string savedPath,
        CancellationToken cancellationToken = default
    )
    {
        var path = Path.TrimEndingDirectorySeparator(Path.GetFullPath(savedPath));
        var device = await ReadDeviceAsync(path, cancellationToken).ConfigureAwait(false);
        var library = Path.Combine(path, "graphics", "imageLibrary_127.rdf");
        if (!File.Exists(library))
        {
            return new(device, 0);
        }

        using var decoded = await decoder
            .DecodeAsync(library, cancellationToken)
            .ConfigureAwait(false);
        using var reader = OpenXml(decoded.FilePath);
        var count = 0;
        while (reader.Read())
        {
            cancellationToken.ThrowIfCancellationRequested();
            if (IsRdfData(reader, "BinaryResourceLibraryEntry"))
            {
                count++;
            }
        }
        return new(device, count);
    }

    private async Task<CompiledHmiDevice> ReadDeviceAsync(
        string savedPath,
        CancellationToken cancellationToken
    )
    {
        var deviceDirectory = Directory.GetParent(savedPath);
        if (
            !Path.GetFileName(savedPath).Equals("Saved", StringComparison.OrdinalIgnoreCase)
            || deviceDirectory is null
            || !IsDeviceNumber(deviceDirectory.Name)
            || !string.Equals(deviceDirectory.Parent?.Name, "I", StringComparison.OrdinalIgnoreCase)
            || !File.Exists(ChromIdentificationPath(savedPath))
        )
        {
            throw new DirectoryNotFoundException(
                "Choose a compiled HMI device's I/<device>/Saved folder containing general/ChromIdentification.rdf."
            );
        }

        var timestampPath = Path.Combine(savedPath, "config", "CompileTimestamp.txt");
        DateTimeOffset? compiledAt = null;
        if (File.Exists(timestampPath))
        {
            var text = await File.ReadAllTextAsync(timestampPath, cancellationToken)
                .ConfigureAwait(false);
            if (
                DateTimeOffset.TryParse(
                    text,
                    CultureInfo.InvariantCulture,
                    DateTimeStyles.AssumeUniversal,
                    out var value
                )
            )
            {
                compiledAt = value;
            }
        }

        using var decoded = await decoder
            .DecodeAsync(ChromIdentificationPath(savedPath), cancellationToken)
            .ConfigureAwait(false);
        var screens = new Dictionary<int, string>();
        var elementNames = new List<CompiledElementName>();
        var graphicLibraries = new List<int>();
        var device = new CompiledHmiDevice(
            savedPath,
            $"I/{deviceDirectory.Name}",
            compiledAt,
            screens
        )
        {
            ElementNames = elementNames.AsReadOnly(),
        };
        using var reader = OpenXml(decoded.FilePath);
        while (reader.Read())
        {
            cancellationToken.ThrowIfCancellationRequested();
            if (IsRdfData(reader, "ObjectMap"))
            {
                using var subtree = reader.ReadSubtree();
                var entry = XElement.Load(subtree, LoadOptions.PreserveWhitespace);
                var ns = entry.Name.Namespace;
                var type = (string?)entry.Element(ns + "objectTypeId");
                var name = (string?)entry.Element(ns + "objectName");
                if (
                    !int.TryParse(
                        (string?)entry.Element(ns + "objectId"),
                        NumberStyles.None,
                        CultureInfo.InvariantCulture,
                        out var id
                    )
                )
                {
                    continue;
                }
                if (type?.StartsWith("GraphicLibrary,", StringComparison.Ordinal) == true)
                {
                    graphicLibraries.Add(id);
                }
                else if (
                    type?.StartsWith("Screen,", StringComparison.Ordinal) == true
                    && !string.IsNullOrEmpty(name)
                    && File.Exists(device.ScreenPath(id))
                    && !screens.TryAdd(id, name)
                )
                {
                    throw new InvalidDataException(
                        $"The compiled HMI map contains duplicate entries for screen ID {id}."
                    );
                }
            }
            else if (IsRdfData(reader, "ElementMap"))
            {
                ReadElementNames(reader, elementNames, cancellationToken);
            }
        }
        var graphicCollectionId = graphicLibraries is [var only]
            ? only
            : CompiledHmiDevice.DefaultGraphicCollectionId;
        return device with
        {
            HasUnsavedCompile = ContextDiffersFromSaved(deviceDirectory, cancellationToken),
            GraphicCollectionId = graphicCollectionId,
            GraphicNames = elementNames
                .Where(entry => entry.ObjectId == graphicCollectionId)
                .Select(entry => new CompiledGraphicName(entry.ElementId, entry.Name))
                .ToArray(),
        };
    }

    private static readonly string LevelDelta = Path.Combine("config", "config.levelDelta");

    /// <summary>Whether <c>Context</c> has a file, other than the level delta, that Saved lacks or holds differently.</summary>
    private static bool ContextDiffersFromSaved(
        DirectoryInfo deviceDirectory,
        CancellationToken cancellationToken
    )
    {
        var context = Path.Combine(deviceDirectory.FullName, "Context");
        if (!Directory.Exists(context))
        {
            return false;
        }

        var saved = Path.Combine(deviceDirectory.FullName, "Saved");
        foreach (var file in Directory.EnumerateFiles(context, "*", SearchOption.AllDirectories))
        {
            cancellationToken.ThrowIfCancellationRequested();
            var relative = Path.GetRelativePath(context, file);
            if (string.Equals(relative, LevelDelta, StringComparison.OrdinalIgnoreCase))
            {
                continue;
            }

            var counterpart = Path.Combine(saved, relative);
            if (
                !File.Exists(counterpart)
                || new FileInfo(file).Length != new FileInfo(counterpart).Length
                || !File.ReadAllBytes(file).AsSpan().SequenceEqual(File.ReadAllBytes(counterpart))
            )
            {
                return true;
            }
        }

        return false;
    }

    private static void ReadElementNames(
        XmlReader reader,
        List<CompiledElementName> names,
        CancellationToken cancellationToken
    )
    {
        using var map = reader.ReadSubtree();
        map.MoveToContent();
        if (
            !map.ReadToDescendant("chromTypeId", RdfNamespace)
            || map.Depth != 1
            || !int.TryParse(
                map.ReadElementContentAsString().Trim(),
                NumberStyles.None,
                CultureInfo.InvariantCulture,
                out var objectId
            )
        )
        {
            return;
        }

        do
        {
            cancellationToken.ThrowIfCancellationRequested();
            if (
                map.NodeType == XmlNodeType.Element
                && map.Depth == 1
                && map.LocalName == "element"
                && map.NamespaceURI == RdfNamespace
            )
            {
                using var item = map.ReadSubtree();
                var entry = XElement.Load(item, LoadOptions.PreserveWhitespace);
                var ns = entry.Name.Namespace;
                var name = (string?)entry.Element(ns + "name");
                if (
                    !string.IsNullOrEmpty(name)
                    && int.TryParse(
                        (string?)entry.Element(ns + "elementId"),
                        NumberStyles.None,
                        CultureInfo.InvariantCulture,
                        out var id
                    )
                )
                {
                    names.Add(new(objectId, id, name));
                }
            }
        } while (map.Read());
    }

    private static string ChromIdentificationPath(string savedPath) =>
        Path.Combine(savedPath, "general", "ChromIdentification.rdf");

    private static bool IsProjectFile(string path)
    {
        var extension = Path.GetExtension(path);
        return extension.Length > 3
            && extension.StartsWith(".ap", StringComparison.OrdinalIgnoreCase)
            && char.IsAsciiDigit(extension[3])
            && File.Exists(path);
    }

    private static bool IsDeviceNumber(string name) =>
        int.TryParse(name, NumberStyles.None, CultureInfo.InvariantCulture, out _);

    private static XmlReader OpenXml(string path)
    {
        var reader = XmlReader.Create(
            path,
            new XmlReaderSettings { DtdProcessing = DtdProcessing.Prohibit, XmlResolver = null }
        );
        try
        {
            if (
                reader.MoveToContent() != XmlNodeType.Element
                || reader.LocalName != "RDF"
                || reader.NamespaceURI != RdfNamespace
            )
            {
                throw new InvalidDataException(
                    "RDF2XML output is missing the Siemens RDF root element."
                );
            }
            return reader;
        }
        catch
        {
            reader.Dispose();
            throw;
        }
    }

    private static bool IsRdfData(XmlReader reader, string type) =>
        reader.NodeType == XmlNodeType.Element
        && reader.LocalName == "data"
        && reader.NamespaceURI == RdfNamespace
        && reader.GetAttribute("type", "http://www.w3.org/2001/XMLSchema-instance") == type;
}
