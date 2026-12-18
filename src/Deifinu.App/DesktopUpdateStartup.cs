using System.IO;
using Deifinu.App.Installation;
using Deifinu.Core.Hosting;
using Velopack;
using Velopack.Locators;
using Velopack.NuGet;

namespace Deifinu.App;

internal static class DesktopUpdateStartup
{
    private static readonly HashSet<string> FastHooks = new(StringComparer.OrdinalIgnoreCase)
    {
        "--veloapp-install",
        "--veloapp-updated",
        "--veloapp-obsolete",
        "--veloapp-uninstall",
        "--squirrel-install",
        "--squirrel-updated",
        "--squirrel-obsolete",
        "--squirrel-uninstall",
    };

    internal static bool IsFastHook(string[] args) =>
        args.Length > 0 && FastHooks.Contains(args[0]);

    internal static bool HasHookVersion(string[] args) =>
        args.Length >= 2 && SemanticVersion.TryParse(args[1], out _);

    internal static VelopackApp Create(string[] args, ApplicationPaths? paths) =>
        VelopackApp
            .Build()
            .SetArgs(args)
            .SetLocator(CreateLocator(paths))
            .OnAfterInstallFastCallback(CliPathHooks.AfterInstall)
            .OnAfterUpdateFastCallback(AcknowledgeHook)
            .OnBeforeUpdateFastCallback(AcknowledgeHook)
            .OnBeforeUninstallFastCallback(CliPathHooks.BeforeUninstall);

    private static void AcknowledgeHook(SemanticVersion _) { }

    internal static IVelopackLocator CreateLocator(ApplicationPaths? paths) =>
        new DesktopUpdateLocator(paths);

    private sealed class DesktopUpdateLocator : VelopackLocator
    {
        private readonly PackageManifest? _manifest;

        public DesktopUpdateLocator(ApplicationPaths? paths)
        {
            Process = new DefaultProcessImpl(Log);
            IsPortable = paths?.Mode == ApplicationMode.Portable;
            var root = paths?.Mode switch
            {
                ApplicationMode.Installed => paths.DataRoot,
                ApplicationMode.Portable => paths.PortableRoot,
                _ => null,
            };

            if (root is null)
            {
                return;
            }

            var content = Path.TrimEndingDirectorySeparator(AppContext.BaseDirectory);
            var manifestPath = Path.Combine(content, "sq.version");
            var updater = Path.Combine(root, "Update.exe");
            if (
                !string.Equals(content, Path.Combine(root, "current"), StringComparison.OrdinalIgnoreCase)
                || !IsLocalPath(content, isDirectory: true)
                || !IsLocalPath(updater, isDirectory: false)
                || !IsLocalPath(manifestPath, isDirectory: false)
                || !PackageManifest.TryParseFromFile(manifestPath, out var manifest)
                || !string.Equals(manifest.Id, ApplicationPaths.PackageId, StringComparison.Ordinal)
                || manifest.Version is null
            )
            {
                return;
            }

            _manifest = manifest;
            RootAppDir = root;
            AppContentDir = content;
            UpdateExePath = updater;

            // Velopack's default Windows locator can redirect an unwritable portable root into an install.
            var packages = Path.Combine(root, "packages");
            if (IsLocalPath(packages, isDirectory: true, allowMissing: true))
            {
                PackagesDir = packages;
            }
        }

        public override IProcessImpl Process { get; }
        public override bool IsPortable { get; }
        public override string? AppId => _manifest?.Id;
        public override string? Channel => _manifest?.Channel;
        public override SemanticVersion? CurrentlyInstalledVersion => _manifest?.Version;
        public override string? AppUserModelId =>
            string.IsNullOrEmpty(_manifest?.ShortcutAumid) ? base.AppUserModelId : _manifest.ShortcutAumid;
        public override string? RootAppDir { get; }
        public override string? AppContentDir { get; }
        public override string? UpdateExePath { get; }
        public override string? PackagesDir { get; }

        public override List<VelopackAsset> GetLocalPackages() =>
            base.GetLocalPackages()
                .Where(package => string.Equals(package.PackageId, AppId, StringComparison.Ordinal))
                .ToList();

        private static bool IsLocalPath(string path, bool isDirectory, bool allowMissing = false)
        {
            try
            {
                var attributes = File.GetAttributes(path);
                return !attributes.HasFlag(FileAttributes.ReparsePoint)
                    && attributes.HasFlag(FileAttributes.Directory) == isDirectory;
            }
            catch (Exception ex) when (ex is FileNotFoundException or DirectoryNotFoundException)
            {
                return allowMissing;
            }
            catch (IOException)
            {
                return false;
            }
            catch (UnauthorizedAccessException)
            {
                return false;
            }
        }
    }
}
