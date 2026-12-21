using System.Text;
using System.Text.Json;
using Deifinu.Core.Rdf;
using Deifinu.Rdf;
using Xunit;

namespace Deifinu.Tests.Core.Rdf;

public sealed class RdfFaceplateInterfaceReaderTests
{
    [Fact]
    public void ReadsTypedDefaultsAndPreservesAnInterfaceEvent()
    {
        var binary = Contents(w =>
        {
            w.Write(3u);
            WriteItem(w, "Enabled", 1, [1, 0]);
            WriteItem(w, "Count", 3, [0]);
            WriteItem(w, "Caption", 14, [14, 0]);
            w.Write(1u);
            w.Write("Completed");
            w.Write("Pass the checked result.");
            w.Write(1u);
            w.Write("Result");
            w.Write(3u);
            w.Write(0u);
            w.Write("");
            w.Write(false);
        });

        var (properties, events) = RdfFaceplateInterfaceReader.ReadInterface(Reader(binary));
        var enabled = Assert.IsType<RdfFaceplateInterfaceProperty.ItemProperty>(properties[0]);
        Assert.False(Assert.IsType<RdfFaceplateValue.Boolean>(enabled.DefaultValue?.Value).Value);
        Assert.Null(Assert.IsType<RdfFaceplateInterfaceProperty.ItemProperty>(properties[1]).DefaultValue);
        Assert.Equal("Completed", Assert.Single(events).Name);
        Assert.Equal(3u, Assert.Single(events[0].Parameters).Signature.TypeSpecifier);

        var result = new Dictionary<string, object?>();
        RdfFaceplateInterfaceMapper.Map(new(properties, events, []), result);
        var projected = JsonSerializer.SerializeToElement(result, new JsonSerializerOptions(JsonSerializerDefaults.Web));
        var ports = projected.GetProperty("interface");
        Assert.False(ports[0].GetProperty("defaultValue").GetBoolean());
        Assert.False(ports[1].TryGetProperty("defaultValue", out _));
        Assert.Equal("", ports[2].GetProperty("defaultValue").GetString());
        Assert.Equal(
            "Pass the checked result.",
            projected.GetProperty("interfaceEvents")[0].GetProperty("description").GetString()
        );
    }

    [Fact]
    public void ReadsLocalStructureWithAnArrayAndJoinsTheInterfaceById()
    {
        var local = Contents(w =>
        {
            w.Write(1u);
            WriteTagHeader(w, 1, 80, "State", 30);
            w.Write(true);
            w.Write(2u);
            WriteTagHeader(w, 0, 81, "Ready", 1);
            w.Write((byte)0);
            WriteTagHeader(w, 2, 82, "Limits", 67);
            w.Write(1u);
            WriteTagHeader(w, 0, 83, "[0]", 3);
            w.Write((byte)0);
        });
        var iface = Contents(w =>
        {
            w.Write(1u);
            w.Write(0u);
            w.Write((byte)2);
            w.Write("Data");
            w.Write((byte)30);
            w.Write((byte)2);
            w.Write((byte)2);
            w.Write(105u);
            w.Write(80u);
            w.Write(0u);
        });
        var (properties, events) = RdfFaceplateInterfaceReader.ReadInterface(Reader(iface));
        var tags = RdfFaceplateInterfaceReader.ReadLocalTags(Reader(local));
        var tag = Assert.Single(tags);
        Assert.Equal(80u, tag.ObjectId);
        Assert.Equal(83u, Assert.Single(tag.Members![1].Members!).ElementId);

        var result = new Dictionary<string, object?>();
        RdfFaceplateInterfaceMapper.Map(new(properties, events, tags), result);
        var projected = JsonSerializer.SerializeToElement(result, new JsonSerializerOptions(JsonSerializerDefaults.Web));
        var port = projected.GetProperty("interface")[0];
        Assert.Equal("State", port.GetProperty("localTagName").GetString());
        Assert.Equal(105u, port.GetProperty("supportedStructerdTagType").GetProperty("objectId").GetUInt32());
        var array = projected.GetProperty("localTags")[0].GetProperty("member")[1];
        Assert.Equal("ChromDataType_IntArray", array.GetProperty("dataType").GetString());
        Assert.Equal("[0]", array.GetProperty("member")[0].GetProperty("name").GetString());
    }

    [Fact]
    public void RejectsDuplicateInterfaceNamesAndTruncatedEvents()
    {
        var duplicate = Contents(w =>
        {
            w.Write(2u);
            WriteItem(w, "Input", 1, [1, 1]);
            WriteItem(w, "Input", 1, [1, 0]);
            w.Write(0u);
        });
        Assert.Throws<InvalidDataException>(() => RdfFaceplateInterfaceReader.ReadInterface(Reader(duplicate)));

        var truncated = Contents(w =>
        {
            w.Write(0u);
            w.Write(1u);
            w.Write("Completed");
            w.Write("");
            w.Write(1u);
        });
        Assert.Throws<InvalidDataException>(() => RdfFaceplateInterfaceReader.ReadInterface(Reader(truncated)));
    }

    [Fact]
    public void RejectsUnsupportedOrAmbiguousLocalTagLayoutsAndExcessiveDepth()
    {
        var duplicate = Contents(w =>
        {
            w.Write(2u);
            WriteTagHeader(w, 0, 101, "Input", 1);
            w.Write(true);
            w.Write((byte)0);
            WriteTagHeader(w, 0, 101, "Other", 1);
            w.Write(true);
            w.Write((byte)0);
        });
        Assert.Throws<InvalidDataException>(() => RdfFaceplateInterfaceReader.ReadLocalTags(Reader(duplicate)));

        var unsupported = Contents(w =>
        {
            w.Write(1u);
            WriteTagHeader(w, 0, 101, "Input", 1);
            w.Write(true);
            w.Write((byte)0xff);
        });
        Assert.Throws<InvalidDataException>(() => RdfFaceplateInterfaceReader.ReadLocalTags(Reader(unsupported)));

        var deep = Contents(w =>
        {
            w.Write(1u);
            WriteTagHeader(w, 1, 101, "State", 30);
            w.Write(true);
            for (var depth = 1; depth <= RdfReadBudget.MaxDepth; depth++)
            {
                w.Write(1u);
                WriteTagHeader(w, 1, (uint)depth, "Nested", 30);
            }
            w.Write(0u);
        });
        Assert.Throws<InvalidDataException>(() => RdfFaceplateInterfaceReader.ReadLocalTags(Reader(deep)));
    }

    private static void WriteItem(BinaryWriter writer, string name, uint type, byte[] defaultValue)
    {
        writer.Write(0u);
        writer.Write((byte)1);
        writer.Write(name);
        writer.Write(type);
        writer.Write(0u);
        writer.Write("");
        writer.Write(defaultValue);
        writer.Write((byte)0);
        writer.Write(false);
    }

    private static void WriteTagHeader(BinaryWriter writer, byte kind, uint id, string name, byte type)
    {
        writer.Write(0u);
        writer.Write(kind);
        writer.Write(id);
        writer.Write(name);
        writer.Write(type);
    }

    private static byte[] Contents(Action<BinaryWriter> write)
    {
        using var buffer = new MemoryStream();
        using var writer = new BinaryWriter(buffer, Encoding.UTF8, leaveOpen: true);
        write(writer);
        writer.Flush();
        return buffer.ToArray();
    }

    private static RdfBinaryReader Reader(byte[] bytes) => new(bytes, new(CancellationToken.None));
}
