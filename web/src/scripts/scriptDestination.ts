import { scriptDevice } from "./appliedScriptModules";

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
  const device = scriptDevice(destination.path, "scripts");
  for (const module of modules) {
    if (occupied(module.path) || (module.name.toLowerCase() === name && scriptDevice(module.path, "scripts") === device)) return true;
  }
  return false;
}
