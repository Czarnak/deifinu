using System.Xml.Linq;
using Deifinu.Core.Hosting;
using Xunit;

namespace Deifinu.Tests.Core;

public sealed class ApplicationPathsTests : IDisposable
{
    private readonly DirectoryInfo _root = Directory.CreateTempSubdirectory("deifinu-paths-");

    [Theory]
    [InlineData(ApplicationMode.Development, "local", "Deifinu.Dev", "local", "Deifinu.Dev")]
    [InlineData(ApplicationMode.Installed, "local", "DeifinuDesktop", "roaming", "Deifinu")]
    [InlineData(ApplicationMode.Portable, "portable", "data", "portable", "data")]
    public void TheInjectedModeResolvesIsolatedPathsWithoutCreatingThem(
        ApplicationMode mode,
        string dataBase,
        string dataFolder,
        string settingsBase,
        string settingsFolder
    )
    {
        var local = Path.Combine(_root.FullName, "local");
        var roaming = Path.Combine(_root.FullName, "roaming");
        var portable = Path.Combine(_root.FullName, "portable");

        var paths = ApplicationPaths.Resolve(mode, local, roaming, portable);

        Assert.Equal(mode, paths.Mode);
        Assert.Equal(Path.Combine(_root.FullName, dataBase, dataFolder), paths.DataRoot);
        Assert.Equal(Path.Combine(_root.FullName, settingsBase, settingsFolder), paths.SettingsRoot);
        Assert.Equal(Path.Combine(paths.DataRoot, "worker"), paths.WorkerRoot);
        Assert.Empty(_root.EnumerateFileSystemInfos());
    }

    [Theory]
    [InlineData("stable", "0.1.0")]
    [InlineData("beta", "0.1.0-rc.1")]
    public void DetectsVerifiedInstallerLayoutBesideCurrent(string channel, string version)
    {
        var current = CreateInstallation(channel, version);

        var paths = Detect(current + Path.DirectorySeparatorChar);

        Assert.Equal(ApplicationMode.Installed, paths.Mode);
        Assert.Equal(Path.GetDirectoryName(current), paths.DataRoot);
        Assert.Equal(Path.Combine(_root.FullName, "roaming", "Deifinu"), paths.SettingsRoot);
        Assert.False(Directory.Exists(paths.SettingsRoot));
    }

    [Theory]
    [InlineData("id", "AnotherProduct")]
    [InlineData("mainExe", "Unexpected.exe")]
    [InlineData("channel", "beta")]
    [InlineData("version", "invalid")]
    [InlineData("rid", "win-arm64")]
    public void InvalidInstallerManifestUsesDevelopmentStorage(string field, string invalidValue)
    {
        var current = CreateInstallation("stable", "0.1.0");
        var manifestPath = Path.Combine(current, "sq.version");
        var manifest = XDocument.Load(manifestPath);
        var ns = manifest.Root!.Name.Namespace;
        manifest.Root.Element(ns + "metadata")!.Element(ns + field)!.Value = invalidValue;
        manifest.Save(manifestPath);

        var paths = Detect(current);

        Assert.Equal(ApplicationMode.Development, paths.Mode);
        Assert.Equal(Path.Combine(_root.FullName, "local", "Deifinu.Dev"), paths.DataRoot);
        Assert.Equal(Path.GetDirectoryName(current), paths.UpdateCoordinationRoot);
        Assert.False(Directory.Exists(paths.DataRoot));
    }

    [Fact]
    public void AnUnpackagedBuildDoesNotCreateStorageDuringDetection()
    {
        var unpackaged = _root.CreateSubdirectory("unpackaged").FullName;

        var paths = Detect(unpackaged);
        paths.EnsurePortableRootWritable();

        Assert.Equal(ApplicationMode.Development, paths.Mode);
        Assert.Null(paths.UpdateCoordinationRoot);
        Assert.False(Directory.Exists(paths.DataRoot));
    }

