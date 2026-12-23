using System.Collections.ObjectModel;
using System.Globalization;
using System.Xml;
using System.Xml.Linq;

namespace Deifinu.Rdf;

internal sealed record RdfIdentification(
    RdfDeviceIdentity Device,
    IReadOnlyList<RdfCatalog> Catalogs
)
{
    private const uint ObjectMap = 26;
    private const uint ElementMap = 27;
    private const ushort ScreenType = 3;
    private const ushort FaceplateType = 7;
    private const ushort GraphicLibraryType = 82;
    private const int MapPrefixLength = 13;
    private const int MaximumMapEntries = 65_536;
    private const int MaximumMetadataBytes = 2 * 1024 * 1024;
    private const int MaximumTimestampBytes = 128;
    public const string CatalogPath = "general/ChromIdentification.rdf";
    public const string MainPath = "general/main.rdf";
    public const string DownloadTaskPath = "DownloadTask.xml";
    public const string CompileTimestampPath = "config/CompileTimestamp.txt";

    public static async ValueTask<RdfIdentification> ReadAsync(
        string savedDirectory,
        RdfReadBudget budget
    )
    {
        var catalog = await RdfCatalogFile
            .ReadAsync(Path.Combine(savedDirectory, CatalogPath), budget)
            .ConfigureAwait(false);
        var objects = catalog.RequireRoot(ObjectMap).PayloadReader();
        objects.Skip(MapPrefixLength);
        var objectCount = objects.ReadCount(MaximumMapEntries);
        var objectIds = new HashSet<int>();
        var screens = new Dictionary<int, string>();
        var faceplates = new Dictionary<int, string>();
        int? graphicCollection = null;
        for (var index = 0; index < objectCount; index++)
        {
            var record = objects.ReadFrame();
            var id = ReadId(record);
            if (!objectIds.Add(id))
            {
                throw new InvalidDataException("Duplicate RDF identification object ID.");
            }
            var type = record.ReadUInt16();
            if (type is not (ScreenType or FaceplateType or GraphicLibraryType))
            {
                continue;
            }
            record.Skip(6);
            var name = record.ReadString();
            if (type is ScreenType or FaceplateType)
            {
                if (string.IsNullOrEmpty(name))
                {
                    throw new InvalidDataException("An RDF identification object name is empty.");
                }
                (type == ScreenType ? screens : faceplates).Add(id, name);
            }
            else
            {
                if (graphicCollection is not null)
                {
                    throw new InvalidDataException("The RDF graphic collection is ambiguous.");
                }
                graphicCollection = id;
            }
        }
        objects.RequireEnd();

        var elements = catalog.RequireRoot(ElementMap).PayloadReader();
        elements.Skip(MapPrefixLength);
        var collectionCount = elements.ReadCount(MaximumMapEntries);
        var names = ReadElementNames(elements, collectionCount);
        elements.RequireEnd();

        var metadata = await ReadManifestAsync(savedDirectory, budget).ConfigureAwait(false);
        var resourceSystemId = await ReadResourceSystemIdAsync(savedDirectory, metadata, budget)
            .ConfigureAwait(false);
        var compiledAt = await ReadTimestampAsync(savedDirectory, budget).ConfigureAwait(false);
        var deviceNumber = Directory.GetParent(savedDirectory)?.Name;
        var device = new RdfDeviceIdentity(
            $"I/{deviceNumber}",
            metadata?.TargetVersion,
            compiledAt,
            new ReadOnlyDictionary<int, string>(screens),
            graphicCollection
        )
        {
            Faceplates = new ReadOnlyDictionary<int, string>(faceplates),
            ResourceSystemId = resourceSystemId,
            ProjectId = metadata?.RuntimeProjectId,
            ProjectName = metadata?.ProjectName,
            SoftwareName = metadata?.SoftwareName,
            DeviceType = metadata?.DeviceType,
            ElementNames = new ReadOnlyDictionary<(int, int), string>(names),
        };
        return new(
            device,
            [new(26, "object-map", objectCount), new(27, "element-map", collectionCount)]
        );
    }

    private static async ValueTask<uint> ReadResourceSystemIdAsync(
        string savedDirectory,
        RdfCompileManifest? manifest,
        RdfReadBudget budget
    )
    {
        var path = Path.Combine(savedDirectory, MainPath);
        if (!File.Exists(path))
        {
            budget.VerifyMissing?.Invoke(path);
            return RdfDeviceIdentity.LegacyResourceSystemId;
        }
        var bytes = await budget.ReadFileAsync(path, MaximumMetadataBytes).ConfigureAwait(false);
        var identity = RdfCatalogFile.ParseMainIdentity(bytes, budget).PayloadReader();
        var software = identity.ReadString();
        var systemId = identity.ReadUInt32();
        identity.Skip(9); // Trailing metadata in the observed catalog 1 layout.
        identity.RequireEnd();
        if (string.IsNullOrWhiteSpace(software) || systemId is 0 or uint.MaxValue)
            throw new InvalidDataException("The Saved main catalog has an invalid resource system identity.");
        if (manifest?.SoftwareName is { } expected && !string.Equals(software, expected, StringComparison.Ordinal))
            throw new InvalidDataException("The Saved main catalog and manifest identify different HMI software.");
        return systemId;
    }

    public static async ValueTask<RdfCompileManifest?> ReadManifestAsync(
        string savedDirectory,
        RdfReadBudget budget
    )
    {
        var path = Path.Combine(savedDirectory, DownloadTaskPath);
        if (!File.Exists(path))
        {
            budget.VerifyMissing?.Invoke(path);
            return null;
        }
        var bytes = await budget.ReadFileAsync(path, MaximumMetadataBytes).ConfigureAwait(false);
        using var stream = new MemoryStream(bytes.ToArray(), writable: false);
        using var reader = XmlReader.Create(
            stream,
            new XmlReaderSettings
            {
                DtdProcessing = DtdProcessing.Prohibit,
                XmlResolver = null,
                MaxCharactersInDocument = MaximumMetadataBytes,
            }
        );
        XDocument document;
        try
        {
            document = XDocument.Load(reader);
        }
        catch (XmlException exception)
        {
            throw new InvalidDataException("The Saved compile manifest is invalid.", exception);
        }
        budget.Check();
        if (document.Root is not { Name.LocalName: "DownloadTask" } root)
        {
            throw new InvalidDataException("The Saved compile manifest has an unexpected root.");
        }
        var entries = root.Elements(root.Name.Namespace + "ProjectInfo").Take(2).ToArray();
        if (entries.Length > 1)
        {
            throw new InvalidDataException(
                "The Saved compile manifest has ambiguous project metadata."
            );
        }
        if (entries is not [var entry])
        {
            return null;
        }
        var runtimeProjectId = Field(entry, "ProjectId");
        return new(
            Field(entry, "ESProjectName"),
            Field(entry, "ESDeviceName"),
            Field(entry, "DeviceType"),
            Field(entry, "DeviceVersion"),
            Guid.TryParse(runtimeProjectId, out var projectId) ? projectId : null
        );
    }

    private static async ValueTask<DateTimeOffset?> ReadTimestampAsync(
        string savedDirectory,
        RdfReadBudget budget
    )
    {
        var path = Path.Combine(savedDirectory, CompileTimestampPath);
        if (!File.Exists(path))
        {
            budget.VerifyMissing?.Invoke(path);
            return null;
        }
        var bytes = await budget.ReadFileAsync(path, MaximumTimestampBytes).ConfigureAwait(false);
        using var stream = new MemoryStream(bytes.ToArray(), writable: false);
        using var reader = new StreamReader(stream);
        return DateTimeOffset.TryParse(
            reader.ReadToEnd(),
            CultureInfo.InvariantCulture,
            DateTimeStyles.AssumeUniversal,
            out var parsed
        )
            ? parsed
            : null;
    }

    private static Dictionary<(int Collection, int Element), string> ReadElementNames(
        RdfBinaryReader elements,
        int collectionCount
    )
    {
        var collectionIds = new HashSet<int>();
        var names = new Dictionary<(int, int), string>();
        for (var index = 0; index < collectionCount; index++)
        {
            var collection = elements.ReadFrame();
            var id = ReadId(collection);
            if (!collectionIds.Add(id))
            {
                throw new InvalidDataException("Duplicate RDF identification collection ID.");
            }
            var count = collection.ReadCount(
                MaximumMapEntries - names.Count,
                minimumRecordSize: 14
            );
            for (var element = 0; element < count; element++)
            {
                var elementId = ReadId(collection);
                collection.Skip(4);
                var name = collection.ReadString();
                if (!names.TryAdd((id, elementId), name))
                {
                    throw new InvalidDataException("Duplicate RDF identification element ID.");
                }
                ReadElementDetails(collection);
            }
            collection.RequireEnd();
        }
        return names;
    }

    private static void ReadElementDetails(RdfBinaryReader collection)
    {
        switch (collection.ReadByte())
        {
            case 128:
                var translations = collection.ReadUInt16();
                for (var index = 0; index < translations; index++)
                {
                    collection.Skip(4);
                    collection.ReadString();
                }
                break;
            case 0:
                break;
            default:
                throw new InvalidDataException("Unsupported RDF identification element flags.");
        }
        var properties = collection.ReadCount(MaximumMapEntries, minimumRecordSize: 3);
        for (var index = 0; index < properties; index++)
        {
            collection.ReadString();
            collection.Skip(2);
        }
    }

    private static int ReadId(RdfBinaryReader reader)
    {
        var id = reader.ReadInt32();
        return id >= 0
            ? id
            : throw new InvalidDataException("An RDF identification ID is out of range.");
    }

    private static string? Field(XElement element, string name) =>
        (string?)element.Attribute(name) is { Length: > 0 } value ? value : null;
}

internal sealed record RdfCompileManifest(
    string? ProjectName,
    string? SoftwareName,
    string? DeviceType,
    string? TargetVersion,
    Guid? RuntimeProjectId
);
