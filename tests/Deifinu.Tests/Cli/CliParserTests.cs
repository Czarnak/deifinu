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
    public void EverythingElseIsAUsageError(params string[] args)
    {
        Assert.Equal(CliCommandKind.Invalid, CliParser.Parse(args).Kind);
    }
}
