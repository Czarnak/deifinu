using Deifinu.Cli;
using Deifinu.Core.Doctor;
using Deifinu.Core.Worker;

var app = new CliApp(
    () => DoctorRunner.CreateDefault().Run(),
    new ProcessWorkerConnectionFactory(),
    Console.Out,
    Console.Error
);

return await app.RunAsync(args);
