namespace Deifinu.Core.Diagnostics;

public static class ViewerStartupErrorCodes
{
    public const string RuntimeMissing = "viewer-runtime-missing";
    public const string RuntimeIncompatible = "viewer-runtime-incompatible";
    public const string ProfileInaccessible = "viewer-profile-inaccessible";
    public const string AssetsMissing = "viewer-assets-missing";
    public const string InitializationTimedOut = "viewer-initialization-timeout";
    public const string InitializationFailed = "viewer-initialization-failed";
}
