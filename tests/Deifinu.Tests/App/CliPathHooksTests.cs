using Deifinu.App.Installation;
using Deifinu.Core.Hosting;
using Xunit;

namespace Deifinu.Tests.App;

public sealed class CliPathHooksTests : IDisposable
{
    private readonly DirectoryInfo _fixture = Directory.CreateTempSubdirectory("deifinu-path-hooks-");

    [Fact]
    public void OnlyTheVerifiedInstalledLayoutWithARegularCliExecutableIsEligible()
    {
        var local = Path.Combine(_fixture.FullName, "local");
        var roaming = Path.Combine(_fixture.FullName, "roaming");
        var installation = Path.Combine(local, ApplicationPaths.PackageId);
        var current = Directory.CreateDirectory(Path.Combine(installation, "current")).FullName;
        var cli = Path.Combine(current, "deifinu-cli.exe");
        File.WriteAllText(Path.Combine(installation, "Update.exe"), "fixture");
        File.WriteAllText(Path.Combine(current, "Deifinu.exe"), "fixture");
        File.WriteAllText(Path.Combine(current, "sq.version"), """
            <package xmlns="http://schemas.microsoft.com/packaging/2010/07/nuspec.xsd">
              <metadata>
                <id>DeifinuDesktop</id><version>0.1.0-rc.1</version><channel>beta</channel>
                <mainExe>Deifinu.exe</mainExe><rid>win-x64</rid>
              </metadata>
            </package>
            """);

        var installed = ApplicationPaths.ResolveForExecutable(current, local, roaming);
        Assert.Equal(ApplicationMode.Installed, installed.Mode);
        Assert.Null(CliPathHooks.FindCliDirectory(installed, current));

        Directory.CreateDirectory(cli);
        Assert.Null(CliPathHooks.FindCliDirectory(installed, current));
        Directory.Delete(cli);
        File.WriteAllText(cli, "fixture");
        Assert.Equal(current, CliPathHooks.FindCliDirectory(installed, current));
        Assert.Null(CliPathHooks.FindCliDirectory(installed, installation));

        File.WriteAllText(Path.Combine(installation, ".portable"), "");
        var portable = ApplicationPaths.ResolveForExecutable(current, local, roaming);
        Assert.Equal(ApplicationMode.Portable, portable.Mode);
        Assert.Null(CliPathHooks.FindCliDirectory(portable, current));

        var unpackaged = Directory.CreateDirectory(Path.Combine(_fixture.FullName, "unpackaged")).FullName;
        File.Copy(cli, Path.Combine(unpackaged, "deifinu-cli.exe"));
        var development = ApplicationPaths.ResolveForExecutable(unpackaged, local, roaming);
        Assert.Equal(ApplicationMode.Development, development.Mode);
        Assert.Null(CliPathHooks.FindCliDirectory(development, unpackaged));
    }

    public void Dispose() => _fixture.Delete(recursive: true);
}
