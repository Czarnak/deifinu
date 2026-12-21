namespace Deifinu.Rdf;

internal sealed record RdfCompiledScreenEvent(
    uint ScreenItemElementId,
    uint PropertyId,
    byte Flags,
    uint EventId,
    string EventName,
    byte EventType,
    RdfCompiledId Handler
);

internal sealed record RdfCompiledScriptModule(
    uint ObjectId,
    string Name,
    byte ScriptType,
    string GlobalSection,
    IReadOnlyList<RdfCompiledScriptFunction> Functions
);

internal sealed record RdfCompiledScriptFunction(
    uint ElementId,
    string Name,
    byte ScriptType,
    string Code
);

internal static class RdfCompiledScreenScripts
{
    internal static IReadOnlyList<RdfCompiledScreenEvent> ReadEvents(RdfCatalogRecord screen) =>
        screen.Children.Values.Any(record => record.Key.CatalogId == 276)
            ? ReadEvents(screen.RequireChild(276).PayloadReader())
            : [];

    internal static IReadOnlyList<RdfCompiledScriptModule> ReadModules(RdfCatalogRecord screen) =>
        screen.Children.Values.Any(record => record.Key.CatalogId == 277)
            ? ReadModules(screen.RequireChild(277).PayloadReader())
            : [];

    internal static IReadOnlyList<RdfCompiledScreenEvent> ReadEvents(RdfBinaryReader reader)
    {
        var count = reader.ReadCount(RdfReadBudget.MaxTableEntries, minimumRecordSize: 28);
        var events = new List<RdfCompiledScreenEvent>(count);
        for (var index = 0; index < count; index++)
        {
            var item = reader.ReadUInt32();
            var property = reader.ReadUInt32();
            var flags = reader.ReadByte();
            var eventId = reader.ReadUInt32();
            var name = reader.ReadString();
            var type = reader.ReadByte();
            if (type != 1)
                throw new InvalidDataException("RDF screen event uses an unsupported handler type.");
            var handler = RdfCompiledScreenValues.ReadId(reader);
            if (handler.Flags != 7)
                throw new InvalidDataException("RDF screen event uses an unsupported handler identity.");
            events.Add(new(item, property, flags, eventId, name, type, handler));
        }
        reader.RequireEnd();
        return events;
    }

    internal static IReadOnlyList<RdfCompiledScriptModule> ReadModules(RdfBinaryReader reader)
    {
        var count = reader.ReadCount(RdfReadBudget.MaxTableEntries, minimumRecordSize: 15);
        var remainingFunctions = RdfReadBudget.MaxTableEntries;
        var moduleIds = new HashSet<uint>();
        var modules = new List<RdfCompiledScriptModule>(count);
        for (var index = 0; index < count; index++)
        {
            var id = reader.ReadUInt32();
            if (!moduleIds.Add(id))
                throw new InvalidDataException("RDF script module table contains a duplicate identity.");
            var (name, type, globals) = ReadSource(reader);
            var functionCount = reader.ReadCount(remainingFunctions, minimumRecordSize: 11);
            var functionIds = new HashSet<uint>();
            var functions = new List<RdfCompiledScriptFunction>(functionCount);
            for (var functionIndex = 0; functionIndex < functionCount; functionIndex++)
            {
                var functionId = reader.ReadUInt32();
                if (!functionIds.Add(functionId))
                    throw new InvalidDataException("RDF script function table contains a duplicate identity.");
                var (functionName, functionType, code) = ReadSource(reader);
                RequireNoExtension(reader);
                functions.Add(new(functionId, functionName, functionType, code));
            }
            RequireNoExtension(reader);
            remainingFunctions -= functionCount;
            modules.Add(new(id, name, type, globals, functions));
        }
        reader.RequireEnd();
        return modules;
    }

    private static (string Name, byte Type, string Source) ReadSource(RdfBinaryReader reader)
    {
        var name = reader.ReadString();
        var type = reader.ReadByte();
        if (type != 1)
            throw new InvalidDataException("RDF script uses an unsupported language.");
        return (name, type, reader.ReadString());
    }

    private static void RequireNoExtension(RdfBinaryReader reader)
    {
        if (reader.ReadUInt32() != 0)
            throw new InvalidDataException("RDF script contains an unsupported extension.");
    }
}
