import type { HomeAssistant } from './ha';

// The preview of the card editor. Shared by the editor and the card: both import it from the core
// chunk.
// - paused: Home Assistant creates the card of the preview again at every change of the config,
//   and each one loaded the model again; a card created while the preview is paused shows image,
//   the last picture of the preview, instead, until the editor asks for the model.
// - camera: where the camera of the preview was (and the initial view and model it was for): the
//   next preview goes back there instead of the initial view, while those are the same.
// - mode: what a tap on the preview does, while an editor is open. configure: it picks the object for
//   the editor, and nothing is asked of Home Assistant. live: it does what it does on the dashboard,
//   and the preview has no tools (names, outlines, prompts). Never in the configuration; the cards of a
//   dashboard don't read it (see _editorMode in floor3d-card.ts).
// - simulation: the states the editor made up (simulation.ts), while there are any: the preview takes
//   its hass through it and shows its notice. Here too, so that the next preview goes on with it.
export type PreviewMode = 'configure' | 'live';
export interface PreviewSimulation {
  hass(hass: HomeAssistant): HomeAssistant;
  notice(): HTMLElement;
}
export interface PreviewCamera {
  key: string;
  view: { camera_position: Vector; camera_target: Vector; camera_rotate: Vector };
}
interface Vector {
  x: number;
  y: number;
  z: number;
}
export const previewState: {
  paused: boolean;
  image?: string;
  camera?: PreviewCamera;
  mode?: PreviewMode;
  simulation?: PreviewSimulation;
} = { paused: false };
