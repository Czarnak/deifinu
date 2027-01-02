using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Deifinu.App;
using Deifinu.App.Bridge;
using Deifinu.Contracts.Protocol;
using Deifinu.Core.Editor;
using Deifinu.Core.HostMessages;
using Xunit;

namespace Deifinu.Tests.App;

public sealed class EditorProjectBridgeTests : IDisposable
{
    private const string Source = "https://app.deifinu.local/index.html";
    private readonly DirectoryInfo _root = Directory.CreateTempSubdirectory("deifinu-editor-host-");
    private string Project => Path.Combine(_root.FullName, "Draft.deifinu");

    [Fact]
    public async Task CloseRechecksReceiptOrderedChangesAfterThePrompt()
    {
        using var host = Host();
        var clean = host.EditorChanges;
        var dirty = ProtocolJson.SerializeLine(
            RpcRequest.Create("dirty", HostBridge.EditorDirtyMethod, new { dirty = true })
        );
        var receipt = host.HandleWebMessageAsync(Source, dirty, _ => true, Assert.Fail);
        Assert.True(host.EditorChanges.Applied);
        Assert.Equal(HostRestartBlocker.EditorUnsaved, host.TryReserveClose(clean));
        var reviewed = host.EditorChanges;
        Assert.True(Call(host, HostBridge.EditorDirtyMethod, new { drafts = new[] { "New script" } }).Ok);
        Assert.Equal(HostRestartBlocker.EditorUnsaved, host.TryReserveClose(reviewed));
        Assert.Equal(HostRestartBlocker.EditorUnsaved, host.TryNavigate(1));
        Assert.Equal(HostRestartBlocker.None, host.TryReserveClose(host.EditorChanges));
        Assert.Equal(HostRestartBlocker.HostClosed, (await host.TryReserveRestartAsync(default)).Blocker);
        Assert.False(Call(host, HostBridge.EditorDirtyMethod, new { dirty = false }).Ok);
        await receipt;
    }

    [Fact]
    public async Task DirtyNotificationAndRestartCannotBothBeAdmitted()
    {
        using var host = Host();
        var start = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var dirty = ProtocolJson.SerializeLine(
            RpcRequest.Create("dirty", HostBridge.EditorDirtyMethod, new { dirty = true })
        );
        var receipt = ReportDirty();
        var restart = ReserveRestart();
        start.SetResult();

        var response = await receipt;
        var admission = await restart;
        using var reservation = admission.Reservation;
        Assert.Equal("dirty", response.Id);
        Assert.Equal(response.Ok, host.HasUnsavedEditorChanges);
        if (response.Ok)
        {
            Assert.Null(reservation);
            Assert.Equal(HostRestartBlocker.EditorUnsaved, admission.Blocker);
        }
        else
        {
            Assert.Equal(HostErrorCodes.WorkspaceBusy, response.Error?.Code);
            Assert.NotNull(reservation);
            Assert.Equal(HostRestartBlocker.None, admission.Blocker);
        }

        async Task<RpcResponse> ReportDirty()
        {
            await start.Task;
            RpcResponse? reply = null;
            await host.HandleWebMessageAsync(Source, dirty, json =>
            {
                reply = ProtocolJson.ParseResponse(json);
                return true;
            }, Assert.Fail, dispatchAsync: _ => throw new InvalidOperationException("Dirty reports must dispatch on receipt."));
            return Assert.IsType<RpcResponse>(reply);
        }

        async Task<(IDisposable? Reservation, HostRestartBlocker Blocker)> ReserveRestart()
        {
            await start.Task;
            return await host.TryReserveRestartAsync(default);
        }
    }

    [Fact]
    public async Task UnsavedEditBlocksUpdateRestartAndAnActiveRestartRejectsNewEdits()
    {
        using var host = Host();
        const string method = "host.editor.dirty";
        Assert.False(host.HasUnsavedEditorChanges);

        var foreignRequest = ProtocolJson.SerializeLine(
            RpcRequest.Create("editor", method, new { dirty = true })
        );
        Assert.Null(host.Handle("https://example.test", foreignRequest));
        Assert.False(Call(host, method, new { dirty = "true" }).Ok);
        Assert.False(host.HasUnsavedEditorChanges);

        Assert.True(Call(host, method, new { dirty = true }).Ok);
        Assert.True(host.HasUnsavedEditorChanges);
        var blocked = await host.TryReserveRestartAsync(default);
        Assert.Null(blocked.Reservation);
        Assert.Equal(HostRestartBlocker.EditorUnsaved, blocked.Blocker);

        Assert.True(Call(host, method, new { dirty = false }).Ok);
        Assert.False(host.HasUnsavedEditorChanges);
        var allowed = await host.TryReserveRestartAsync(default);
        using var reservation = allowed.Reservation;
        Assert.NotNull(reservation);
        Assert.Equal(HostRestartBlocker.None, allowed.Blocker);
        Assert.Equal(HostRestartBlocker.RestartInProgress, host.TryReserveClose(host.EditorChanges));
        Assert.Equal(HostRestartBlocker.RestartInProgress, host.TryNavigate(1));
        Assert.False(Call(host, method, new { dirty = true }).Ok);
        Assert.False(host.HasUnsavedEditorChanges);
    }

