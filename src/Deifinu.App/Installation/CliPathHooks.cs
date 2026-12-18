using System.IO;
using Deifinu.Core.Hosting;
using Velopack;

namespace Deifinu.App.Installation;

internal static class CliPathHooks
{
    internal static void AfterInstall(SemanticVersion version) =>
        Run(version, static (integration, directory) => integration.Install(directory));

    internal static void BeforeUninstall(SemanticVersion version) =>
        Run(version, static (integration, directory) => integration.Uninstall(directory));

    private static void Run(SemanticVersion hookVersion, Action<CliPathIntegration, string> action)
    {
        ApplicationPaths paths;
        try
        {
            paths = ApplicationPaths.ResolveForExecutable();
        }
        catch (PortableRootUnavailableException)
        {
            return;
        }

        var directory = FindCliDirectory(paths, AppContext.BaseDirectory);
        if (directory is null || DesktopUpdateStartup.CreateLocator(paths).CurrentlyInstalledVersion != hookVersion)
        {
            return;
        }

        var integration = new CliPathIntegration(
            new WindowsUserPathEnvironment(), new CliPathOwnershipStore(paths.SettingsRoot)
        );
        action(integration, directory);
    }

    internal static string? FindCliDirectory(ApplicationPaths paths, string applicationDirectory)
    {
        var current = Path.Combine(paths.DataRoot, "current");
        if (
            paths.Mode != ApplicationMode.Installed
            || !string.Equals(
                current, Path.TrimEndingDirectorySeparator(applicationDirectory), StringComparison.OrdinalIgnoreCase
            )
        )
        {
            return null;
        }

        try
        {
            var cli = File.GetAttributes(Path.Combine(current, "deifinu-cli.exe"));
            return (cli & (FileAttributes.Directory | FileAttributes.ReparsePoint)) == 0 ? current : null;
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            return null;
        }
    }
}
