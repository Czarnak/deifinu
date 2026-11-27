using System;

namespace Deifinu.Contracts.Protocol;

/// <summary>A line that does not follow the protocol, or an error response read as a result.</summary>
public sealed class ProtocolException : Exception
{
    public ProtocolException(string code, string message, Exception? innerException = null)
        : base(message, innerException)
    {
        Code = code;
    }

    public string Code { get; }
}
