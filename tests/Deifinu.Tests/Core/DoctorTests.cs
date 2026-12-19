using System.Globalization;
using System.Reflection;
using System.Runtime.InteropServices;
using Deifinu.Contracts.Protocol;
using Deifinu.Core.Doctor;
using Deifinu.Core.Graphics;
using Deifinu.Core.HostMessages;
using Microsoft.Win32;
using Xunit;

namespace Deifinu.Tests.Core;

public sealed class DoctorTests
{
    private static readonly string[] SpecifiedIds =
    [
        "os",
        "netfx48",
        "tia-v21",
        "openness-assemblies",
        "openness-group",
        "rdf2xml",
        "webview2",
    ];

    private const string PortalRoot = @"C:\Program Files\Siemens\Automation\Portal V21.1";
    private const string ApiDirectory = PortalRoot + @"\PublicAPI\V21.1\net48";
    private const string BaseDll = ApiDirectory + @"\Siemens.Engineering.Base.dll";
    private const string UnifiedDll = ApiDirectory + @"\Siemens.Engineering.WinCCUnified.dll";
    private const string Rdf2Xml =
        @"C:\Program Files\Siemens\Automation\WinCCUnified\bin\RdfXmlTool\Tools\RDF2XML.exe";
    private const string DefaultPlugins =
        @"C:\Program Files\Siemens\Automation\WinCCUnified\bin\RdfXmlTool\Plugins";
    private const string WinCcRegistryRoot =
        @"SOFTWARE\Siemens\Automation\_InstalledSW\WinCCUnified\";
    private const string RegisteredWinCc = @"D:\WinCC Unified";
    private const string RegisteredRdf2Xml = RegisteredWinCc + @"\bin\RdfXmlTool\Tools\RDF2XML.exe";
    private const string RegisteredPlugins = RegisteredWinCc + @"\bin\RdfXmlTool\Plugins";
    private const string NetFxKey = @"SOFTWARE\Microsoft\NET Framework Setup\NDP\v4\Full";
    private const string TiaKey =
        @"SOFTWARE\Siemens\Automation\InstalledApps\Totally Integrated Automation Portal V21.1";
    private const string InstalledSoftwareKey =
        @"SOFTWARE\Siemens\Automation\_InstalledSW\TIAP21.1\Global";
    private const string PublicApiKey =
        @"SOFTWARE\Siemens\Automation\Openness\21.1\PublicAPI\21.1.0.0\net48";
    private const string WebViewClient =
        @"Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}";
    private const string WebViewMachineKey = @"SOFTWARE\" + WebViewClient;
    private const string WebViewUserKey = @"Software\" + WebViewClient;

    private readonly FakeSystem _system = FakeSystem.Healthy();

    [Fact]
    public void AHealthyMachinePassesEveryCheckInTheSpecifiedOrder()
    {
        var checks = _system.Run().Checks;

        Assert.Equal(SpecifiedIds, checks.Select(check => check.Id));
        Assert.All(checks, check =>
        {
            Assert.True(check.Status == DoctorStatus.Pass, $"{check.Id}: {check.Detail}");
            Assert.Null(check.Fix);
            Assert.NotEmpty(check.Title);
            Assert.NotEmpty(check.Detail);
        });
    }

    [Fact]
    public void DoctorJsonUsesTheNeutralMessagesUnderAnotherUiCulture()
    {
        var fixtures = new[]
        {
            _system,
            new FakeSystem { Membership = GroupMembership.GroupMissing, IsWindows = false },
        };
        var originalCulture = CultureInfo.CurrentCulture;
        var originalUiCulture = CultureInfo.CurrentUICulture;
        try
        {
            CultureInfo.CurrentCulture = CultureInfo.GetCultureInfo("en-US");
            CultureInfo.CurrentUICulture = CultureInfo.CurrentCulture;
            var english = fixtures
                .Select(fixture => ProtocolJson.Serialize(fixture.Run()))
                .ToArray();

            CultureInfo.CurrentCulture = CultureInfo.GetCultureInfo("pl-PL");
            CultureInfo.CurrentUICulture = CultureInfo.CurrentCulture;
            var polish = fixtures
                .Select(fixture => ProtocolJson.Serialize(fixture.Run()))
                .ToArray();

            Assert.Equal(english, polish);
            Assert.Contains("Windows version", polish[0]);
            Assert.Contains(".NET Framework 4.8 was not found.", polish[1]);
        }
        finally
        {
            CultureInfo.CurrentCulture = originalCulture;
            CultureInfo.CurrentUICulture = originalUiCulture;
        }
    }

