using System.Collections.Frozen;
using System.Xml;
using Deifinu.Core.Vci;

namespace Deifinu.Core.Graphics;

public sealed record GraphicNameJoinResult(
    IReadOnlyDictionary<int, string> Names,
    IReadOnlyList<GraphicsDiagnostic> Diagnostics
);

public sealed record GraphicNameJoinProgress(int CompletedScreens, int TotalScreens);

/// <summary>Recovers engineering names by aligning VCI and compiled properties within a single device.</summary>
public sealed class GraphicNameJoin
{
    private readonly Func<string, int, CancellationToken, Task<CompiledGraphicReferences>>
        _readScreen;
    private readonly IProgress<GraphicNameJoinProgress>? _progress;

    public GraphicNameJoin(
        Rdf2XmlDecoder decoder,
        IProgress<GraphicNameJoinProgress>? progress = null
    )
        : this(new CompiledScreenGraphicCache(decoder).ReadAsync, progress) { }

    internal GraphicNameJoin(
        Func<string, int, CancellationToken, Task<CompiledGraphicReferences>> readScreen,
        IProgress<GraphicNameJoinProgress>? progress
    )
    {
        _readScreen = readScreen;
        _progress = progress;
    }

    public async Task<GraphicNameJoinResult> JoinAsync(
        CompiledHmiDevice device,
        IReadOnlyList<VciScreenPackage> screens,
        IReadOnlySet<int> graphicIds,
        CancellationToken cancellationToken = default
    )
    {
        cancellationToken.ThrowIfCancellationRequested();
        var diagnostics = new List<GraphicsDiagnostic>();
        var candidates = new HashSet<NameCandidate>();
        var compiledScreens = device.Screens.ToLookup(
            pair => pair.Value,
            pair => pair.Key,
            StringComparer.Ordinal
        );
        var vciScreens = screens
            .Select(VciGraphicReferences.Read)
            .OfType<VciGraphicReferences>()
            .ToLookup(screen => screen.ScreenName, StringComparer.Ordinal);
        var relevantScreens = vciScreens
            .SelectMany(group => group)
            .Where(screen => screen.Static.Count != 0 || screen.Converters.Count != 0)
            .ToArray();

        _progress?.Report(new(0, relevantScreens.Length));
        for (var index = 0; index < relevantScreens.Length; index++)
        {
            cancellationToken.ThrowIfCancellationRequested();
            var vci = relevantScreens[index];
            var screenIds = compiledScreens[vci.ScreenName].ToArray();
            if (vciScreens[vci.ScreenName].Skip(1).Any() || screenIds.Length > 1)
            {
                ReportUnjoined(vci, "the screen name is ambiguous");
            }
            else if (screenIds is not [var id])
            {
                ReportUnjoined(vci, "the screen is absent from the compiled device");
            }
            else
            {
                CompiledGraphicReferences? compiled = null;
                try
                {
                    compiled = await _readScreen(
                            device.ScreenPath(id),
                            device.GraphicCollectionId,
                            cancellationToken
                        )
                        .ConfigureAwait(false);
                }
                catch (Exception exception)
                    when (exception
                            is IOException
                                or XmlException
                                or TimeoutException
                                or InvalidDataException
                                or UnauthorizedAccessException
                    )
                {
                    ReportUnjoined(vci, "the compiled screen could not be decoded");
                }
                if (compiled is not null)
                {
                    JoinScreen(vci, compiled, candidates, diagnostics);
                }
            }
            _progress?.Report(new(index + 1, relevantScreens.Length));
        }

        var names = ResolveNames(device.GraphicNames, candidates, graphicIds, diagnostics);
        return new GraphicNameJoinResult(names, diagnostics.AsReadOnly());

        void ReportUnjoined(VciGraphicReferences screen, string reason)
        {
            foreach (var reference in screen.Static)
            {
                Unjoined(
                    diagnostics,
                    screen.ScreenName,
                    reference.Property,
                    reference.Name,
                    reason
                );
            }
            foreach (var converter in screen.Converters)
            {
                foreach (var name in converter.Entries.Prepend(converter.Default).OfType<string>())
                {
                    Unjoined(diagnostics, screen.ScreenName, converter.Property, name, reason);
                }
            }
        }
    }

