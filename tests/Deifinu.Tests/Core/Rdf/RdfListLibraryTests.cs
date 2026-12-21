using System.Text;
using Deifinu.Rdf;
using Xunit;
using static Deifinu.Tests.Core.Rdf.RdfListFixture;

namespace Deifinu.Tests.Core.Rdf;

public sealed class RdfListLibraryTests : IDisposable
{
    private readonly string directory = Path.Combine(
        Path.GetTempPath(),
        $"deifinu-lists-{Guid.NewGuid():N}"
    );
    private RdfListFixture Fixture => new(directory);

    [Fact]
    public async Task JoinsTextByNumericPageAndEntryIdsPreservingBlankUnicodeAndMissingTranslations()
    {
        Fixture.WriteLists(
            RdfListKind.Text,
            (15, [List(8, 2, 0, Entry(0, 3, -23), Entry(128, 4))])
        );
        Fixture.WriteTexts(2, 1045, [(3, "żółć"), (4, "domyślny")]);
        Fixture.WriteTexts(2, 1031, [(3, "Größe")]);
        Fixture.WriteTexts(2, 1033, [(3, "")]);
        Fixture.WriteTexts(2, 65535, [(3, "unmapped")]);
        Fixture.WriteTexts(3, 1045, [(3, "different collection")]);

        var result = await ReadAsync();
        Assert.Empty(result.Diagnostics);
        var list = Assert.Single(result.Snapshot!.Lists!);
        Assert.Equal((15, 8, "List name"), (list.ObjectId, list.Id, list.Name));
        var entry = Assert.Single(list.Entries);
        Assert.Equal(-23, entry.Value);
        Assert.Equal(["de-DE", "en-US", "pl-PL"], entry.Text!.Keys);
        Assert.Equal("Größe", entry.Text["de-DE"]);
        Assert.Equal("", entry.Text["en-US"]);
        Assert.Equal("żółć", entry.Text["pl-PL"]);
        var translation = Assert.Single(list.Default!.Text!);
        Assert.Equal(("pl-PL", "domyślny"), (translation.Key, translation.Value));
    }

    [Fact]
    public async Task KeepsScopesWithEqualElementIdsAndReadsBitModesInSourceOrder()
    {
        Fixture.WriteLists(
            RdfListKind.Text,
            (15, [List(8, 2, 2, Entry(0, 4, 1), Entry(0, 3, 0))]),
            (16, [List(8, 2, 1, Entry(0, 3, 0), Entry(128, 4))])
        );
        Fixture.WriteTexts(2, 1045, [(3, "First"), (4, "Second")]);

        var result = await ReadAsync();
        Assert.Empty(result.Diagnostics);
        Assert.Collection(
            result.Snapshot!.Lists!,
            first =>
            {
                Assert.Equal(RdfListMode.Bit, first.Mode);
                Assert.Equal([1d, 0d], first.Entries.Select(entry => entry.Value));
                Assert.Equal("Second", first.Entries[0].Text!["pl-PL"]);
                Assert.Null(first.Default);
            },
            second =>
            {
                Assert.Equal(16, second.ObjectId);
                Assert.Equal(8, second.Id);
                Assert.Equal(RdfListMode.BitNumber, second.Mode);
                Assert.Equal("Second", second.Default!.Text!["pl-PL"]);
            }
        );
    }

    [Fact]
    public async Task PreservesSignedBoundsAndGraphicReferenceIds()
    {
        Fixture.WriteLists(
            RdfListKind.Graphic,
            (
                15,
                [
                    List(
                        8,
                        40,
                        0,
                        Entry(1, 7, int.MinValue, int.MinValue, int.MaxValue),
                        Entry(128, 6)
                    ),
                ]
            )
        );
        var result = await ReadAsync();
        Assert.Empty(result.Diagnostics);
        var list = Assert.Single(result.Snapshot!.Lists!);
        var entry = Assert.Single(list.Entries);
        Assert.Null(entry.Value);
        Assert.Equal(int.MinValue, entry.From);
        Assert.Equal(int.MaxValue, entry.To);
        Assert.Equal(
            (40, 7, "Named image"),
            (entry.GraphicCollectionId, entry.GraphicId, entry.Graphic)
        );
        Assert.Equal("graphic-6", list.Default!.Graphic);
    }