    [Fact]
    public void EveryProblemComesWithAOneSentenceFix()
    {
        var bare = new FakeSystem { Membership = GroupMembership.GroupMissing, IsWindows = false };

        var checks = bare.Run().Checks;

        Assert.All(checks, check =>
        {
            Assert.NotEqual(DoctorStatus.Pass, check.Status);
            Assert.False(string.IsNullOrWhiteSpace(check.Fix));
            Assert.EndsWith(".", check.Fix);
            Assert.DoesNotContain(". ", check.Fix);
        });
    }

    [Theory]
    [InlineData(true, 10, 19045, Architecture.X64, DoctorStatus.Pass, "Windows 10")]
    [InlineData(true, 10, 22631, Architecture.X64, DoctorStatus.Pass, "Windows 11")]
    [InlineData(true, 6, 9600, Architecture.X64, DoctorStatus.Fail, "6.3")]
    [InlineData(true, 10, 22631, Architecture.Arm64, DoctorStatus.Fail, "Arm64")]
    [InlineData(false, 10, 22631, Architecture.X64, DoctorStatus.Fail, "not running on Windows")]
    public void OperatingSystemMustBeWindows10Or11X64(
        bool isWindows,
        int major,
        int build,
        Architecture architecture,
        DoctorStatus expected,
        string detail
    )
    {
        _system.IsWindows = isWindows;
        _system.OsVersion = new Version(major, major == 6 ? 3 : 0, build);
        _system.OsArchitecture = architecture;

        var check = _system.Check("os");

        Assert.Equal(expected, check.Status);
        Assert.Contains(detail, check.Detail);
    }

    [Theory]
    [InlineData(528040, DoctorStatus.Pass)]
    [InlineData(533320, DoctorStatus.Pass)]
    [InlineData(528039, DoctorStatus.Fail)]
    [InlineData(null, DoctorStatus.Fail)]
    public void NetFramework48NeedsRelease528040(int? release, DoctorStatus expected)
    {
        _system.SetRegistry(
            RegistryHive.LocalMachine,
            RegistryView.Registry64,
            NetFxKey,
            "Release",
            release
        );

        Assert.Equal(expected, _system.Check("netfx48").Status);
    }

    [Fact]
    public void MissingTiaPortalFailsBothTiaChecks()
    {
        _system.Directories.Clear();
        _system.Files.Remove(BaseDll);
        _system.Files.Remove(UnifiedDll);

        Assert.Equal(DoctorStatus.Fail, _system.Check("tia-v21").Status);
        Assert.Equal(DoctorStatus.Fail, _system.Check("openness-assemblies").Status);
    }

    [Theory]
    [InlineData(RegistryView.Registry64, TiaKey, "INSTALLPATH", false)]
    [InlineData(RegistryView.Registry32, TiaKey, "INSTALLPATH", false)]
    [InlineData(RegistryView.Registry64, InstalledSoftwareKey, "Path", false)]
    [InlineData(RegistryView.Registry32, InstalledSoftwareKey, "Path", false)]
    [InlineData(RegistryView.Registry64, PublicApiKey, "Siemens.Engineering.Base", true)]
    public void ACustomInstallationIsFoundThroughTheRegistry(
        RegistryView view,
        string key,
        string valueName,
        bool valueIsBaseDll
    )
    {
        const string root = @"D:\TIA\Portal V21.1";
        const string apiDirectory = root + @"\PublicAPI\V21.1\net48";
        _system.Directories.Clear();
        _system.Files.Clear();
        _system.Directories.Add(root);
        _system.Directories.Add(apiDirectory);
        _system.Files.Add(apiDirectory + @"\Siemens.Engineering.Base.dll");
        _system.Files.Add(apiDirectory + @"\Siemens.Engineering.WinCCUnified.dll");
        var value = valueIsBaseDll ? apiDirectory + @"\Siemens.Engineering.Base.dll" : root;
        _system.SetRegistry(RegistryHive.LocalMachine, view, key, valueName, value);

        Assert.Contains(root, _system.Check("tia-v21").Detail);
        Assert.Equal(DoctorStatus.Pass, _system.Check("tia-v21").Status);
        Assert.Equal(DoctorStatus.Pass, _system.Check("openness-assemblies").Status);
    }

