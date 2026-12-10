using Deifinu.Core.Vci;
using Xunit;

namespace Deifinu.Tests.Core;

public sealed class VciScreenDependencyTests : IDisposable
{
    private readonly DirectoryInfo _workspace = Directory.CreateTempSubdirectory(
        "deifinu-vci-dependencies-"
    );

    [Fact]
    public void FindsWindowAndPopupDependenciesWithinTheOriginatingDevice()
    {
        const string entry = "DeviceA/Screens/Entry.screen.hmi.yml";
        const string nested = "DeviceA/Screens/Sections/Nested.screen.hmi.yml";
        const string popup = "DeviceA/Screens/Popups/Popup.screen.hmi.yml";
        WriteScreen(
            entry,
            "Entry",
            """
                Layers:
                  Layer:
                    Items:
                      Group:
                        ObjectType: HmiGroup
                        Items:
                          Window:
                            ObjectType: HmiScreenWindow
                            Screen: Nested
            """
        );
        WriteScreen(nested, "Nested");
        WriteScreen(popup, "Popup");
        WriteScreen("DeviceB/Screens/Nested.screen.hmi.yml", "Nested");
        WriteScreen("DeviceB/Screens/Popup.screen.hmi.yml", "Popup");
        WriteSource(
            "DeviceA/Screens/Entry.screen.VirtualEventModule.hmi.js",
            """
            HMIRuntime.UI.SysFct.OpenScreenInPopup(getWindow("a,b", [2, 3]), "Popup");
            UI /* event */ . SysFct.OpenScreenInPopupAsync("panel", "Pop\u0075p");
            """
        );

        var screen = Assert.Single(VciSessionDocument.Read(_workspace.FullName).Screens, s =>
            s.Path == entry
        );

        Assert.Empty(screen.Diagnostics);
        Assert.Equal(
            [
                new VciScreenDependency(popup, "Pop-up"),
                new VciScreenDependency(nested, "Screen window"),
            ],
            screen.Dependencies
        );
    }

    [Fact]
    public void FollowsSynchronousAndAsynchronousScreenChangesInBothModules()
    {
        const string entry = "DeviceA/Screens/Entry.screen.hmi.yml";
        const string nested = "DeviceA/Screens/Sections/Nested.screen.hmi.yml";
        const string target = "DeviceA/Screens/Sections/Target.screen.hmi.yml";
        WriteScreen(entry, "Entry");
        WriteScreen(nested, "Nested");
        WriteScreen(target, "Target");
        WriteScreen("DeviceB/Screens/Target.screen.hmi.yml", "Target");
        WriteSource(
            "DeviceA/Screens/Entry.screen.VirtualEventModule.hmi.js",
            """HMIRuntime.UI.SysFct.ChangeScreen("Nested", chooseWindow("../Window"));"""
        );
        WriteSource(
            "DeviceA/Screens/Sections/Nested.screen.VirtualTriggerModule.hmi.js",
            """UI /* trigger */ . SysFct.ChangeScreenAsync('Targ\u0065t', "");"""
        );

        var document = VciSessionDocument.Read(_workspace.FullName);

        Assert.All(document.Screens, screen => Assert.Empty(screen.Diagnostics));
        Assert.Equal(
            [entry, nested, target],
            document.Select([entry], []).Screens.Select(s => s.Path)
        );
        Assert.Equal(
            new VciScreenDependency(nested, "Screen change"),
            Assert.Single(document.Screens.Single(s => s.Path == entry).Dependencies)
        );
        Assert.Equal(
            new VciScreenDependency(target, "Screen change"),
            Assert.Single(document.Screens.Single(s => s.Path == nested).Dependencies)
        );
    }

    [Fact]
    public void ReportsComputedScreenChangeTargetsAndIgnoresUnrelatedCalls()
    {
        const string entry = "DeviceA/Screens/Entry.screen.hmi.yml";
        WriteScreen(entry, "Entry");
        WriteScreen("DeviceA/Screens/Target.screen.hmi.yml", "Target");
        WriteSource(
            "DeviceA/Screens/Entry.screen.VirtualEventModule.hmi.js",
            """
            UI.SysFct.ChangeScreen("Target" + suffix, "");
            // UI.SysFct.ChangeScreen("Target", "");
            anotherRuntime.HMIRuntime.UI.SysFct.ChangeScreen("Target", "");
            UI.SysFct.ChangeScreenNext("Target");
            UI.SysFct.ChangeScreenByNumber("Target", "");
            UI.SysFct.ChangeScreen("Entry", "");
            """
        );

        var screen = Assert.Single(VciSessionDocument.Read(_workspace.FullName).Screens, s =>
            s.Path == entry
        );
        Assert.Empty(screen.Dependencies);
        Assert.Equal(
            "Screen change target is computed or unsupported. Select the target screen manually.",
            Assert.Single(screen.Diagnostics)
        );
    }