    private static IReadOnlyDictionary<int, string> ResolveNames(
        IReadOnlyList<CompiledGraphicName> compiledNames,
        HashSet<NameCandidate> candidates,
        IReadOnlySet<int> graphicIds,
        List<GraphicsDiagnostic> diagnostics
    )
    {
        var authoritative = compiledNames
            .Select(pair => new NameCandidate(pair.Id, pair.Name))
            .ToHashSet();
        var authoritativeById = authoritative.ToLookup(pair => pair.Id);
        var authoritativeByName = authoritative.ToLookup(pair => pair.Name, StringComparer.Ordinal);
        var candidatesById = candidates.ToLookup(pair => pair.Id);
        var candidatesByName = candidates.ToLookup(pair => pair.Name, StringComparer.Ordinal);
        var names = new Dictionary<int, string>();

        foreach (var pair in InOrder(authoritative))
        {
            if (
                authoritativeById[pair.Id].Skip(1).Any()
                || authoritativeByName[pair.Name].Skip(1).Any()
            )
            {
                Conflict(pair, "the compiled name map has more than one association");
            }
            else
            {
                AddIfReadable(pair);
            }
        }

        foreach (var pair in InOrder(candidates.Except(authoritative)))
        {
            if (authoritativeById.Contains(pair.Id) || authoritativeByName.Contains(pair.Name))
            {
                Conflict(pair, "the VCI association disagrees with the compiled name map");
            }
            else if (
                candidatesById[pair.Id].Skip(1).Any() || candidatesByName[pair.Name].Skip(1).Any()
            )
            {
                Conflict(pair, "the joined references have more than one association");
            }
            else
            {
                AddIfReadable(pair);
            }
        }

        return names.ToFrozenDictionary();

        static IEnumerable<NameCandidate> InOrder(IEnumerable<NameCandidate> pairs) =>
            pairs.OrderBy(pair => pair.Id).ThenBy(pair => pair.Name, StringComparer.Ordinal);

        void Conflict(NameCandidate pair, string reason) =>
            diagnostics.Add(
                new(
                    "graphic-name-conflict",
                    $"Could not associate graphic '{pair.Name}' with compiled image {pair.Id} because {reason}.",
                    pair.Id,
                    pair.Name
                )
            );

        void AddIfReadable(NameCandidate pair)
        {
            if (graphicIds.Contains(pair.Id))
            {
                names.Add(pair.Id, pair.Name);
            }
            else
            {
                diagnostics.Add(
                    new(
                        "graphic-reference-unreadable",
                        $"Graphic '{pair.Name}' points to image {pair.Id}, which is missing or unreadable in the neutral library.",
                        pair.Id,
                        pair.Name
                    )
                );
            }
        }
    }

    private static void JoinScreen(
        VciGraphicReferences vci,
        CompiledGraphicReferences compiled,
        HashSet<NameCandidate> candidates,
        List<GraphicsDiagnostic> diagnostics
    )
    {
        var compiledStatics = compiled.Static.ToLookup(reference => reference.Property);
        foreach (var references in vci.Static.GroupBy(reference => reference.Property))
        {
            var ambiguous = compiled.AmbiguousItems?.Contains(references.Key.Item) == true;
            var matches = compiledStatics[references.Key].ToArray();
            if (!ambiguous && references.Take(2).Count() == 1 && matches is [var match])
            {
                candidates.Add(new(match.Id, references.First().Name));
            }
            else
            {
                var reason =
                    !ambiguous && matches.Length == 0
                        ? "the compiled property has no graphic reference"
                        : "the item and property pair is ambiguous";
                foreach (var reference in references)
                {
                    Unjoined(
                        diagnostics,
                        vci.ScreenName,
                        reference.Property,
                        reference.Name,
                        reason
                    );
                }
            }
        }

        var compiledConverters = compiled.Converters.ToLookup(converter => converter.Property);
        foreach (var converters in vci.Converters.GroupBy(reference => reference.Property))
        {
            var ambiguous = compiled.AmbiguousItems?.Contains(converters.Key.Item) == true;
            var matches = compiledConverters[converters.Key].ToArray();
            if (!ambiguous && converters.Take(2).Count() == 1 && matches is [var match])
            {
                var converter = converters.First();
                if (converter.Kind != match.Kind)
                {
                    ReportConverterUnjoined(converter, "the converter binding types differ");
                    continue;
                }
                JoinSlot(
                    converter.Default,
                    match.Default,
                    converter.Property,
                    "the compiled converter has no graphic default"
                );
                if (converter.Entries.Count == match.Entries.Count)
                {
                    for (var index = 0; index < converter.Entries.Count; index++)
                    {
                        JoinSlot(
                            converter.Entries[index],
                            match.Entries[index],
                            converter.Property,
                            $"the compiled converter entry {index + 1} has no graphic reference"
                        );
                    }
                }
                else
                {
                    foreach (var name in converter.Entries.OfType<string>())
                    {
                        Unjoined(
                            diagnostics,
                            vci.ScreenName,
                            converter.Property,
                            name,
                            "the converter entry counts differ"
                        );
                    }
                }
            }
            else
            {
                var reason =
                    !ambiguous && matches.Length == 0
                        ? "the compiled property has no graphic value converter"
                        : "the item and property converter is ambiguous";
                foreach (var converter in converters)
                {
                    ReportConverterUnjoined(converter, reason);
                }
            }
        }

        void ReportConverterUnjoined(VciGraphicConverter converter, string reason)
        {
            foreach (var name in converter.Entries.Prepend(converter.Default).OfType<string>())
            {
                Unjoined(diagnostics, vci.ScreenName, converter.Property, name, reason);
            }
        }

        void JoinSlot(string? name, int? id, GraphicPropertyKey property, string reason)
        {
            if (name is null)
            {
                return;
            }
            if (id is { } graphicId)
            {
                candidates.Add(new(graphicId, name));
            }
            else
            {
                Unjoined(diagnostics, vci.ScreenName, property, name, reason);
            }
        }
    }

    private static void Unjoined(
        List<GraphicsDiagnostic> diagnostics,
        string screen,
        GraphicPropertyKey property,
        string name,
        string reason
    ) =>
        diagnostics.Add(
            new(
                "graphic-reference-unjoined",
                $"Could not join graphic '{name}' on {screen} / {property.Item} / {property.Property} because {reason}.",
                GraphicName: name
            )
        );

    private readonly record struct NameCandidate(int Id, string Name);
}
