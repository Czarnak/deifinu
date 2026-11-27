using System;

namespace Deifinu.Worker.Dispatch;

public sealed class OpennessUnavailableException : Exception
{
    public OpennessUnavailableException(string message, Exception? innerException = null)
        : base(message, innerException) { }
}
