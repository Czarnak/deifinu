export function deviceOf(path: string): string | undefined {
  const parts = path.split("/");
  const index = parts.findIndex((part, position) => position > 0 && position < parts.length - 1 &&
    /^(?:Scripts|Screens|Faceplates|Faceplate types|HMI tags)$/iu.test(part));
  return parts[0] === "source" && index > 0 ? parts.slice(1, index).join("/").toLowerCase() : undefined;
}

interface Destination {
  name: string;
  path: string;
}

/** The declared name is device-wide. Either file can be occupied without a usable declaration. */
export function destinationOccupied(destination: Destination, modules: Iterable<Destination>, files: Iterable<string> = []) {
  const path = destination.path.toLowerCase();
  const scriptPath = path.replace(/\.yml$/u, ".js");
  const occupied = (file: string) => file.toLowerCase() === path || file.toLowerCase() === scriptPath;
  for (const file of files) if (occupied(file)) return true;
  const name = destination.name.toLowerCase();
  const device = deviceOf(destination.path);
  for (const module of modules) {
    if (occupied(module.path) || (deviceOf(module.path) === device && module.name.toLowerCase() === name)) return true;
  }
  return false;
}