    [Theory]
    [InlineData("Popup", true, true)]
    [InlineData("popup", false, true)]
    [InlineData("popup", true, false)]
    public void FavorsExactCaseInsideTheDeviceThenAcceptsAUniqueCaseInsensitiveMatch(
        string target,
        bool addAlternative,
        bool resolved
    )
    {
        const string entry = "DeviceA/Screens/Entry.screen.hmi.yml";
        const string expected = "DeviceA/Screens/First/Popup.screen.hmi.yml";
        WriteScreen(entry, "Entry");
        WriteScreen(expected, "Popup");
        WriteScreen("DeviceB/Screens/popup.screen.hmi.yml", "popup");
        if (addAlternative)
        {
            WriteScreen("DeviceA/Screens/Second/POPUP.screen.hmi.yml", "POPUP");
        }
        WriteSource(
            "DeviceA/Screens/Entry.screen.VirtualEventModule.hmi.js",
            $"UI.SysFct.OpenScreenInPopup(\"panel\", \"{target}\");"
        );

        var session = VciSessionDocument.Read(_workspace.FullName);
        var screen = Assert.Single(session.Screens, candidate => candidate.Path == entry);

        if (resolved)
        {
            Assert.Empty(screen.Diagnostics);
            Assert.Equal(
                new VciScreenDependency(expected, "Pop-up"),
                Assert.Single(screen.Dependencies)
            );
            Assert.Contains(session.Select([entry], []).Screens, selected =>
                selected.Path == expected && !selected.Explicit
            );
        }
        else
        {
            Assert.Empty(screen.Dependencies);
            Assert.Contains(
                "ambiguous",
                Assert.Single(screen.Diagnostics),
                StringComparison.Ordinal
            );
        }
    }

    [Fact]
    public void ReportsAmbiguousMissingAndComputedTargetsForManualSelection()
    {
        const string entry = "DeviceA/Screens/Entry.screen.hmi.yml";
        WriteScreen(
            entry,
            "Entry",
            """
                Layers:
                  Layer:
                    Items:
                      Window:
                        ObjectType: HmiScreenWindow
                        Screen: Duplicate
            """
        );
        WriteScreen("DeviceA/Screens/A/Duplicate.screen.hmi.yml", "Duplicate");
        WriteScreen("DeviceA/Screens/B/Duplicate.screen.hmi.yml", "Duplicate");
        WriteScreen("DeviceB/Screens/Missing.screen.hmi.yml", "Missing");
        WriteSource(
            "DeviceA/Screens/Entry.screen.VirtualEventModule.hmi.js",
            """
            HMIRuntime.UI.SysFct.OpenScreenInPopup("panel", "Missing");
            HMIRuntime.UI.SysFct.OpenScreenInPopup("panel", getPopup());
            """
        );

        var screen = Assert.Single(VciSessionDocument.Read(_workspace.FullName).Screens, s =>
            s.Path == entry
        );

        Assert.Empty(screen.Dependencies);
        Assert.Equal(3, screen.Diagnostics.Count);
        Assert.Contains(screen.Diagnostics, diagnostic =>
            diagnostic.Contains("ambiguous", StringComparison.Ordinal)
        );
        Assert.Contains(screen.Diagnostics, diagnostic =>
            diagnostic.Contains("not found", StringComparison.Ordinal)
        );
        Assert.Contains(screen.Diagnostics, diagnostic =>
            diagnostic.Contains("computed", StringComparison.Ordinal)
        );
    }

    [Fact]
    public void RepeatedScreensDirectoriesRestrictResolutionToTheContainingFolder()
    {
        const string directory = "Station/Screens/DeviceA/Screens/";
        const string entry = directory + "Entry.screen.hmi.yml";
        const string local = directory + "Local.screen.hmi.yml";
        WriteScreen(entry, "Entry");
        WriteScreen(local, "Local");
        WriteScreen("Station/Screens/DeviceB/Screens/Local.screen.hmi.yml", "Local");
        WriteScreen("Station/Screens/DeviceB/Screens/Remote.screen.hmi.yml", "Remote");
        WriteSource(
            directory + "Entry.screen.VirtualEventModule.hmi.js",
            """
            UI.SysFct.OpenScreenInPopup("panel", "Local");
            UI.SysFct.OpenScreenInPopup("panel", "Remote");
            """
        );

        var screen = Assert.Single(VciSessionDocument.Read(_workspace.FullName).Screens, s =>
            s.Path == entry
        );

        Assert.Equal(new VciScreenDependency(local, "Pop-up"), Assert.Single(screen.Dependencies));
        Assert.Contains("Remote", Assert.Single(screen.Diagnostics), StringComparison.Ordinal);
    }

    [Fact]
    public void IgnoresCallTextAndDoesNotTreatAnExpressionAsALiteralTarget()
    {
        const string entry = "DeviceA/Screens/Entry.screen.hmi.yml";
        WriteScreen(entry, "Entry");
        WriteScreen("DeviceA/Screens/Popup.screen.hmi.yml", "Popup");
        WriteSource(
            "DeviceA/Screens/Entry.screen.VirtualEventModule.hmi.js",
            """
            // UI.SysFct.OpenScreenInPopup("panel", "Popup");
            /* HMIRuntime.UI.SysFct.OpenScreenInPopup("panel", "Popup"); */
            const text = 'UI.SysFct.OpenScreenInPopup("panel", "Popup");';
            const template = `UI.SysFct.OpenScreenInPopup("panel", "Popup");`;
            const regex = /UI.SysFct.OpenScreenInPopup("panel", "Popup")/;
            anotherRuntime.UI.SysFct.OpenScreenInPopup("panel", "Popup");
            HMIRuntime.UI.SysFct.OpenScreenInPopup("panel", "Popup" + suffix);
            """
        );

        var screen = Assert.Single(VciSessionDocument.Read(_workspace.FullName).Screens, s =>
            s.Path == entry
        );

        Assert.Empty(screen.Dependencies);
        Assert.Contains("computed", Assert.Single(screen.Diagnostics), StringComparison.Ordinal);
    }

    public void Dispose() => _workspace.Delete(recursive: true);

    private void WriteScreen(string relativePath, string name, string items = "") =>
        WriteSource(
            relativePath,
            $"#Version: 2.0\nScreens:\n  {name}:\n    ObjectType: HmiScreen\n{items}"
        );

    private void WriteSource(string relativePath, string source)
    {
        var path = Path.Combine(_workspace.FullName, relativePath);
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        File.WriteAllText(path, source);
    }
}
