using System.Text.RegularExpressions;
using System.Xml;
using System.Xml.Linq;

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
    public const string PackageId = "DeifinuDesktop";
    public const string DesktopExecutableName = "Deifinu.exe";

    internal const string RegistryPreferenceFileName = "default-faceplate-registry.json";
    private const string CurrentDirectoryName = "current";
    private static readonly Regex PackageVersion = new(
        @"\A(?:0|[1-9][0-9]*)(?:\.(?:0|[1-9][0-9]*)){2}(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?\z",
        RegexOptions.CultureInvariant | RegexOptions.NonBacktracking
    );

    private ApplicationPaths(
        ApplicationMode mode,
        string dataRoot,
        string settingsRoot,
        string? legacyDevelopmentRoot = null
    )
    {
        Mode = mode;
        DataRoot = dataRoot;
        SettingsRoot = settingsRoot;
        LegacyDevelopmentRoot = legacyDevelopmentRoot;
        UpdateCoordinationRoot = mode == ApplicationMode.Development ? null : dataRoot;
    }

    public ApplicationMode Mode { get; }
    public string DataRoot { get; }
    public string SettingsRoot { get; }
    public string? UpdateCoordinationRoot { get; private set; }
    public string? PortableRoot =>
        Mode == ApplicationMode.Portable ? Path.GetDirectoryName(DataRoot) : null;
    public string WorkerRoot => Path.Combine(DataRoot, "worker");
    public string RegistryPreferencePath => Path.Combine(SettingsRoot, RegistryPreferenceFileName);
    public string WebView2Root => Path.Combine(DataRoot, "WebView2");
    internal string? LegacyDevelopmentRoot { get; }

    public static ApplicationPaths Resolve(ApplicationMode mode, string? portableRoot = null) =>
        Resolve(
            mode,
            GetUserRoot(Environment.SpecialFolder.LocalApplicationData),
            GetUserRoot(Environment.SpecialFolder.ApplicationData),
            portableRoot
        );

    public static ApplicationPaths ResolveForExecutable() =>
        ResolveForExecutable(
            AppContext.BaseDirectory,
            GetUserRoot(Environment.SpecialFolder.LocalApplicationData),
            GetUserRoot(Environment.SpecialFolder.ApplicationData)
        );

    /// <summary>Detects the host layout without running the updater or writing any paths.</summary>
    public static ApplicationPaths ResolveForExecutable(
        string applicationDirectory,
        string localAppData,
        string roamingAppData
    )
    {
        var executableDirectory = Path.TrimEndingDirectorySeparator(
            Absolute(applicationDirectory, nameof(applicationDirectory))
        );
        var currentParent = Path.GetFileName(executableDirectory)
            .Equals(CurrentDirectoryName, StringComparison.OrdinalIgnoreCase)
            ? Path.GetDirectoryName(executableDirectory)
            : null;

        try
        {
            if (currentParent is not null && GetAttributes(currentParent, ".portable") is not null)
            {
                return Resolve(ApplicationMode.Portable, localAppData, roamingAppData, currentParent);
            }

            if (GetAttributes(executableDirectory, ".portable") is not null)
            {
                return Resolve(
                    ApplicationMode.Portable,
                    localAppData,
                    roamingAppData,
                    executableDirectory
                );
            }
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            // An inaccessible marker must never be treated as proof this is an installed build.
            throw new PortableRootUnavailableException(ex);
        }

        var installedRoot = Under(localAppData, PackageId, nameof(localAppData));
        var installed =
            string.Equals(currentParent, installedRoot, StringComparison.OrdinalIgnoreCase)
            && IsVerifiedInstallation(installedRoot, executableDirectory);
        var paths = Resolve(
            installed ? ApplicationMode.Installed : ApplicationMode.Development,
            localAppData,
            roamingAppData
        );
        // The current manifest can be absent while the updater is swapping directories.
        if (executableDirectory.StartsWith(installedRoot + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase))
        {
            paths.UpdateCoordinationRoot = installedRoot;
        }

        return paths;
    }

    /// <summary>Refuses a portable launch if its local storage cannot be used.</summary>
    public void EnsurePortableRootWritable()
    {
        if (PortableRoot is not { } root)
        {
            return;
        }

        try
        {
            VerifyWritableDirectory(root);
            Directory.CreateDirectory(DataRoot);
            VerifyWritableDirectory(DataRoot);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            throw new PortableRootUnavailableException(ex);
        }
    }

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
                Under(localAppData, "Deifinu.Dev", nameof(localAppData)),
                Under(localAppData, "Deifinu", nameof(localAppData))
            ),
            ApplicationMode.Installed => new(
                mode,
                Under(localAppData, PackageId, nameof(localAppData)),
                Under(roamingAppData, "Deifinu", nameof(roamingAppData))
            ),
            ApplicationMode.Portable => SharedRoot(
                mode,
                Under(portableRoot, "data", nameof(portableRoot))
            ),
            _ => throw new ArgumentOutOfRangeException(nameof(mode), mode, null),
        };

    private static bool IsVerifiedInstallation(string root, string current)
    {
        try
        {
            if (
                !IsPlainDirectory(File.GetAttributes(root))
                || !IsPlainDirectory(File.GetAttributes(current))
                || !IsPlainFile(GetAttributes(root, "Update.exe"))
                || !IsPlainFile(GetAttributes(current, DesktopExecutableName))
                || !IsPlainFile(GetAttributes(current, "sq.version"))
            )
            {
                return false;
            }

            using var manifestFile = File.OpenRead(Path.Combine(current, "sq.version"));
            using var reader = XmlReader.Create(
                manifestFile,
                new XmlReaderSettings
                {
                    DtdProcessing = DtdProcessing.Prohibit,
                    MaxCharactersInDocument = 1024 * 1024,
                }
            );
            XNamespace nuspec = "http://schemas.microsoft.com/packaging/2010/07/nuspec.xsd";
            var manifest = XDocument.Load(reader).Element(nuspec + "package");
            var metadata = manifest?.Elements(nuspec + "metadata").SingleOrDefault();
            if (metadata is null)
            {
                return false;
            }

            string? Field(string name) =>
                metadata.Elements(nuspec + name).SingleOrDefault()?.Value.Trim();

            var version = Field("version");
            return Field("id") == PackageId
                && Field("mainExe") == DesktopExecutableName
                && Field("rid") == "win-x64"
                && version is not null
                && PackageVersion.IsMatch(version)
                && Field("channel") == (version.Contains('-') ? "beta" : "stable");
        }
        catch (Exception ex)
            when (ex
                is IOException
                    or UnauthorizedAccessException
                    or XmlException
                    or InvalidOperationException)
        {
            return false;
        }
    }

    private static void VerifyWritableDirectory(string directory)
    {
        if (!IsPlainDirectory(File.GetAttributes(directory)))
        {
            throw new IOException("The portable path is linked or is not a directory.");
        }

        using var probe = new FileStream(
            Path.Combine(directory, $".deifinu-write-{Guid.NewGuid():N}"),
            FileMode.CreateNew,
            FileAccess.Write,
            FileShare.None,
            bufferSize: 1,
            FileOptions.DeleteOnClose
        );
    }

    private static FileAttributes? GetAttributes(string directory, string name)
    {
        try
        {
            return File.GetAttributes(Path.Combine(directory, name));
        }
        catch (Exception ex) when (ex is FileNotFoundException or DirectoryNotFoundException)
        {
            return null;
        }
    }

    private static bool IsPlainFile(FileAttributes? attributes) =>
        attributes.HasValue
        && (attributes.Value & (FileAttributes.Directory | FileAttributes.ReparsePoint)) == 0;

    private static bool IsPlainDirectory(FileAttributes attributes) =>
        (attributes & (FileAttributes.Directory | FileAttributes.ReparsePoint))
        == FileAttributes.Directory;

    private static string GetUserRoot(Environment.SpecialFolder folder) =>
        Environment.GetFolderPath(folder, Environment.SpecialFolderOption.DoNotVerify);

    private static ApplicationPaths SharedRoot(
        ApplicationMode mode,
        string root,
        string? legacyDevelopmentRoot = null
    ) => new(mode, root, root, legacyDevelopmentRoot);

    private static string Under(string? root, string folder, string parameter) =>
        Path.Combine(Absolute(root, parameter), folder);

    private static string Absolute(string? root, string parameter)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(root, parameter);
        if (!Path.IsPathFullyQualified(root))
        {
            throw new ArgumentException(
                "The application root must be an absolute path.",
                parameter
            );
        }

        return Path.GetFullPath(root);
    }
}

public sealed class PortableRootUnavailableException(Exception innerException)
    : IOException(
        "Deifinu cannot write in this portable folder. Extract or move the complete portable distribution to a writable folder and try again.",
        innerException
    );
