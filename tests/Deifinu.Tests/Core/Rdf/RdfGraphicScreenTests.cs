using Deifinu.Core.Graphics;
using Deifinu.Core.Rdf;
using Deifinu.Core.Vci;
using Deifinu.Rdf;
using Xunit;
using YamlDotNet.RepresentationModel;

namespace Deifinu.Tests.Core.Rdf;

public sealed class RdfGraphicScreenTests
{
    [Fact]
    public async Task JoinsStaticTagAndExpressionReferencesWithDefaultsInSlotOrder()
    {
        using var fixture = new ScreenFixture();
        fixture.Write(
            [new(10, "Logo", 20), new(30, "Lamp")],
            [new(40, "Expression lamp")],
            [new(30, 45, false), new(40, 46, true)],
            [new(45, 50, [0, 51, 52]), new(46, 60, [61])]
        );

        var result = await Join(
            fixture.Device,
            """
            ValueConverters:
              State:
                Default AS Ref: GraphicCollection.Off
                Entries:
                  Entry_0: {Value AS Ref: ''}
                  Entry_1: {Value AS Ref: GraphicCollection.Green}
                  Entry_2: {Value AS Ref: GraphicCollection.Red}
              Expression:
                Default AS Ref: GraphicCollection.Expression default
                Entries:
                  Entry_0: {Value AS Ref: GraphicCollection.Expression value}
            Layers:
              Main:
                Items:
                  Logo: {Graphic: GraphicCollection.Brand}
                  Lamp:
                    Dynamics:
                      Graphic: {ObjectType: HmiTagDynamic, ValueConverter: State}
                  Expression lamp:
                    Dynamics:
                      Graphic: {ObjectType: HmiExpressionDynamic, ValueConverter: Expression}
            """,
            20, 50, 51, 52, 60, 61
        );

        Assert.Equal("Brand", result.Names[20]);
        Assert.Equal("Off", result.Names[50]);
        Assert.Equal("Green", result.Names[51]);
        Assert.Equal("Red", result.Names[52]);
        Assert.Equal("Expression default", result.Names[60]);
        Assert.Equal("Expression value", result.Names[61]);
        Assert.Equal(6, result.Names.Count);
        Assert.Empty(result.Diagnostics);
    }

    [Fact]
    public async Task DoesNotReplaceAuthoritativeNamesOrJoinAmbiguousItemsAndMissingSlots()
    {
        using var fixture = new ScreenFixture();
        fixture.Write(
            [new(10, "Authoritative logo", 20), new(11, "Repeated", 21), new(12, "Lamp")],
            [new(13, "Repeated")],
            [new(12, 45, false)],
            [new(45, 50, [0, 51])]
        );
        var device = fixture.Device with { GraphicNames = [new(20, "Compiled name")] };

        var result = await Join(
            device,
            """
            ValueConverters:
              State:
                Default AS Ref: GraphicCollection.Off
                Entries:
                  Entry_0: {Value AS Ref: GraphicCollection.Absent}
                  Entry_1: {Value AS Ref: GraphicCollection.Green}
            Layers:
              Main:
                Items:
                  Authoritative logo: {Graphic: GraphicCollection.Alternative name}
                  Repeated: {Graphic: GraphicCollection.Ambiguous}
                  Lamp:
                    Dynamics:
                      Graphic: {ObjectType: HmiTagDynamic, ValueConverter: State}
            """,
            20, 21, 50, 51
        );

        Assert.Equal("Compiled name", result.Names[20]);
        Assert.Equal("Off", result.Names[50]);
        Assert.Equal("Green", result.Names[51]);
        Assert.False(result.Names.ContainsKey(21));
        Assert.Contains(result.Diagnostics, d =>
            d is { Code: "graphic-name-conflict", GraphicName: "Alternative name" }
        );
        Assert.Contains(result.Diagnostics, d =>
            d is { Code: "graphic-reference-unjoined", GraphicName: "Ambiguous" }
        );
        Assert.Contains(result.Diagnostics, d =>
            d is { Code: "graphic-reference-unjoined", GraphicName: "Absent" }
        );
    }

    [Fact]
    public async Task RechecksTheScreenAndCollectionWhenTheInputsChange()
    {
        using var fixture = new ScreenFixture();
        fixture.Write([new(10, "Logo", 20)], [], [], []);
        const string screen =
            """
            Layers:
              Main:
                Items:
                  Logo: {Graphic: GraphicCollection.Brand}
            """;
        var reader = RdfGraphicNameJoin.Create(new RdfReadBudget(CancellationToken.None));
        var packages = Package(screen);
        var imageIds = new HashSet<int> { 20, 21 };
        var first = await reader.JoinAsync(fixture.Device, packages, imageIds);
        var foreign = await reader.JoinAsync(
            fixture.Device with { GraphicCollectionId = 1289 }, packages, imageIds
        );
        fixture.Write([new(10, "Logo", 21)], [], [], []);
        var second = await reader.JoinAsync(fixture.Device, packages, imageIds);

        Assert.Equal(new KeyValuePair<int, string>(20, "Brand"), Assert.Single(first.Names));
        Assert.Empty(foreign.Names);
        Assert.Equal(new KeyValuePair<int, string>(21, "Brand"), Assert.Single(second.Names));
    }

    private static Task<GraphicNameJoinResult> Join(
        CompiledHmiDevice device, string yaml, params int[] imageIds
    ) => RdfGraphicNameJoin.Create(new RdfReadBudget(CancellationToken.None))
        .JoinAsync(device, Package(yaml), imageIds.ToHashSet());

