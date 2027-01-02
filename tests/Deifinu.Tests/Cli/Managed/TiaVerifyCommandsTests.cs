using System.Diagnostics;
using System.Text.Json;
using Deifinu.Cli;
using Xunit;

namespace Deifinu.Tests.Cli;

public sealed partial class TiaVerifyCommandsTests
{
    [Fact]
    public void ManagedVerificationReadsTheApprovedPlanAndFreshExportOnce()
    {
        var (handoff, fresh) = CreatePlan();
        Write(fresh, SourcePath, Screen);

        // The process contract observes the report. Only an in-process caller
        // can also detect the command opening the same handoff a second time.
        using var output = new StringWriter();
        using var activity = new Activity("CLI verification").Start();
        var exit = new TiaVerifyCommands(output).Run(new(handoff, TargetExport: fresh));
        Assert.True(exit == 0, output.ToString());
        Assert.Equal(
            ["deifinu.import.plan.read", "deifinu.import.plan.parse", "deifinu.import.plan.index", "deifinu.import.fresh.read"],
            activity.Events.Select(e => e.Name).Where(name => name.StartsWith("deifinu.import.", StringComparison.Ordinal))
        );

        using var report = JsonDocument.Parse(output.ToString());
        Assert.True(
            report.RootElement.GetProperty("data").GetProperty("screens")[0].GetProperty("equal").GetBoolean()
        );
    }
}
