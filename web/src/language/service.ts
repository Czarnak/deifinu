import type { ProjectFacts } from "./contracts";
import type { AnalysisContext } from "./context";
import { diagnostics } from "./diagnostics";
import { dependencyProblems, LanguageEngine, overlayProject } from "./engine";
import { answer } from "./intelligence";
import { profileFor } from "./profile";
import { sameRevision, type Request, type Result, type Stamp } from "./protocol";
import { checkSyntax } from "./syntax";

// Keep only the virtual project for the current device. Never serialize TS trees,
// parsed functions, or offset-mapping closures back to the editor.
export class LanguageService {
  private engine: LanguageEngine | undefined;
  private project: ProjectFacts | undefined;
  private facts: ProjectFacts | undefined;
  private stamp: Stamp | undefined;
  private active: AnalysisContext | undefined;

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
    const context = this.active && previous && sameRevision(previous, stamp) &&
      this.active.facts === this.facts && this.active.input.text === input.text
      ? this.active : this.engine.context(input, this.facts, binding);
    this.active = context;
    if (kind !== "analysis") return answer(context, kind, request.offset ?? 0, Boolean(request.explicit));
    const partial = [...this.facts.partial];
    if ([...context.dependencies.values()].some(d => d.state !== "resolved")) partial.push("unresolved imports");
    const findings = [...dependencyProblems(context), ...diagnostics(context)];
    const limit = 200;
    if (findings.length > limit) {
      partial.push("Showing the first 200 advisory findings. Resolve issues to see more.");
      // Prioritize correctness over hints in a pathological file.
      const priority = { error: 0, warning: 1, information: 2, hint: 3 };
      findings.sort((a, b) => priority[a.severity] - priority[b.severity]);
      findings.length = limit;
    }
    return { problems: findings, partial, profile: profileFor(this.facts).label,
      imports: [...context.dependencies.keys()] };
  }
}
