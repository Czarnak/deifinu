// The viewport reserves Space in capture. A focused HMI button can activate
// on release only if that key was never consumed by a pan or cancellation.
export const pendingSpaceTaps = new WeakSet<KeyboardEvent>();