    [Theory]
    [InlineData(-5, -4, 4)]
    [InlineData(-4, -5, 4)]
    [InlineData(5, 5, 4)]
    public async Task RejectsEitherAmbiguousLowerFieldAndInvertedRanges(
        int first,
        int alternate,
        int last
    )
    {
        Fixture.WriteLists(
            RdfListKind.Graphic,
            (
                15,
                [List(8, 40, 0, Entry(1, 7, first, alternate, last)), List(9, 40, 0, Entry(128, 7))]
            )
        );
        var result = await ReadAsync();
        var issue = Assert.Single(result.Diagnostics);
        Assert.Equal(
            (RdfListKind.Graphic, 15, 8),
            (issue.ListKind, issue.CollectionId, issue.RecordId)
        );
        Assert.Equal(9, Assert.Single(result.Snapshot!.Lists!).Id);
    }

    [Fact]
    public async Task RejectsOverflowedIdsDuplicateRecordsAndUnverifiedGraphicCollections()
    {
        Fixture.WriteLists(
            RdfListKind.Graphic,
            (
                15,
                [
                    List(8, 40, 0, Entry(0, 7, 0)),
                    List(8, 40, 0, Entry(0, 7, 0)),
                    List(9, 42, 0, Entry(0, 7, 0)),
                    List(10, 40, 0, Entry(0, uint.MaxValue, 0)),
                    List(11, 40, 8, Entry(0, 7, 0)),
                ]
            )
        );
        var result = await ReadAsync();
        Assert.Empty(result.Snapshot!.Lists!);
        Assert.Equal([8, 10, 11, 9], result.Diagnostics.Select(issue => issue.RecordId));
    }

    [Fact]
    public async Task MalformedAndRepeatedTranslationKeysInvalidateOnlyDependentLists()
    {
        Fixture.WriteLists(
            RdfListKind.Text,
            (
                15,
                [
                    List(8, 2, 0, Entry(0, 3, 1)),
                    List(9, 2, 0, Entry(0, 4, 1)),
                    List(10, 2, 0, Entry(0, 5, 1)),
                    List(11, 2, 0, Entry(0, 6, 1)),
                ]
            )
        );
        Fixture.WriteTexts(
            2,
            1033,
            [Text(3, "duplicate"), Text(3, "conflict"), Text(4, [0xff]), Text(6, "available")]
        );

        var result = await ReadAsync();
        Assert.Equal(11, Assert.Single(result.Snapshot!.Lists!).Id);
        Assert.Equal([8, 9, 10], result.Diagnostics.Select(issue => issue.RecordId));
        Assert.Equal(
            ["list-text-entry-invalid", "list-text-entry-invalid", "list-text-missing"],
            result.Diagnostics.Select(issue => issue.Code)
        );
    }

    [Fact]
    public async Task LocalizedFilenameCannotOverridePageLanguage()
    {
        Fixture.WriteLists(RdfListKind.Text, (15, [List(8, 2, 0, Entry(0, 3, 1))]));
        Fixture.WriteTexts(2, 1033, [(3, "English")]);
        File.Move(
            Path.Combine(directory, "general", "textLibrary_2_1033.rdf"),
            Path.Combine(directory, "general", "textLibrary_2_1045.rdf")
        );

        var result = await ReadAsync();
        Assert.Empty(result.Snapshot!.Lists!);
        Assert.Equal("list-text-page-invalid", Assert.Single(result.Diagnostics).Code);
    }

    [Fact]
    public async Task UnknownLanguageAloneLeavesTheListUnresolved()
    {
        Fixture.WriteLists(RdfListKind.Text, (15, [List(8, 2, 0, Entry(0, 3, 1))]));
        Fixture.WriteTexts(2, 65535, [(3, "unmapped")]);

        var result = await ReadAsync();
        Assert.Empty(result.Snapshot!.Lists!);
        var issue = Assert.Single(result.Diagnostics);
        Assert.Equal("list-text-locale-unsupported", issue.Code);
        Assert.Equal(RdfDiagnosticSeverity.Error, issue.Severity);
    }

    public void Dispose()
    {
        if (Directory.Exists(directory))
        {
            Directory.Delete(directory, recursive: true);
        }
    }

    private Task<RdfReadResult> ReadAsync() =>
        RdfListLibrary.ReadSavedAsync(
            directory,
            new("I/0", "21.0", null, GraphicCollectionId: 40)
            {
                ElementNames = new Dictionary<(int, int), string>
                {
                    [(15, 8)] = "List name",
                    [(16, 8)] = "List name",
                    [(40, 7)] = "Named image",
                },
            },
            new(CancellationToken.None)
        );
}

internal sealed class RdfListFixture(string directory)
{
    internal void WriteLists(
        RdfListKind kind,
        params (int Collection, byte[][] Lists)[] collections
    )
    {
        var text = kind == RdfListKind.Text;
        var records = collections
            .Select(collection => new Catalog(
                text ? 514u : 521u,
                (uint)collection.Collection,
                Table(collection.Lists)
            ))
            .ToArray();
        Write(text ? RdfListLibrary.TextPath : RdfListLibrary.GraphicPath, Container(records));
    }

