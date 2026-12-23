// @vitest-environment jsdom
import { expect, it } from "vitest";
import { scriptReference, type referencePages } from "../scripts/scriptGuide";
import { rules } from "../src/language/rules";
import { syntaxReference } from "../src/language/syntaxReference";
import { unifiedApi } from "../src/language/unifiedReference";

function render(page: typeof referencePages[number]) {
  const container = document.createElement("main");
  container.innerHTML = scriptReference(page, document);
  const links = [...container.querySelectorAll("nav a")].map(link => link.getAttribute("href"));
  const sections = [...container.querySelectorAll("section")];
  const ids = sections.map(section => "#" + section.querySelector("h2")?.id);
  expect(new Set(ids).size).toBe(ids.length);
  expect(links).toEqual(ids);
  expect(container.querySelector("script, img, iframe, object, style")).toBeNull();
  return sections;
}

it("renders each API signature, parameter explanation, restriction and reference version", () => {
  const entries = render("script-reference.html");
  expect(entries).toHaveLength(unifiedApi.length);
  for (const [index, api] of unifiedApi.entries()) {
    const section = entries[index]!;
    expect(section.querySelector("h2")?.textContent).toBe(api.path);
    expect(section.querySelector("pre code")?.textContent).toBe(api.signature);
    expect(section.textContent).toContain(api.description);
    expect(section.textContent).toContain(api.contexts.join(", "));
    expect(section.textContent).toContain(api.version);
    for (const param of api.parameters) expect(section.textContent).toContain(param.description);
    if (api.restrictions) expect(section.textContent).toContain(api.restrictions);
    expect(section.querySelector("a")?.href).toBe(new URL(api.source).href);
  }
});

it("includes mandatory and advisory IDs with literal, inert examples from the service", () => {
  const entries = render("script-diagnostics.html");
  const all = [...syntaxReference, ...rules];
  expect(entries).toHaveLength(all.length);
  for (const [index, rule] of all.entries()) {
    const section = entries[index]!;
    expect(section.querySelector("h2")?.textContent).toBe(rule.id);
    expect(section.querySelector("a")).toBeNull();
    expect(section.textContent).toContain([rule.severity, rule.origin, rule.profile].join(" · "));
    expect(section.textContent).toContain(rule.applies);
    expect(section.textContent).toContain(rule.description);
    expect([...section.querySelectorAll("pre code")].map(code => code.textContent))
      .toEqual([rule.incorrect, rule.corrected]);
  }
});