    [Fact]
    public void PortableMarkerTakesPrecedenceInFullInstallerLayout()
    {
        var current = CreateInstallation("stable", "0.1.0");
        var root = Path.GetDirectoryName(current)!;
        File.WriteAllText(Path.Combine(root, ".portable"), "");

        var paths = Detect(current);

        Assert.Equal(ApplicationMode.Portable, paths.Mode);
        Assert.Equal(root, paths.PortableRoot);
        Assert.Equal(Path.Combine(root, "data"), paths.SettingsRoot);
        Assert.False(Directory.Exists(paths.DataRoot));
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public void MarkerIsEnoughToIdentifyPortableModeInAnIncompleteLayout(bool standardLayout)
    {
        var root = _root.CreateSubdirectory("portable");
        File.WriteAllText(Path.Combine(root.FullName, ".portable"), "");
        var applicationDirectory = standardLayout
            ? root.CreateSubdirectory("current").FullName
            : root.FullName;

        var paths = Detect(applicationDirectory);

        Assert.Equal(root.FullName, paths.PortableRoot);
        Assert.Equal(Path.Combine(root.FullName, "data"), paths.DataRoot);
    }

    [Fact]
    public void PortableWriteCheckCreatesDataOnlyAtThePortableRoot()
    {
        var root = _root.CreateSubdirectory("portable");
        File.WriteAllText(Path.Combine(root.FullName, ".portable"), "");
        var paths = Detect(root.FullName);

        paths.EnsurePortableRootWritable();

        Assert.Equal("data", Assert.Single(root.EnumerateDirectories()).Name);
        Assert.Empty(Directory.EnumerateFileSystemEntries(paths.DataRoot));
        Assert.False(Directory.Exists(Path.Combine(_root.FullName, "local")));
    }

    [Fact]
    public void PortableWriteCheckLeavesTheRootAndExistingDataDirectoryUntouched()
    {
        var root = _root.CreateSubdirectory("portable");
        File.WriteAllText(Path.Combine(root.FullName, ".portable"), "");
        var data = root.CreateSubdirectory("data");
        var paths = Detect(root.FullName);

        paths.EnsurePortableRootWritable();

        Assert.Equal(".portable", Assert.Single(root.EnumerateFiles()).Name);
        Assert.Empty(data.EnumerateFileSystemInfos());
    }

    [Fact]
    public void PortableWriteCheckReportsRecoveryWhenDataCannotBeUsed()
    {
        var root = _root.CreateSubdirectory("portable");
        File.WriteAllText(Path.Combine(root.FullName, ".portable"), "");
        var blockedData = Path.Combine(root.FullName, "data");
        File.WriteAllText(blockedData, "preserve");
        var paths = Detect(root.FullName);

        var error = Assert.Throws<PortableRootUnavailableException>(paths.EnsurePortableRootWritable);

        Assert.Contains("writable folder", error.Message);
        Assert.Equal("preserve", File.ReadAllText(blockedData));
        Assert.False(Directory.Exists(Path.Combine(_root.FullName, "local")));
    }

    private ApplicationPaths Detect(string applicationDirectory) =>
        ApplicationPaths.ResolveForExecutable(
            applicationDirectory,
            Path.Combine(_root.FullName, "local"),
            Path.Combine(_root.FullName, "roaming")
        );

    private string CreateInstallation(string channel, string version)
    {
        var root = _root.CreateSubdirectory(Path.Combine("local", ApplicationPaths.PackageId));
        var current = root.CreateSubdirectory("current").FullName;
        File.WriteAllText(Path.Combine(root.FullName, "Update.exe"), "");
        File.WriteAllText(Path.Combine(current, ApplicationPaths.DesktopExecutableName), "");
        File.WriteAllText(
            Path.Combine(current, "sq.version"),
            $"""
            <package xmlns="http://schemas.microsoft.com/packaging/2010/07/nuspec.xsd">
              <metadata>
                <id>DeifinuDesktop</id>
                <version>{version}</version>
                <channel>{channel}</channel>
                <mainExe>Deifinu.exe</mainExe>
                <os>win</os>
                <rid>win-x64</rid>
              </metadata>
            </package>
            """
        );
        return current;
    }

    public void Dispose() => _root.Delete(recursive: true);
}
