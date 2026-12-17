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

    public void Dispose() => _root.Delete(recursive: true);
}