    [Theory]
    [InlineData("TiaPortalLocation", @"E:\Portal", @"E:\Portal\PublicAPI\V21.1\net48")]
    [InlineData("TiaPortalV21_1Dir", "\"E:\\Api\"", @"E:\Api")]
    public void EnvironmentVariablesPointToTheInstallation(
        string name,
        string value,
        string apiDirectory
    )
    {
        _system.Directories.Clear();
        _system.Files.Clear();
        _system.Variables[name] = value;
        _system.Directories.Add(value.Trim('"'));
        _system.Files.Add(apiDirectory + @"\Siemens.Engineering.Base.dll");
        _system.Files.Add(apiDirectory + @"\Siemens.Engineering.WinCCUnified.dll");

        Assert.Equal(DoctorStatus.Pass, _system.Check("tia-v21").Status);
        Assert.Contains(apiDirectory, _system.Check("openness-assemblies").Detail);
    }

    [Fact]
    public void AMissingWinCcUnifiedAssemblyIsNamed()
    {
        _system.Files.Remove(UnifiedDll);

        var check = _system.Check("openness-assemblies");

        Assert.Equal(DoctorStatus.Fail, check.Status);
        Assert.Contains("Siemens.Engineering.WinCCUnified.dll", check.Detail);
        Assert.DoesNotContain("Siemens.Engineering.Base.dll", check.Detail);
        Assert.Equal(DoctorStatus.Pass, _system.Check("tia-v21").Status);
    }

    [Fact]
    public void CompatibilityAssembliesDoNotSatisfyTheV211Check()
    {
        _system.AssemblyVersions[UnifiedDll] = "21.0.0.0";

        var check = _system.Check("openness-assemblies");

        Assert.Equal(DoctorStatus.Fail, check.Status);
        Assert.Contains("21.1.0.0", check.Detail);
        Assert.Contains("21.0.0.0", check.Detail);
    }

    [Theory]
    [InlineData(GroupMembership.Member, DoctorStatus.Pass)]
    [InlineData(GroupMembership.NotMember, DoctorStatus.Fail)]
    [InlineData(GroupMembership.GroupMissing, DoctorStatus.Fail)]
    [InlineData(GroupMembership.Unknown, DoctorStatus.Warn)]
    public void OpennessGroupMembershipDecidesTheStatus(
        GroupMembership membership,
        DoctorStatus expected
    )
    {
        _system.Membership = membership;

        var check = _system.Check("openness-group");

        Assert.Equal(expected, check.Status);
        Assert.Contains("Siemens TIA Openness", check.Detail);
    }

    [Fact]
    public void AMissingFaceplateToolIsOnlyAWarning()
    {
        _system.Files.Remove(Rdf2Xml);

        var check = _system.Check("rdf2xml");

        Assert.Equal(DoctorStatus.Warn, check.Status);
        Assert.Contains(Rdf2Xml, check.Detail);
        Assert.NotNull(check.Fix);
    }

    [Fact]
    public void Rdf2XmlCheckUsesTheOfflineDecoderOverride()
    {
        const string customTool = @"D:\WinCC Tools\Tools\RDF2XML.exe";
        _system.SetRdfRegistration("EditionMain", RegistryView.Registry64);
        _system.Variables[Rdf2XmlDecoder.ToolPathVariable] = customTool;
        _system.Files.Add(customTool);
        _system.Directories.Add(@"D:\WinCC Tools\Plugins");

        var check = _system.Check("rdf2xml");

        Assert.Equal(DoctorStatus.Pass, check.Status);
        Assert.Contains(customTool, check.Detail);
    }

    [Theory]
    [InlineData("EditionMain", RegistryView.Registry64)]
    [InlineData("EditionMain", RegistryView.Registry32)]
    [InlineData("Global", RegistryView.Registry64)]
    [InlineData("Global", RegistryView.Registry32)]
    public void Rdf2XmlUsesARegisteredInstallationBeforeTheDefault(string key, RegistryView view)
    {
        _system.SetRdfRegistration(key, view);

        var check = _system.Check("rdf2xml");

        Assert.Equal(DoctorStatus.Pass, check.Status);
        Assert.Contains(RegisteredRdf2Xml, check.Detail);
    }

