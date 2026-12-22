import type { ProjectFacts } from "./contracts";
import { diagnostics } from "./diagnostics";
import { dependencyProblems, LanguageEngine, overlayProject } from "./engine";
import { answer } from "./intelligence";
import type { Request, Result, Stamp } from "./protocol";
import { checkSyntax } from "./syntax";

// Keep only the virtual project for the current device. Never serialize TS trees,
// parsed functions, or offset-mapping closures back to the editor.
export class LanguageService {
  private engine: LanguageEngine | undefined;
  private project: ProjectFacts | undefined;
  private facts: ProjectFacts | undefined;
  private stamp: Stamp | undefined;

  handle(request: Request): Result {
    const { input, kind, stamp, binding = {} } = request;
    if (kind === "syntax") {
      const { signature, problems } = checkSyntax(input);
      return { problems, ...(signature && { signature }) };
    }
    const previous = this.stamp;
    if (request.facts) {
      this.project = request.facts;
      this.facts = undefined;
    } else if (!previous || previous.project !== stamp.project || previous.device !== stamp.device ||
      previous.revision !== stamp.revision) throw new Error("Missing project revision");
    if (!this.project || this.project.device !== stamp.device) throw new Error("Missing device");
    if (request.overlays) this.facts = overlayProject(this.project, request.overlays);
    else if (!this.facts || previous?.dependencies !== stamp.dependencies) throw new Error("Missing draft revision");
    this.stamp = stamp;
    this.engine ??= new LanguageEngine();
    const context = this.engine.context(input, this.facts, binding);
    if (kind !== "analysis") return answer(context, kind, request.offset ?? 0, Boolean(request.explicit));
    const partial = [...this.facts.partial];
    if ([...context.dependencies.values()].some(d => d.state !== "resolved")) partial.push("unresolved imports");
    return { problems: [...dependencyProblems(context), ...diagnostics(context)], partial };
  }
}
