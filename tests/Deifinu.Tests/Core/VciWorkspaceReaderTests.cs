using System.Text;
using Deifinu.Core.Vci;
using Xunit;
using YamlDotNet.Core;
using YamlDotNet.RepresentationModel;

namespace Deifinu.Tests.Core;

public sealed class VciWorkspaceReaderTests : IDisposable
{
    private const string FirstScreen = "Station/Panel/Screens/AreaA/Demo.screen.hmi.yml";
    private const string SecondScreen = "Station/Panel/Screens/AreaB/Demo.screen.hmi.yml";
    private const string FirstTextLibrary =
        "Station/Panel/Screens/AreaA/Demo.screen.TextLibrary.hmi.yml";
    private const string SecondTextLibrary =
        "Station/Panel/Screens/AreaB/Demo.screen.TextLibrary.hmi.yml";
    private const string SimpleScreen = """
        #Version: 2.0
        Screens:
          Demo:
            ObjectType: HmiScreen
        """;
    private const string TextLibrary = """
        #Version: 2.0
        TextLibraries:
          TextLibrary:
            Entries:
              Text_1:
                Text: [Example]
        """;

    private readonly DirectoryInfo _workspace = Directory.CreateTempSubdirectory(
        "deifinu-vci-tests-"
    );

    [Fact]
    public void SameStemInDifferentFoldersKeepsItsOwnCompanionsAndSource()
    {
        const string firstDocument = """
            #Version: 2.0
            #DirectExport

            Screens:
              Demo:
                ObjectType: HmiScreen
                DisplayName: TextLibrary.Text_1
                Layers:
                  Layer_0:
                    ObjectType: HmiLayerPart
                    Items:
                      ItemB:
                        ObjectType: FutureScreenItem
                        FutureProperty: 17
                        OptionalText: ''
                      ItemA:
                        ObjectType: HmiButton
            """;
        var firstBytes = Encoding
            .UTF8.Preamble.ToArray()
            .Concat(Encoding.UTF8.GetBytes(firstDocument.ReplaceLineEndings("\r\n")))
            .ToArray();
        Write(FirstScreen, firstBytes);
        Write(SecondScreen, SimpleScreen);
        Write(FirstTextLibrary, TextLibrary);
        Write(SecondTextLibrary, TextLibrary.Replace("Example", "Other", StringComparison.Ordinal));

        var workspace = VciWorkspaceReader.Read(_workspace.FullName);

        Assert.Empty(workspace.Diagnostics);
        Assert.Equal(1, workspace.Inventory.Devices);
        Assert.Equal(2, workspace.Inventory.Screens);
        Assert.Equal(2, workspace.Inventory.TextLibraries);
        Assert.Equal(0, workspace.Inventory.EventModules);
        var first = Assert.Single(workspace.Screens, p => p.Screen.Path == FirstScreen);
        var second = Assert.Single(workspace.Screens, p => p.Screen.Path == SecondScreen);
        Assert.Equal("Station/Panel", first.DevicePath);
        Assert.Equal(FirstTextLibrary, first.TextLibrary?.Path);
        Assert.Equal(SecondTextLibrary, second.TextLibrary?.Path);
        Assert.Equal(firstBytes, first.Screen.Content.ToArray());
        Assert.Equal("2.0", first.Screen.FormatVersion);
        Assert.True(first.Screen.DirectExport);
        Assert.False(second.Screen.DirectExport);

        var demo = MappingChild(MappingChild(first.Screen.Document!, "Screens"), "Demo");
        var layer = MappingChild(MappingChild(demo, "Layers"), "Layer_0");
        var items = MappingChild(layer, "Items");
        Assert.Equal(["ItemB", "ItemA"], items.Children.Keys.Select(ScalarValue));
        var item = MappingChild(items, "ItemB");
        Assert.Equal("FutureScreenItem", ScalarValue(Child(item, "ObjectType")));
        Assert.Equal("17", ScalarValue(Child(item, "FutureProperty")));
        var explicitEmpty = Assert.IsType<YamlScalarNode>(Child(item, "OptionalText"));
        Assert.Equal(string.Empty, explicitEmpty.Value);
        Assert.Equal(ScalarStyle.SingleQuoted, explicitEmpty.Style);
        Assert.False(item.Children.ContainsKey(new YamlScalarNode("Visible")));
    }