    private static VciScreenPackage[] Package(string yaml)
    {
        var stream = new YamlStream();
        using var text = new StringReader(
            "Screens:\n  Overview:\n"
                + string.Join('\n', yaml.Split('\n').Select(line => $"    {line}"))
        );
        stream.Load(text);
        return
        [
            new(
                "Synthetic",
                new(
                    "Screens/Overview.screen.hmi.yml",
                    ReadOnlyMemory<byte>.Empty,
                    "2.0",
                    false,
                    (YamlMappingNode)stream.Documents[0].RootNode
                ),
                null, null, null, null
            ),
        ];
    }

    private sealed class ScreenFixture : IDisposable
    {
        private readonly string _directory = Path.Combine(
            Path.GetTempPath(), $"deifinu-rdf-screen-{Guid.NewGuid():N}"
        );

        public CompiledHmiDevice Device => new(
            _directory, "Synthetic", null, new Dictionary<int, string> { [11] = "Overview" }
        ) { GraphicCollectionId = 257 };

        public void Write(Item[] items, Item[] parts, Binding[] bindings, Converter[] converters)
        {
            Directory.CreateDirectory(Path.Combine(_directory, "screens"));
            const uint rootOffset = 53;
            const uint rootHeaderSize = 68;
            var catalogs = new (uint Id, uint Layout, byte[] Payload)[]
            {
                (274, 0x06000010, Payload(items, WriteItem)),
                (288, 0x06000010, Payload(parts, (writer, part) =>
                {
                    writer.Write(0u);
                    writer.Write(201u);
                    writer.Write((byte)0);
                    WriteItem(writer, part);
                })),
                (275, 0x0b000010, Payload(bindings, WriteBinding)),
                (293, 0x04000010, Payload(converters, WriteConverter)),
            };
            var nestedLength = (uint)catalogs.Sum(catalog => 16 + catalog.Payload.Length);
            using var output = new BinaryWriter(File.Create(Device.ScreenPath(11)));
            output.Write("RDF\0"u8);
            output.Write(new byte[] { 0x15, 0, 2, 1, 0x0a, 9, 0, 0, 0, 3, 0, 0, 0 });
            output.Write(35u);
            output.Write(0x01010020u);
            output.Write(rootHeaderSize + nestedLength);
            output.Write(0ul);
            output.Write(1u);
            output.Write(273u);
            output.Write(11u);
            output.Write(rootOffset);
            output.Write(0x01010000 + rootHeaderSize);
            output.Write(nestedLength);
            output.Write(273u);
            output.Write(11u);
            output.Write(catalogs.Length);
            var offset = rootOffset + rootHeaderSize;
            foreach (var (id, _, payload) in catalogs)
            {
                output.Write(id);
                output.Write(0u);
                output.Write(offset);
                offset += (uint)(16 + payload.Length);
            }
            foreach (var (id, layout, payload) in catalogs)
            {
                output.Write(layout);
                output.Write(payload.Length);
                output.Write(id);
                output.Write(0u);
                output.Write(payload);
            }
        }

        private static byte[] Payload<T>(T[] records, Action<BinaryWriter, T> write)
        {
            using var memory = new MemoryStream();
            using var writer = new BinaryWriter(memory);
            writer.Write(records.Length);
            foreach (var record in records)
            {
                write(writer, record);
            }
            return memory.ToArray();
        }

        private static void WriteItem(BinaryWriter writer, Item item)
        {
            writer.Write(1u);
            writer.Write((byte)0);
            writer.Write(item.Id);
            writer.Write(item.GraphicId == 0 ? 1u : 2u);
            writer.Write(2u);
            writer.Write((byte)14);
            writer.Write(item.Name);
            writer.Write((byte)0);
            if (item.GraphicId != 0)
            {
                writer.Write(242u);
                WriteGraphic(writer, item.GraphicId);
                writer.Write((byte)0);
            }
        }

        private static void WriteBinding(BinaryWriter writer, Binding binding)
        {
            writer.Write(binding.Item);
            writer.Write(242u);
            writer.Write((byte)0);
            writer.Write((byte)(binding.Expression ? 7 : 1));
            if (binding.Expression)
            {
                writer.Write(0u);
            }
            else
            {
                writer.Write((byte)1);
                writer.Write((byte)0);
                writer.Write(new byte[3]);
            }
            writer.Write((byte)3);
            writer.Write(uint.MaxValue);
            writer.Write(binding.ConverterId);
        }

        private static void WriteConverter(BinaryWriter writer, Converter converter)
        {
            writer.Write(converter.Id);
            writer.Write((byte)5);
            WriteGraphic(writer, converter.Default);
            writer.Write(converter.Entries.Length);
            foreach (var id in converter.Entries)
            {
                writer.Write(id == 0 ? 27u : 39u);
                writer.Write((byte)3);
                WriteGraphic(writer, id);
                writer.Write((byte)0);
                writer.Write((byte)14);
                writer.Write("");
                writer.Write((byte)1);
                writer.Write(0ul);
                writer.Write(1ul);
            }
            writer.Write("");
        }

        private static void WriteGraphic(BinaryWriter writer, uint id)
        {
            if (id == 0)
            {
                writer.Write((byte)1);
                writer.Write(false);
                return;
            }
            writer.Write((byte)26);
            writer.Write((byte)7);
            writer.Write(3u);
            writer.Write(257u);
            writer.Write(id);
        }

        public void Dispose()
        {
            // ScreenFixture owns this exact file and its two containing directories.
            File.Delete(Device.ScreenPath(11));
            Directory.Delete(Path.Combine(_directory, "screens"));
            Directory.Delete(_directory);
        }
    }

    private sealed record Item(uint Id, string Name, uint GraphicId = 0);
    private sealed record Binding(uint Item, uint ConverterId, bool Expression);
    private sealed record Converter(uint Id, uint Default, uint[] Entries);
}