    [Fact]
    public async Task ScriptDraftsGuardCloseRestartAndImportIndependentlyOfRecovery()
    {
        using var host = Host();
        const string method = "host.editor.dirty";
        string[] labels = ["HMI_1 / Run / Tapped", "HMI_1 / MotorControl"];
        Assert.True(Call(host, method, new { drafts = labels }).Ok);
        Assert.True(host.HasUnsavedEditorChanges);
        Assert.False(host.EditorChanges.Applied);
        Assert.Contains("cannot be recovered", host.EditorChanges.CloseWarning);
        Assert.DoesNotContain("recovery copy", host.EditorChanges.CloseWarning);
        Assert.All(labels, label => Assert.Contains(label, host.EditorChanges.RestartWarning));
        Assert.Equal(HostRestartBlocker.EditorUnsaved, (await host.TryReserveRestartAsync(default)).Blocker);
        foreach (var import in new[] { "host.editor.pickImportTarget", "host.editor.reviewDirectImport" })
        {
            var result = Call(host, import);
            Assert.Equal("editor_project_unsaved", result.Error?.Code);
            Assert.Contains("script drafts", result.Error!.Message);
        }

        // A recovery reservation and its rollback (or the final project undo) leave the scripts intact.
        Assert.True(Call(host, method, new { dirty = true }).Ok);
        Assert.Contains("recovery copy", host.EditorChanges.CloseWarning);
        Assert.Contains("cannot be recovered", host.EditorChanges.CloseWarning);
        Assert.True(Call(host, method, new { dirty = false }).Ok);
        Assert.True(host.HasUnsavedEditorChanges);
        Assert.Equal(labels, host.EditorChanges.Drafts);
        Assert.True(Call(host, method, new { drafts = Array.Empty<string>() }).Ok);
        Assert.False(host.HasUnsavedEditorChanges);

        // Applying the last script or discarding a draft cannot clear an applied change.
        Assert.True(Call(host, method, new { dirty = true, drafts = labels }).Ok);
        Assert.True(Call(host, method, new { drafts = Array.Empty<string>() }).Ok);
        Assert.True(host.HasUnsavedEditorChanges);
        Assert.Equal(DesktopText.Get("EditorCloseUnsaved"), host.EditorChanges.CloseWarning);
        Assert.True(Call(host, method, new { dirty = false }).Ok);
        var allowed = await host.TryReserveRestartAsync(default);
        using var reservation = allowed.Reservation;
        Assert.NotNull(reservation);
        Assert.False(Call(host, method, new { drafts = labels }).Ok);
    }

    [Fact]
    public void InvalidOrForeignScriptDraftReportsCannotClearProtection()
    {
        using var host = Host();
        const string method = "host.editor.dirty";
        Assert.True(Call(host, method, new { dirty = true, drafts = new[] { "A\nB\0C" } }).Ok);
        Assert.False(Call(host, method, new { }).Ok);
        Assert.False(Call(host, method, new { dirty = false, drafts = true }).Ok);
        Assert.False(Call(host, method, new { dirty = false, drafts = new[] { 1 } }).Ok);
        Assert.False(Call(host, method, new { dirty = 1, drafts = Array.Empty<string>() }).Ok);
        var request = RpcRequest.Create("editor", method, new { dirty = false, drafts = Array.Empty<string>() });
        Assert.Null(host.Handle("https://example.test", ProtocolJson.SerializeLine(request)));
        Assert.True(host.EditorChanges.Applied);
        Assert.Equal("A B C", Assert.Single(host.EditorChanges.Drafts));
    }

