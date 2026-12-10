import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { App } from "../src/App";
import { readBundle } from "../src/bundle";
import { BundleView, graphicsSourceIssues } from "../src/components/BundleView";
import { SystemCheck } from "../src/components/SystemCheck";
import type { HostMode, HostTransport } from "../src/transport";
import { exampleEntries, memoryEntries } from "./helpers";

function transport(mode: HostMode): HostTransport {
  return { mode, request: () => new Promise(() => undefined) };
}

describe("App", () => {
  it("shows the header, the web badge and a button to open a bundle", () => {
    const html = renderToStaticMarkup(<App transport={transport("web")} />);

    expect(html).toContain("<h1>Deifinu</h1>");
    expect(html).toContain(">Web</");
    expect(html).toMatch(/<button type="button"[^>]*>Open bundle<\/button>/);
    expect(html).toMatch(
      /<input(?=[^>]*type="file")(?=[^>]*webkitdirectory)(?=[^>]*aria-label="Bundle folder")/,
    );
    expect(html).not.toContain("System check");
  });

  it("shows the desktop badge and the system check panel in the desktop app", () => {
    const html = renderToStaticMarkup(<App transport={transport("desktop")} />);

    expect(html).toContain(">Desktop</");
    expect(html).toContain("System check");
  });
});

describe("SystemCheck", () => {
  it("lists every check with its status in words and the fix for problems", () => {
    const html = renderToStaticMarkup(
      <SystemCheck
        state={{
          status: "ready",
          checks: [
            {
              id: "os",
              title: "Windows version",
              status: "pass",
              detail: "Windows 11",
              fix: null,
            },
            {
              id: "rdf2xml",
              title: "Faceplate decoder",
              status: "warn",
              detail: "Not found",
              fix: "Install the Unified tools.",
            },
            {
              id: "tia-v21",
              title: "TIA Portal V21",
              status: "fail",
              detail: "Not installed",
              fix: "Install TIA Portal V21.",
            },
          ],
        }}
      />,
    );

    for (const text of [
      "Windows version",
      "Windows 11",
      ">OK<",
      ">Warning<",
      ">Problem<",
      "How to fix: Install the Unified tools.",
      "How to fix: Install TIA Portal V21.",
    ]) {
      expect(html).toContain(text);
    }
    expect(html.match(/How to fix/g)).toHaveLength(2);
  });

  it("keeps one status region that says when the check runs and what it found", () => {
    const check = (id: string, status: "pass" | "warn" | "fail") => ({
      id,
      title: id,
      status,
      detail: "",
      fix: null,
    });
    const region = (state: Parameters<typeof SystemCheck>[0]["state"]) =>
      renderToStaticMarkup(<SystemCheck state={state} />).match(
        /<p role="status">([^<]*)<\/p>/g,
      );

    expect(region({ status: "idle" })).toEqual([
      '<p role="status">Checking this computer…</p>',
    ]);
    expect(region({ status: "loading" })).toEqual([
      '<p role="status">Checking this computer…</p>',
    ]);
    expect(
      region({
        status: "ready",
        checks: [check("a", "fail"), check("b", "warn"), check("c", "warn")],
      }),
    ).toEqual([
      '<p role="status">System check finished. Problems: 1, warnings: 2.</p>',
    ]);
    expect(region({ status: "ready", checks: [check("a", "pass")] })).toEqual([
      '<p role="status">System check finished. Problems: 0, warnings: 0.</p>',
    ]);
    expect(region({ status: "error", message: "No answer." })).toEqual([
      '<p role="status"></p>',
    ]);
  });

  it("announces a check that could not run", () => {
    const html = renderToStaticMarkup(
      <SystemCheck state={{ status: "error", message: "No answer." }} />,
    );

    expect(html).toContain('role="alert"');
    expect(html).toContain("The system check could not run. No answer.");
  });
});

describe("BundleView", () => {
  it("shows compile-state graphics diagnostics as source issues", () => {
    expect(
      graphicsSourceIssues([
        { code: "stale-compiled", message: "Older than the export." },
        { code: "unsaved-compile", message: "I/0 has an unsaved compile." },
        { code: "unnamed", message: "Graphic 7 has no name." },
      ]),
    ).toEqual([
      { path: "graphics/index.json", message: "Older than the export." },
      { path: "graphics/index.json", message: "I/0 has an unsaved compile." },
    ]);
  });

  it("summarises the opened bundle and lists its scenarios", async () => {
    const result = await readBundle(memoryEntries(exampleEntries()));
    if (!result.ok) throw new Error(result.errors.join("\n"));

    const html = renderToStaticMarkup(
      <BundleView state={{ status: "ready", bundle: result.bundle }} />,
    );

    for (const text of [
      "Minimal example",
      "V21",
      "DemoProject",
      "HMI_RT_1",
      "PcRuntime",
      "en-US, de-DE",
      "<dt>Screens</dt><dd>0</dd>",
      "<dt>Faceplates</dt><dd>0</dd>",
      "<dt>Scenarios</dt><dd>2</dd>",
      "All off",
      "All on",
      "Every demo device stopped, closed or empty.",
      "scenarios/all-on.json",
      "5 tag values",
    ]) {
      expect(html).toContain(text);
    }
  });

  it("says when values are unknown and there is nothing to list", async () => {
    const result = await readBundle(
      memoryEntries({
        "bundle.json": JSON.stringify({
          schemaVersion: "0.1",
          name: "Empty",
          createdAt: "2026-01-31T12:00:00Z",
          source: {
            tiaVersion: "V21",
            project: null,
            hmiDevice: null,
            deviceType: null,
          },
          languages: [],
          registry: null,
          contents: { screens: [], faceplates: [], scenarios: [] },
        }),
      }),
    );
    if (!result.ok) throw new Error(result.errors.join("\n"));

    const html = renderToStaticMarkup(
      <BundleView state={{ status: "ready", bundle: result.bundle }} />,
    );

    expect(html.match(/<dd>Unknown<\/dd>/g)).toHaveLength(3);
    expect(html).toContain("<dt>Languages</dt><dd>None</dd>");
    expect(html).toContain("This bundle has no scenarios.");
  });

  it("announces the errors of a bundle that could not be opened", () => {
    const html = renderToStaticMarkup(
      <BundleView
        state={{ status: "error", errors: ["first problem", "second problem"] }}
      />,
    );

    expect(html).toContain('role="alert"');
    expect(html).toContain("The bundle could not be opened");
    expect(html).toContain("<li>first problem</li><li>second problem</li>");
  });

  it("keeps a status region for screen readers", () => {
    expect(
      renderToStaticMarkup(<BundleView state={{ status: "idle" }} />),
    ).toMatch(/<p role="status"[^>]*><\/p>/);
    expect(
      renderToStaticMarkup(<BundleView state={{ status: "loading" }} />),
    ).toContain("Reading the bundle");
  });
});
