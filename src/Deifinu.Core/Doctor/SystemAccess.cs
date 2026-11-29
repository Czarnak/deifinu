using System.Reflection;
using System.Runtime.InteropServices;
using Microsoft.Win32;

namespace Deifinu.Core.Doctor;

// What the checks need from the machine. Tests replace these with fakes.

public interface ISystemEnvironment
{
    bool IsWindows { get; }

    Version OsVersion { get; }

    Architecture OsArchitecture { get; }

    string? GetVariable(string name);
}

public interface IRegistryReader
{
    object? GetValue(RegistryHive hive, RegistryView view, string subKey, string valueName);
}

public interface IFileSystem
{
    bool FileExists(string path);

    bool DirectoryExists(string path);

    AssemblyName GetAssemblyName(string path);
}

public interface IIdentityService
{
    /// <summary>Whether the current Windows user belongs to a local group.</summary>
    GroupMembership GetGroupMembership(string groupName);
}

public enum GroupMembership
{
    Member,
    NotMember,
    GroupMissing,

    /// <summary>Windows could not answer; this says nothing about the group.</summary>
    Unknown,
}
