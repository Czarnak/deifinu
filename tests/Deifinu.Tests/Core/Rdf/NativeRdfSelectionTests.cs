using Deifinu.Core.Rdf;
using Deifinu.Core.Vci;
using Deifinu.Rdf;
using Xunit;

namespace Deifinu.Tests.Core.Rdf;

public sealed class NativeRdfSelectionTests : IDisposable
{
    private readonly DirectoryInfo _root = Directory.CreateTempSubdirectory(
        "deifinu-m7-selection-"
    );
    private readonly CompiledRdfAdapter _adapter = new(new IdentificationReader());

    [Fact]
    public async Task OnlyCorroboratedDeviceIsDiscoveredWithIdenticalScreenNamesAndIds()
    {
        var (project, first, second) = MakeSiblings();
        var expected = new NativeRdfExpectedIdentity(project, SoftwareName: "Software B");

        var located = await Locate(project, expected);

        Assert.Equal(second, located!.SavedDirectory);
        Assert.Equal("verified", located.IdentityLabel);
        Assert.Equal("Software B", located.Device.SoftwareName);
        Assert.Equal("Overview", located.Device.Screens![7]);
        Assert.Equal(8, located.Device.GraphicCollectionId);
        Assert.Equal("B image", located.Device.ElementNames[(8, 7)]);
        Assert.Equal("Other collection", located.Device.ElementNames[(9, 7)]);
        Assert.Equal(
            "second",
            File.ReadAllText(Path.Combine(second, "graphics", "imageLibrary_127.rdf"))
        );

        var wrong = await Assert.ThrowsAsync<InvalidDataException>(() =>
            Locate(first, expected, confirm: true)
        );
        Assert.Contains("does not match", wrong.Message, StringComparison.Ordinal);
        var ambiguous = await Assert.ThrowsAsync<InvalidDataException>(() => Locate(project));
        Assert.Contains("ambiguous", ambiguous.Message, StringComparison.Ordinal);
    }

    [Fact]
    public async Task OfflineConsentIsSeparateFromSavedPathAndFreshness()
    {
        var (project, first, _) = MakeSiblings();
        File.Delete(Path.Combine(first, RdfIdentification.DownloadTaskPath));
        var timestamp = Path.Combine(first, RdfIdentification.CompileTimestampPath);
        File.WriteAllText(timestamp, "2026-01-03T03:04:05Z");
        var context = Directory.CreateDirectory(Path.Combine(first, "..", "Context", "config"));
        File.WriteAllText(Path.Combine(context.FullName, "config.levelDelta"), "ignored delta");
        var exportedAt = DateTimeOffset.Parse(
            "2026-01-03T03:04:06Z",
            System.Globalization.CultureInfo.InvariantCulture
        );

        var refusal = await Assert.ThrowsAsync<InvalidDataException>(() => Locate(first));
        Assert.Contains("Confirm this exact pair", refusal.Message, StringComparison.Ordinal);
        await Assert.ThrowsAsync<InvalidDataException>(() => Locate(project, confirm: true));
        var confirmed = await Locate(first, confirm: true, exportedAt: exportedAt);

        Assert.Equal("user-confirmed", confirmed!.IdentityLabel);
        Assert.Equal("stale", confirmed.FreshnessLabel);
        Assert.False(confirmed.Device.HasUnsavedCompile);
        Assert.Contains(confirmed.Diagnostics, item =>
            item.Code == "compiled-identity-user-confirmed"
        );
        Assert.Contains(confirmed.Diagnostics, item => item.Code == "stale-compiled");
        File.WriteAllText(Path.Combine(context.FullName, "new.rdf"), "unsaved");
        var next = await Locate(first, confirm: true);
        Assert.True(next!.Device.HasUnsavedCompile);
        Assert.Contains(next.Diagnostics, item => item.Code == "unsaved-compile");
        await Assert.ThrowsAsync<DirectoryNotFoundException>(() =>
            Locate(context.Parent!.FullName, confirm: true)
        );
    }

