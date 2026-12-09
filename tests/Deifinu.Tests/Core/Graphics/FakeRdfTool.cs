using Deifinu.Core.Graphics;

namespace Deifinu.Tests.Core.Graphics;

internal sealed class FakeRdfTool : IDisposable
{
    private readonly DirectoryInfo _root = Directory.CreateTempSubdirectory("deifinu fake rdf ");

    public FakeRdfTool()
    {
        PluginsDirectory = Directory
            .CreateDirectory(Path.Combine(_root.FullName, "Plugins"))
            .FullName;
    }

    public string Root => _root.FullName;
    public string PluginsDirectory { get; }
    public string ToolPath => Path.Combine(AppContext.BaseDirectory, "Deifinu.FakeRdf2Xml.exe");

    public string[] Invocations()
    {
        var path = Path.Combine(PluginsDirectory, "invocations.txt");
        return File.Exists(path) ? File.ReadAllLines(path) : [];
    }

    public Rdf2XmlDecoder CreateDecoder(TimeSpan? timeout = null) =>
        new(ToolPath, PluginsDirectory, timeout);

    public void Dispose() => _root.Delete(recursive: true);
}
