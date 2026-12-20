import { createRoot } from "react-dom/client";
import { readBundle } from "../bundle";
import { createLiveResolver } from "../render/bindings";
import { TagStore } from "../render/bindings/tagStore";
import { normalizeBundle } from "../render/normalize";
import { ScreenScene } from "../render/view/ScreenScene";
import { buildViewScene, prepareBundleTagAliases, type ViewIssue } from "../render/view/scene";
import "../styles.css";
import "../components/screenInspector.css";
import { captureEntries } from "./captureEntries";
import { measureLayout } from "./layoutReport";
import "./viewport.css";

type CaptureSize = { width: number; height: number };
type CaptureError = { ok: false; code: string; message: string };
type CaptureResult = CaptureError | ({ ok: true; layout: ReturnType<typeof measureLayout> } & CaptureSize);
type CaptureRequest = { screen: string; files: string[]; language?: string | null };
const captureHost = globalThis as typeof globalThis & {
  __DEIFINU_RENDER_REQUEST__?: unknown;
  __DEIFINU_RENDER_SIZE__?: CaptureSize;
  __DEIFINU_RENDER_RESULT__?: CaptureResult;
};

function isRequest(value: unknown): value is CaptureRequest {
  if (!value || typeof value !== "object") return false;
  const { screen, files, language } = value as Partial<CaptureRequest>;
  return typeof screen === "string" && Array.isArray(files) &&
    (language === undefined || language === null || typeof language === "string");
}

function fail(code: string, message: string): void {
  captureHost.__DEIFINU_RENDER_RESULT__ = { ok: false, code, message };
}

async function renderScreen(): Promise<void> {
  const request = captureHost.__DEIFINU_RENDER_REQUEST__;
  const root = document.getElementById("root");
  if (location.origin !== "https://deifinu-render.invalid" || !root || !isRequest(request)) {
    fail("invalid_render_request", "Open the capture page through the Deifinu CLI renderer.");
    return;
  }

  const result = await readBundle(captureEntries(request.files));
  if (!result.ok) {
    fail("invalid_render_bundle", result.errors.slice(0, 8).join("\n"));
    return;
  }
  const { bundle } = result;
  const model = normalizeBundle(bundle);
  const exact = model.screens.find(({ sourcePath }) => sourcePath === request.screen);
  const matches = exact ? [exact] : model.screens.filter(({ name }) => name === request.screen);
  const screen = matches[0];
  if (!screen || matches.length > 1) {
    fail("render_screen_not_found", matches.length > 1
      ? "More than one screen has that name. Supply its source path."
      : "The requested screen was not found in the project bundle.");
    return;
  }

  const language = request.language ?? bundle.manifest.languages[0] ?? "";
  if (request.language != null && !bundle.manifest.languages.includes(language)) {
    fail("unknown_render_language", "Choose a language declared by the project bundle.");
    return;
  }
  const resolver = createLiveResolver(new TagStore(bundle.tagTables, language), bundle.lists);
  prepareBundleTagAliases(model, resolver);
  const scene = buildViewScene(screen, model, bundle.entries, undefined, { mode: "editor", visibility: new Map() }, {
    resolver,
    scriptsRunning: false,
  });
  const size = { width: screen.width, height: screen.height };
  captureHost.__DEIFINU_RENDER_SIZE__ = size;

  let finishing = false;
  let imageIssues: readonly ViewIssue[] = [];
  async function finish(): Promise<void> {
    if (finishing) return;
    finishing = true;
    const surface = root!.querySelector<HTMLElement>("[data-render-screen]");
    if (!surface) throw new Error("The screen surface could not be rendered.");
    // Force text layout before waiting so the font set includes the fonts used by this screen.
    surface.getBoundingClientRect();
    await document.fonts.ready;
    captureHost.__DEIFINU_RENDER_RESULT__ = { ok: true, ...size, layout: measureLayout(surface, scene, language, imageIssues) };
  }

  createRoot(root).render(
    <ScreenScene scene={scene} language={language} selection={null} selectItem={() => {}}
      onWriteTag={() => ({ ok: false, error: "The capture surface is read-only." })}
      onImageIssues={(issues) => { imageIssues = issues; }}
      onImagesSettled={() => { void finish().catch(reportError); }} />,
  );
}

function reportError(error: unknown): void {
  fail("render_failed", error instanceof Error ? error.message : "The screen could not be rendered.");
}

void renderScreen().catch(reportError);
