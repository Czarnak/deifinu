import type { ScreenSceneFocusRequest } from "../render/view";
import type { SceneSession } from "./sceneSession";

export interface ExampleScreenSelection {
  screenPath: string | undefined;
}

export interface LocalScreenNavigation {
  example: ExampleScreenSelection | undefined;
  path: string;
  item?: { id: string };
  session?: SceneSession | undefined;
}

export interface ScriptFocus {
  example: ExampleScreenSelection | undefined;
  surfaceKey: string;
  request: ScreenSceneFocusRequest;
}
