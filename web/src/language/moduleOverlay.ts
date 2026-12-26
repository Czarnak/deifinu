import { destinationOccupied } from "../scripts/scriptDestination";
import type { ModuleFact, ProjectFacts } from "./contracts";

/** Both the worker and Open module must see the same set of reachable modules. */
export function overlayProject(project: ProjectFacts, drafts: readonly ModuleFact[]): ProjectFacts {
  if (!drafts.length || !project.device) return project;
  const edits = new Set(drafts.filter(d => d.path === d.draftId).map(d => d.path));
  const modules = project.modules.filter(m => !edits.has(m.path));
  for (const draft of drafts) {
    if (draft.path !== draft.draftId &&
      (destinationOccupied(draft, project.modules, project.modulePaths) ||
       destinationOccupied(draft, drafts.filter(other => other !== draft)))) continue;
    modules.push(draft);
  }
  return { ...project, modules };
}
