using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Deifinu.App.Bridge;
using Deifinu.Contracts.Protocol;
using Deifinu.Core.Editor;
using Deifinu.Core.HostMessages;
using Xunit;

namespace Deifinu.Tests.App;

public sealed class EditorProjectIntakeBridgeTests : IDisposable
{
    private const string Origin = "https://app.deifinu.local/index.html";
    private const string Screen = "Station/Panel/Screens/Home.screen.hmi.yml";
    private const string Source = "source/" + Screen;
    private const string Create = "host.editor.create";
    private const string Read = "host.editor.intake.read";
    private const string Publish = "host.editor.intake.publish";
    private const string Cancel = "host.editor.intake.cancel";
    private const string Original = """
        #Version: 2.0
        Screens:
          Home:
            ObjectType: HmiScreen
            Width: 320
            Height: 240
            Layers:
              Layer_0:
                ObjectType: HmiLayerPart
                Layer: 0
                Items:
                  Start:
                    ObjectType: HmiButton
                    Left: 780
                    Top: 10
                    Width: 80
                    Height: 40
        """;
    private static readonly object FromBundle = new { fromBundle = true, workspaceIntake = true };
    private readonly DirectoryInfo _root = Directory.CreateTempSubdirectory("deifinu-host-intake-");
    private string Input => Path.Combine(_root.FullName, "export");
    private string Destination => Path.Combine(_root.FullName, "New.deifinu");
    private string Previous => Path.Combine(_root.FullName, "Previous.deifinu");

    public EditorProjectIntakeBridgeTests()
    {
        var file = Path.Combine(Input, Screen);
        Directory.CreateDirectory(Path.GetDirectoryName(file)!);
        File.WriteAllText(file, Original);
    }

    [Fact]
    public void ReadsOnlyTheAdvertisedVersionAndPublishesOneAdjustedProject()
    {
        using var host = Host();
        var previous = OpenPrevious(host);
        var provisional = Prepare(host, readSources: false);
        var id = provisional.GetProperty("id").GetString();
        var screen = Assert.Single(provisional.GetProperty("screens").EnumerateArray());
        var version = screen.GetProperty("version").GetString();
        var bytes = Encoding.UTF8.GetBytes(Original);
        Assert.Equal("Home", screen.GetProperty("name").GetString());
        Assert.Equal(Source, screen.GetProperty("sourcePath").GetString());
        Assert.Equal(Convert.ToHexString(SHA256.HashData(bytes)), version);
        Assert.Equal(bytes.LongLength, screen.GetProperty("size").GetInt64());
        Assert.All(provisional.EnumerateObject(), field => Assert.Contains(field.Name, new[] { "id", "screens" }));
        Assert.All(screen.EnumerateObject(), field =>
            Assert.Contains(field.Name, new[] { "name", "sourcePath", "version", "size" }));
        Assert.False(Path.Exists(Destination));
        Assert.True(ReadPrevious(host, previous).Ok);
        Assert.False(Call(host, Read, new { id, sourcePath = "bundle.json", version }).Ok);
        Assert.False(Call(host, Read, new { id, sourcePath = Source, version = "stale" }).Ok);
        Assert.False(Call(host, Read, new { id = previous.GetProperty("sessionId"), sourcePath = Source, version }).Ok);
        var read = Result(Call(host, Read, new { id, sourcePath = Source, version }));
        Assert.Equal(bytes, read.GetProperty("base64").GetBytesFromBase64());

        var adjusted = Original.Replace("Left: 780", "Left: 560");
        var changes = new[] { new { path = Source, base64 = Encoding.UTF8.GetBytes(adjusted) } };
        var created = Result(Call(host, Publish, new { id, changes })).GetProperty("project");
        Assert.NotEqual(id, created.GetProperty("sessionId").GetString());
        Assert.False(ReadPrevious(host, previous).Ok);
        Assert.False(Call(host, Publish, new { id, changes }).Ok);
        Assert.False(Call(host, Read, new { id, sourcePath = Source, version }).Ok);
        var project = EditorProject.Open(Destination);
        Assert.Equal(Original, File.ReadAllText(Path.Combine(Input, Screen)));
        Assert.Equal(Original, File.ReadAllText(project.ResolveBaseline(Source)));
        Assert.Equal(adjusted, File.ReadAllText(project.Resolve(Source)));
        var layer = Assert.Single(Assert.Single(project.Screens).View.Root.Children);
        Assert.Equal(560d, Assert.Single(layer.Children).Geometry!.X);
        AssertNoStage();
    }

