using System.Text.Json;
using Deifinu.Core.Hosting;
using Xunit;

namespace Deifinu.Tests.Core;

public sealed class DevelopmentSettingsMigrationTests : IDisposable
{
    private readonly DirectoryInfo _root = Directory.CreateTempSubdirectory("deifinu-migration-");
    private const string PreferenceName = "default-faceplate-registry.json";

    [Fact]
    public async Task CompetingStartupsCopyOnlyTheRegistryPreference()
    {
        var legacy = SeedLegacy(out var registry, out var savedPreference);
        var paths = Paths(ApplicationMode.Development);

        await Task.WhenAll(
            Task.Run(() => DevelopmentSettingsMigration.Run(paths, () => false)),
            Task.Run(() => DevelopmentSettingsMigration.Run(paths, () => false))
        );

        Assert.Equal(savedPreference, File.ReadAllText(paths.RegistryPreferencePath));
        Assert.Equal(savedPreference, File.ReadAllText(legacy));
        Assert.Equal("external", File.ReadAllText(Path.Combine(registry, "sentinel")));
        Assert.True(File.Exists(Path.Combine(LegacyRoot, "WebView2", "sentinel")));
        Assert.False(Directory.Exists(paths.WebView2Root));
        Assert.False(Directory.Exists(paths.WorkerRoot));
        Assert.Equal(
            new[] { PreferenceName },
            Directory.EnumerateFiles(paths.SettingsRoot).Select(Path.GetFileName)
        );
    }

    [Fact]
    public void InstalledAndPortableStartupsKeepSeparateSettingsAndProfiles()
    {
        var source = SeedLegacy(out _, out var savedPreference);
        var installed = Paths(ApplicationMode.Installed);
        var portable = Paths(ApplicationMode.Portable);
        var development = Paths(ApplicationMode.Development);
        Directory.CreateDirectory(installed.WebView2Root);
        Directory.CreateDirectory(installed.SettingsRoot);
        File.WriteAllText(installed.RegistryPreferencePath, "installed preference");

        DevelopmentSettingsMigration.Run(installed, () => false);
        DevelopmentSettingsMigration.Run(portable, () => false);
        DevelopmentSettingsMigration.Run(development, () => false);

        Assert.Equal(savedPreference, File.ReadAllText(source));
        Assert.Equal(savedPreference, File.ReadAllText(development.RegistryPreferencePath));
        Assert.Equal("installed preference", File.ReadAllText(installed.RegistryPreferencePath));
        Assert.True(Directory.Exists(installed.WebView2Root));
        Assert.False(Directory.Exists(development.WebView2Root));
        Assert.False(Directory.Exists(portable.DataRoot));

        // Simulate removing only the installed data directories in disposable state.
        Directory.Delete(installed.WebView2Root);
        Directory.Delete(installed.DataRoot);
        Assert.Equal("installed preference", File.ReadAllText(installed.RegistryPreferencePath));
    }

    [Fact]
    public void DefersWhileEarlierDesktopIsOpenAndRetriesOnALaterStartup()
    {
        SeedLegacy(out _, out var savedPreference);
        var paths = Paths(ApplicationMode.Development);

        DevelopmentSettingsMigration.Run(paths, () => true);
        Assert.False(Directory.Exists(paths.SettingsRoot));

        DevelopmentSettingsMigration.Run(paths, () => false);
        Assert.Equal(savedPreference, File.ReadAllText(paths.RegistryPreferencePath));
    }

