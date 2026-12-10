using System.Text.RegularExpressions;
using Xunit;

namespace Deifinu.Tests.App;

public sealed class HostWorkerContractTests
{
    private const string MainWindow = "MainWindow.xaml.cs";
    private const string WorkerSubscription =
        @"\bDedicatedWorkerCreated\s*(?:\+=|=(?!=))|\badd_DedicatedWorkerCreated\s*\(|\bCoreWebView2DedicatedWorker\b";
    private const string MessageSubscription = @"\bWebMessageReceived\s*(?:\+=|=(?!=))|\badd_WebMessageReceived\s*\(";

    [Fact]
    public void TheDesktopHostListensOnlyToTopLevelWebView2Messages()
    {
        Assert.Empty(FindViolations(FindAppDirectory()));
    }

    [Fact]
    public void ASubscriptionToWorkerMessagesIsDetected()
    {
        var app = Directory.CreateTempSubdirectory("deifinu-host-worker-");
        try
        {
            File.WriteAllText(
                Path.Combine(app.FullName, MainWindow),
                """
                var web = Browser.CoreWebView2;
                web.WebMessageReceived += OnWebMessageReceived;
                """
            );
            const string workerCode =
                "web.DedicatedWorkerCreated += (_, worker) => worker.add_WebMessageReceived(OnWorkerMessageReceived);";
            var nested = app.CreateSubdirectory("Nested");
            File.WriteAllText(Path.Combine(nested.FullName, "Worker.cs"), workerCode);
            File.WriteAllText(Path.Combine(app.CreateSubdirectory("bin").FullName, "Generated.cs"), workerCode);
            File.WriteAllText(Path.Combine(app.CreateSubdirectory("obj").FullName, "Generated.xaml"), workerCode);

            var workerPath = Path.Combine("Nested", "Worker.cs");
            Assert.Collection(
                FindViolations(app),
                violation => Assert.Equal($"{workerPath}: dedicated workers must not be accessed.", violation),
                violation =>
                {
                    Assert.Contains("Expected exactly one WebMessageReceived subscription", violation);
                    Assert.Contains($"{workerPath}: add_WebMessageReceived(", violation);
                }
            );
        }
        finally
        {
            app.Delete(recursive: true);
        }
    }

    private static IReadOnlyList<string> FindViolations(DirectoryInfo app)
    {
        var violations = new List<string>();
        var subscriptions = new List<(string Path, string Registration)>();
        string? mainWindowCode = null;
        foreach (var file in SourceFiles(app))
        {
            var path = Path.GetRelativePath(app.FullName, file.FullName);
            var code = File.ReadAllText(file.FullName);
            if (path == MainWindow)
                mainWindowCode = code;
            if (Regex.IsMatch(code, WorkerSubscription))
                violations.Add($"{path}: dedicated workers must not be accessed.");
            foreach (Match match in Regex.Matches(code, MessageSubscription))
                subscriptions.Add((path, match.Value));
        }

        if (
            subscriptions.Count != 1
            || subscriptions[0].Path != MainWindow
            || !Regex.IsMatch(subscriptions[0].Registration, @"^WebMessageReceived\s*\+=$")
        )
        {
            var found = string.Join(", ", subscriptions.Select(entry => $"{entry.Path}: {entry.Registration}"));
            violations.Add($"Expected exactly one WebMessageReceived subscription in {MainWindow}. Found {subscriptions.Count}: {found}");
        }

        if (
            mainWindowCode is null
            || !Regex.IsMatch(mainWindowCode, @"\bvar\s+web\s*=\s*Browser\s*\.\s*CoreWebView2\s*;")
            || !Regex.IsMatch(mainWindowCode, @"\bweb\s*\.\s*WebMessageReceived\s*\+=\s*OnWebMessageReceived\s*;")
        )
        {
            violations.Add($"{MainWindow}: subscribe to OnWebMessageReceived through Browser.CoreWebView2.");
        }

        return violations;
    }

    private static IEnumerable<FileInfo> SourceFiles(DirectoryInfo directory)
    {
        foreach (var entry in directory.EnumerateFileSystemInfos())
        {
            if ((entry.Attributes & FileAttributes.ReparsePoint) != 0)
                continue;
            if (entry is FileInfo { Extension: ".cs" or ".xaml" } file)
                yield return file;
            if (entry is DirectoryInfo child && child.Name is not ("bin" or "obj"))
            {
                foreach (var source in SourceFiles(child))
                    yield return source;
            }
        }
    }

    private static DirectoryInfo FindAppDirectory()
    {
        for (var folder = new DirectoryInfo(AppContext.BaseDirectory); folder is not null; folder = folder.Parent)
        {
            var app = Path.Combine(folder.FullName, "src", "Deifinu.App");
            if (File.Exists(Path.Combine(app, MainWindow)))
                return new DirectoryInfo(app);
        }

        throw new FileNotFoundException($"src/Deifinu.App/{MainWindow} was not found above the test output folder.");
    }
}
