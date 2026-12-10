using Deifinu.Contracts.Protocol;
using Deifinu.Contracts.Worker;
using Deifinu.Worker.Dispatch;
using Deifinu.Worker.Export;
using Xunit;

namespace Deifinu.Tests.Worker;

public class HmiExportPlanTests
{
    [Fact]
    public void APanelsFilesSitInTheDeviceFolderLikeTheVciExport()
    {
        Assert.Equal("TH-350E1", HmiExportPlan.DevicePath("TH-350E1", "HMI_RT_1", null));
    }

    [Fact]
    public void APcStationsFilesSitInASoftwareFolderBelowTheStation()
    {
        Assert.Equal(
            "PC-System_1/HMI_RT_4",
            HmiExportPlan.DevicePath("PC-System_1", "HMI_RT_4", "System:Device.PC")
        );
    }

    [Theory]
    [InlineData("..")]
    [InlineData("a/b")]
    [InlineData("a\\b")]
    [InlineData("a:b")]
    [InlineData("")]
    public void NamesThatAreNotOneFolderAreRefused(string name)
    {
        var exception = Assert.Throws<WorkerRequestException>(() =>
            HmiExportPlan.DevicePath(name, "HMI_RT_1", null)
        );

        Assert.Equal(ErrorCodes.InvalidRequest, exception.Code);
    }

    [Fact]
    public void AGroupPathBecomesNestedFolders()
    {
        Assert.Equal(
            System.IO.Path.Combine("Screens", "PopUp", "CK"),
            HmiExportPlan.GroupFolder("Screens", "PopUp/CK")
        );
        Assert.Equal("Screens", HmiExportPlan.GroupFolder("Screens", ""));
    }

    [Fact]
    public void AGroupNamedLikeAParentFolderIsRefused()
    {
        Assert.Throws<WorkerRequestException>(() =>
            HmiExportPlan.GroupFolder("Screens", "a/../..")
        );
    }

    private static readonly LiveScreen[] Available =
    [
        new() { Name = "Main", Group = "" },
        new() { Name = "Cnt_Main", Group = "Content/Main" },
        new() { Name = "Login", Group = "PopUp" },
    ];

    [Fact]
    public void SelectedScreensKeepTheDeviceOrderAndUnknownNamesAreReported()
    {
        var (chosen, notFound) = HmiExportPlan.Select(
            Available,
            ["Login", "Nope", "Main", "Login"],
            all: false
        );

        Assert.Equal(["Main", "Login"], chosen.Select(screen => screen.Name));
        Assert.Equal(["Nope"], notFound);
    }

    [Fact]
    public void AllScreensIgnoresTheNames()
    {
        var (chosen, notFound) = HmiExportPlan.Select(Available, ["Nope"], all: true);

        Assert.Equal(3, chosen.Count);
        Assert.Empty(notFound);
    }

    [Fact]
    public void ScreenNamesMatchExactly()
    {
        var (chosen, notFound) = HmiExportPlan.Select(Available, ["main"], all: false);

        Assert.Empty(chosen);
        Assert.Equal(["main"], notFound);
    }

    [Fact]
    public void AnUnknownDeviceNamesTheDevicesThereAre()
    {
        var exception = LiveSessionRules.DeviceNotFound("TH-999", ["TH-350E1 (HMI_RT_1)"]);

        Assert.Equal(ErrorCodes.TargetNotFound, exception.Code);
        Assert.Contains("'TH-999'", exception.Message);
        Assert.Contains("TH-350E1 (HMI_RT_1)", exception.Message);
    }

    [Fact]
    public void FilesWrittenSinceTheSnapshotAreFoundByTheirRealNames()
    {
        // Openness returns "Default tag table" for the file it writes as "Default tag table.hmi.yml".
        var folder = Directory.CreateTempSubdirectory("deifinu-plan-");
        try
        {
            File.WriteAllText(Path.Combine(folder.FullName, "Alarms.hmi.yml"), "a");
            var before = HmiExportPlan.FileNames(folder);
            File.WriteAllText(Path.Combine(folder.FullName, "Default tag table.hmi.yml"), "b");

            var written = HmiExportPlan.NewFiles(folder, before);

            Assert.Equal(
                [Path.Combine(folder.FullName, "Default tag table.hmi.yml")],
                written.Select(file => file.FullName)
            );
        }
        finally
        {
            folder.Delete(recursive: true);
        }
    }

    [Fact]
    public void OnlyOneNewMainScreenFileCanConfirmAnExport()
    {
        var main = new FileInfo("Overview.screen.hmi.yml");
        var companion = new FileInfo("Overview.screen.TextLibrary.hmi.yml");
        Assert.Null(HmiExportPlan.MainScreenFile([companion]));
        Assert.Same(main, HmiExportPlan.MainScreenFile([companion, main]));
        Assert.Null(HmiExportPlan.MainScreenFile([companion, main, new("Other.screen.hmi.yml")]));
    }
}
