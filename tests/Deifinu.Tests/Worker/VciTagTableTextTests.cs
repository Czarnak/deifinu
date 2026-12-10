using Deifinu.Worker.Export;
using Xunit;

namespace Deifinu.Tests.Worker;

public class VciTagTableTextTests
{
    // The shape HmiTagComposition.Export writes in V21.1: no table wrapper, a blank line between tags, and the
    // sections in no fixed order.
    private const string LiveExport =
        "#Version: 2.0\r\n"
        + "#DirectExport\r\n"
        + "\r\n"
        + "StructureTags:\r\n"
        + "  Motor_1:\r\n"
        + "    ObjectType: HmiStructureTag\r\n"
        + "    .Speed:\r\n"
        + "      ObjectType: HmiSimpleTagMember\r\n"
        + "\r\n"
        + "SimpleTags:\r\n"
        + "  Start:\r\n"
        + "    ObjectType: HmiSimpleTag\r\n"
        + "    DataType: Bool\r\n"
        + "\r\n"
        + "  Stop:\r\n"
        + "    ObjectType: HmiSimpleTag\r\n"
        + "\r\n";

    // The same table as the TIA Portal UI's VCI export writes it.
    private const string VciExport =
        "#Version: 2.0\r\n"
        + "#DirectExport\r\n"
        + "\r\n"
        + "TagTables:\r\n"
        + "  Drive tags:\r\n"
        + "    ObjectType: TagTable\r\n"
        + "    SimpleTags:\r\n"
        + "      Start:\r\n"
        + "        ObjectType: HmiSimpleTag\r\n"
        + "        DataType: Bool\r\n"
        + "      Stop:\r\n"
        + "        ObjectType: HmiSimpleTag\r\n"
        + "    StructureTags:\r\n"
        + "      Motor_1:\r\n"
        + "        ObjectType: HmiStructureTag\r\n"
        + "        .Speed:\r\n"
        + "          ObjectType: HmiSimpleTagMember\r\n"
        + "\r\n";

    [Fact]
    public void ALiveExportBecomesTheVciFileByteForByte()
    {
        Assert.Equal(VciExport, VciTagTableText.ToVciForm(LiveExport, "Drive tags"));
    }

    [Fact]
    public void ArrayTagsFollowStructureTagsAndUnknownSectionsComeLast()
    {
        var live =
            "#Version: 2.0\n#DirectExport\n\nFutureTags:\n  F: 1\nArrayTags:\n  A: 1\n\nSimpleTags:\n  S: 1\n";

        var vci = VciTagTableText.ToVciForm(live, "T");

        Assert.Equal(
            "#Version: 2.0\n#DirectExport\n\nTagTables:\n  T:\n    ObjectType: TagTable\n"
                + "    SimpleTags:\n      S: 1\n    ArrayTags:\n      A: 1\n    FutureTags:\n      F: 1\n\n",
            vci
        );
    }

    [Theory]
    [InlineData("Plain name", "Plain name")]
    [InlineData("Tags: old", "'Tags: old'")]
    [InlineData("#1", "'#1'")]
    [InlineData("It's", "It's")]
    [InlineData("'Quoted'", "'''Quoted'''")]
    public void TableNamesThatYamlWouldMisreadAreQuoted(string name, string written)
    {
        var vci = VciTagTableText.ToVciForm("#Version: 2.0\n\nSimpleTags:\n  S: 1\n", name);

        Assert.Contains($"\n  {written}:\n", vci);
    }

    [Fact]
    public void AnEmptyTableKeepsOnlyItsWrapper()
    {
        Assert.Equal(
            "#Version: 2.0\n#DirectExport\n\nTagTables:\n  Empty:\n    ObjectType: TagTable\n\n",
            VciTagTableText.ToVciForm("#Version: 2.0\n#DirectExport\n\n", "Empty")
        );
    }
}
