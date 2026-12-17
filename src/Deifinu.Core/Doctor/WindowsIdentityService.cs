// Adapted from tia-portal-mcp (MIT, same author): TiaMcpServer/Diagnostics/WindowsIdentityService.cs
// Upstream: https://github.com/Czarnak/tia-portal-mcp
using System.Security.Principal;

namespace Deifinu.Core.Doctor;

public sealed class WindowsIdentityService : IIdentityService
{
    public GroupMembership GetGroupMembership(string groupName)
    {
        try
        {
            // The local form first (machine\group), then the bare name.
            var group = TryResolve($@"{Environment.MachineName}\{groupName}")
                ?? TryResolve(groupName);
            if (group is null)
            {
                return GroupMembership.GroupMissing;
            }

            using var identity = WindowsIdentity.GetCurrent();
            return new WindowsPrincipal(identity).IsInRole(group)
                ? GroupMembership.Member
                : GroupMembership.NotMember;
        }
        catch (SystemException)
        {
            // The lookup itself failed (for example no connection to the domain).
            return GroupMembership.Unknown;
        }
    }

    private static SecurityIdentifier? TryResolve(string accountName)
    {
        try
        {
            return (SecurityIdentifier)
                new NTAccount(accountName).Translate(typeof(SecurityIdentifier));
        }
        catch (IdentityNotMappedException)
        {
            return null;
        }
    }
}