    [Fact]
    public async Task LivePairRequiresSameBoundProjectAndSoftwareAndNeverUsesOfflineConfirmation()
    {
        var (project, first, second) = MakeSiblings();
        var known = new NativeRdfExpectedIdentity(
            project,
            StationName: "Station unrelated to software name",
            SoftwareName: "Software B",
            IsLive: true
        );
        var selected = await Locate(second, known);
        Assert.Equal("verified", selected!.IdentityLabel);
        Assert.Equal("unverified", selected.FreshnessLabel);

        await Assert.ThrowsAsync<InvalidDataException>(() =>
            Locate(second, known with { StationName = null })
        );
        await Assert.ThrowsAsync<InvalidDataException>(() => Locate(first, known, confirm: true));
        var differentProject = Path.Combine(
            _root.CreateSubdirectory("Other").FullName,
            "Project.ap21_1"
        );
        File.WriteAllText(differentProject, "different project");
        await Assert.ThrowsAsync<InvalidDataException>(() =>
            Locate(second, known with { ProjectPath = differentProject })
        );
        WriteManifest(first, "Software B");
        var duplicate = await Assert.ThrowsAsync<InvalidDataException>(() => Locate(second, known));
        Assert.Contains("another Saved device", duplicate.Message, StringComparison.Ordinal);
        File.Delete(Path.Combine(second, RdfIdentification.DownloadTaskPath));
        await Assert.ThrowsAsync<InvalidDataException>(() => Locate(second, known, confirm: true));
    }

    [Fact]
    public async Task OpenTiaProjectAllowsStableInspectionAndStillDetectsChangedBytes()
    {
        var (project, first, _) = MakeSiblings();
        using var tia = File.Open(project, FileMode.Open, FileAccess.ReadWrite, FileShare.Read);
        var verify = await VciSessionDocument.PinCompiledSelectionAsync(first, default);
        var selected = await NativeRdfSelection.ProbeAsync(_adapter, first, default);
        await verify(default);
        await selected.VerifyUnchangedAsync(default);

        // TIA can keep its handle open, so the timestamp alone cannot establish stability.
        tia.WriteByte((byte)'X');
        tia.Flush();
        await Assert.ThrowsAsync<InvalidDataException>(() => verify(default));
        await Assert.ThrowsAsync<InvalidDataException>(() => selected.VerifyUnchangedAsync(default));
    }

    [Fact]
    public async Task ExclusiveProjectLockFailsWithARetryAndDoesNotSkipTheProject()
    {
        var (project, first, _) = MakeSiblings();
        using (File.Open(project, FileMode.Open, FileAccess.ReadWrite, FileShare.None))
        {
            var failure = await Assert.ThrowsAsync<IOException>(() =>
                NativeRdfSelection.ProbeAsync(_adapter, first, default)
            );
            Assert.Contains("retry", failure.Message, StringComparison.OrdinalIgnoreCase);
        }
        await NativeRdfSelection.ProbeAsync(_adapter, first, default);
    }

    [Fact]
    public async Task PinsDeviceResourceIdentityWhenMainCatalogAppearsOrChanges()
    {
        var (_, first, _) = MakeSiblings();
        var path = Path.Combine(first, "general", "main.rdf");
        var legacy = await NativeRdfSelection.ProbeAsync(_adapter, first, default);
        Assert.Equal(3u, legacy.Device.ResourceSystemId);
        File.WriteAllBytes(path, MainCatalog("Software A", 2));
        await Assert.ThrowsAsync<InvalidDataException>(() => legacy.VerifyUnchangedAsync(default));

        var selected = await NativeRdfSelection.ProbeAsync(_adapter, first, default);
        Assert.Equal(2u, selected.Device.ResourceSystemId);
        var originalTime = File.GetLastWriteTimeUtc(path);
        File.WriteAllBytes(path, MainCatalog("Software A", 1));
        File.SetLastWriteTimeUtc(path, originalTime);
        await Assert.ThrowsAsync<InvalidDataException>(() => selected.VerifyUnchangedAsync(default));
        var refreshed = await NativeRdfSelection.ProbeAsync(_adapter, first, default);
        Assert.Equal(1u, refreshed.Device.ResourceSystemId);
    }