    internal void WriteTexts(uint collection, uint locale, (uint Id, string Value)[] rows) =>
        WriteTexts(collection, locale, rows.Select(row => Text(row.Id, row.Value)).ToArray());

    internal void WriteTexts(uint collection, uint locale, byte[][] rows)
    {
        var chapter = new Catalog(513, locale, Table(rows));
        var path = FormattableString.Invariant($"general/textLibrary_{collection}_{locale}.rdf");
        Write(path, Container(new Catalog(512, collection, [], chapter)));
    }

    private void Write(string path, byte[] bytes)
    {
        var target = Path.Combine(directory, path);
        Directory.CreateDirectory(Path.GetDirectoryName(target)!);
        File.WriteAllBytes(target, bytes);
    }

    internal static byte[] List(uint id, uint resources, byte mode, params byte[][] entries) =>
        Bytes(writer =>
        {
            writer.Write(id);
            writer.Write(resources);
            writer.Write(new byte[5]);
            writer.Write(mode);
            writer.Write(new byte[3]);
            writer.Write(entries.Sum(entry => entry.Length) + sizeof(int));
            writer.Write(entries.Length);
            foreach (var entry in entries)
            {
                writer.Write(entry);
            }
        });

    internal static byte[] Entry(byte flags, uint resource, params int[] numbers) =>
        Bytes(writer =>
        {
            writer.Write(1u);
            writer.Write(flags);
            writer.Write(resource);
            foreach (var number in numbers)
            {
                writer.Write(number);
            }
            writer.Write((byte)0);
        });

    internal static byte[] Text(uint id, string value) => Text(id, Encoding.UTF8.GetBytes(value));

    internal static byte[] Text(uint id, byte[] value) =>
        Bytes(writer =>
        {
            writer.Write(id);
            writer.Write7BitEncodedInt(value.Length);
            writer.Write(value);
            writer.Write((byte)1);
        });

    private static byte[] Table(byte[][] rows) =>
        Bytes(writer =>
        {
            writer.Write(rows.Length);
            foreach (var row in rows)
            {
                writer.Write7BitEncodedInt(row.Length);
                writer.Write(row);
            }
        });

    private static byte[] Container(params Catalog[] roots)
    {
        var (directory, records) = DirectoryData(37, roots);
        return Bytes(writer =>
        {
            byte[] header =
            [
                0x52,
                0x44,
                0x46,
                0,
                0x15,
                0,
                2,
                1,
                0x0a,
                9,
                0,
                0,
                0,
                3,
                0,
                0,
                0,
                0x23,
                0,
                0,
                0,
            ];
            writer.Write(header);
            writer.Write(0x01010000u | (uint)(16 + directory.Length));
            writer.Write(records.Length);
            writer.Write(0UL);
            writer.Write(directory);
            writer.Write(records);
        });
    }

    private static (byte[] Directory, byte[] Records) DirectoryData(int offset, Catalog[] records)
    {
        var position = offset + 4 + 12 * records.Length;
        var contents = new List<byte[]>();
        var entries = Bytes(writer =>
        {
            writer.Write(records.Length);
            foreach (var record in records)
            {
                writer.Write(record.Type);
                writer.Write(record.Id);
                writer.Write(position);
                var bytes = CatalogData(position, record);
                contents.Add(bytes);
                position += bytes.Length;
            }
        });
        return (entries, contents.SelectMany(bytes => bytes).ToArray());
    }

    private static byte[] CatalogData(int position, Catalog record)
    {
        if (record.Child is { } child)
        {
            var (directory, records) = DirectoryData(position + 16, [child]);
            return Bytes(writer =>
            {
                writer.Write(0x01010000u | (uint)(16 + directory.Length));
                writer.Write(records.Length);
                writer.Write(record.Type);
                writer.Write(record.Id);
                writer.Write(directory);
                writer.Write(records);
            });
        }
        return Bytes(writer =>
        {
            writer.Write(0x02180014u);
            writer.Write(record.Body.Length);
            writer.Write(record.Type);
            writer.Write(record.Id);
            writer.Write(0x00086b03u);
            writer.Write(record.Body);
        });
    }

    private static byte[] Bytes(Action<BinaryWriter> write)
    {
        using var buffer = new MemoryStream();
        using var writer = new BinaryWriter(buffer);
        write(writer);
        return buffer.ToArray();
    }

    private sealed record Catalog(uint Type, uint Id, byte[] Body, Catalog? Child = null);
}
