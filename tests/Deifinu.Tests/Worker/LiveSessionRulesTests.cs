using System;
using System.IO;
using Deifinu.Contracts.Protocol;
using Deifinu.Contracts.Worker;
using Deifinu.Worker.Dispatch;
using Xunit;

namespace Deifinu.Tests.Worker;

public class LiveSessionRulesTests
{
    [Theory]
    [InlineData(@"C:\P\Plant.ap21_1", @"c:\p\PLANT.AP21_1", true)]
    [InlineData(@"C:\P\Plant.ap21_1", @"C:\P\.\Sub\..\Plant.ap21_1", true)]
    [InlineData(@"C:\P\Plant.ap21_1", @"C:\P\Plant2.ap21_1", false)]
    [InlineData(@"C:\P\Plant.ap21_1", null, false)]
    [InlineData(null, null, false)]
    [InlineData("", "", false)]
    public void SameProjectComparesFullPathsWithoutCase(string? left, string? right, bool same)
    {
        Assert.Equal(same, LiveSessionRules.SameProject(left, right));
    }

    [Fact]
    public void ValidateReturnsTheFullProjectPath()
    {
        var path = LiveSessionRules.Validate(
            new SessionAttachParams { ProcessId = 5, ProjectPath = @"C:\P\.\Plant.ap21_1" }
        );

        Assert.Equal(@"C:\P\Plant.ap21_1", path);
    }

    [Theory]
    [InlineData(0, @"C:\P\Plant.ap21_1", "processId")]
    [InlineData(-1, @"C:\P\Plant.ap21_1", "processId")]
    [InlineData(5, "", "projectPath")]
    [InlineData(5, @"Plant.ap21_1", "projectPath")]
    public void ValidateRejectsParametersThatCannotNameARunningProject(
        int processId,
        string projectPath,
        string field
    )
    {
        var exception = Assert.Throws<WorkerRequestException>(() =>
            LiveSessionRules.Validate(
                new SessionAttachParams { ProcessId = processId, ProjectPath = projectPath }
            )
        );

        Assert.Equal(ErrorCodes.InvalidRequest, exception.Code);
        Assert.Contains(field, exception.Message);
    }

    [Fact]
    public void ErrorsNameTheirCodeAndTheWayOut()
    {
        Assert.Equal(ErrorCodes.TargetNotFound, LiveSessionRules.ProcessNotFound(9).Code);
        Assert.Contains("list-portals", LiveSessionRules.ProcessNotFound(9).Message);
        Assert.Contains(
            "has no project open",
            LiveSessionRules.OtherProject(9, null, @"C:\P.ap21_1").Message
        );
        Assert.Contains(
            "never opens",
            LiveSessionRules.OtherProject(9, @"C:\Q.ap21_1", @"C:\P.ap21_1").Message
        );
        var lost = LiveSessionRules.Lost("TIA Portal 9 is no longer running");
        Assert.Equal(ErrorCodes.SessionLost, lost.Code);
        Assert.StartsWith("Session lost: TIA Portal 9 is no longer running.", lost.Message);
        Assert.Equal(ErrorCodes.NotAttached, LiveSessionRules.NotAttached().Code);
        Assert.Contains("Fix:", LiveSessionRules.AccessDeniedMessage);
    }

    // Seen live on 2026-12-10: TIA Portal showed a project that uses products not installed
    // (STEP 7 Safety, a technology package), but gave Openness an empty project list.
    [Fact]
    public void AnEmptyProjectListPointsAtMissingProducts()
    {
        var error = LiveSessionRules.ProjectNotListed(
            9,
            @"C:\P\Plant.ap21_1",
            [],
            ["STEP 7 Professional V21.1", "WinCC Unified V21.1"]
        );

        Assert.Equal(ErrorCodes.ProjectNotVisible, error.Code);
        Assert.Contains("not installed", error.Message);
        Assert.Contains(@"C:\P\ProjectInfo.txt", error.Message);
        Assert.Contains(
            "Installed: STEP 7 Professional V21.1, WinCC Unified V21.1.",
            error.Message
        );
        Assert.Contains("Fix:", error.Message);
    }

    [Fact]
    public void AListWithOtherProjectsNamesThem()
    {
        var error = LiveSessionRules.ProjectNotListed(
            9,
            @"C:\P\Plant.ap21_1",
            [@"C:\Q\Other.ap21_1", null],
            []
        );

        Assert.Equal(ErrorCodes.TargetNotFound, error.Code);
        Assert.Contains(@"holds 'C:\Q\Other.ap21_1', '(no path)'", error.Message);
    }

    [Fact]
    public void AnAssemblyThatCannotBeFoundMeansOpennessIsUnavailable()
    {
        var exception = new FileNotFoundException(
            "Could not load file or assembly.",
            "Siemens.Engineering, Version=21.1.0.0, Culture=neutral, PublicKeyToken=d29ec89bac048f84"
        );

        Assert.True(LiveSessionRules.IsOpennessLoadFailure(exception));
    }

    [Fact]
    public void AMismatchedOpennessDllMeansOpennessIsUnavailable()
    {
        var exception = new FileNotFoundException(
            "The TIA Portal Openness version does not match the requested assembly.",
            @"C:\Program Files\Siemens\Automation\Portal V21\PublicAPI\V21.1\Siemens.Engineering.Base.dll"
        );

        Assert.True(LiveSessionRules.IsOpennessLoadFailure(exception));
    }

    [Fact]
    public void AMissingExportFileIsNotAnOpennessLoadFailure()
    {
        var exception = new FileNotFoundException(
            "Could not find file.",
            @"C:\Temp\parts\TH-353E1\HMI tags\Default tag table"
        );

        Assert.False(LiveSessionRules.IsOpennessLoadFailure(exception));
    }

    [Fact]
    public void LoaderFailuresMeanOpennessIsUnavailable()
    {
        Assert.True(LiveSessionRules.IsOpennessLoadFailure(new BadImageFormatException()));
        Assert.True(LiveSessionRules.IsOpennessLoadFailure(new TypeLoadException()));
        Assert.False(LiveSessionRules.IsOpennessLoadFailure(new IOException()));
    }
}
