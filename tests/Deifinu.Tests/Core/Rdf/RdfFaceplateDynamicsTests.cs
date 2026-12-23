using System.Text;
using System.Text.Json;
using Deifinu.Core.Rdf;
using Deifinu.Rdf;
using Xunit;

namespace Deifinu.Tests.Core.Rdf;

public sealed class RdfFaceplateDynamicsTests
{
    [Fact]
    public void ReadsTagQualityDirectionAndQualifiedListIdentity()
    {
        var records = ReadBindings(writer =>
        {
            writer.Write(3u);
            WriteTag(writer, 0, true, null);
            WriteTag(writer, 1, false, "");
            writer.Write(14u);
            writer.Write(242u);
            writer.Write((byte)0);
            writer.Write((byte)3);
            WriteId(writer, 1, 21, 4);
            WriteId(writer, uint.MaxValue, 31, 99);
            writer.Write((byte)1);
            writer.Write(uint.MaxValue);
        });

        var oneWay = Assert.IsType<RdfDynamicSource.Tag>(records[0].Source);
        var twoWay = Assert.IsType<RdfDynamicSource.Tag>(records[1].Source);
        Assert.Equal(0, oneWay.Direction);
        Assert.True(oneWay.AffectsCurrentQuality);
        Assert.Equal(1, twoWay.Direction);
        Assert.False(twoWay.AffectsCurrentQuality);
        Assert.Null(records[0].Name);
        Assert.Equal("", records[1].Name);
        Assert.Equal(12u, records[0].ConverterId.ObjectId);
        Assert.Equal(0u, records[0].ConverterId.ElementId);
        var list = Assert.IsType<RdfDynamicSource.ResourceList>(records[2].Source);
        Assert.Equal((21u, 4u), (list.List.ObjectId!.Value, list.List.ElementId!.Value));
        Assert.Equal((31u, 99u), (list.TagId.ObjectId!.Value, list.TagId.ElementId!.Value));
        Assert.Null(records[2].ConverterId.ObjectId);
    }

    [Fact]
    public void ReadsSignedAndFloatingEndpointsAndFullWidthBitMasks()
    {
        var table = ReadConverters(writer =>
        {
            writer.Write(3u);
            WriteConverter(writer, 1, 1, row =>
            {
                row.Write((byte)2);
                WriteRowValues(row);
                row.Write((byte)1);
                WriteInteger(row, -5);
                row.Write((byte)11);
                row.Write(2.5);
            });
            WriteConverter(writer, 2, 5, row =>
            {
                row.Write((byte)3);
                WriteRowValues(row);
                row.Write(1ul << 63);
                row.Write(1ul << 63);
            });
            WriteConverter(writer, 3, 6, row =>
            {
                row.Write((byte)1);
                WriteRowValues(row);
                row.Write((byte)14);
                row.Write("2 < 5");
            });
        });

        var range = Assert.IsType<RdfConverterCondition.Range>(Assert.Single(table[1].Rows).Condition);
        Assert.Equal(-5, Assert.IsType<RdfFaceplateValue.Integer>(range.From.Value).Value);
        Assert.Equal(2.5, Assert.IsType<RdfFaceplateValue.Number>(range.To.Value).Value);
        Assert.Equal(-1, Assert.IsType<RdfFaceplateValue.Integer>(table[1].DefaultValue.Value).Value);
        var bit = Assert.IsType<RdfConverterCondition.BitPattern>(Assert.Single(table[2].Rows).Condition);
        Assert.Equal(1ul << 63, bit.Condition);
        Assert.Equal(1ul << 63, bit.Relevant);
        var expression = Assert.IsType<RdfConverterCondition.Expression>(Assert.Single(table[3].Rows).Condition);
        Assert.Equal("2 < 5", Assert.IsType<RdfFaceplateValue.Text>(expression.Value.Value).Value);
    }

    [Fact]
    public void ProjectsLegacyConverterShapeAndMatchesLocalTagById()
    {
        var bits = ReadConverters(writer =>
        {
            writer.Write(1u);
            WriteConverter(writer, 12, 5, row =>
            {
                row.Write((byte)3);
                WriteRowValues(row);
                row.Write(1ul << 63);
                row.Write(1ul << 63);
            });
        });
        var bindings = ReadBindings(writer =>
        {
            writer.Write(1u);
            WriteTag(writer, 1, true, null);
        });
        var faceplate = new RdfFaceplate("Synthetic", "1.0.0")
        {
            Dynamics = new(bindings, bits),
            InterfaceData = new([], [], [new(31, "LocalTag", 1, false, 0, null)]),
        };
        var element = new Dictionary<string, object?>();
        var diagnostics = new List<string>();
        RdfFaceplateDynamicsMapper.Map(faceplate, new Dictionary<uint, Dictionary<string, object?>>
        {
            [14] = element,
        }, _ => throw new InvalidOperationException(), diagnostics.Add, default);

        var dynamics = JsonSerializer.SerializeToElement(element["dynamics"], new JsonSerializerOptions(JsonSerializerDefaults.Web));
        var binding = dynamics.GetProperty("Opacity");
        Assert.Equal("biDirectional", binding.GetProperty("tagDynamic").GetProperty("direction").GetString());
        Assert.Equal("LocalTag", binding.GetProperty("tagDynamic").GetProperty("tag").GetProperty("name").GetString());
        var converter = binding.GetProperty("valueConverter");
        Assert.Equal(JsonValueKind.Null, converter.GetProperty("expression").ValueKind);
        var row = converter.GetProperty("mappingTable").GetProperty("mappingEntry");
        Assert.Equal("VCS20BitMappingEntry", row.GetProperty("$type").GetString());
        Assert.Equal("9223372036854775808", row.GetProperty("condition").GetString());
        Assert.Contains("Bidirectional RDF tag writes are unsupported in the offline viewer.", diagnostics);
        Assert.Contains("RDF tag quality propagation is unsupported in the offline viewer.", diagnostics);
    }

