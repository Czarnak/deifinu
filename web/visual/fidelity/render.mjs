/* global document */
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { entriesFromFileList, readBundle } from "../../src/bundle";
import { createLiveResolver } from "../../src/render/bindings";
import { TagStore } from "../../src/render/bindings/tagStore";
import { normalizeBundle } from "../../src/render/normalize";
import { createScenarioReplay } from "../../src/render/view/scenarioReplay";
import { buildViewScene, prepareBundleTagAliases } from "../../src/render/view/scene";
import { ScreenScene } from "../../src/render/view/ScreenScene";
import "../../src/styles.css";

// One scene per page, at native resolution. No app layout, zoom transform or running flash clock.
globalThis.renderFixture = async ({ screen, scenario, mode = "editor" }) => {
  const files = document.querySelector("input").files;
  const result = await readBundle(entriesFromFileList(files));
  if (!result.ok) throw new Error(result.errors.join("\n"));
  const { bundle } = result;
  const model = normalizeBundle(bundle);
  const target = model.screens.find((item) => item.name === screen);
  if (!target) throw new Error(`Missing fixture screen: ${screen}`);

  const language = bundle.manifest.languages[0];
  const store = new TagStore(bundle.tagTables, language);
  const resolver = createLiveResolver(store, bundle.lists);
  prepareBundleTagAliases(model, resolver);
  if (scenario) {
    const entry = bundle.scenarios.find((item) => item.scenario.name === scenario);
    if (!entry) throw new Error(`Missing fixture scenario: ${scenario}`);
    const replay = createScenarioReplay(model, bundle, store);
    const applied = await replay.apply(store.screenScope(target.sourcePath), entry.scenario);
    if (!applied.ok) throw new Error(applied.error);
  }

  const scene = buildViewScene(target, model, bundle.entries, undefined,
    { mode, visibility: new Map() }, { resolver, scriptsRunning: false });
  const root = createRoot(document.getElementById("surface"));
  await new Promise((resolve) => {
    root.render(createElement(ScreenScene, {
      scene, language, selection: null, selectItem: () => {},
      // The viewer renders bound I/O fields as inputs, with a separate unit label.
      onWriteTag: (ref, value) => store.write(ref, value, "io-field"),
      onImagesSettled: resolve,
    }));
  });
  await document.fonts.ready;
};
