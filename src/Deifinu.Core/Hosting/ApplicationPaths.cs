namespace Deifinu.Core.Hosting;

public enum ApplicationMode
{
    Development,
    Installed,
    Portable,
}

/// <summary>Resolves each mode's data and settings locations without creating directories.</summary>
public sealed class ApplicationPaths
{
    private ApplicationPaths(ApplicationMode mode, string dataRoot, string settingsRoot)
    {
        Mode = mode;
        DataRoot = dataRoot;
        SettingsRoot = settingsRoot;
    }

    public ApplicationMode Mode { get; }
    public string DataRoot { get; }
    public string SettingsRoot { get; }
    public string WorkerRoot => Path.Combine(DataRoot, "worker");

    public static ApplicationPaths Resolve(ApplicationMode mode, string? portableRoot = null) =>
        Resolve(
            mode,
            Environment.GetFolderPath(
                Environment.SpecialFolder.LocalApplicationData,
                Environment.SpecialFolderOption.DoNotVerify
            ),
            Environment.GetFolderPath(
                Environment.SpecialFolder.ApplicationData,
                Environment.SpecialFolderOption.DoNotVerify
            ),
            portableRoot
        );

    public static ApplicationPaths Resolve(
        ApplicationMode mode,
        string localAppData,
        string roamingAppData,
        string? portableRoot = null
    ) =>
        mode switch
        {
            ApplicationMode.Development => SharedRoot(
                mode,
                Under(localAppData, "Deifinu.Dev", nameof(localAppData))
            ),
            ApplicationMode.Installed => new(
                mode,
                Under(localAppData, "DeifinuDesktop", nameof(localAppData)),
                Under(roamingAppData, "Deifinu", nameof(roamingAppData))
            ),
            ApplicationMode.Portable => SharedRoot(
                mode,
                Under(portableRoot, "data", nameof(portableRoot))
            ),
            _ => throw new ArgumentOutOfRangeException(nameof(mode), mode, null),
        };

    private static ApplicationPaths SharedRoot(ApplicationMode mode, string root) =>
        new(mode, root, root);

    private static string Under(string? root, string folder, string parameter)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(root, parameter);
        if (!Path.IsPathFullyQualified(root))
        {
            throw new ArgumentException("The application root must be an absolute path.", parameter);
        }

        return Path.Combine(Path.GetFullPath(root), folder);
    }
}
