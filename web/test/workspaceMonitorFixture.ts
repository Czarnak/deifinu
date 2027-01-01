import type { BundleTagTable } from "../src/bundle/types";
import type { Bundle, ScreenView } from "../src/generated/types";
import { readScriptCatalog } from "../src/scripts/scriptCatalog";

const monitor: ScreenView = {
  name: "Monitor", sourcePath: "Screens/Monitor.screen.hmi.yml", width: 1280, height: 645,
  root: {
    id: "monitor-root", name: "Monitor", kind: "screen", objectType: "Screen", visible: true,
    geometry: null, faceplateType: null, properties: {},
    children: [{
      id: "watch", name: "Watch", kind: "item", objectType: "HmiCircle", visible: true,
      geometry: null, faceplateType: null, children: [],
      properties: {
        CenterX: 1409, CenterY: 130, Radius: 24,
        Dynamics: { Visible: {
          ObjectType: "HmiScriptDynamic", Property: "Visible", Script: "VirtualTriggerModule.WatchSignal",
          Triggers: { Trigger_0: { ObjectType: "HmiTagTrigger", TriggerType: "Tag", Tag: "Signal" } },
        } },
      },
    }],
  },
  diagnostics: [],
};

const host: ScreenView = {
  name: "Host", sourcePath: "Screens/Host.screen.hmi.yml", width: 1280, height: 800,
  root: {
    id: "host-root", name: "Host", kind: "screen", objectType: "Screen", visible: true,
    geometry: null, faceplateType: null, properties: {},
    children: [{
      id: "window", name: "Window", kind: "item", objectType: "HmiScreenWindow", visible: true,
      geometry: { kind: "box", x: 0, y: 80, width: 1280, height: 645, points: null },
      faceplateType: null, children: [], properties: { Screen: "Monitor" },
    }],
  },
  diagnostics: [],
};

export async function workspaceMonitorFixture() {
  const path = "source/Screens/Monitor.screen.VirtualTriggerModule.hmi.js";
  const source = 'export function WatchSignal() { return Tags("Signal").Read(); }';
  const manifest: Bundle = {
    schemaVersion: "0.2", name: "Workspace monitor", createdAt: "2026-01-01T00:00:00Z",
    source: { tiaVersion: "V21.1", project: null, hmiDevice: null, deviceType: null },
    languages: [], registry: null,
    contents: { screens: [], scenarios: [], sources: [path], faceplates: [] },
  };
  const entries = new Map([[path, { path, read: () => Promise.resolve(source) }]]);
  const views = [monitor, host];
  const tables: BundleTagTable[] = [{
    name: "Signals", path: "Signals.hmi.yml",
    tags: [{ name: "Signal", dataType: "Bool", startValue: "false", members: [] }],
  }];
  const catalog = await readScriptCatalog(manifest, views, new Map(), entries);
  return { views, tables, entries, catalog, monitor, host };
}