    [Fact]
    public void MissingScreenReadsCannotPublishEvenAnEmptyChangeList()
    {
        using var host = Host();
        var id = Prepare(host, readSources: false).GetProperty("id");
        Assert.False(Call(host, Read, new { id, sourcePath = Source, version = "stale" }).Ok);
        Assert.False(PublishUnchanged(host, id).Ok);
        Assert.False(Path.Exists(Destination));
        AssertNoStage();
    }

    [Fact]
    public async Task IdlePreparationExpiresWithoutAnotherRequest()
    {
        using var host = Host(new(() => Previous, () => Destination, () => Input)
        {
            IntakeTimeout = TimeSpan.FromMilliseconds(250),
        });
        var id = Prepare(host, readSources: false).GetProperty("id");
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        while (Directory.EnumerateDirectories(_root.FullName, ".deifinu-project-*").Any())
            await Task.Delay(50, deadline.Token);
        Assert.False(PublishUnchanged(host, id).Ok);
        Assert.False(Path.Exists(Destination));
    }

    [Fact]
    public void ANewDocumentCannotInheritPreparationFromAnOpenPicker()
    {
        HostBridge? active = null;
        using var host = Host(new(() => Previous, () =>
        {
            Assert.Equal(HostRestartBlocker.None, active!.TryNavigate(1));
            active.NavigationCompleted(1);
            return Destination;
        }, () => Input));
        active = host;
        Assert.Equal(ErrorCodes.Cancelled, Call(host, Create, FromBundle).Error?.Code);
        Assert.False(Path.Exists(Destination));
        AssertNoStage();
    }

    [Fact]
    public void UnnegotiatedCreationCannotBypassThePlannerAndPickerCancellationDoesNotPublish()
    {
        using var host = Host();
        Assert.False(Call(host, Create, new { fromBundle = true }).Ok);
        Assert.False(Call(host, Create, new { fromBundle = true, workspaceIntake = false }).Ok);
        Assert.False(Path.Exists(Destination));
        using var noInput = Host(new(() => Previous, () => throw new InvalidOperationException(), () => null));
        using var noTarget = Host(new(() => Previous, () => null, () => Input));
        foreach (var cancelled in new[] { noInput, noTarget })
            Assert.Equal(JsonValueKind.Null, Result(Call(cancelled, Create, FromBundle)).GetProperty("project").ValueKind);
        AssertNoStage();
    }

    [Theory]
    [InlineData("non-screen")]
    [InlineData("delete")]
    [InlineData("duplicate")]
    [InlineData("bad-content")]
    [InlineData("bad-entry")]
    public void RejectsTheEntireMalformedBatchAndKeepsThePreviousSession(string problem)
    {
        using var host = Host();
        var previous = OpenPrevious(host);
        var id = Prepare(host).GetProperty("id");
        var valid = new { path = Source, base64 = Encoding.UTF8.GetBytes(Original) };
        object[] changes = problem switch
        {
            "non-screen" => [valid, new { path = "bundle.json", valid.base64 }],
            "delete" => [new { path = Source, base64 = (string?)null }],
            "duplicate" => [valid, new { path = Source.ToUpperInvariant(), valid.base64 }],
            "bad-content" => [new { path = Source, base64 = "%%" }],
            _ => [null!],
        };
        var failed = Call(host, Publish, new { id, changes });
        Assert.False(failed.Ok);
        Assert.NotEqual(ErrorCodes.InternalError, failed.Error?.Code);
        Assert.False(PublishUnchanged(host, id).Ok);
        Assert.True(ReadPrevious(host, previous).Ok);
        Assert.False(Path.Exists(Destination));
        AssertNoStage();
    }

