using System.Text;
using Deifinu.Core.Rdf;
using Deifinu.Rdf;
using Xunit;

namespace Deifinu.Tests.Core.Rdf;

public sealed class RdfCompiledScreenVisualTests
{
    [Fact]
    public void ReadsAndMapsTypedVisualPropertiesLayersAndNestedPartsInOrder()
    {
        var root = Screen(
            writer =>
            {
                writer.Write(3u);
                Item(writer, 20001, 0,
                    (2, 14, value => value.Write("DemoPlate_V_1_0")),
                    (4, 8, value => value.Write(600u)),
                    (5, 8, value => value.Write(400u)));
                Item(writer, 6000, 7,
                    (135, 40, value =>
                    {
                        value.Write(1u);
                        value.Write(8u);
                    }));
                Item(writer, 10011, 8,
                    (6, 1, value => value.Write(false)),
                    (7, 8, value => value.Write(20u)),
                    (9, 10, value => value.Write(22.5f)),
                    (98, 3, value => value.Write((short)-3)),
                    (101, 8, value => value.Write(0xff0000ffu)),
                    (205, 14, value => value.Write("text\r\nline")),
                    (242, 26, value =>
                    {
                        value.Write((byte)7);
                        value.Write(3u);
                        value.Write(50u);
                        value.Write(19u);
                    }),
                    (900_001, 14, value => value.Write("")));
            },
            writer =>
            {
                writer.Write(3u);
                Part(writer, 0, 201, null, 20002, 20);
                Part(writer, 0, 201, null, 20002, 21);
                Part(writer, 20, 154, "Nested part", 20034, 22);
            }
        );
        var visual = RdfCompiledScreenReader.ReadVisual(root, CancellationToken.None);
        Assert.Equal([0u, 7u, 8u], visual.Items.Select(item => item.ElementId));
        Assert.Equal([20u, 21u, 22u], visual.Parts.Select(part => part.Item.ElementId));
        var graphic = Assert.IsType<RdfFaceplateValue.Reference>(visual.Items[2].Properties[6].Value.Value);
        Assert.Equal(new RdfCompiledId(7, 3, 50, 19, null), graphic.Id);

        var diagnostics = new List<string>();
        var definition = RdfFaceplateMapper.Map(
            new("DemoPlate", "1.0") { Visual = visual },
            CancellationToken.None,
            reference =>
            {
                Assert.Equal(graphic.Id, reference);
                return new { graphic = "graphics/fixture.svg" };
            },
            diagnostics.Add
        );
        var screen = definition.GetProperty("faceplate");
        Assert.Equal(600, screen.GetProperty("properties").GetProperty("Width").GetInt32());
        Assert.Equal(400, screen.GetProperty("properties").GetProperty("Height").GetInt32());
        var layers = screen.GetProperty("parts");
        Assert.Equal(20, layers[0].GetProperty("elementId").GetInt32());
        Assert.Equal(21, layers[1].GetProperty("elementId").GetInt32());
        Assert.Equal("Nested part", layers[0].GetProperty("parts")[0].GetProperty("propertyName").GetString());
        var items = definition.GetProperty("screenItems");
        Assert.Equal(8, items[0].GetProperty("properties").GetProperty("ContainedItems").GetProperty("item")[0].GetInt32());
        var props = items[1].GetProperty("properties");
        Assert.False(props.GetProperty("Visible").GetBoolean());
        Assert.False(props.TryGetProperty("Enabled", out _));
        Assert.Equal(22.5, props.GetProperty("RotationAngle").GetDouble());
        Assert.Equal(-3, props.GetProperty("Left").GetInt32());
        Assert.Equal(0xff0000ffu, props.GetProperty("BackColor").GetUInt32());
        Assert.Equal("text\r\nline", props.GetProperty("Text").GetString());
        Assert.Equal("graphics/fixture.svg", props.GetProperty("Graphic").GetProperty("graphic").GetString());
        Assert.Equal("", props.GetProperty("unnamedProperty_900001").GetString());
        Assert.Contains("900001", Assert.Single(diagnostics), StringComparison.Ordinal);
    }

    [Theory]
    [InlineData(0, 2, "Duplicate")]
    [InlineData(9, 1, "unknown parent")]
    [InlineData(2, 1, "cyclic")]
    public void RejectsDuplicateElementsOrOrphanedAndCyclicParts(int secondParent, int secondId, string diagnostic)
    {
        var root = Screen(
            writer =>
            {
                writer.Write(1u);
                Item(writer, 20001, 0);
            },
            writer =>
            {
                writer.Write(2u);
                Part(writer, (uint)secondId, 201, null, 20002, 2);
                Part(writer, (uint)secondParent, 201, null, 20002, (uint)secondId);
            }
        );
        var exception = Assert.Throws<InvalidDataException>(() =>
            RdfCompiledScreenReader.ReadVisual(root, CancellationToken.None));
        Assert.Contains(diagnostic, exception.Message, StringComparison.Ordinal);
    }

    [Fact]
    public void RejectsAnUnknownUnframedValueTagBeforeReadingTheNextProperty()
    {
        var root = Screen(
            writer =>
            {
                writer.Write(1u);
                Item(writer, 20001, 0, (2, 250, value => value.Write("unreviewed")));
            },
            writer => writer.Write(0u)
        );
        var exception = Assert.Throws<InvalidDataException>(() =>
            RdfCompiledScreenReader.ReadVisual(root, CancellationToken.None));
        Assert.Contains("250", exception.Message, StringComparison.Ordinal);
        Assert.DoesNotContain("unreviewed", exception.Message, StringComparison.Ordinal);
    }

    private static void Item(
        BinaryWriter writer,
        uint type,
        uint id,
        params (uint Id, byte Tag, Action<BinaryWriter> Value)[] properties
    )
    {
        writer.Write(type);
        writer.Write((byte)0);
        writer.Write(id);
        writer.Write((uint)properties.Length);
        foreach (var property in properties)
        {
            writer.Write(property.Id);
            writer.Write(property.Tag);
            property.Value(writer);
            writer.Write((byte)0);
        }
    }

    private static void Part(BinaryWriter writer, uint owner, uint property, string? name, uint type, uint id)
    {
        writer.Write(owner);
        writer.Write(property);
        writer.Write(name is not null);
        if (name is not null)
        {
            writer.Write(name);
        }
        Item(writer, type, id);
    }

    private static RdfCatalogRecord Screen(Action<BinaryWriter> items, Action<BinaryWriter> parts)
    {
        var budget = new RdfReadBudget(CancellationToken.None);
        var itemKey = new RdfCatalogKey(274, 1);
        var partKey = new RdfCatalogKey(288, 1);
        var children = new Dictionary<RdfCatalogKey, RdfCatalogRecord>
        {
            [itemKey] = Record(itemKey, items),
            [partKey] = Record(partKey, parts),
        };
        return new(new(273, 1), new byte[16], children, true, budget, 0);

        RdfCatalogRecord Record(RdfCatalogKey key, Action<BinaryWriter> writePayload)
        {
            using var stream = new MemoryStream();
            using var writer = new BinaryWriter(stream, Encoding.UTF8, leaveOpen: true);
            writer.Write(new byte[16]);
            writePayload(writer);
            writer.Flush();
            return new(key, stream.ToArray(), new Dictionary<RdfCatalogKey, RdfCatalogRecord>(), true, budget, 1);
        }
    }
}
