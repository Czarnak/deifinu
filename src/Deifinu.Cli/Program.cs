using System.Text;
using Deifinu.Cli;
using Deifinu.Core.Doctor;
using Deifinu.Core.Worker;

// Redirected output is read by other programs: write UTF-8 whatever code page the console uses.
// An interactive console keeps its own writer, so its code page is left alone.
var app = new CliApp(
    () => DoctorRunner.CreateDefault().Run(),
    new ProcessWorkerConnectionFactory(),
    Console.IsOutputRedirected ? Utf8Writer(Console.OpenStandardOutput()) : Console.Out,
    Console.IsErrorRedirected ? Utf8Writer(Console.OpenStandardError()) : Console.Error,
    Console.In
);

return await app.RunAsync(args);

static TextWriter Utf8Writer(Stream stream) =>
    new StreamWriter(stream, new UTF8Encoding(encoderShouldEmitUTF8Identifier: false))
    {
        AutoFlush = true,
    };