    [Theory]
    [InlineData("EBWebView", FileShare.None)]
    [InlineData("EBWebView", FileShare.Read)]
    [InlineData("", FileShare.None)]
    public void DefersWhileLegacyBrowserOwnsProfileLockAndRetriesAfterRelease(
        string layout,
        FileShare legacySharing
    )
    {
        SeedLegacy(out _, out var savedPreference);
        var paths = Paths(ApplicationMode.Development);
        var profile = Directory.CreateDirectory(Path.Combine(LegacyRoot, "WebView2", layout));
        var lockfile = Path.Combine(profile.FullName, "lockfile");
        File.WriteAllText(lockfile, "existing browser lock");

        using (File.Open(lockfile, FileMode.Open, FileAccess.Write, legacySharing))
        {
            DevelopmentSettingsMigration.Run(paths, () => false);
            Assert.False(Directory.Exists(paths.SettingsRoot));
        }

        DevelopmentSettingsMigration.Run(paths, () => false);

        Assert.Equal(savedPreference, File.ReadAllText(paths.RegistryPreferencePath));
        Assert.Equal("existing browser lock", File.ReadAllText(lockfile));
    }

    [Fact]
    public void DoesNotOverwriteAnExistingPreference()
    {
        var source = SeedLegacy(out _, out var savedPreference);
        var paths = Paths(ApplicationMode.Development);
        Directory.CreateDirectory(paths.SettingsRoot);
        File.WriteAllText(paths.RegistryPreferencePath, "current preference");

        DevelopmentSettingsMigration.Run(paths, () => false);

        Assert.Equal("current preference", File.ReadAllText(paths.RegistryPreferencePath));
        Assert.Equal(savedPreference, File.ReadAllText(source));
    }

    [Fact]
    public void RetriesAfterTheLegacyFileUnlocksWithAnInterruptedStagePresent()
    {
        var source = SeedLegacy(out _, out var savedPreference);
        var paths = Paths(ApplicationMode.Development);
        Directory.CreateDirectory(paths.SettingsRoot);
        var oldStage = Path.Combine(paths.SettingsRoot, ".registry-migration-interrupted.tmp");
        File.WriteAllText(oldStage, "unfinished");

        using (File.Open(source, FileMode.Open, FileAccess.Read, FileShare.None))
        {
            DevelopmentSettingsMigration.Run(paths, () => false);
        }
        Assert.False(File.Exists(paths.RegistryPreferencePath));

        DevelopmentSettingsMigration.Run(paths, () => false);

        Assert.Equal(savedPreference, File.ReadAllText(paths.RegistryPreferencePath));
        Assert.Equal("unfinished", File.ReadAllText(oldStage));
    }

    [Theory]
    [InlineData("\"relative/path\"")]
    [InlineData("null")]
    [InlineData("{\"directory\":\"C:\\\\registry\"}")]
    [InlineData("{")]
    public void MalformedPreferenceDoesNotCreateAMigratedProfile(string invalidValue)
    {
        var source = SeedLegacy(out _, out _);
        File.WriteAllText(source, invalidValue);
        var paths = Paths(ApplicationMode.Development);

        DevelopmentSettingsMigration.Run(paths, () => false);

        Assert.False(Directory.Exists(paths.SettingsRoot));
        Assert.Equal(invalidValue, File.ReadAllText(source));
    }

    private string LocalRoot => Path.Combine(_root.FullName, "local");
    private string LegacyRoot => Path.Combine(LocalRoot, "Deifinu");

    private ApplicationPaths Paths(ApplicationMode mode) =>
        ApplicationPaths.Resolve(
            mode,
            LocalRoot,
            Path.Combine(_root.FullName, "roaming"),
            Path.Combine(_root.FullName, "portable")
        );

    private string SeedLegacy(out string registry, out string savedPreference)
    {
        registry = Directory
            .CreateDirectory(Path.Combine(_root.FullName, "external-registry"))
            .FullName;
        File.WriteAllText(Path.Combine(registry, "sentinel"), "external");
        savedPreference = JsonSerializer.Serialize(registry);
        var browser = Directory.CreateDirectory(Path.Combine(LegacyRoot, "WebView2"));
        File.WriteAllText(Path.Combine(browser.FullName, "sentinel"), "old profile");
        var source = Path.Combine(LegacyRoot, PreferenceName);
        File.WriteAllText(source, savedPreference);
        return source;
    }

    public void Dispose() => _root.Delete(recursive: true);
}
