namespace Deifinu.Core.Graphics;

public sealed record GraphicsDiagnostic(
    string Code,
    string Message,
    int? Id = null,
    string? GraphicName = null
);
