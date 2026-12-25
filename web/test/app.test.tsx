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

  it("shows the desktop badge and the system check menu in the desktop app", () => {
    const html = renderToStaticMarkup(<App transport={transport("desktop")} />);

    expect(html).toContain(">Desktop</");
    expect(html).toContain('aria-label="Application menu"');
    expect(html).toContain('aria-haspopup="dialog">System check</button>');
  });
});

describe("SystemCheck", () => {
  it("groups each static check under the feature that needs it", () => {
    const checks = ([
      { id: "os", title: "Windows version", status: "pass" },
      { id: "webview2", title: "WebView2 runtime", status: "pass" },
      { id: "netfx48", title: ".NET Framework 4.8", status: "pass" },
      { id: "tia-v21", title: "TIA Portal V21.1", status: "fail" },
      { id: "openness-assemblies", title: "Openness assemblies", status: "fail" },
      { id: "openness-group", title: "Openness access", status: "warn" },
    ] as const).map(({ id, title, status }) => ({ id, title, status, detail: title, fix: null }));
    const html = renderToStaticMarkup(
      <SystemCheck state={{ status: "ready", checks }} />,
    );
    const group = (name: string) => html.match(
      new RegExp(`<section aria-labelledby="system-check-${name}-heading">(.*?)</section>`),
    )?.[1] ?? "";

    expect(group("desktop")).toContain("Desktop viewing");
    expect(group("desktop")).toContain("Windows version");
    expect(group("desktop")).toContain("WebView2 runtime");
    expect(group("offline")).toContain("Offline bundles and VCI import");
    expect(group("offline")).toContain(">Ready<");
    expect(group("offline")).not.toContain("TIA Portal V21.1");
    for (const title of [".NET Framework 4.8", "TIA Portal V21.1", "Openness assemblies", "Openness access"]) {
      expect(group("live")).toContain(title);
    }
    expect(group("live")).toContain("Live TIA integration (optional)");
    expect(group("live")).toContain(">Check requirements<");
    expect(html).toContain('<p role="status">System check finished. Ready for offline use.</p>');
    expect(html).not.toContain("Problems:");
  });

  it("does not claim readiness when prerequisite results are missing", () => {
    const html = renderToStaticMarkup(
      <SystemCheck state={{ status: "ready", checks: [
        { id: "os", title: "Windows version", status: "pass", detail: "Windows 11", fix: null },
      ] }} />,
    );
    expect(html).not.toContain(">Ready<");
    expect(html.match(/>Check incomplete</g) ?? []).toHaveLength(3);
  });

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
              id: "openness-group",
              title: "Openness access",
              status: "warn",
              detail: "Membership missing",
              fix: "Join the Openness group.",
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
      "How to fix: Join the Openness group.",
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
        checks: [check("os", "pass"), check("webview2", "fail"), check("tia-v21", "warn")],
      }),
    ).toEqual([
      '<p role="status">System check finished. Open Desktop viewing to fix a failed check.</p>',
    ]);
    expect(region({ status: "ready", checks: [check("os", "pass"), check("webview2", "warn")] })).toEqual([
      '<p role="status">System check finished. Open Desktop viewing to review warnings.</p>',
    ]);
    expect(region({ status: "ready", checks: [check("os", "pass")] })).toEqual([
      '<p role="status">System check finished. Desktop checks are incomplete. Choose Re-run to try again.</p>',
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