    [Fact]
    public void Rdf2XmlFallsBackToTheDefaultWhenARegisteredToolLacksPlugins()
    {
        _system.SetRdfRegistration("EditionMain", RegistryView.Registry64);
        _system.Directories.Remove(RegisteredPlugins);

        var check = _system.Check("rdf2xml");

        Assert.Equal(DoctorStatus.Pass, check.Status);
        Assert.Contains(Rdf2Xml, check.Detail);
    }

    [Fact]
    public void Rdf2XmlFallsBackToTheDefaultWhenTheRegistryIsUnavailable()
    {
        _system.RdfRegistryFailure = new UnauthorizedAccessException();

        var check = _system.Check("rdf2xml");

        Assert.Equal(DoctorStatus.Pass, check.Status);
        Assert.Contains(Rdf2Xml, check.Detail);
    }

    [Fact]
    public void Rdf2XmlReportsMissingPlugins()
    {
        _system.Directories.Remove(DefaultPlugins);

        var check = _system.Check("rdf2xml");

        Assert.Equal(DoctorStatus.Warn, check.Status);
        Assert.Contains(DefaultPlugins, check.Detail);
        Assert.NotNull(check.Fix);
    }

    [Theory]
    [InlineData(" ")]
    [InlineData("bad\0path")]
    [InlineData(@"D:\Missing\RDF2XML.exe")]
    public void Rdf2XmlReportsAnInvalidOverrideWithoutFallingBack(string toolPath)
    {
        _system.SetRdfRegistration("EditionMain", RegistryView.Registry64);
        _system.Variables[Rdf2XmlDecoder.ToolPathVariable] = toolPath;

        var check = _system.Check("rdf2xml");

        Assert.Equal(DoctorStatus.Warn, check.Status);
        Assert.Contains(Rdf2XmlDecoder.ToolPathVariable, check.Detail);
        Assert.NotNull(check.Fix);
    }

    [Fact]
    public void Rdf2XmlReportsMissingOverridePluginsWithoutFallingBack()
    {
        const string customTool = @"D:\WinCC Tools\Tools\RDF2XML.exe";
        _system.SetRdfRegistration("EditionMain", RegistryView.Registry64);
        _system.Variables[Rdf2XmlDecoder.ToolPathVariable] = customTool;
        _system.Files.Add(customTool);

        var check = _system.Check("rdf2xml");

        Assert.Equal(DoctorStatus.Warn, check.Status);
        Assert.Contains(@"D:\WinCC Tools\Plugins", check.Detail);
        Assert.Contains(Rdf2XmlDecoder.ToolPathVariable, check.Detail);
    }

    [Theory]
    [InlineData(RegistryHive.LocalMachine, "130.0.2849.80", DoctorStatus.Pass)]
    [InlineData(RegistryHive.CurrentUser, "130.0.2849.80", DoctorStatus.Pass)]
    [InlineData(RegistryHive.LocalMachine, "0.0.0.0", DoctorStatus.Fail)]
    [InlineData(RegistryHive.LocalMachine, "", DoctorStatus.Fail)]
    [InlineData(RegistryHive.LocalMachine, null, DoctorStatus.Fail)]
    public void WebView2RuntimeIsDetectedPerMachineOrPerUser(
        RegistryHive hive,
        string? version,
        DoctorStatus expected
    )
    {
        _system.Registry.Clear();
        if (hive == RegistryHive.LocalMachine)
        {
            _system.SetRegistry(hive, RegistryView.Registry32, WebViewMachineKey, "pv", version);
        }
        else
        {
            _system.SetRegistry(hive, RegistryView.Default, WebViewUserKey, "pv", version);
        }

        Assert.Equal(expected, _system.Check("webview2").Status);
    }

    [Fact]
    public void ACheckThatThrowsFailsAloneAndSaysWhy()
    {
        _system.IdentityFailure = new InvalidOperationException("access denied");

        var checks = _system.Run().Checks;

        var failed = Assert.Single(checks, check => check.Status != DoctorStatus.Pass);
        Assert.Equal("openness-group", failed.Id);
        Assert.Equal(DoctorStatus.Fail, failed.Status);
        Assert.Contains("access denied", failed.Detail);
        Assert.NotNull(failed.Fix);
    }

    /// <summary>Runs the real system adapters: the results depend on the machine, the shape does not.</summary>
    [Fact]
    public void TheDefaultRunnerChecksThisMachine()
    {
        var checks = DoctorRunner.CreateDefault().Run().Checks;

        Assert.Equal(SpecifiedIds, checks.Select(check => check.Id));
        Assert.All(checks, check =>
            Assert.Equal(check.Status == DoctorStatus.Pass, check.Fix is null)
        );
        Assert.DoesNotContain(checks, check => check.Detail.StartsWith("The check could not run"));
    }

