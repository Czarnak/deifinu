using System.Reflection;
using System.Runtime.InteropServices;
using Microsoft.Win32;

namespace Deifinu.Core.Doctor;

public sealed class SystemEnvironment : ISystemEnvironment
{
    public bool IsWindows => OperatingSystem.IsWindows();

    public Version OsVersion => Environment.OSVersion.Version;

    public Architecture OsArchitecture => RuntimeInformation.OSArchitecture;

    public string? GetVariable(string name) => Environment.GetEnvironmentVariable(name);
}

public sealed class WindowsRegistryReader : IRegistryReader
{
    public object? GetValue(RegistryHive hive, RegistryView view, string subKey, string valueName)
    {
        using var root = RegistryKey.OpenBaseKey(hive, view);
        using var key = root.OpenSubKey(subKey);
        return key?.GetValue(valueName);
    }
}

public sealed class SystemFileSystem : IFileSystem
{
    public bool FileExists(string path) => File.Exists(path);

    public bool DirectoryExists(string path) => Directory.Exists(path);

    public AssemblyName GetAssemblyName(string path) => AssemblyName.GetAssemblyName(path);
}