    [Fact]
    public void OnlyDraftReportsRunSynchronouslyOnTheDispatcher()
    {
        const string method = "host.editor.dirty";
        var update = RpcRequest.Create("editor", method, new { drafts = new[] { "Module" } });
        var other = RpcRequest.Create("editor", "host.editor.save", new { content = method });
        Assert.True(HostBridge.IsEditorChangeReport(ProtocolJson.SerializeLine(update)));
        Assert.False(HostBridge.IsEditorChangeReport(ProtocolJson.SerializeLine(other)));
        Assert.False(HostBridge.IsEditorChangeReport("{\"method\":\"host.editor.dirty\","));
    }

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
    [Trait("CliContract", "Process")]
    public void NativeSaveRenamesAndDeletesADraftScreenInPlace()
    {
        using var host = Host();
        var created = Descriptor(Call(host, "host.editor.create"));
        var added = SaveScreenChange(
            created,
            new
            {
                op = "createScreen",
                name = "DraftScreen",
                width = 320,
                height = 240,
            }
        );
        var project = EditorProject.Open(Project);
        var original = Assert.Single(project.Screens);
        var originalSourcePath = EditorProject.SourcePrefix + original.SourcePath;
        var originalSourceFile = project.Resolve(originalSourcePath);
        var viewFile = project.Resolve(original.ViewPath);
        Assert.True(File.Exists(originalSourceFile));
        Assert.True(File.Exists(viewFile));

        var renamed = SaveScreenChange(
            added,
            new
            {
                op = "renameScreen",
                screen = "DraftScreen",
                name = "RenamedScreen",
            }
        );
        var renamedProject = EditorProject.Open(Project);
        var updated = Assert.Single(renamedProject.Screens);
        var renamedSourcePath = EditorProject.SourcePrefix + updated.SourcePath;
        var renamedSourceFile = renamedProject.Resolve(renamedSourcePath);
        Assert.Equal("RenamedScreen", updated.View.Name);
        Assert.Equal(original.ViewPath, updated.ViewPath);
        Assert.EndsWith("/RenamedScreen.screen.hmi.yml", renamedSourcePath);
        Assert.False(File.Exists(originalSourceFile));
        Assert.Contains("RenamedScreen", File.ReadAllText(renamedSourceFile));
        Assert.DoesNotContain("DraftScreen", File.ReadAllText(renamedSourceFile));
        Assert.Equal(
            Convert.ToHexString(SHA256.HashData(File.ReadAllBytes(renamedSourceFile))),
            FileVersion(renamed, renamedSourcePath)
        );
        Assert.DoesNotContain(originalSourcePath, FilePaths(renamed));
        Assert.Contains("RenamedScreen.screen.hmi.yml", File.ReadAllText(viewFile));

        var deleted = SaveScreenChange(
            renamed,
            new { op = "deleteScreen", screen = "RenamedScreen" }
        );
        Assert.False(File.Exists(renamedSourceFile));
        Assert.False(File.Exists(viewFile));
        Assert.Empty(EditorProject.Open(Project).Screens);
        Assert.DoesNotContain(renamedSourcePath, FilePaths(deleted));
        Assert.DoesNotContain(original.ViewPath, FilePaths(deleted));

        static IEnumerable<string?> FilePaths(JsonElement descriptor) =>
            descriptor
                .GetProperty("files")
                .EnumerateArray()
                .Select(file => file.GetProperty("path").GetString());

        JsonElement SaveScreenChange(JsonElement descriptor, object command)
        {
            // Produce the requested edit on a separate project. Only the bridge
            // can write to the active project and create its transaction history.
            var copy = _root.CreateSubdirectory($"{Guid.NewGuid():N}.deifinu").FullName;
            var original = EditorProjectSnapshot.Capture(EditorProject.Open(Project));
            foreach (var file in original.Files)
            {
                var target = Path.Combine(copy, file.Path);
                Directory.CreateDirectory(Path.GetDirectoryName(target)!);
                File.WriteAllBytes(target, original.Read(file.Path, file.Version));
            }
            var batch = Path.Combine(_root.FullName, "operations.json");
            File.WriteAllText(batch, JsonSerializer.Serialize(new { operations = new[] { command } }));
            var result = CliProcess.Run("edit", "apply", copy, "--ops", batch);
            Assert.True(result.ExitCode == 0, $"{result.Output} {result.Error}");
            Assert.Empty(result.Error);
            using var report = JsonDocument.Parse(result.Output);
            Assert.DoesNotContain(
                report.RootElement.GetProperty("diagnostics").EnumerateArray(),
                item => item.GetProperty("severity").GetString() == "error"
            );
            var edited = EditorProjectSnapshot.Open(copy);
            var before = original.Files.ToDictionary(file => file.Path, StringComparer.Ordinal);
            var after = edited.Files.ToDictionary(file => file.Path, StringComparer.Ordinal);
            var changes = before.Keys
                .Union(after.Keys, StringComparer.Ordinal)
                .Where(path => before.GetValueOrDefault(path) != after.GetValueOrDefault(path))
                .Select(path => new
                {
                    path,
                    base64 = after.TryGetValue(path, out var file)
                        ? Convert.ToBase64String(edited.Read(path, file.Version))
                        : null,
                });
            return Descriptor(
                Call(
                    host,
                    "host.editor.save",
                    new
                    {
                        sessionId = descriptor.GetProperty("sessionId").GetString(),
                        changes,
                    }
                )
            );
        }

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
    public void ScriptSubmissionChecksDiskEvenWhenTheWatcherIsQuietOrDebouncing()
    {
        using var host = Host();
        var opened = Descriptor(Call(host, "host.editor.create"));
        var sessionId = opened.GetProperty("sessionId").GetString();
        const string method = "host.editor.reload";
        var check = new { sessionId, force = true };
        Assert.False(Call(host, method, new { sessionId, force = "true" }).Ok);
        Assert.Equal(JsonValueKind.Null, Descriptor(Call(host, method, check)).ValueKind);
        using (var competing = EditorProjectTransaction.Open(Project))
        {
            Assert.Equal("editor_reload_stale", Call(host, method, check).Error?.Code);
            var before = File.ReadAllBytes(Path.Combine(Project, "bundle.json"));
            var after = Convert.FromBase64String(ManifestNamed("External"));
            competing.Commit([new("bundle.json", before, after)]);
        }
        var candidate = Descriptor(Call(host, method, check));
        Assert.Equal("External", candidate.GetProperty("name").GetString());
        var candidateId = candidate.GetProperty("sessionId").GetString();
        Assert.NotEqual(sessionId, candidateId);
        Assert.Equal(candidateId, Descriptor(Call(host, method, check)).GetProperty("sessionId").GetString());
        Assert.True(Call(host, "host.editor.acceptReload", new { sessionId = candidateId }).Ok);
    }

    [Fact]
    public async Task DesktopWatchKeepsAcceptedSessionUntilCandidateIsPromoted()
    {
        using var host = Host();
        var opened = Descriptor(Call(host, "host.editor.create"));
        var openedId = opened.GetProperty("sessionId").GetString();
        Assert.Equal(JsonValueKind.Null, Reload().ValueKind);

        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        ReplaceName("Agent revision");
        var candidate = await WaitForCandidate();
        var candidateId = candidate.GetProperty("sessionId").GetString();
        Assert.NotEqual(openedId, candidateId);
        Assert.Equal("Agent revision", candidate.GetProperty("name").GetString());
        Assert.Equal("project_changed", SaveName(host, opened, "Stale edit").Error?.Code);
        Assert.Equal("editor_session_unavailable", SaveName(host, candidate, "Premature edit").Error?.Code);
        Assert.True(Call(
            host,
            "host.editor.read",
            new
            {
                sessionId = candidateId,
                path = "bundle.json",
                version = FileVersion(candidate, "bundle.json"),
            }
        ).Ok);

        ReplaceName("Second agent revision");
        var stale = Call(host, "host.editor.acceptReload", new { sessionId = candidateId });
        Assert.Equal("editor_reload_stale", stale.Error?.Code);

        var latest = await WaitForCandidate(candidateId);
        var latestId = latest.GetProperty("sessionId").GetString();
        Assert.Equal("Second agent revision", latest.GetProperty("name").GetString());
        var promoted = Descriptor(Call(host, "host.editor.acceptReload", new { sessionId = latestId }));
        Assert.Equal(latestId, promoted.GetProperty("sessionId").GetString());
        Assert.False(Call(host, "host.editor.close", new { sessionId = openedId }).Ok);
        Assert.Equal("Saved after reload", Descriptor(SaveName(host, promoted, "Saved after reload"))
            .GetProperty("name").GetString());

        JsonElement Reload() => Descriptor(Call(host, "host.editor.reload", new { sessionId = openedId }));

        async Task<JsonElement> WaitForCandidate(string? previousId = null)
        {
            while (true)
            {
                var project = Reload();
                if (project.ValueKind != JsonValueKind.Null
                    && project.GetProperty("sessionId").GetString() != previousId)
                    return project;
                await Task.Delay(50, deadline.Token);
            }
        }

        void ReplaceName(string name)
        {
            var before = File.ReadAllBytes(Path.Combine(Project, "bundle.json"));
            var after = Convert.FromBase64String(ManifestNamed(name));
            using var competing = EditorProjectTransaction.Open(Project);
            competing.Commit([new("bundle.json", before, after)]);
        }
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
