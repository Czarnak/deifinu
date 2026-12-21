using System.Text;
using System.Text.Json;
using Deifinu.Core.Faceplates;
using Deifinu.Core.Rdf;
using Deifinu.Rdf;
using Xunit;

namespace Deifinu.Tests.Core.Rdf;

public sealed class RdfCompiledScreenScriptsTests
{
    [Fact]
    public void ReadsInertSourceInOrderAndProjectsOnlyScriptLineEndings()
    {
        const string globalSection = "let tally = 0;\r\n";
        const string pressed = "export function OnPressed() {\r\n  return ++tally;\r\n}\r\n";
        const string released = "export function OnReleased() {\r\n  return tally;\r\n}";
        const string eventName = "Custom\r\nEvent";
        var modules = RdfCompiledScreenScripts.ReadModules(Catalog(writer =>
        {
            writer.Write(1u);
            WriteModule(writer, 73, globalSection, (3, "OnPressed", pressed), (2, "OnReleased", released));
        }));
        var events = RdfCompiledScreenScripts.ReadEvents(Catalog(writer =>
        {
            writer.Write(2u);
            WriteEvent(writer, 45, 1008, "", 3);
            WriteEvent(writer, 45, 1010, eventName, 2);
        }));

        var module = Assert.Single(modules);
        Assert.Equal(globalSection, module.GlobalSection);
        Assert.Equal(new uint[] { 3, 2 }, module.Functions.Select(function => function.ElementId));
        Assert.Equal(pressed, module.Functions[0].Code);
        Assert.Equal(released, module.Functions[1].Code);
        Assert.Equal(eventName, events[1].EventName);
        Assert.Equal(new RdfCompiledId(7, uint.MaxValue, 73, 3, null), events[0].Handler);

        var projected = Project(events, modules);
        using var expected = JsonDocument.Parse(
            """
            {
              "scriptModules": [{
                "objectID": 73,
                "name": "Module",
                "scriptType": "JavaScript",
                "globalSection": "let tally = 0;\n",
                "scripts": [
                  {
                    "elementID": 3,
                    "functionName": "OnPressed",
                    "scriptType": "JavaScript",
                    "code": "export function OnPressed() {\n  return ++tally;\n}\n"
                  },
                  {
                    "elementID": 2,
                    "functionName": "OnReleased",
                    "scriptType": "JavaScript",
                    "code": "export function OnReleased() {\n  return tally;\n}"
                  }
                ]
              }],
              "events": [
                {
                  "propertyId": "_NAMED_PROPERTY_",
                  "flags": 0,
                  "eventId": "Down",
                  "eventName": null,
                  "eventType": "Script",
                  "eventHandler": { "flags": 7, "systemId": 4294967295, "objectId": 73, "elementId": 3 },
                  "script": "export function OnPressed() {\n  return ++tally;\n}\n"
                },
                {
                  "propertyId": "_NAMED_PROPERTY_",
                  "flags": 0,
                  "eventId": "Up",
                  "eventName": "Custom\r\nEvent",
                  "eventType": "Script",
                  "eventHandler": { "flags": 7, "systemId": 4294967295, "objectId": 73, "elementId": 2 },
                  "script": "export function OnReleased() {\n  return tally;\n}"
                }
              ]
            }
            """
        );
        Assert.True(JsonElement.DeepEquals(expected.RootElement, projected));
        var historical = Pack(expected.RootElement, "<RDF />"u8.ToArray());
        var equivalent = Pack(projected);
        Assert.Equal(historical.ContentHash, equivalent.ContentHash);
        Assert.Contains(historical.Files, file => file.RelativePath == FaceplatePackage.DecodedPath);
        Assert.DoesNotContain(equivalent.Files, file => file.RelativePath == FaceplatePackage.DecodedPath);

        var changed = module.Functions[0] with { Code = pressed.Replace("++tally", "--tally", StringComparison.Ordinal) };
        var edited = Project(events, [module with { Functions = [changed, module.Functions[1]] }]);
        Assert.Contains("return --tally", edited.GetProperty("events")[0].GetProperty("script").GetString());
        Assert.NotEqual(equivalent.ContentHash, Pack(edited).ContentHash);
        Assert.Equal(pressed, module.Functions[0].Code);
    }

