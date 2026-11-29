using Deifinu.Cli;
using Xunit;

namespace Deifinu.Tests.Cli;

public sealed class CliParserTests
{
    [Theory]
    [InlineData(CliCommandKind.Doctor, false, "doctor")]
    [InlineData(CliCommandKind.Doctor, true, "doctor", "--json")]
    [InlineData(CliCommandKind.WorkerPing, false, "worker", "ping")]
    [InlineData(CliCommandKind.WorkerListPortals, false, "worker", "list-portals")]
    [InlineData(CliCommandKind.Help, false, "--help")]
    [InlineData(CliCommandKind.Help, false, "-h")]
    [InlineData(CliCommandKind.Help, false, "help")]
    public void KnownCommandLinesAreRecognized(CliCommandKind kind, bool json, params string[] args)
    {
        Assert.Equal(new CliCommand(kind, json), CliParser.Parse(args));
    }

    [Fact]
    public void VciBundleParsesRepeatedScreenAndExclusionOptions()
    {
        var command = CliParser.Parse(
            [
                "vci", "bundle", "sample workspace", "output",
                "--screen", "Overview",
                "--exclude", "Popup",
                "--screen", "Station/Panel/Screens/Detail.screen.hmi.yml",
                "--exclude", "Status",
            ]
        );

        Assert.Equal(CliCommandKind.VciBundle, command.Kind);
        Assert.Equal("sample workspace", command.WorkspacePath);
        var options = Assert.IsType<VciBundleOptions>(command.BundleOptions);
        Assert.Equal("output", options.Destination);
        Assert.Equal(
            new[] { "Overview", "Station/Panel/Screens/Detail.screen.hmi.yml" },
            options.Selected
        );
        Assert.Equal(new[] { "Popup", "Status" }, options.Excluded);
    }

    [Theory]
    [InlineData]
    [InlineData("")]
    [InlineData("Doctor")]
    [InlineData("doctor", "--xml")]
    [InlineData("doctor", "--json", "--json")]
    [InlineData("--json")]
    [InlineData("worker")]
    [InlineData("worker", "attach")]
    [InlineData("worker", "ping", "--json")]
    [InlineData("worker", "list-portals", "extra")]
    [InlineData("vci", "inventory")]
    [InlineData("vci", "inventory", "")]
    [InlineData("vci", "inventory", "--json")]
    [InlineData("vci", "inventory", "sample", "--xml")]
    [InlineData("vci", "bundle", "workspace")]
    [InlineData("vci", "bundle", "workspace", "output", "--screen")]
    [InlineData("vci", "bundle", "workspace", "output", "--exclude", "Detail")]
    [InlineData("vci", "bundle", "workspace", "output", "--screen", "--exclude")]
    [InlineData("vci", "bundle", "workspace", "output", "--extra", "Overview")]
    public void EverythingElseIsAUsageError(params string[] args)
    {
        Assert.Equal(CliCommandKind.Invalid, CliParser.Parse(args).Kind);
    }
}