    [Theory]
    [InlineData("foreign-software")]
    [InlineData("empty-id")]
    [InlineData("reserved-id")]
    [InlineData("truncated")]
    [InlineData("bad-directory")]
    [InlineData("wrong-layout")]
    [InlineData("duplicate-identity")]
    public async Task MalformedOrConflictingMainCatalogCannotFallBackToLegacyIdentity(string defect)
    {
        var (_, first, _) = MakeSiblings();
        var bytes = MainCatalog(
            defect == "foreign-software" ? "Software B" : "Software A",
            defect switch { "empty-id" => 0u, "reserved-id" => uint.MaxValue, _ => 1u }
        );
        if (defect == "truncated")
            bytes = bytes[..^1];
        if (defect == "bad-directory")
            bytes[65] = 2; // The main directory has one external reference.
        if (defect == "wrong-layout")
            bytes[79 + 3] = 1;
        if (defect == "duplicate-identity")
        {
            bytes[53] = 1;
            bytes[57] = 1;
            bytes[^8] = 1;
            bytes[^4] = 1;
        }
        File.WriteAllBytes(Path.Combine(first, "general", "main.rdf"), bytes);

        await Assert.ThrowsAsync<InvalidDataException>(() => Locate(first, confirm: true));
    }

    [Fact]
    public async Task FingerprintRejectsSourceChangesWithIdenticalSizeAndSavedTimestamp()
    {
        var (_, first, _) = MakeSiblings();
        var selected = await Locate(first, confirm: true);
        var image = Path.Combine(first, "graphics", "imageLibrary_127.rdf");
        var modifiedAt = File.GetLastWriteTimeUtc(image);
        File.WriteAllText(image, "other");
        File.SetLastWriteTimeUtc(image, modifiedAt);

        await Assert.ThrowsAsync<InvalidDataException>(() =>
            selected!.VerifyUnchangedAsync(default)
        );
    }

    [Fact]
    public async Task FingerprintRejectsSnapshotChangedDuringDeviceRead()
    {
        var (_, first, _) = MakeSiblings();
        var reader = new IdentificationReader(_ =>
            File.WriteAllText(Path.Combine(first, "graphics", "imageLibrary_127.rdf"), "changed")
        );
        var adapter = new CompiledRdfAdapter(reader);

        await Assert.ThrowsAsync<InvalidDataException>(() =>
            NativeRdfSelection.LocateAsync(adapter, first, ["Overview"], null, true, null, default)
        );
    }

    [Fact]
    public async Task FingerprintRejectsDifferentConsumedBytesEvenWhenTheInputIsRestored()
    {
        var (_, first, _) = MakeSiblings();
        var budget = new RdfReadBudget(default);
        var selected = await NativeRdfSelection.LocateAsync(
            _adapter,
            first,
            ["Overview"],
            null,
            true,
            null,
            default,
            budget
        );
        var image = Path.Combine(first, "graphics", "imageLibrary_127.rdf");
        var modifiedAt = File.GetLastWriteTimeUtc(image);
        File.WriteAllText(image, "other");

        try
        {
            await Assert.ThrowsAsync<InvalidDataException>(() => budget.ReadFileAsync(image));
        }
        finally
        {
            File.WriteAllText(image, "first");
            File.SetLastWriteTimeUtc(image, modifiedAt);
        }
        await Assert.ThrowsAsync<InvalidDataException>(() =>
            selected!.VerifyUnchangedAsync(default)
        );
    }

    [Fact]
    public async Task WorkspaceFingerprintBindsSavedConsentToTheActuallyParsedWorkspaceFiles()
    {
        var workspace = _root.CreateSubdirectory("VCI");
        const string relative = "Overview.screen.hmi.yml";
        var path = Path.Combine(workspace.FullName, relative);
        await File.WriteAllBytesAsync(path, "old"u8.ToArray());
        VciSource parsed = new(relative, "old"u8.ToArray(), null, false, null);
        var captured = await NativeRdfInputFingerprint.CaptureWorkspaceAsync(
            workspace.FullName,
            [parsed],
            default
        );
        await File.WriteAllBytesAsync(path, "new"u8.ToArray());

        await Assert.ThrowsAsync<InvalidDataException>(() =>
            captured.VerifyUnchangedAsync(default)
        );
        await Assert.ThrowsAsync<InvalidDataException>(() =>
            NativeRdfInputFingerprint.CaptureWorkspaceAsync(workspace.FullName, [parsed], default)
        );
    }

