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

    [Fact]
    public void VciBundleParsesRepeatedScreenAndExclusionOptions()
    {
        var command = CliParser.Parse([
            "vci",
            "bundle",
            "sample workspace",
            "output",
            "--screen",
            "Overview",
            "--exclude",
            "Popup",
            "--screen",
            "Station/Panel/Screens/Detail.screen.hmi.yml",
            "--exclude",
            "Status",
        ]);

        Assert.Equal(CliCommandKind.VciBundle, command.Kind);
        Assert.Equal("sample workspace", command.WorkspacePath);
        var options = Assert.IsType<VciBundleOptions>(command.BundleOptions);
        Assert.Equal("output", options.Destination);
        Assert.Equal(
            new[] { "Overview", "Station/Panel/Screens/Detail.screen.hmi.yml" },
            options.Selected
        );
        Assert.Equal(new[] { "Popup", "Status" }, options.Excluded);
    }

    [Fact]
    public void VciBundleAcceptsZipAndRegistryInAnyOrder()
    {
        var command = CliParser.Parse([
            "vci",
            "bundle",
            "workspace",
            "offline.deifinu",
            "--zip",
            "--screen",
            "Overview",
            "--registry",
            "shared faceplates",
        ]);

        Assert.Equal(CliCommandKind.VciBundle, command.Kind);
        var options = Assert.IsType<VciBundleOptions>(command.BundleOptions);
        Assert.True(options.Zip);
        Assert.Equal("shared faceplates", options.RegistryDirectory);
        Assert.Equal(new[] { "Overview" }, options.Selected);
    }

    [Fact]
    public void VciBundleAcceptsAnOptionalCompiledProject()
    {
        var good = CliParser.Parse([
            "vci",
            "bundle",
            "workspace",
            "bundle",
            "--compiled",
            "Compiled project",
        ]);
        var options = Assert.IsType<VciBundleOptions>(good.BundleOptions);
        Assert.Equal("Compiled project", options.CompiledPath);
        Assert.False(options.ConfirmUnverifiedCompiled);
        Assert.Equal(
            CliCommandKind.Invalid,
            CliParser.Parse(["vci", "bundle", "workspace", "bundle", "--compiled"]).Kind
        );
        Assert.Equal(
            CliCommandKind.Invalid,
            CliParser.Parse(["vci", "bundle", "workspace", "bundle", "--compiled", "--zip"]).Kind
        );
        Assert.Equal(
            CliCommandKind.Invalid,
            CliParser
                .Parse([
                    "vci",
                    "bundle",
                    "workspace",
                    "bundle",
                    "--compiled",
                    "one",
                    "--compiled",
                    "two",
                ])
                .Kind
        );
    }

    [Fact]
    public void GraphicsProbeRequiresACompiledFolder()
    {
        var command = CliParser.Parse(["graphics", "probe", "a compiled folder"]);

        Assert.Equal(CliCommandKind.GraphicsProbe, command.Kind);
        Assert.Equal("a compiled folder", command.CompiledPath);
        Assert.Equal(CliCommandKind.Invalid, CliParser.Parse(["graphics", "probe", "--json"]).Kind);
    }

    [Theory]
    [InlineData(true, "--confirm-unverified-compiled", "--compiled", "Device/Saved")]
    [InlineData(true, "--compiled", "Device/Saved", "--confirm-unverified-compiled")]
    [InlineData(false, "--confirm-unverified-compiled")]
    [InlineData(false, "--compiled", "--confirm-unverified-compiled")]
    [InlineData(
        false,
        "--compiled",
        "Device/Saved",
        "--confirm-unverified-compiled",
        "--confirm-unverified-compiled"
    )]
    public void OfflineConsentRequiresASeparateFlagAndCompiledPath(
        bool valid,
        params string[] options
    )
    {
        var command = CliParser.Parse(["vci", "bundle", "workspace", "bundle", .. options]);

        if (valid)
        {
            Assert.Equal(CliCommandKind.VciBundle, command.Kind);
            Assert.True(
                Assert.IsType<VciBundleOptions>(command.BundleOptions).ConfirmUnverifiedCompiled
            );
        }
        else
        {
            Assert.Equal(CliCommandKind.Invalid, command.Kind);
        }
    }

    [Fact]
    public void LiveBundleRejectsOfflinePairingConsent()
    {
        var command = CliParser.Parse([
            "vci",
            "bundle",
            "--live",
            "--pid",
            "123",
            "--device",
            "Hmi",
            "bundle",
            "--compiled",
            "Device/Saved",
            "--confirm-unverified-compiled",
        ]);

        Assert.Equal(CliCommandKind.Invalid, command.Kind);
    }

    [Fact]
    public void FaceplateCommandsKeepTheRegistryAndCapturePathsSeparate()
    {
        var add = CliParser.Parse(["faceplates", "add", "registry", "capture"]);
        var list = CliParser.Parse(["faceplates", "list", "registry", "--json"]);
        var select = CliParser.Parse(["faceplates", "select", "registry", "Demo_V_1_0", "hash"]);

        Assert.Equal(CliCommandKind.FaceplatesAdd, add.Kind);
        Assert.Equal(
            new FaceplateOptions("registry", CaptureDirectory: "capture"),
            add.FaceplateOptions
        );
        Assert.Equal(CliCommandKind.FaceplatesList, list.Kind);
        Assert.True(list.Json);
        Assert.Equal(new FaceplateOptions("registry"), list.FaceplateOptions);
        Assert.Equal(CliCommandKind.FaceplatesSelect, select.Kind);
        Assert.Equal(
            new FaceplateOptions("registry", ContainedType: "Demo_V_1_0", ContentHash: "hash"),
            select.FaceplateOptions
        );
    }

    [Fact]
    public void CompiledFaceplateRegistrationRequiresAReviewAndExplicitConflictChoices()
    {
        var digest = new string('a', 64);
        var inspectedType = "Demo_V_1_0";
        var inspect = CliParser.Parse([
            "faceplates", "inspect", "registry", "Saved", "--type", inspectedType, "--json",
        ]);
        Assert.Equal(CliCommandKind.FaceplatesInspect, inspect.Kind);
        Assert.True(inspect.Json);
        Assert.Equal(
            new FaceplateOptions("registry", ContainedType: inspectedType, CompiledDirectory: "Saved"),
            inspect.FaceplateOptions
        );

        var register = CliParser.Parse([
            "faceplates", "register", "registry", "Saved", "--review", digest,
            "--type", inspectedType, "--select", inspectedType, digest,
        ]);
        Assert.Equal(CliCommandKind.FaceplatesRegister, register.Kind);
        Assert.Equal(digest, register.FaceplateOptions?.ReviewToken);
        Assert.Equal(inspectedType, register.FaceplateOptions?.ContainedType);
        Assert.Equal(digest, register.FaceplateOptions?.Choices?[inspectedType]);

        Assert.Equal(CliCommandKind.Invalid, CliParser.Parse([
            "faceplates", "register", "registry", "Saved",
        ]).Kind);
        Assert.Equal(CliCommandKind.Invalid, CliParser.Parse([
            "faceplates", "register", "registry", "Saved", "--review", digest,
            "--select", "Demo_V_1_0", digest, "--select", "Demo_V_1_0", digest,
        ]).Kind);
    }

    [Fact]
    public void RenderRequiresOneExplicitScreenAndNewOutputArgument()
    {
        var good = CliParser.Parse([
            "render",
            "test.deifinu",
            "--out",
            "screen.png",
            "--screen",
            "Display",
        ]);
        Assert.Equal(CliCommandKind.RenderScreen, good.Kind);
        Assert.Equal(
            new RenderScreenOptions("test.deifinu", "Display", "screen.png"),
            good.RenderOptions
        );
        Assert.Null(
            CliParser
                .Parse(["render", "test.deifinu", "--screen", "Display", "--screen", "Other"])
                .RenderOptions
        );
        Assert.Null(
            CliParser.Parse(["render", "test.deifinu", "--out", "screen.png"]).RenderOptions
        );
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
    [InlineData("vci", "bundle", "workspace")]
    [InlineData("vci", "bundle", "workspace", "output", "--screen")]
    [InlineData("vci", "bundle", "workspace", "output", "--exclude", "Detail")]
    [InlineData("vci", "bundle", "workspace", "output", "--screen", "--exclude")]
    [InlineData("vci", "bundle", "workspace", "output", "--extra", "Overview")]
    [InlineData("vci", "bundle", "workspace", "output", "--zip", "--zip")]
    [InlineData("vci", "bundle", "workspace", "output", "--screen", "--zip")]
    [InlineData("vci", "bundle", "workspace", "output", "--registry", "--zip")]
    [InlineData("vci", "bundle", "workspace", "output", "--registry", "one", "--registry", "two")]
    [InlineData("faceplates", "list", "--json")]
    [InlineData("faceplates", "add", "registry")]
    [InlineData("faceplates", "select", "registry", "type")]
    public void EverythingElseIsAUsageError(params string[] args)
    {
        Assert.Equal(CliCommandKind.Invalid, CliParser.Parse(args).Kind);
    }
}
