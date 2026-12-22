import type { Problem } from "./contracts";
import type { Rule } from "./rules";

type SyntaxRule = Omit<Rule, "severity" | "origin" | "profile"> & {
  id: `syntax-${NonNullable<Problem["target"]>}`;
  severity: "error";
  origin: "JavaScript";
  profile: "mandatory";
};

/** Blocking checks remain separate from configurable advisory rules. */
export const syntaxReference: readonly SyntaxRule[] = [
  {
    id: "syntax-body", severity: "error", origin: "JavaScript", profile: "mandatory",
    description: "Correct the first syntax error in the visible code. Check the preceding line for an unfinished expression.",
    applies: "Event and property bodies and global module source.",
    incorrect: 'const run = Tags("Run").Read(;',
    corrected: 'const run = Tags("Run").Read();',
  },
  {
    id: "syntax-imports", severity: "error", origin: "JavaScript", profile: "mandatory",
    description: "Review pending event imports. Each alias must be a valid identifier available in this module.",
    applies: "Imports added to an event module that already contains declarations.",
    incorrect: 'import * as drive from "Motor";\nimport * as drive from "Drive";',
    corrected: 'import * as motor from "Motor";\nimport * as drive from "Drive";',
  },
  {
    id: "syntax-header", severity: "error", origin: "JavaScript", profile: "mandatory",
    description: "Select an available binding with a supported signature. The editor generates the function header.",
    applies: "A missing binding or an event for which the editor cannot construct a handler.",
    incorrect: "Unknown event on a button",
    corrected: "Tapped on a button",
  },
  {
    id: "syntax-module", severity: "error", origin: "JavaScript", profile: "mandatory",
    description: "Review the complete source and the reported limit or parse error. A retained helper may need repair outside this field.",
    applies: "Unavailable source, retained module syntax and complete source size checks.",
    incorrect: "function helper() { return 1;",
    corrected: "function helper() { return 1; }",
  },
];