    [Fact]
    public void TheRealIdentityServiceAnswersForExistingAndUnknownGroups()
    {
        var identity = new WindowsIdentityService();

        // S-1-5-32-545 is "Users" on every Windows installation, whatever its display language.
        var users = new System.Security.Principal.SecurityIdentifier("S-1-5-32-545")
            .Translate(typeof(System.Security.Principal.NTAccount))
            .Value;

        Assert.NotEqual(GroupMembership.GroupMissing, identity.GetGroupMembership(users));
        Assert.Equal(
            GroupMembership.GroupMissing,
            identity.GetGroupMembership("Deifinu group that does not exist")
        );
    }

    private sealed class FakeSystem
        : ISystemEnvironment,
            IRegistryReader,
            IFileSystem,
            IIdentityService
    {
        public bool IsWindows { get; set; } = true;

        public Version OsVersion { get; set; } = new(10, 0, 22631);

        public Architecture OsArchitecture { get; set; } = Architecture.X64;

        public GroupMembership Membership { get; set; } = GroupMembership.Member;

        public Exception? IdentityFailure { get; set; }

        public Exception? RdfRegistryFailure { get; set; }

        public Dictionary<string, string> Variables { get; } = [];

        public HashSet<string> Files { get; } = new(StringComparer.OrdinalIgnoreCase);

        public Dictionary<string, string> AssemblyVersions { get; } =
            new(StringComparer.OrdinalIgnoreCase);

        public HashSet<string> Directories { get; } = new(StringComparer.OrdinalIgnoreCase);

        public Dictionary<(RegistryHive, RegistryView, string, string), object?> Registry { get; } =
        [];

        public static FakeSystem Healthy()
        {
            var system = new FakeSystem();
            system.Directories.UnionWith([PortalRoot, DefaultPlugins]);
            system.Files.UnionWith([BaseDll, UnifiedDll, Rdf2Xml]);
            system.SetRegistry(
                RegistryHive.LocalMachine,
                RegistryView.Registry64,
                NetFxKey,
                "Release",
                533320
            );
            system.SetRegistry(
                RegistryHive.LocalMachine,
                RegistryView.Registry32,
                WebViewMachineKey,
                "pv",
                "130.0.2849.80"
            );
            return system;
        }

        public void SetRegistry(
            RegistryHive hive,
            RegistryView view,
            string key,
            string name,
            object? value
        ) => Registry[(hive, view, key, name)] = value;

        public void SetRdfRegistration(string key, RegistryView view)
        {
            SetRegistry(
                RegistryHive.LocalMachine,
                view,
                WinCcRegistryRoot + key,
                "Path",
                RegisteredWinCc
            );
            Files.Add(RegisteredRdf2Xml);
            Directories.Add(RegisteredPlugins);
        }

        public DoctorResult Run() => new DoctorRunner(this, this, this, this).Run();

        public DoctorCheck Check(string id) => Run().Checks.Single(check => check.Id == id);

        public string? GetVariable(string name) => Variables.GetValueOrDefault(name);

        public object? GetValue(
            RegistryHive hive,
            RegistryView view,
            string subKey,
            string valueName
        )
        {
            if (
                RdfRegistryFailure is not null
                && subKey.StartsWith(WinCcRegistryRoot, StringComparison.Ordinal)
            )
            {
                throw RdfRegistryFailure;
            }
            return Registry.GetValueOrDefault((hive, view, subKey, valueName));
        }

        public bool FileExists(string path) => Files.Contains(path);

        public bool DirectoryExists(string path) => Directories.Contains(path);

        public AssemblyName GetAssemblyName(string path) =>
            new(
                $"{Path.GetFileNameWithoutExtension(path)}, Version={AssemblyVersions.GetValueOrDefault(path, "21.1.0.0")}, Culture=neutral, PublicKeyToken=29bfe5fdf4ba5d3b"
            );

        public GroupMembership GetGroupMembership(string groupName)
        {
            if (IdentityFailure is not null)
            {
                throw IdentityFailure;
            }

            Assert.Equal("Siemens TIA Openness", groupName);
            return Membership;
        }
    }
}