    [Fact]
    public async Task MalformedBinaryOrMetadataStopsEvenAnExplicitlyConfirmedPair()
    {
        var (_, first, second) = MakeSiblings();
        File.WriteAllText(
            Path.Combine(first, RdfIdentification.DownloadTaskPath),
            """
            <!DOCTYPE DownloadTask [<!ENTITY alias "Synthetic">]><DownloadTask />
            """
        );
        File.WriteAllBytes(
            Path.Combine(second, RdfIdentification.CatalogPath),
            [0x52, 0x44, 0x46, 0]
        );

        await Assert.ThrowsAsync<InvalidDataException>(() => Locate(first, confirm: true));
        await Assert.ThrowsAsync<InvalidDataException>(() => Locate(second, confirm: true));
    }

    [Fact]
    public async Task OmittedCompileIsDistinctFromMissingInputAndProbeNeedsNoPair()
    {
        Assert.Null(await Locate(null));
        var (_, first, _) = MakeSiblings();
        var probe = await NativeRdfSelection.ProbeAsync(_adapter, first, default);
        Assert.Equal("unpaired", probe.IdentityLabel);
        Assert.Equal("21.1.0.0", probe.Device.TargetVersion);
        Assert.NotNull(probe.Device.ProjectId);
        await Assert.ThrowsAsync<DirectoryNotFoundException>(() =>
            Locate(Path.Combine(first, "..", "..", "5", "Saved"), confirm: true)
        );
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task SelectedCompileIsPinnedBeforeTheWorkspaceBecomesAvailable(bool selectProject)
    {
        var (project, first, _) = MakeSiblings();
        var verify = await VciSessionDocument.PinCompiledSelectionAsync(
            selectProject ? project : first,
            default
        );
        await verify(default);

        Directory.Move(first, first + ".moved");

        await Assert.ThrowsAsync<InvalidDataException>(() => verify(default));
        Directory.Move(first + ".moved", first);
        await Assert.ThrowsAsync<InvalidDataException>(() => verify(default));
    }

    private Task<NativeRdfSelection?> Locate(
        string? path,
        NativeRdfExpectedIdentity? expected = null,
        bool confirm = false,
        DateTimeOffset? exportedAt = null
    ) =>
        NativeRdfSelection.LocateAsync(
            _adapter,
            path,
            ["Overview"],
            expected,
            confirm,
            exportedAt,
            default
        );

    private (string Project, string First, string Second) MakeSiblings()
    {
        var project = Path.Combine(_root.FullName, "Project.ap21_1");
        File.WriteAllText(project, "synthetic project");
        return (
            project,
            CreateSaved(0, "Software A", "A image", "first"),
            CreateSaved(1, "Software B", "B image", "second")
        );
    }

    private string CreateSaved(int device, string software, string imageName, string imageBody)
    {
        var saved = _root.CreateSubdirectory(
            Path.Combine(
                "IM",
                "HMI",
                "I",
                device.ToString(System.Globalization.CultureInfo.InvariantCulture),
                "Saved"
            )
        );
        saved.CreateSubdirectory("general");
        saved.CreateSubdirectory("config");
        saved.CreateSubdirectory("screens");
        saved.CreateSubdirectory("graphics");
        File.WriteAllText(
            Path.Combine(saved.FullName, "screens", "screen_7.rdf"),
            "synthetic screen"
        );
        File.WriteAllText(
            Path.Combine(saved.FullName, "graphics", "imageLibrary_127.rdf"),
            imageBody
        );
        File.WriteAllBytes(
            Path.Combine(saved.FullName, RdfIdentification.CatalogPath),
            Catalog(imageName)
        );
        WriteManifest(saved.FullName, software);
        return saved.FullName;
    }

    private static void WriteManifest(string saved, string software) =>
        File.WriteAllText(
            Path.Combine(saved, RdfIdentification.DownloadTaskPath),
            $"""
            <DownloadTask>
              <ProjectInfo ProjectId="f43ea021-53ad-47e0-8d06-9daeb4af2a0f" ESProjectName="Project"
                ESDeviceName="{software}" DeviceType="Synthetic PC" DeviceVersion="21.1.0.0" />
            </DownloadTask>
            """
        );

    internal static byte[] Catalog(string imageName, params (int Id, string Token)[] faceplates) =>
        Catalog(imageName, 7, faceplates);

    internal static byte[] Catalog(string imageName, int imageId, params (int Id, string Token)[] faceplates)
    {
        var objects = Bytes(writer =>
        {
            writer.Write(2 + faceplates.Length);
            WriteFrame(writer, item => WriteObject(item, 7, 3, "Overview"));
            WriteFrame(writer, item => WriteObject(item, 8, 82, "GraphicCollection"));
            foreach (var (id, token) in faceplates)
                WriteFrame(writer, item => WriteObject(item, id, 7, token));
        });
        var elements = Bytes(writer =>
        {
            writer.Write(2);
            WriteFrame(writer, item => WriteElements(item, 8, imageId, imageName));
            WriteFrame(writer, item => WriteElements(item, 9, 7, "Other collection"));
        });
        const int fileHeader = 37;
        const int directoryLength = 4 + 2 * 12;
        const int recordHeader = 29;
        return Bytes(writer =>
        {
            writer.Write(
                Convert.FromHexString("52444600150002010a090000000300000023000000")
            );
            writer.Write(0x01010000u | (uint)(16 + directoryLength));
            writer.Write(2 * recordHeader + objects.Length + elements.Length);
            writer.Write(0L);
            writer.Write(2);
            writer.Write(26);
            writer.Write(0);
            writer.Write(fileHeader + directoryLength);
            writer.Write(27);
            writer.Write(0);
            writer.Write(fileHeader + directoryLength + recordHeader + objects.Length);
            WriteCatalog(writer, 0x0418001d, 26, objects);
            WriteCatalog(writer, 0x0318001d, 27, elements);
        });
    }

    private static byte[] MainCatalog(string software, uint systemId)
    {
        var identity = Bytes(writer =>
        {
            writer.Write(software);
            writer.Write(systemId);
            writer.Write((byte)0);
            writer.Write(0L);
        });
        const int directoryLength = 4 + 2 * 12 + 4 + 10;
        const int first = 37 + directoryLength;
        return Bytes(writer =>
        {
            writer.Write(Convert.FromHexString("52444600150002010a090000000300000023000000"));
            writer.Write(0x01030000u | (uint)(16 + directoryLength));
            writer.Write(2 * 16 + identity.Length);
            writer.Write(0L);
            writer.Write(2);
            writer.Write(1);
            writer.Write(0);
            writer.Write(first);
            writer.Write(2);
            writer.Write(0);
            writer.Write(first + 16 + identity.Length);
            writer.Write(1);
            writer.Write(new byte[10]);
            writer.Write(0x03000010);
            writer.Write(identity.Length);
            writer.Write(1);
            writer.Write(0);
            writer.Write(identity);
            writer.Write(0x01000010);
            writer.Write(0);
            writer.Write(2);
            writer.Write(0);
        });
    }

    private static void WriteObject(BinaryWriter writer, int id, ushort type, string name)
    {
        writer.Write(id);
        writer.Write(type);
        writer.Write(new byte[6]);
        writer.Write(name);
    }

    private static void WriteElements(BinaryWriter writer, int collectionId, int id, string name)
    {
        writer.Write(collectionId);
        writer.Write(1);
        writer.Write(id);
        writer.Write(0);
        writer.Write(name);
        writer.Write((byte)0);
        writer.Write(0);
    }

    private static void WriteCatalog(BinaryWriter writer, int layout, int kind, byte[] payload)
    {
        writer.Write(layout);
        writer.Write(payload.Length);
        writer.Write(kind);
        writer.Write(0);
        writer.Write(new byte[13]);
        writer.Write(payload);
    }

    private static void WriteFrame(BinaryWriter writer, Action<BinaryWriter> write)
    {
        var bytes = Bytes(write);
        writer.Write7BitEncodedInt(bytes.Length);
        writer.Write(bytes);
    }

    private static byte[] Bytes(Action<BinaryWriter> write)
    {
        using var buffer = new MemoryStream();
        using var writer = new BinaryWriter(buffer);
        write(writer);
        writer.Flush();
        return buffer.ToArray();
    }

    private sealed class IdentificationReader(Action<RdfReadRequest>? afterRead = null) : IRdfReader
    {
        public async ValueTask<RdfReadResult> ReadAsync(
            RdfReadRequest request,
            CancellationToken cancellationToken
        )
        {
            var result = await RdfIdentification.ReadAsync(
                request.InputPath,
                request.Budget ?? new(cancellationToken)
            );
            afterRead?.Invoke(request);
            return new(new(result.Device, result.Catalogs), []);
        }
    }

    public void Dispose() => _root.Delete(recursive: true);
}