    [Theory]
    [InlineData("cancel")]
    [InlineData("open")]
    [InlineData("close")]
    [InlineData("navigate")]
    public void InvalidatesAnUnpublishedStage(string action)
    {
        using var host = Host();
        var previous = OpenPrevious(host);
        var id = Prepare(host).GetProperty("id");
        switch (action)
        {
            case "cancel":
                Assert.True(Call(host, Cancel, new { id }).Ok);
                Assert.True(ReadPrevious(host, previous).Ok);
                break;
            case "open":
                Assert.True(Call(host, "host.editor.open").Ok);
                break;
            case "close":
                Assert.True(Call(host, "host.editor.close", new { sessionId = previous.GetProperty("sessionId") }).Ok);
                break;
            case "navigate":
                Assert.Equal(HostRestartBlocker.None, host.TryNavigate(1));
                host.NavigationCompleted(1);
                break;
        }
        AssertNoStage();
        Assert.False(PublishUnchanged(host, id).Ok);
        Assert.False(Path.Exists(Destination));
    }

    [Fact]
    public void PublicationWaitsForTheActiveWorkspaceCommandWithoutConsumingTheStage()
    {
        HostBridge? active = null;
        RpcResponse? blocked = null;
        JsonElement id = default;
        using var host = Host(new(() => Previous, () => Destination, () => Input,
            PickApprovedHandoff: () =>
            {
                blocked = PublishUnchanged(active!, id);
                return null;
            },
            PickComparisonExport: () => null));
        active = host;
        id = Prepare(host).GetProperty("id");
        Assert.True(Call(host, "host.editor.pickImportComparison").Ok);
        Assert.Equal(HostErrorCodes.WorkspaceBusy, blocked?.Error?.Code);
        Assert.False(Path.Exists(Destination));
        Assert.True(PublishUnchanged(host, id).Ok);
        AssertNoStage();
    }

    [Fact]
    public async Task PublicationReservesItsDocumentUntilTheWebViewReply()
    {
        using var host = Host();
        var id = Prepare(host).GetProperty("id");
        var posted = false;
        await host.HandleWebMessageAsync(
            Origin,
            ProtocolJson.SerializeLine(RpcRequest.Create("publish", Publish, new { id, changes = Array.Empty<object>() })),
            json =>
            {
                Assert.True(ProtocolJson.ParseResponse(json).Ok);
                Assert.Equal(HostRestartBlocker.HostOperation, host.TryNavigate(1));
                Assert.Equal(HostRestartBlocker.HostOperation, host.TryReserveClose(host.EditorChanges));
                Assert.Equal(HostErrorCodes.WorkspaceBusy, Call(host, "host.editor.open").Error?.Code);
                posted = true;
                return true;
            },
            Assert.Fail
        );
        Assert.True(posted);
        Assert.Equal(HostRestartBlocker.None, host.TryNavigate(2));
        host.NavigationCompleted(2);
        Assert.Equal(HostRestartBlocker.None, host.TryReserveClose(host.EditorChanges));
    }

    [Fact]
    public async Task UndeliveredPublicationWarnsAboutTheDestinationAndAllowsReopening()
    {
        using var host = Host(new(() => Destination, () => Destination, () => Input));
        var id = Prepare(host).GetProperty("id");
        var warnings = new List<string>();
        await host.HandleWebMessageAsync(
            Origin,
            ProtocolJson.SerializeLine(RpcRequest.Create("publish", Publish, new { id, changes = Array.Empty<object>() })),
            json =>
            {
                Assert.True(ProtocolJson.ParseResponse(json).Ok);
                return false;
            },
            warnings.Add
        );
        var warning = Assert.Single(warnings);
        Assert.Contains("destination", warning, StringComparison.OrdinalIgnoreCase);
        Assert.Contains("reopen", warning, StringComparison.OrdinalIgnoreCase);
        Assert.False(PublishUnchanged(host, id).Ok);
        Assert.True(Call(host, "host.editor.open").Ok);
        AssertNoStage();
    }

    [Fact]
    public void StaleCompletionAndCancellationCannotClaimTheNextStage()
    {
        using var host = Host();
        var first = Prepare(host).GetProperty("id");
        var second = Prepare(host).GetProperty("id");
        Assert.NotEqual(first.GetString(), second.GetString());
        Assert.False(PublishUnchanged(host, first).Ok);
        Call(host, Cancel, new { id = first });
        Assert.False(Path.Exists(Destination));
        Assert.Equal(JsonValueKind.Object, Result(PublishUnchanged(host, second)).GetProperty("project").ValueKind);
        AssertNoStage();
    }

