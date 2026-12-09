if (
    args is not [var pluginsArgument, "-nowait", var input]
    || !pluginsArgument.StartsWith("-plugins:", StringComparison.Ordinal)
    || Path.GetFileName(input) != input
    || !input.EndsWith(".rdf", StringComparison.OrdinalIgnoreCase)
)
{
    return 2;
}

var plugins = pluginsArgument["-plugins:".Length..];
if (!Directory.Exists(plugins))
{
    return 3;
}
File.AppendAllText(Path.Combine(plugins, "invocations.txt"), input + Environment.NewLine);

var output = Path.ChangeExtension(input, ".xml");
var content = File.ReadAllText(input);
if (content == "timeout")
{
    await Task.Delay(TimeSpan.FromMinutes(2));
    return 4;
}
if (content != "missing-output")
{
    File.Copy(input, output);
}
if (content != "missing-marker")
{
    Console.WriteLine($"Info: Export to {output} successfully finished.");
}
return content == "nonzero" ? 5 : 0;
