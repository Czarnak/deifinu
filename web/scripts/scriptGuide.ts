import { rules } from "../src/language/rules.ts";
import { syntaxReference } from "../src/language/syntaxReference.ts";
import { unifiedApi } from "../src/language/unifiedReference.ts";

export const referencePages = ["script-reference.html", "script-diagnostics.html"] as const;

/** Render from the shipped registries. Treat descriptions and examples as text, even in the static guide. */
export function scriptReference(page: typeof referencePages[number], document: Document) {
  function add<K extends keyof HTMLElementTagNameMap>(parent: Element, tag: K, text?: string) {
    const node = document.createElement(tag);
    if (text) node.textContent = text;
    parent.append(node);
    return node;
  }

  const body = document.createElement("div");
  const index = add(body, "nav");
  index.className = "guide-reference-index";
  index.setAttribute("aria-label", page === "script-reference.html" ? "API members" : "Diagnostic IDs");

  function section(name: string) {
    const id = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
    add(index, "a", name).setAttribute("href", "#" + id);
    const entry = add(body, "section");
    entry.className = "guide-reference";
    const title = add(entry, "h2");
    title.id = id;
    add(title, "code", name);
    return entry;
  }

  if (page === "script-reference.html") {
    for (const member of unifiedApi) {
      const entry = section(member.path);
      add(add(entry, "pre"), "code", member.signature);
      add(entry, "p", member.description);
      if (member.parameters.length) {
        const parameters = add(entry, "ul");
        for (const param of member.parameters) {
          const item = add(parameters, "li");
          add(item, "code", param.name);
          item.append(param.optional ? " (optional) " : " ", param.description);
        }
      }
      const access = { call: "Returns", read: "Read-only value", "read-write": "Readable and writable value",
        unspecified: "Value" };
      const result = add(entry, "p", access[member.access] + " ");
      add(result, "code", member.returns);
      result.append(" · " + member.contexts.join(", "));
      if (member.restrictions) add(entry, "p", member.restrictions);
      const source = new URL(member.source);
      if (source.origin !== "https://docs.tia.siemens.cloud" || source.username || source.password) {
        throw new Error("Unreviewed source for " + member.path);
      }
      const link = add(entry, "a", "Siemens " + member.version + " reference (online)");
      link.href = source.href;
      link.rel = "noreferrer";
    }
  } else {
    for (const rule of [...syntaxReference, ...rules]) {
      const entry = section(rule.id);
      add(entry, "p", [rule.severity, rule.origin, rule.profile].join(" · "));
      add(entry, "p", rule.description);
      add(entry, "h3", "Where this applies");
      add(entry, "p", rule.applies);
      for (const [label, text] of [["Incorrect", rule.incorrect], ["Corrected", rule.corrected]] as const) {
        add(entry, "h3", label);
        add(add(entry, "pre"), "code", text);
      }
    }
  }
  return body.innerHTML;
}