    [Fact]
    public void RechecksTheActiveProjectAndLeavesItsWatchAvailableForReload()
    {
        using var host = Host();
        var previous = OpenPrevious(host);
        var id = Prepare(host).GetProperty("id");
        var manifest = Path.Combine(Previous, "bundle.json");
        var document = JsonNode.Parse(File.ReadAllBytes(manifest))!;
        document["name"] = "External change";
        File.WriteAllText(manifest, document.ToJsonString());

        Assert.False(PublishUnchanged(host, id).Ok);
        Assert.False(Path.Exists(Destination));
        var sessionId = previous.GetProperty("sessionId");
        var reload = Result(Call(host, "host.editor.reload", new { sessionId, force = true }));
        Assert.Equal("External change", reload.GetProperty("project").GetProperty("name").GetString());
        AssertNoStage();
    }

    [Fact]
    public void DestinationRacePreservesTheCompetingFolderAndPriorProject()
    {
        using var host = Host();
        var previous = OpenPrevious(host);
        var id = Prepare(host).GetProperty("id");
        Directory.CreateDirectory(Destination);
        var file = Path.Combine(Destination, "unrelated.txt");
        File.WriteAllText(file, "other");
        Assert.False(PublishUnchanged(host, id).Ok);
        Assert.Equal(file, Assert.Single(Directory.GetFiles(Destination)));
        Assert.Equal("other", File.ReadAllText(file));
        Assert.True(ReadPrevious(host, previous).Ok);
        AssertNoStage();
    }

    [Fact]
    public async Task UndeliveredPreparationAndHostDisposalReleaseOnlyTheOwnedStage()
    {
        var unrelated = _root.CreateSubdirectory(".deifinu-project-unrelated");
        using (var host = Host())
        {
            JsonElement id = default;
            await host.HandleWebMessageAsync(
                Origin,
                ProtocolJson.SerializeLine(RpcRequest.Create("prepare", Create, FromBundle)),
                json =>
                {
                    id = Result(ProtocolJson.ParseResponse(json)).GetProperty("provisional").GetProperty("id");
                    return false;
                },
                _ => { }
            );
            Assert.Equal(JsonValueKind.String, id.ValueKind);
            Assert.False(PublishUnchanged(host, id).Ok);
            Prepare(host);
        }
        Assert.False(Path.Exists(Destination));
        Assert.Equal(unrelated.FullName, Assert.Single(Directory.GetDirectories(_root.FullName, ".deifinu-project-*")));
    }

    private HostBridge Host(EditorDesktopOptions? options = null) =>
        new("1.2.3", () => new(), editorOptions: options ?? new(() => Previous, () => Destination, () => Input));

    private JsonElement OpenPrevious(HostBridge host)
    {
        EditorProject.Create(Previous, null);
        return Result(Call(host, "host.editor.open")).GetProperty("project");
    }

    private static RpcResponse ReadPrevious(HostBridge host, JsonElement previous)
    {
        const string path = "bundle.json";
        var file = previous.GetProperty("files").EnumerateArray().Single(f => f.GetProperty("path").GetString() == path);
        return Call(host, "host.editor.read", new
        {
            sessionId = previous.GetProperty("sessionId"),
            path,
            version = file.GetProperty("version"),
        });
    }

    private static JsonElement Prepare(HostBridge host, bool readSources = true)
    {
        var result = Result(Call(host, Create, FromBundle));
        Assert.True(result.TryGetProperty("provisional", out var provisional), "Creation must wait for the editor planner.");
        if (readSources)
        {
            foreach (var screen in provisional.GetProperty("screens").EnumerateArray())
                Result(Call(host, Read, new
                {
                    id = provisional.GetProperty("id"),
                    sourcePath = screen.GetProperty("sourcePath"),
                    version = screen.GetProperty("version"),
                }));
        }
        return provisional;
    }

    private static RpcResponse PublishUnchanged(HostBridge host, JsonElement id) =>
        Call(host, Publish, new { id, changes = Array.Empty<object>() });

    private static RpcResponse Call(HostBridge host, string method, object? parameters = null) =>
        ProtocolJson.ParseResponse(host.Handle(Origin, ProtocolJson.SerializeLine(RpcRequest.Create("editor", method, parameters)))!);

    private static JsonElement Result(RpcResponse response)
    {
        Assert.True(response.Ok, response.Error?.Message);
        return response.Result!.Value;
    }

    private void AssertNoStage() =>
        Assert.Empty(Directory.GetDirectories(_root.FullName, ".deifinu-project-*"));

    public void Dispose() => _root.Delete(recursive: true);
}