    [Fact]
    public void ADeclaredCompanionCannotBorrowAFileFromAnotherFolder()
    {
        Write(FirstScreen, SimpleScreen + "\n    DisplayName: TextLibrary.Text_1\n");
        Write(SecondScreen, SimpleScreen);
        Write(SecondTextLibrary, TextLibrary);

        var workspace = VciWorkspaceReader.Read(_workspace.FullName);

        var diagnostic = Assert.Single(workspace.Diagnostics);
        Assert.Equal("missing-companion", diagnostic.Code);
        Assert.Equal(FirstScreen, diagnostic.Path);
        Assert.Contains("TextLibrary", diagnostic.Message);
        Assert.Null(
            Assert.Single(workspace.Screens, p => p.Screen.Path == FirstScreen).TextLibrary
        );
        Assert.Equal(
            SecondTextLibrary,
            Assert.Single(workspace.Screens, p => p.Screen.Path == SecondScreen).TextLibrary?.Path
        );
    }

    [Fact]
    public void InventoryCountsTagTablesAndPairsGlobalScriptsByStem()
    {
        const string tagTable = """
            #Version: 2.0
            TagTables:
              ExampleTags:
                ObjectType: HmiTagTable
            """;
        const string script = """
            #Version: 2.0
            ScriptModules:
              ExampleScript:
                ObjectType: HmiScriptModule
            """;
        const string eventModule =
            "Station/Panel/Screens/AreaA/Demo.screen.VirtualEventModule.hmi.js";
        const string triggerModule =
            "Station/Panel/Screens/AreaA/Demo.screen.VirtualTriggerModule.hmi.js";
        Write(FirstScreen, SimpleScreen);
        Write(eventModule, "// Synthetic virtual event module\n");
        Write(triggerModule, "// Synthetic virtual trigger module\n");
        Write("Station/Panel/HMI tags/ExampleTags.hmi.yml", tagTable);
        Write("Station/Panel/Scripts/FolderA/ExampleScript.hmi.yml", script);
        Write("Station/Panel/Scripts/FolderA/ExampleScript.hmi.js", "// Synthetic global module\n");
        Write("Station/Panel/Scripts/FolderB/ExampleScript.hmi.yml", script);
        Write("Station/Panel/Scripts/FolderB/ExampleScript.hmi.js", "// Second global module\n");

        var workspace = VciWorkspaceReader.Read(_workspace.FullName);

        Assert.Empty(workspace.Diagnostics);
        Assert.Equal(1, workspace.Inventory.Devices);
        Assert.Equal(1, workspace.Inventory.Screens);
        Assert.Equal(1, workspace.Inventory.EventModules);
        Assert.Equal(1, workspace.Inventory.TriggerModules);
        Assert.Equal(1, workspace.Inventory.TagTables);
        Assert.Equal(2, workspace.Inventory.GlobalScripts);
        var screen = Assert.Single(workspace.Screens);
        Assert.Equal(eventModule, screen.EventModule?.Path);
        Assert.Equal(triggerModule, screen.TriggerModule?.Path);
    }

    [Fact]
    public void ADeclaredFontEntryMustExistInTheMatchingCompanion()
    {
        const string screen = """
            #Version: 2.0
            Screens:
              Demo:
                ObjectType: HmiScreen
                Layers:
                  Layer_0:
                    ObjectType: HmiLayerPart
                    Items:
                      Button:
                        ObjectType: HmiButton
                        Font:
                          Description: FontLibrary.Font_2
            """;
        const string fontLibrary = """
            #Version: 2.0
            FontDescLibraries:
              FontLibrary:
                Entries:
                  Font_1:
                    FontDescription: [Example]
            """;
        Write(FirstScreen, screen);
        Write("Station/Panel/Screens/AreaA/Demo.screen.FontLibrary.hmi.yml", fontLibrary);

        var workspace = VciWorkspaceReader.Read(_workspace.FullName);

        Assert.Equal(1, workspace.Inventory.FontLibraries);
        var diagnostic = Assert.Single(workspace.Diagnostics);
        Assert.Equal("missing-companion-entry", diagnostic.Code);
        Assert.Equal(FirstScreen, diagnostic.Path);
    }

