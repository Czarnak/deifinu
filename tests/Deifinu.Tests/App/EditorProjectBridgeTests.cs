using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Deifinu.App.Bridge;
using Deifinu.Contracts.Protocol;
using Deifinu.Core.Editor;
using Xunit;

namespace Deifinu.Tests.App;

public sealed class EditorProjectBridgeTests : IDisposable
{
    private const string Source = "https://app.deifinu.local/index.html";
    private readonly DirectoryInfo _root = Directory.CreateTempSubdirectory("deifinu-editor-host-");
    private string Project => Path.Combine(_root.FullName, "Draft.deifinu");

    [Fact]
    public void NativeCreateReadAndSaveReturnTheSelectedProjectAndExactVersion()
    {
        using var host = Host();
        var created = Descriptor(Call(host, "host.editor.create"));
        var sessionId = created.GetProperty("sessionId").GetString();
        var version = FileVersion(created, "bundle.json");
        var read = Call(
            host,
            "host.editor.read",
            new
            {
                sessionId,
                path = "bundle.json",
                version,
            }
        );
        Assert.True(read.Ok, read.Error?.Message);
        var original = read.Result!.Value.GetProperty("base64").GetBytesFromBase64();
        Assert.Equal(version, Convert.ToHexString(SHA256.HashData(original)));
        Assert.Equal("Draft", created.GetProperty("name").GetString());

        var saved = Descriptor(SaveName(host, created, "Saved project"));
        Assert.Equal("Saved project", saved.GetProperty("name").GetString());
        Assert.NotEqual(sessionId, saved.GetProperty("sessionId").GetString());
        Assert.NotEqual(version, FileVersion(saved, "bundle.json"));
        Assert.Equal("Saved project", EditorProject.Open(Project).Name);

        var stale = SaveName(host, created, "Should stay unsaved");
        Assert.False(stale.Ok);
        Assert.Equal("editor_session_unavailable", stale.Error?.Code);

        var reopened = Descriptor(Call(host, "host.editor.open"));
        Assert.Equal(
            created.GetProperty("recoveryKey").GetString(),
            reopened.GetProperty("recoveryKey").GetString()
        );
        Assert.NotEqual(sessionId, reopened.GetProperty("sessionId").GetString());
        Assert.False(
            Call(
                host,
                "host.editor.read",
                new
                {
                    sessionId,
                    path = "bundle.json",
                    version,
                }
            ).Ok
        );
    }

    [Fact]
    public void DesktopSaveDetectsAConcurrentTransactionEvenWhenItsOwnFileHasNotChanged()
    {
        EditorProject.Create(Project, null);
        var path = "source/another.screen.hmi.yml";
        var source = Path.Combine(Project, path);
        Directory.CreateDirectory(Path.GetDirectoryName(source)!);
        var before = Encoding.UTF8.GetBytes("before");
        var after = Encoding.UTF8.GetBytes("after");
        File.WriteAllBytes(source, before);
        using var host = Host();
        var opened = Descriptor(Call(host, "host.editor.open"));

        using (var competing = EditorProjectTransaction.Open(Project))
        {
            competing.Commit([new(path, before, after)]);
        }

        var declined = SaveName(host, opened, "Should stay unsaved");
        Assert.False(declined.Ok);
        Assert.Equal("project_changed", declined.Error?.Code);
        Assert.Equal("Draft", EditorProject.Open(Project).Name);
        Assert.Equal(after, File.ReadAllBytes(source));
    }

    [Fact]
    public void AnUnexpectedWriteMakesTheWholeSaveFail()
    {
        using var host = Host();
        var created = Descriptor(Call(host, "host.editor.create"));
        var sessionId = created.GetProperty("sessionId").GetString();
        var manifest = ManifestNamed("Should stay unsaved");
        var result = Call(
            host,
            "host.editor.save",
            new
            {
                sessionId,
                changes = new[]
                {
                    new { path = "bundle.json", base64 = manifest },
                    new { path = ".editor/history.json", base64 = manifest },
                },
            }
        );
        Assert.False(result.Ok);
        Assert.False(File.Exists(Path.Combine(Project, ".editor/history.json")));
        Assert.Equal("Draft", EditorProject.Open(Project).Name);
    }

    private RpcResponse SaveName(HostBridge host, JsonElement project, string name) =>
        Call(
            host,
            "host.editor.save",
            new
            {
                sessionId = project.GetProperty("sessionId").GetString(),
                changes = new[] { new { path = "bundle.json", base64 = ManifestNamed(name) } },
            }
        );

    private string ManifestNamed(string name)
    {
        var manifest = JsonNode.Parse(File.ReadAllText(Path.Combine(Project, "bundle.json")))!;
        manifest["name"] = name;
        return Convert.ToBase64String(Encoding.UTF8.GetBytes(manifest.ToJsonString()));
    }

    private HostBridge Host() =>
        new("1.2.3", () => new(), editorOptions: new(() => Project, () => Project, () => null));

    private static JsonElement Descriptor(RpcResponse response)
    {
        Assert.True(response.Ok, response.Error?.Message);
        return response.Result!.Value.GetProperty("project");
    }

    private static string? FileVersion(JsonElement descriptor, string path) =>
        descriptor
            .GetProperty("files")
            .EnumerateArray()
            .Single(file => file.GetProperty("path").GetString() == path)
            .GetProperty("version")
            .GetString();

    private static RpcResponse Call(HostBridge host, string method, object? parameters = null) =>
        ProtocolJson.ParseResponse(
            host.Handle(
                Source,
                ProtocolJson.SerializeLine(RpcRequest.Create("editor", method, parameters))
            )!
        );

    public void Dispose() => _root.Delete(recursive: true);
}
