using Deifinu.Contracts.Worker;

namespace Deifinu.Worker.Dispatch;

public interface IPortalLister
{
    /// <exception cref="OpennessUnavailableException">TIA Portal Openness cannot be loaded.</exception>
    ListPortalsResult ListPortals();
}
