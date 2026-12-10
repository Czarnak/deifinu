using System.Drawing;
using Deifinu.Contracts.Protocol;
using Deifinu.Contracts.Worker;
using Deifinu.Worker.Dispatch;
using Deifinu.Worker.Export;
using Xunit;

namespace Deifinu.Tests.Worker;

public class DefaultsProbePlanTests
{
    private enum Alignment
    {
        Center,
    }

    [Fact]
    public void TheProbeRefusesToRunWithoutPermissionToChangeTheProject()
    {
        var exception = Assert.Throws<WorkerRequestException>(() =>
            DefaultsProbePlan.RequireAllowed(new HmiDefaultsProbeParams { Device = "HMI_RT_1" })
        );

        Assert.Equal(ErrorCodes.InvalidRequest, exception.Code);
        Assert.Contains("allowProjectChanges", exception.Message);
    }

    [Fact]
    public void ThePermittedProbeNeedsADevice()
    {
        DefaultsProbePlan.RequireAllowed(
            new HmiDefaultsProbeParams { Device = "HMI_RT_1", AllowProjectChanges = true }
        );
        Assert.Throws<WorkerRequestException>(() =>
            DefaultsProbePlan.RequireAllowed(
                new HmiDefaultsProbeParams { AllowProjectChanges = true }
            )
        );
    }

    [Fact]
    public void ColorsUseTheVciExportForm()
    {
        Assert.Equal(
            "0xFF31344A",
            DefaultsProbePlan.Value(Color.FromArgb(255, 0x31, 0x34, 0x4A), Unexpected)
        );
        Assert.Equal(
            "0x00FFFFFF",
            DefaultsProbePlan.Value(Color.FromArgb(0, 255, 255, 255), Unexpected)
        );
    }

    [Fact]
    public void EnumsUseTheirNamesAndPlainValuesStayAsTheyAre()
    {
        Assert.Equal("Center", DefaultsProbePlan.Value(Alignment.Center, Unexpected));
        Assert.Equal((byte)1, DefaultsProbePlan.Value((byte)1, Unexpected));
        Assert.Equal(14.5f, DefaultsProbePlan.Value(14.5f, Unexpected));
        Assert.Equal(true, DefaultsProbePlan.Value(true, Unexpected));
        Assert.Equal("Text", DefaultsProbePlan.Value("Text", Unexpected));
        Assert.Null(DefaultsProbePlan.Value(null, Unexpected));
    }

    [Fact]
    public void NumbersJsonCannotHoldAreWrittenAsText()
    {
        Assert.Equal("NaN", DefaultsProbePlan.Value(float.NaN, Unexpected));
        Assert.Equal("Infinity", DefaultsProbePlan.Value(double.PositiveInfinity, Unexpected));
    }

    [Fact]
    public void OtherObjectsAreReadByTheCaller()
    {
        var part = new object();

        Assert.Equal(
            "nested",
            DefaultsProbePlan.Value(part, value => value == part ? "nested" : null)
        );
    }

    [Fact]
    public void ListsAreConvertedItemByItem()
    {
        Assert.Equal(
            new object?[] { "0xFF000000", 2 },
            Assert.IsAssignableFrom<IEnumerable<object?>>(
                DefaultsProbePlan.Value(new List<object> { Color.Black, 2 }, Unexpected)
            )
        );
    }

    [Fact]
    public void TheProbedTypesCoverEveryRenderedItemType()
    {
        Assert.Contains(
            "Siemens.Engineering.HmiUnified.UI.Shapes.HmiRectangle",
            DefaultsProbePlan.ItemTypes
        );
        Assert.Contains(
            "Siemens.Engineering.HmiUnified.UI.Widgets.HmiIOField",
            DefaultsProbePlan.ItemTypes
        );
        Assert.Equal(17, DefaultsProbePlan.ItemTypes.Count);
        Assert.Equal(
            "Probe_HmiRectangle",
            DefaultsProbePlan.ItemName(DefaultsProbePlan.ItemTypes[0])
        );
    }

    [Fact]
    public void TheScratchScreenNameSaysWhatItIs()
    {
        Assert.Equal(
            "DeifinuDefaultsProbe_20261210153000",
            DefaultsProbePlan.ScreenName(new DateTime(2026, 12, 10, 15, 30, 0, DateTimeKind.Utc))
        );
    }

    private static object? Unexpected(object value) =>
        throw new InvalidOperationException($"Unexpected nested read of {value}.");
}
