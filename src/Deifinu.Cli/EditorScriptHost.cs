using Microsoft.ClearScript;
using Microsoft.ClearScript.V8;

namespace Deifinu.Cli;

/// <summary>Runs the bundled editor with only a string crossing into JavaScript.</summary>
internal static class EditorScriptHost
{
    private static readonly Lazy<string> EditorScript = new(ReadEditorScript);

    public static string EditScreen(string requestJson) =>
        Invoke("DeifinuEditor.editScreenJson", requestJson);

    public static string DescribeItemType(string type) =>
        Invoke("DeifinuEditor.describeItemTypeJson", type);

    public static string ProjectScreenLifecycle(string requestJson) =>
        Invoke("DeifinuEditor.projectScreenLifecycleJson", requestJson);

    public static string EditProjectContent(string requestJson) =>
        Invoke("DeifinuEditor.editProjectContentJson", requestJson);

    public static string CheckImport(string requestJson) =>
        Invoke("DeifinuEditor.checkImportJson", requestJson);

    public static string VerifyScreen(string requestJson) =>
        Invoke("DeifinuEditor.verifyScreenJson", requestJson);

    // Keep one engine for the staged import while processing only one source at a time.
    public static void WithWorkspacePlanner(Action<Func<string, string>> process) =>
        WithEntry("DeifinuEditor.planWorkspaceIntakeJson", process);

    private static string Invoke(string entryPoint, string parameter)
    {
        string? result = null;
        WithEntry(entryPoint, call => result = call(parameter));
        return result ?? throw new InvalidOperationException("The bundled CLI editor returned no response.");
    }

    private static void WithEntry(string entryPoint, Action<Func<string, string>> process)
    {
        var started = false;
        try
        {
            using var engine = new V8ScriptEngine();
            engine.Execute("editor-cli.js", EditorScript.Value);
            if (engine.Evaluate(entryPoint) is not ScriptObject entry)
                throw new InvalidOperationException("The bundled CLI editor entry point is missing.");

            started = true;
            process(parameter => entry.Invoke(false, parameter) as string
                ?? throw new InvalidOperationException("The bundled CLI editor returned an invalid response."));
        }
        catch (Exception exception)
            when (!started && exception
                    is FileLoadException
                        or FileNotFoundException
                        or DllNotFoundException
                        or BadImageFormatException
                        or PlatformNotSupportedException
                        or TypeInitializationException
            )
        {
            throw new InvalidOperationException(
                "The CLI editor could not start. Reinstall Deifinu for Windows x64."
            );
        }
        catch (ScriptEngineException)
        {
            throw new InvalidOperationException(
                "The CLI editor encountered an unexpected error while processing the request."
            );
        }
    }

    private static string ReadEditorScript()
    {
        using var stream = typeof(EditorScriptHost).Assembly.GetManifestResourceStream(
            "Deifinu.Cli.EditorScript.js"
        )
            ?? throw new InvalidOperationException(
                "The CLI editor bundle is missing. Rebuild or reinstall Deifinu."
            );
        using var reader = new StreamReader(stream);
        return reader.ReadToEnd();
    }
}