    [Fact]
    public void SeparatesKnownLimitationsFromDirectionAndAddressingErrors()
    {
        var tag = new RdfCompiledId(7, uint.MaxValue, 31, 1, null);
        var faceplate = new RdfFaceplate("Synthetic", "1.0.0")
        {
            Dynamics = new(
                [
                    new(14, 12, null, new RdfDynamicSource.Tag(tag, true, true, 1), default),
                    new(14, 6, null, new RdfDynamicSource.Tag(tag, false, false, 2), default),
                    new(14, 100, null, new RdfDynamicSource.Tag(tag, true, false, 0), default),
                ],
                new Dictionary<uint, RdfValueConverter>()
            ),
            InterfaceData = new([], [], [new(31, "LocalTag", 1, false, 0, null)]),
        };
        var element = new Dictionary<string, object?>();
        var errors = new List<string>();
        var warnings = new List<string>();
        RdfFaceplateDynamicsMapper.Map(
            faceplate,
            new Dictionary<uint, Dictionary<string, object?>> { [14] = element },
            _ => throw new InvalidOperationException(),
            errors.Add,
            CancellationToken.None,
            (code, _) => warnings.Add(code)
        );

        Assert.Equal(["rdf-bidirectional-write", "rdf-tag-quality"], warnings);
        Assert.Contains("Unsupported RDF tag direction 2.", errors);
        Assert.Contains("Indirect RDF tag addressing is unsupported.", errors);
        Assert.Contains("Dynamic authorization is unsupported on element 14.", errors);
        var json = JsonSerializer.SerializeToElement(element["dynamics"], new JsonSerializerOptions(JsonSerializerDefaults.Web));
        var binding = json.GetProperty("Opacity").GetProperty("tagDynamic");
        Assert.Equal("biDirectional", binding.GetProperty("direction").GetString());
        Assert.True(binding.GetProperty("affectsCurrentQuality").GetBoolean());
        Assert.False(binding.GetProperty("twoWay").GetBoolean());
    }

    [Fact]
    public void RejectsConverterRowThatCrossesItsFrame()
    {
        Assert.Throws<InvalidDataException>(() => ReadConverters(writer =>
        {
            writer.Write(1u);
            WriteConverter(writer, 1, 1, row =>
            {
                row.Write((byte)2);
                WriteRowValues(row);
                row.Write((byte)1);
                WriteInteger(row, 10);
            });
        }));
    }

    [Fact]
    public void IsolatesUnrecognizedConverterRowsFromFollowingTables()
    {
        var table = ReadConverters(writer =>
        {
            writer.Write(2u);
            WriteConverter(writer, 1, 200, row => row.Write((byte)240));
            WriteConverter(writer, 2, 1, row =>
            {
                row.Write((byte)2);
                WriteRowValues(row);
                row.Write((byte)1);
                WriteInteger(row, 10);
                WriteInteger(row, 20);
            });
        });

        Assert.Equal(240, Assert.IsType<RdfConverterCondition.Unsupported>(Assert.Single(table[1].Rows).Condition).Kind);
        Assert.IsType<RdfConverterCondition.Range>(Assert.Single(table[2].Rows).Condition);
    }

    private static IReadOnlyList<RdfDynamicBinding> ReadBindings(Action<BinaryWriter> write) =>
        RdfFaceplateDynamics.ReadBindings(new(Bytes(write), new(default)));

    private static IReadOnlyDictionary<uint, RdfValueConverter> ReadConverters(Action<BinaryWriter> write) =>
        RdfFaceplateDynamics.ReadConverters(new(Bytes(write), new(default)));

    private static byte[] Bytes(Action<BinaryWriter> write)
    {
        using var buffer = new MemoryStream();
        using var writer = new BinaryWriter(buffer, Encoding.UTF8, leaveOpen: true);
        write(writer);
        writer.Flush();
        return buffer.ToArray();
    }

    private static void WriteTag(BinaryWriter writer, byte direction, bool affectsQuality, string? name)
    {
        writer.Write(14u);
        writer.Write(12u);
        writer.Write(name is not null);
        if (name is not null)
            writer.Write(name);
        writer.Write((byte)1);
        writer.Write((byte)1);
        WriteId(writer, uint.MaxValue, 31, 1);
        writer.Write(true);
        writer.Write(affectsQuality);
        writer.Write(direction);
        WriteId(writer, uint.MaxValue, 12, 0);
    }

    private static void WriteId(BinaryWriter writer, uint system, uint target, uint element)
    {
        writer.Write((byte)7);
        writer.Write(system);
        writer.Write(target);
        writer.Write(element);
    }

    private static void WriteConverter(BinaryWriter writer, uint id, byte kind, Action<BinaryWriter> writeRow)
    {
        writer.Write(id);
        writer.Write(kind);
        WriteInteger(writer, -1);
        writer.Write(1u);
        var row = Bytes(writeRow);
        writer.Write((uint)row.Length + sizeof(uint));
        writer.Write(row);
        writer.Write("");
    }

    private static void WriteRowValues(BinaryWriter writer)
    {
        WriteInteger(writer, 8);
        writer.Write(true);
        WriteInteger(writer, 9);
        writer.Write((byte)1);
    }

    private static void WriteInteger(BinaryWriter writer, int value)
    {
        writer.Write((byte)4);
        writer.Write(value);
    }
}