    [Fact]
    public void DoesNotResolveAForeignHandlerToALocalFunctionWithTheSameIds()
    {
        var modules = RdfCompiledScreenScripts.ReadModules(Catalog(writer =>
        {
            writer.Write(1u);
            WriteModule(writer, 73, "", (3, "OnPressed", "export function OnPressed() {}"));
        }));
        var events = RdfCompiledScreenScripts.ReadEvents(Catalog(writer =>
        {
            writer.Write(2u);
            WriteEvent(writer, 45, 1008, "", 3, system: 9);
            WriteEvent(writer, 45, 1008, "", 8);
        }));

        var diagnostics = new List<string>();
        var projection = RdfFaceplateScriptsMapper.Map(events, modules, new HashSet<uint> { 45 }, _ => null,
            diagnostics.Add, CancellationToken.None);
        var output = JsonSerializer.SerializeToElement(projection.EventsByElementId[45]);
        Assert.Equal(JsonValueKind.Null, output[0].GetProperty("eventType").ValueKind);
        Assert.Equal(9u, output[0].GetProperty("eventHandler").GetProperty("systemId").GetUInt32());
        Assert.All(output.EnumerateArray(), entry => Assert.False(entry.TryGetProperty("script", out _)));
        Assert.Equal(2, diagnostics.Count);
    }

    private static FaceplateEntry Pack(JsonElement projected, ReadOnlyMemory<byte>? xml = null)
    {
        var bytes = JsonSerializer.SerializeToUtf8Bytes(new
        {
            type = "Synthetic",
            version = "1.0",
            compiledName = "Synthetic_V_1_0",
            faceplate = new { events = projected.GetProperty("events") },
            scriptModules = projected.GetProperty("scriptModules"),
        });
        return FaceplatePackage.Read(new(), string.Empty, bytes, xml, guid: null, requireViewerDefinition: true);
    }

    [Fact]
    public void RejectsDuplicateFunctionsAndUnexpectedExtensions()
    {
        var duplicate = Catalog(writer =>
        {
            writer.Write(1u);
            WriteModule(writer, 73, "", (3, "A", ""), (3, "B", ""));
        });
        Assert.Throws<InvalidDataException>(() => RdfCompiledScreenScripts.ReadModules(duplicate));

        var extension = Catalog(writer =>
        {
            writer.Write(1u);
            writer.Write(73u);
            writer.Write("Module");
            writer.Write((byte)1);
            writer.Write("");
            writer.Write(0u);
            writer.Write(1u);
        });
        Assert.Throws<InvalidDataException>(() => RdfCompiledScreenScripts.ReadModules(extension));
    }

    private static JsonElement Project(
        IReadOnlyList<RdfCompiledScreenEvent> events,
        IReadOnlyList<RdfCompiledScriptModule> modules
    )
    {
        var diagnostics = new List<string>();
        var result = RdfFaceplateScriptsMapper.Map(events, modules, new HashSet<uint> { 45 }, _ => null,
            diagnostics.Add, CancellationToken.None);
        Assert.Empty(diagnostics);
        return JsonSerializer.SerializeToElement(new { scriptModules = result.Modules, events = result.EventsByElementId[45] });
    }

    private static RdfBinaryReader Catalog(Action<BinaryWriter> write)
    {
        using var stream = new MemoryStream();
        using (var writer = new BinaryWriter(stream, Encoding.UTF8, leaveOpen: true))
            write(writer);
        return new(stream.ToArray(), new(CancellationToken.None));
    }

    private static void WriteModule(
        BinaryWriter writer, uint id, string globals, params (uint Id, string Name, string Code)[] functions
    )
    {
        writer.Write(id);
        writer.Write("Module");
        writer.Write((byte)1);
        writer.Write(globals);
        writer.Write((uint)functions.Length);
        foreach (var function in functions)
        {
            writer.Write(function.Id);
            writer.Write(function.Name);
            writer.Write((byte)1);
            writer.Write(function.Code);
            writer.Write(0u);
        }
        writer.Write(0u);
    }

    private static void WriteEvent(BinaryWriter writer, uint item, uint id, string name, uint function, uint system = uint.MaxValue)
    {
        writer.Write(item);
        writer.Write(0u);
        writer.Write((byte)0);
        writer.Write(id);
        writer.Write(name);
        writer.Write((byte)1);
        writer.Write((byte)7);
        writer.Write(system);
        writer.Write(73u);
        writer.Write(function);
    }
}