    [Theory]
    [InlineData(
        "#Version: 9.9\nScreens:\n  Demo: { ObjectType: HmiScreen }",
        "unsupported-format-version"
    )]
    [InlineData(
        "#Version: 2.0\nScreens:\n  Demo:\n    ObjectType: HmiScreen\n    ObjectType: HmiButton",
        "invalid-yaml"
    )]
    public void InvalidScreenDocumentsReportTheirOwnPath(string source, string code)
    {
        Write(FirstScreen, source);

        var workspace = VciWorkspaceReader.Read(_workspace.FullName);

        var diagnostic = Assert.Single(workspace.Diagnostics);
        Assert.Equal(code, diagnostic.Code);
        Assert.Equal(FirstScreen, diagnostic.Path);
    }

    [Fact]
    public void UnrecognizedDeviceFolderKeepsThePackageAndWorkspaceConfigs()
    {
        const string screen = "Station/Panel/Pictures/Demo.screen.hmi.yml";
        const string formats = ".vci/workspace.vci.exportFormats.config";
        const string formatXml = "<ExportExtensions />";
        Write(screen, SimpleScreen);
        Write(".vci/workspace.vci.config", "<WorkspaceLanguage>de-DE</WorkspaceLanguage>");
        Write(formats, formatXml);

        var workspace = VciWorkspaceReader.Read(_workspace.FullName);

        Assert.Empty(workspace.Diagnostics);
        Assert.Equal("de-DE", workspace.Language);
        Assert.Empty(workspace.DevicePaths);
        var package = Assert.Single(workspace.Screens);
        Assert.Equal(screen, package.Screen.Path);
        Assert.Null(package.DevicePath);
        var configuration = Assert.Single(workspace.Sources, source => source.Path == formats);
        Assert.Equal(Encoding.UTF8.GetBytes(formatXml), configuration.Content.ToArray());
    }

    [Fact]
    public void AnOrphanGlobalScriptIdentifiesTheScriptFile()
    {
        const string script = "Station/Panel/Scripts/Demo.hmi.js";
        Write(script, "export function Demo() {}");

        var workspace = VciWorkspaceReader.Read(_workspace.FullName);

        var diagnostic = Assert.Single(workspace.Diagnostics);
        Assert.Equal("orphan-companion", diagnostic.Code);
        Assert.Equal(script, diagnostic.Path);
    }

    [Fact]
    public void OversizedSourceFailsBeforeReadingItsContent()
    {
        Write(FirstScreen, SimpleScreen);
        using (var file = File.OpenWrite(Path.Combine(_workspace.FullName, FirstScreen)))
        {
            file.SetLength(32 * 1024 * 1024 + 1);
        }

        var error = Assert.Throws<IOException>(() => VciWorkspaceReader.Read(_workspace.FullName));
        Assert.Contains("file or 64 MiB workspace limit", error.Message);
    }

    public void Dispose() => _workspace.Delete(recursive: true);

    private void Write(string relativePath, string text) =>
        Write(relativePath, Encoding.UTF8.GetBytes(text));

    private void Write(string relativePath, byte[] contents)
    {
        var path = Path.Combine(_workspace.FullName, relativePath);
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        File.WriteAllBytes(path, contents);
    }

    private static YamlNode Child(YamlMappingNode parent, string key) =>
        parent.Children[new YamlScalarNode(key)];

    private static YamlMappingNode MappingChild(YamlMappingNode parent, string key) =>
        Assert.IsType<YamlMappingNode>(Child(parent, key));

    private static string? ScalarValue(YamlNode node) => Assert.IsType<YamlScalarNode>(node).Value;
}
