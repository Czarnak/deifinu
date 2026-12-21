using System.Globalization;
using Deifinu.Rdf;

namespace Deifinu.Core.Rdf;

internal sealed record RdfFaceplateScriptProjection(
    object[] Modules,
    IReadOnlyDictionary<uint, object[]> EventsByElementId
);

internal static class RdfFaceplateScriptsMapper
{
    internal static RdfFaceplateScriptProjection Map(
        IReadOnlyList<RdfCompiledScreenEvent> events,
        IReadOnlyList<RdfCompiledScriptModule> modules,
        IReadOnlySet<uint> elementIds,
        Func<uint, string?> propertyName,
        Action<string> addDiagnostic,
        CancellationToken cancellationToken
    )
    {
        var scripts = new Dictionary<(uint Module, uint Function), string>();
        var projectedModules = modules.Select(module => MapModule(module, scripts, cancellationToken)).ToArray();
        var eventsByElement = new Dictionary<uint, List<object>>();
        foreach (var ev in events)
        {
            cancellationToken.ThrowIfCancellationRequested();
            if (!elementIds.Contains(ev.ScreenItemElementId))
            {
                addDiagnostic("Compiled faceplate event targets an unknown screen element.");
                continue;
            }

            var projection = MapEvent(ev, scripts, propertyName, addDiagnostic);
            if (!eventsByElement.TryGetValue(ev.ScreenItemElementId, out var itemEvents))
            {
                eventsByElement.Add(ev.ScreenItemElementId, itemEvents = []);
            }
            itemEvents.Add(projection);
        }

        return new(projectedModules, eventsByElement.ToDictionary(pair => pair.Key, pair => pair.Value.ToArray()));
    }

    private static object MapModule(
        RdfCompiledScriptModule module,
        IDictionary<(uint Module, uint Function), string> scripts,
        CancellationToken cancellationToken
    )
    {
        cancellationToken.ThrowIfCancellationRequested();
        var functions = module.Functions.Select(function =>
        {
            cancellationToken.ThrowIfCancellationRequested();
            var code = ScriptText(function.Code);
            scripts.Add((module.ObjectId, function.ElementId), code);
            return (object)new
            {
                elementID = function.ElementId,
                functionName = function.Name,
                scriptType = ScriptType(function.ScriptType),
                code,
            };
        }).ToArray();

        var result = new Dictionary<string, object?>
        {
            ["objectID"] = module.ObjectId,
            ["name"] = module.Name,
            ["scriptType"] = ScriptType(module.ScriptType),
            ["globalSection"] = ScriptText(module.GlobalSection),
        };
        if (functions.Length > 0)
            result["scripts"] = functions.Length == 1 ? functions[0] : functions;
        return result;
    }

    private static object MapEvent(
        RdfCompiledScreenEvent ev,
        IReadOnlyDictionary<(uint Module, uint Function), string> scripts,
        Func<uint, string?> propertyName,
        Action<string> addDiagnostic
    )
    {
        var name = EventId(ev.EventId);
        var property = ev.PropertyId == 0 ? "_NAMED_PROPERTY_" : propertyName(ev.PropertyId);
        var supported = name is not null && property is not null && ev.Flags == 0 && ev.EventType == 1;
        if (!supported)
            addDiagnostic("Compiled faceplate event uses an unsupported identifier or flags.");

        string? code = null;
        var handler = ev.Handler;
        if (handler is not { Flags: 7, SystemId: uint.MaxValue, ObjectId: { } module, ElementId: { } function })
        {
            addDiagnostic("Compiled faceplate event has an unsupported handler reference.");
            supported = false;
        }
        else if (supported && !scripts.TryGetValue((module, function), out code))
        {
            addDiagnostic("Compiled faceplate event handler was not found in its script modules.");
        }

        var result = new Dictionary<string, object?>
        {
            ["propertyId"] = property ?? ev.PropertyId.ToString(CultureInfo.InvariantCulture),
            ["flags"] = ev.Flags,
            ["eventId"] = name ?? ev.EventId.ToString(CultureInfo.InvariantCulture),
            ["eventName"] = ev.EventName.Length == 0 ? null : ev.EventName,
            ["eventType"] = supported ? "Script" : null,
            ["eventHandler"] = new { flags = handler.Flags, systemId = handler.SystemId, objectId = handler.ObjectId, elementId = handler.ElementId },
        };
        if (code is not null)
            result["script"] = code;
        return result;
    }

    private static string? EventId(uint id) => id switch
    {
        0 => "Unknown",
        1003 => "Tapped",
        1008 => "Down",
        1010 => "Up",
        _ => null,
    };

    private static string ScriptType(byte type) => type == 1
        ? "JavaScript"
        : throw new InvalidDataException("RDF script uses an unsupported language.");

    private static string ScriptText(string source) =>
        source.Replace("\r\n", "\n", StringComparison.Ordinal).Replace('\r', '\n');
}
