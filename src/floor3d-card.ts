import { LitElement, html, TemplateResult, CSSResultGroup, render } from 'lit';
import { property } from 'lit/decorators.js';
import { HomeAssistant, LovelaceCardEditor, fireEvent, forwardHaptic } from './ha';
// The editor is loaded on demand by getConfigElement(): devices that only show the card never download it.
import { HassEntity } from 'home-assistant-js-websocket';
import { createObjectGroupConfigArray, getLovelace } from './helpers';
import { isObject, matchObjects, modelOf, normalizeConfig, objectPattern, switchOn } from './config';
import type { ActionConfig, Floor3dCardConfig, EntityConfig, EntityObjects } from './types';
import { CARD_VERSION, EDITOR_EVENT, PREVIEW_EVENT } from './const';
import { PreviewMode, previewState } from './preview';
import { cardStyles } from './styles';
import { BoxesHost, CornerBoxes } from './corner-boxes';
import { CameraOverlay, CamerasHost } from './camera-overlay';
import { Environment, EnvironmentHost } from './environment';
import { WEATHER_OFF_KEY, WeatherEffects, WeatherEffectsHost } from './weather-effects';
import { ROOM_FX_OFF_KEY, RoomEffects, RoomEffectsHost } from './room-effects';
import { RoomMaps, RoomsHost, RoomView } from './rooms';
import { EntityHandler, EntityHost, onNewState } from './entity-types';
import { Trackers } from './trackers';
import { Showers } from './showers';
import { Lamps, colorHex, lightColor, rgbToHex } from './lamps';
import { chooseColor } from './colorcondition';
import { Screens } from './screens';
import { Openings, isOpen } from './openings';
import { Rotating } from './rotating';
import { Texts } from './texts';
import { Walls, WallsHost } from './walls';
import { forgetModels, keepModel, takeModel } from './model-cache';
import { MarkerOverlay } from './marker-overlay';
import { ObjectNames, ObjectNamesHost } from './object-names';
import { Kiosk } from './kiosk';
import { Pace, QualityStep, ScreenClock, dueFrame, newPace, nextPace, pausePace, qualitySteps } from './adaptive';
import { FrameMeter } from './frame-meter';
import { LightExtras, LightExtrasHost } from './light-extras';
import { SMALL_LAYER, SmallObjects, SmallObjectsHost } from './small-objects';
import { PerformancePanel } from './performance-panel';
import { LOW_SUN_MAP, SUN_MAP, frameLimit, lowQuality, pixelRatioLimit, shadowLimit, thisDevice } from './quality';
import { CLIMATE_COLORS, activeAlarms, climateAction, colorAt } from './maps';
import { localize, pickLanguage } from './localize/localize';
import { STATUS_COLORS, StatusKind } from './boxes';
//import three.js libraries for 3D rendering
import { Easing, playing, tween, updateTweens } from './tweens';
import { mdiAlertCircleOutline, mdiCubeOutline } from '@mdi/js';
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { OBJLoader } from 'three/addons/loaders/OBJLoader.js';
import { MTLLoader } from 'three/addons/loaders/MTLLoader.js';
import type { GLTF } from 'three/addons/loaders/GLTFLoader.js';
import { parseGLB } from './glb';
import { Object3D } from 'three';

const LIGHT_ANIMATION_FRAME_MS = 33; // only trackers or the shower moving: at most 30 frames per second
const MOVING_SHADOW_MS = 300; // shadows of a moving door: redrawn at most this often, and at the end
const DOUBLE_TAP_MS = 250; // an object with a double_tap_action waits this long for a second tap
const TAP_RADIUS = { touch: 24, mouse: 8 }; // pixels around a lamp where a tap is still for it (_nearLight)
const LAMP_BEHIND = 60; // centimetres: a lamp this little behind something (a cupboard, a shade) still takes the tap
const FRAME_SLACK_MS = 4; // max_fps: a frame this much earlier than its time still counts (see _animationLoop)
const FOLLOWING_MS = 100; // a frame this soon after the one before is part of the same movement
const CONTEXT_WAIT_MS = 3000; // a lost WebGL context that doesn't come back by itself: the card is built again after this
const CONTEXT_REBUILDS = 3; // at most this many rebuilds after a lost context...
const CONTEXT_REBUILD_WINDOW_MS = 60000; // ...in this time, so that a device that loses it all the time doesn't loop

// A point of the model that hides what is behind it: not on a hidden object (type3d: hide, or under a
// hidden parent), nor on a material you see through (transparent with opacity under 0.5: the glass of
// a window, a polycarbonate roof). A tap goes past the others to what is behind them (#48), and the
// camera looks through them; glass: true counts what you see through, for picking it in the editor.
function opaqueHit(hit: THREE.Intersection, glass = false): boolean {
  for (let o: THREE.Object3D = hit.object; o; o = o.parent) if (!o.visible) return false;
  if (glass) return true;
  const material = (hit.object as THREE.Mesh).material;
  const m = Array.isArray(material) ? material[hit.face ? hit.face.materialIndex : 0] : material;
  // The part of a wall or of a cover that is cut away (walls: low, a sliding cover) doesn't stop a tap.
  if (m && m.clippingPlanes && m.clippingPlanes.some((plane) => plane.distanceToPoint(hit.point) < 0)) return false;
  return !(m && m.transparent && m.opacity < 0.5);
}

// Runs the code of an entity_template (between [[[ and ]]]) with the state as a value, $entity,
// instead of pasting the state into the code: a state such as "unavailable", or one with quotes,
// no longer breaks the template or runs as code. The eval inside gives back the value of the last
// statement, as in `if ($entity > 25) { "hot" } else { "cool" }`.
const runTemplate = new Function('$entity', '$f3dState', '$f3dCode', 'return eval($f3dCode);');

// The types the simulator of the editor tries (simulation.ts).
const SIMULATED_TYPES = ['light', 'door', 'cover'];

// The types with a tap of their own (_defaultaction): a tap on one of them is not for a lamp nearby.
const TAPPED_TYPES = ['light', 'gesture', 'camera', 'climate', 'alarm'];

const TONE_MAPPINGS: { [name: string]: THREE.ToneMapping } = {
  neutral: THREE.NeutralToneMapping,
  agx: THREE.AgXToneMapping,
  aces: THREE.ACESFilmicToneMapping,
  linear: THREE.LinearToneMapping,
};

type ShadowLight = THREE.PointLight | THREE.SpotLight | THREE.DirectionalLight;

// Elements of a dashboard: Home Assistant sets preview on its cards while it is in edit mode.
const DASHBOARD_TAGS = [
  'HUI-VIEW',
  'HUI-SECTION',
  'HUI-MASONRY-VIEW',
  'HUI-SECTIONS-VIEW',
  'HUI-PANEL-VIEW',
  'HUI-SIDEBAR-VIEW',
];

/* eslint no-console: 0 */
console.info(
  `%c  FLOOR3D-CARD \n%c  ${localize('common.version')} ${CARD_VERSION}    `,
  'color: orange; font-weight: bold; background: black',
  'color: white; font-weight: bold; background: dimgray',
);

// The camera going to objects or a room (boxes in the corners, alarm_view) comes from at least this
// many degrees above them.
const MIN_FLIGHT_ELEVATION = 65;

// Where the camera is, or goes: its position and the point it looks at.
interface CameraPlace {
  position: THREE.Vector3;
  target: THREE.Vector3;
}

class ModelSource {
  public static OBJ = 0;
  public static GLB = 1;
}

export class Floor3dCard extends LitElement {
  private _scene?: THREE.Scene;
  private _camera?: THREE.PerspectiveCamera;
  private _renderer?: THREE.WebGLRenderer;
  private _levelbar?: HTMLElement;
  private _zoombar?: HTMLElement;
  private _selectionbar?: HTMLElement;
  private _controls?: OrbitControls;
  private _to_animate: boolean;
  private _bboxmodel: THREE.Object3D;
  private _levels: THREE.Object3D[];
  private _displaylevels: boolean[];
  private _zoom: any[];
  private _states?: string[];
  private _raycasting: THREE.Object3D[];
  private _raycastinglevels: THREE.Object3D[][];
  private _initialmaterial?: THREE.Material[][];
  private _clonedmaterial?: THREE.Material[][];
  private _selectedmaterial?: THREE.Material;
  private _initialobjectmaterials: { [key: string]: THREE.Material };
  private _selectedobjects: string[];
  private _selectionModeEnabled: boolean;
  // Boxes in the corners (corner-boxes.ts), and the kind of the status box whose objects are outlined
  // in the model, with the timer that ends it.
  private _boxes = new CornerBoxes(this._boxesHost());
  private _shownStatus?: StatusKind;
  private _shownTimer?: number;
  // The levels before the first tap on the status box, and those the taps left: at its end the
  // levels go back, unless they were changed meanwhile (see _toggleStatus). The camera too, unless
  // it was moved: where it was, and where the last tap took it.
  private _levelsBefore?: boolean[];
  private _levelsShown?: boolean[];
  private _cameraBefore?: CameraPlace;
  private _cameraShown?: CameraPlace;
  // The tour of the status box (#28): the entities of the kind on show, and the step (0: all of
  // them, then one at a time).
  private _statusIndices: number[] = [];
  private _statusStep = 0;
  private _flight?: CameraPlace; // where the last flight of the camera goes (_flyTo)
  private _levelMiddles?: number[]; // the middle of the height of each level (see _levelsUpTo)
  // Torch, sky light, sun, sky behind the canvas and ground (environment.ts).
  private _env = new Environment(this._environmentHost());
  // weather_effects (weather-effects.ts): rain, snow, clouds, lightning and wind around the house.
  private _weatherFx = new WeatherEffects(this._weatherHost());
  // Notes, cold and warm air and Z letters in the rooms (room-effects.ts): from rooms, entities and people.
  private _roomFx = new RoomEffects(this._roomFxHost());
  // The walls in the way of the view: faded, or cut low (walls.ts).
  private _walls = new Walls(this._wallsHost());
  // reflections and indirect_light (light-extras.ts).
  private _extras = new LightExtras(this._extrasHost());
  // hide_small_objects: what is only a few pixels from afar (small-objects.ts).
  private _small = new SmallObjects(this._smallHost());
  // The rooms coloured by a map, their labels, the Map menu and its legend (rooms.ts).
  private _roomMaps = new RoomMaps(this._roomsHost());
  // The entity types in modules of their own (see entity-types.ts).
  private _trackers = new Trackers(this._entityHost());
  private _showers = new Showers(this._entityHost());
  private _lamps = new Lamps(this._entityHost());
  private _screens = new Screens(this._entityHost(), this._lamps);
  private _openings = new Openings(this._entityHost());
  private _rotating = new Rotating(this._entityHost());
  private _texts = new Texts(this._entityHost());
  // The cameras on screen (camera-overlay.ts): their icons over the model, the picture that pops up.
  private _cameras = new CameraOverlay(this._camerasHost(), this._boxes);
  private _markers = new MarkerOverlay(this._camerasHost(), this._boxes);
  // show_object_names (object-names.ts): the name of the object under the mouse, in a small box.
  private _names = new ObjectNames(this._namesHost());
  // kiosk: yes (kiosk.ts): the tour of the views, and the way back after a touch.
  private _kiosk = new Kiosk(this._kioskHost());
  private _lowQuality = false; // quality: low, or auto on a weak device (quality.ts)
  private _frameMs = 0; // the least time between two frames of the animation loop (max_fps); 0: none
  private _lastFrameTime?: number | null; // timestamp of the previous animation frame
  private _lastRenderTime = 0;
  // How long the frames take while something moves: measured only for show_performance and adaptive_quality.
  private _meter?: FrameMeter;
  private _panel?: PerformancePanel;
  private _lastDrawn?: number; // the last frame the loop drew; undefined: the next one follows a pause
  private _pauses = 0; // counted, for a frame that is being measured
  private _lastMeasured?: number; // the end of the last frame drawn without the loop
  // adaptive_quality (adaptive.ts): the steps of the quality and the one the card is at, on this device and
  // for now.
  private _pace?: Pace;
  private _steps: QualityStep[] = [];
  private _topRatio = 1; // the pixel ratio of the configuration, at the first step
  private _fixedCanvas = false; // a sidebar view: the height of the canvas follows its pixels, which stay
  private _screen = new ScreenClock();
  private _lastShadowTime = 0;
  private _overlay_entity: string;
  private _overlay_state: string;

  private _templateErrors = new Set<string>();
  // TV screens: the picture being loaded for each entity (a newer one, or the TV switched off,
  // drops it), and the entities whose picture failed to load (logged once).
  private _resizeTimeout?: number;
  private _resizeObserver: ResizeObserver;
  private _performActionListener: EventListener;
  private _pointerDownListener: EventListener;
  private _pointerMoveListener: EventListener;
  private _pointerLeaveListener = (): void => this._names.leave();
  private _pointerUpListener: EventListener;
  private _pointerCancelListener: EventListener;
  private _contextRestoredListener = (): void => this._onContextRestored();
  private _contextLostListener = (): void => this._onContextLost();
  private _visibilityListener = (): void => {
    this._breakFrames(); // the time in the background is not the time of a frame
    this._checkContext();
  };
  private _contextLost = false; // the browser took the WebGL context away and it hasn't come back
  private _contextWaitMs = CONTEXT_WAIT_MS;
  private _contextWindowMs = CONTEXT_REBUILD_WINDOW_MS;
  private _contextTimer?: number;
  private _contextRebuilds: number[] = []; // when the card was built again after a lost context
  // Where the view was when the card is built again after a lost context (see _rebuildAfterContextLoss).
  private _keptView?: { position: number[]; target: number[]; levels: boolean[] };
  private _loadingEl?: HTMLElement;
  private _restoringEl?: HTMLElement; // "Restoring the 3D view": while the WebGL context is lost and the card is built again
  private _pausedEl?: HTMLElement; // paused preview of the card editor: its last picture
  private _urlListener = (): void => this._applyUrlView(true);
  private _urlView?: string | null; // value of the url_parameters.zoom parameter last applied
  private _longpressTimeout: any;
  // The first tap on an object with a double_tap_action, waiting to see if a second one comes.
  private _pendingTap?: { entity: EntityConfig; timer: any; run: () => void };
  // A press on the model: becomes a tap or a long press unless the finger moves (then it is a drag).
  private _tap?: { id: number; x: number; y: number; t: number; long: boolean } | null;
  private _changeListener: () => void;
  private _controlsStartListener: () => void;
  private _zoomSelect?: HTMLSelectElement;
  private _cameraTweens: any[] = [];
  private _shadowLights: ShadowLight[] = [];
  private _shadowStatus?: {
    budget: number;
    lights: number;
    dropped: number[];
    extralightmode: boolean;
    textures: number; // texture units of the richest material of the model (see _materialTextures)
    material: string;
  };
  private _textureUnits?: { units: number; material: string };
  private _modelCenter?: THREE.Vector3;
  private _modelRadius?: number;
  private _tapRadius = TAP_RADIUS.touch;
  private _iconPresses = new Map<number, { x: number; y: number }>(); // fingers that began on an icon
  private _colorDeps?: HassEntity[];
  private _glows: string[] = []; // type3d: color: the light colour each entity shows (see _lightGlow)
  private _alarmPulse = false; // alarm triggered with something open: the openings blink
  private _roomAlarms = false; // a room or an object of type alarm blinks: an alarm is on
  private _card?: HTMLElement;
  private _content?: HTMLElement;
  private _modeltype?: ModelSource;
  private _config!: Floor3dCardConfig;
  private _object_ids?: EntityObjects[] = [];
  private _isVisible = true;
  // Set by Home Assistant's hui-card (2024+): layout of the hosting view ('panel', 'grid', ...).
  @property({ attribute: false }) public layout?: string;
  @property({ attribute: false }) public isPanel?: boolean;
  @property({ attribute: false }) public editMode?: boolean;
  // Set by Home Assistant on the card shown next to the card editor, and on every card of a dashboard
  // in edit mode: see _isEditorPreview.
  @property({ attribute: false }) public preview?: boolean;
  private _wasEditorPreview?: boolean;
  // Editor of the card (only in the preview): a tap picks an object, and some objects are highlighted.
  private _pickMode = false;
  private _highlightHelpers: THREE.Object3D[] = [];
  private _found = new Map<string, THREE.Object3D>(); // the objects found by _object
  private _editorListener = (ev: Event): void => this._onEditor((ev as CustomEvent).detail);
  private _intersectionObserver?: IntersectionObserver;
  private _zoommenu?: HTMLElement;
  private _renderPending?: boolean;
  private _missingLogged?: { [entity: string]: boolean };
  private _overlay: HTMLDivElement;
  private _hass?: HomeAssistant; // what the card shows: with the simulated states in the preview of the editor
  private _realHass?: HomeAssistant; // as Home Assistant gave it
  private _simulationNotice?: HTMLElement;
  private _card_id: string;
  _helper: THREE.DirectionalLightHelper;
  private _modelready: boolean;

  constructor() {
    super();

    this._tap = null;
    this._initialobjectmaterials = {};
    this._selectedobjects = [];

    this._resizeObserver = new ResizeObserver(() => {
      this._resizeCanvasDebounce();
    });
    this._performActionListener = (evt) => {
      this._performAction(evt);
    };
    this._pointerDownListener = (evt) => this._onPointerDown(evt as PointerEvent);
    this._pointerMoveListener = (evt) => this._onPointerMove(evt as PointerEvent);
    this._pointerUpListener = (evt) => this._onPointerUp(evt as PointerEvent);
    this._pointerCancelListener = () => this._cancelTap();
    this._changeListener = () => {
      this._walls.update();
      this._updateNearPlane();
      this._scheduleRender();
      this._rememberCamera();
    };
    // The user moved the camera: the views menu no longer shows where the camera is.
    this._controlsStartListener = () => {
      this._stopCameraTweens();
      if (this._zoomSelect) this._zoomSelect.value = '';
      this._kiosk.touched();
    };
    this._card_id = 'ha-card-1';
    // kiosk: any tap on the card counts as a touch, also on a box or a marker, which stop the
    // event before the model (hence the capture).
    this.addEventListener('pointerdown', () => this._kiosk.touched(), true);
  }

  public connectedCallback(): void {
    super.connectedCallback();
    window.addEventListener(EDITOR_EVENT, this._editorListener);
    // Home Assistant fires location-changed when it navigates; popstate is the back button.
    window.addEventListener('location-changed', this._urlListener);
    window.addEventListener('popstate', this._urlListener);
    document.addEventListener('visibilitychange', this._visibilityListener);

    this._intersectionObserver = new IntersectionObserver(
      (entries) => {
        entries.forEach((entry) => {
          this._isVisible = entry.isIntersecting;
          this._startOrStopAnimationLoop();
          if (this._isVisible) this._checkContext();
        });
      },
      { threshold: 0.1 },
    );
    this._intersectionObserver.observe(this);

    if (this._modelready) {
      if (this._ispanel() || this._issidebar()) {
        this._resizeObserver.observe(this._card);
      }
      this._startOrStopAnimationLoop();
      this._checkContext(); // the context may have been lost while the card was away

      if (this._ispanel() || this._issidebar()) {
        this._resizeCanvas();
      }
      // The page may have been navigated to another view while the card was not shown.
      this._applyUrlView(false);
      this._boxes.subscribeWeather();
      this._boxes.connect();
      this._renderBoxes(true); // the pictures of the cameras start again
      this._panel?.refresh();
      this._startKiosk();
    }
  }

  public disconnectedCallback(): void {
    window.removeEventListener(EDITOR_EVENT, this._editorListener);
    window.removeEventListener('location-changed', this._urlListener);
    window.removeEventListener('popstate', this._urlListener);
    document.removeEventListener('visibilitychange', this._visibilityListener);
    clearTimeout(this._contextTimer);
    this._contextTimer = undefined;
    if (this._intersectionObserver) {
      this._intersectionObserver.disconnect();
    }
    super.disconnectedCallback();

    this._resizeObserver.disconnect();

    this._cancelTap();
    this._clearPendingTap();
    this._boxes.disconnect();
    this._cameras.disconnect();
    this._markers.disconnect();
    this._names.disconnect();
    this._panel?.pause();
    this._breakFrames();
    this._kiosk.stop();
    // The preview going away while the editor is paused (Home Assistant replaces it at every change
    // of the config): the next one shows its last picture, with the camera where it was.
    if (previewState.paused && this._modelready && this._isEditorPreview()) this._snapshot();
    if (this._modelready) {
      // _to_animate stays as it is: connectedCallback restarts the loop if it is still needed.
      this._lastFrameTime = null;
      this._renderer.setAnimationLoop(null);
    }
  }

  public static async getConfigElement(): Promise<LovelaceCardEditor> {
    await import('./editor');
    return document.createElement('floor3d-card-editor');
  }

  // The configuration of a card added from the card picker of Home Assistant: the folder the editor
  // suggests and no model yet, so the card says what to set (see _showNoModel). Before 2.12.2 it
  // was the example of the original card, a home.glb and objects that nobody has, and the new card
  // showed an error.
  public static getStubConfig(): object {
    return { path: '/local/floor3d/', objfile: '' };
  }

  public setConfig(config: Floor3dCardConfig): void {
    if (!config) {
      throw new Error(localize('common.invalid_configuration', config && config.language));
    }

    // Short forms (true/false, object_id strings in object_groups, missing options block) become
    // the long ones the rest of the card reads.
    this._config = normalizeConfig(config);
    // kiosk: yes: no header, no menus and no buttons (the views menu and bar: see _getZoomMenu).
    if (this._config.kiosk === 'yes') {
      this._config = { ...this._config, header: 'no', hideLevelsMenu: 'yes', hideMapMenu: 'yes', cameras_button: 'no' };
    }
    this._lowQuality = lowQuality(this._config, thisDevice());
    const fps = frameLimit(this._config, this._lowQuality);
    this._frameMs = fps ? 1000 / fps : 0;
    // A card with only rooms (maps, alarms) may have no entities: the states were never read then,
    // so the rooms didn't change and the canvas kept its first size.
    if (!Array.isArray(this._config.entities)) this._config.entities = [];
    this._object_ids = createObjectGroupConfigArray(this._config);
    this._initialmaterial = [];
    this._clonedmaterial = [];
    let i = 0;

    this._selectionModeEnabled = this._config.selectionMode === 'yes';

    this._object_ids.forEach((entity) => {
      this._initialmaterial.push([]);
      this._clonedmaterial.push([]);

      entity.objects.forEach(() => {
        this._initialmaterial[i].push(null);
        this._clonedmaterial[i].push(null);
      });
      i += 1;
    });

    if (this._config.show_warning) {
      render(this._showWarning(this._t('show_warning')), this._card);
      return;
    }

    if (this._config.show_error) {
      render(this._showError(this._t('show_error')), this._card);
      return;
    }
  }

  public rerender(): void {
    // Nothing to rebuild yet: the model is shown for the first time when the card is displayed.
    if (!this._renderer || !this._controls) return;
    this._kiosk.stop();
    clearTimeout(this._contextTimer);
    this._contextTimer = undefined;
    this._contextLost = false;
    this._removeInputListeners();
    this._controls.removeEventListener('change', this._changeListener);
    this._controls.removeEventListener('start', this._controlsStartListener);
    this._shadowLights = [];
    this._shadowStatus = undefined;
    this._textureUnits = undefined;
    this._trackers.reset();
    this._env.reset();
    this._extras.reset();
    this._weatherFx.reset();
    this._roomFx.reset();

    this._renderer.setAnimationLoop(null);
    this._resizeObserver.disconnect();

    this._renderer.domElement.remove();
    this._disposeScene();
    this._renderer = null;

    this._states = null;
    this.hass = this._realHass;
    this.display3dmodel();
  }

  // Frees what the GPU holds for the model before it is loaded again. Before, every reload (in the
  // card editor, for example) kept its WebGL context until the browser went past its limit (about
  // 16) and dropped the oldest one, which could be another card of the dashboard.
  private _disposeScene(): void {
    const textures = new Set<THREE.Texture>();
    this._scene.traverse((object: any) => {
      if (object.geometry) object.geometry.dispose();
      const materials: THREE.Material[] = Array.isArray(object.material)
        ? object.material
        : object.material
          ? [object.material]
          : [];
      materials.forEach((material) => {
        Object.values(material).forEach((value) => {
          if (value instanceof THREE.Texture) textures.add(value);
        });
        material.dispose();
      });
      if (object.isLight) object.dispose(); // its shadow map
    });
    textures.forEach((texture) => texture.dispose());
    this._renderer.domElement.removeEventListener('webglcontextrestored', this._contextRestoredListener);
    this._renderer.domElement.removeEventListener('webglcontextlost', this._contextLostListener);
    this._renderer.dispose();
    // A context that is already lost can't be lost again (the browser logs an error).
    if (!this._renderer.getContext().isContextLost()) this._renderer.forceContextLoss();
  }

  // The browser can take the WebGL context away (an app in the background on a phone, a GPU
  // reset) and give it back later. three.js uploads the model again by itself, but the card
  // draws only when something changes: without this the canvas stayed empty until a touch.
  private _onContextRestored(): void {
    clearTimeout(this._contextTimer);
    this._contextTimer = undefined;
    this._contextLost = false;
    this._showRestoring(false);
    if (this._renderer) this._env.keepSunRoof();
    if (!this._renderer || !this._modelready) return;
    for (const light of this._shadowLights) {
      if (light.castShadow) {
        light.shadow.needsUpdate = true;
        light.userData.shadowStale = false;
      } else {
        light.shadow.needsUpdate = true; // its shadow map is gone too: drawn again when it casts one
      }
    }
    this._renderer.shadowMap.needsUpdate = true;
    this._render();
  }

  // The browser took the WebGL context away (three.js already keeps the browser from giving up on it
  // with preventDefault). If it doesn't come back in a few seconds, the card is built again: before,
  // it stayed black until the page was loaded again.
  private _onContextLost(): void {
    if (!this._renderer || !this._modelready) return;
    this._contextLost = true;
    this._showRestoring(true);
    clearTimeout(this._contextTimer);
    this._contextTimer = window.setTimeout(() => this._checkContext(), this._contextWaitMs);
  }

  // The card is shown again (or connected again, or the page is back) and its context is still lost:
  // no need to wait for the end of the time.
  private _checkContext(): void {
    if (!this._renderer || !this._modelready || !this._renderer.getContext().isContextLost()) return;
    // A card out of sight or a page in the background has no use for a new context: the next time
    // it is shown comes here again.
    if (this._isVisible === false || document.hidden) return;
    const now = Date.now();
    this._contextRebuilds = this._contextRebuilds.filter((t) => now - t < this._contextWindowMs);
    if (this._contextRebuilds.length >= CONTEXT_REBUILDS) {
      // Too many in a short time: try again when the oldest one is out of the window.
      clearTimeout(this._contextTimer);
      this._contextTimer = window.setTimeout(
        () => this._checkContext(),
        this._contextWindowMs - (now - this._contextRebuilds[0]) + 100,
      );
      return;
    }
    this._contextRebuilds.push(now);
    this._rebuildAfterContextLoss();
  }

  // rerender() with the camera and the levels where they were.
  private _rebuildAfterContextLoss(): void {
    console.warn('floor3d-card: the WebGL context was lost and has not come back: building the card again');
    const { camera_position: position, camera_target: target } = this._cameraView();
    this._keptView = {
      position: [position.x, position.y, position.z],
      target: [target.x, target.y, target.z],
      levels: (this._displaylevels || []).slice(),
    };
    this.rerender();
  }

  // A light line at the bottom of the card while the browser has taken the context away and the model
  // is not back yet (the wait, then the rebuild): in place of a black or empty card. Removed when the
  // context comes back or the model is drawn again.
  private _showRestoring(on: boolean): void {
    if (!on) {
      this._restoringEl?.remove();
      this._restoringEl = undefined;
      return;
    }
    if (!this._card || (this._restoringEl && this._card.contains(this._restoringEl))) return;
    const el = document.createElement('div');
    el.className = 'f3d-restoring';
    el.setAttribute('role', 'status');
    el.textContent = this._t('restoring');
    this._card.appendChild(el);
    this._restoringEl = el;
  }

  // The view of _keptView, once the model is back.
  private _restoreKeptView(): void {
    const kept = this._keptView;
    this._keptView = undefined;
    if (!kept) return;
    this._camera.position.set(kept.position[0], kept.position[1], kept.position[2]);
    this._controls.target.set(kept.target[0], kept.target[1], kept.target[2]);
    this._controls.update();
    this._updateNearPlane();
    this._applyLevels((i) => kept.levels[i] ?? true);
  }

  // Dashboard in edit mode: passed by Home Assistant (2024+), otherwise read from the page.
  private _isEditMode(): boolean {
    if (this._editorMode === 'live') return false; // as on the dashboard: no prompt with the name of the object
    if (this.editMode !== undefined) {
      return this.editMode;
    }
    const lovelace = getLovelace();
    return !!(lovelace && lovelace.editMode);
  }

  private _ispanel(): boolean {
    if (this.isPanel !== undefined) {
      return this.isPanel;
    }
    // Without isPanel from Home Assistant (in the other views it doesn't pass it): the panel view in
    // the page structure.

    let root: any = document.querySelector('home-assistant');
    root = root && root.shadowRoot;
    root = root && root.querySelector('home-assistant-main');
    root = root && root.shadowRoot;
    root = root && root.querySelector('app-drawer-layout partial-panel-resolver, ha-drawer partial-panel-resolver');
    root = (root && root.shadowRoot) || root;
    root = root && root.querySelector('ha-panel-lovelace');
    root = (root && root.shadowRoot) || root;
    root = root && root.querySelector('hui-root');
    root = (root && root.shadowRoot) || root;
    root = root && root.querySelector('hui-view');

    const panel: [] = root && root.getElementsByTagName('HUI-PANEL-VIEW');

    if (panel) {
      if (panel.length == 0) {
        return false;
      } else {
        return true;
      }
    } else {
      return false;
    }
  }

  private _issidebar(): boolean {
    let root: any = document.querySelector('home-assistant');
    root = root && root.shadowRoot;
    root = root && root.querySelector('home-assistant-main');
    root = root && root.shadowRoot;
    root = root && root.querySelector('app-drawer-layout partial-panel-resolver, ha-drawer partial-panel-resolver');
    root = (root && root.shadowRoot) || root;
    root = root && root.querySelector('ha-panel-lovelace');
    root = (root && root.shadowRoot) || root;
    root = root && root.querySelector('hui-root');
    root = (root && root.shadowRoot) || root;
    root = root && root.querySelector('hui-view');

    const sidebar: [] = root && root.getElementsByTagName('HUI-SIDEBAR-VIEW');

    if (sidebar) {
      if (sidebar.length == 0) {
        return false;
      } else {
        return true;
      }
    } else {
      return false;
    }
  }

  getCardSize(): number {
    if (this._renderer) {
      return 10;
    } else {
      return 10;
    }
  }

  firstUpdated(): void {
    //called after the model has been loaded into the Renderer and first render

    this._card = this.shadowRoot.getElementById(this._card_id);
    if (this._card) {
      if (!this._content) {
        this._content = document.createElement('div');
        this._content.style.width = '100%';
        this._content.style.height = '100%';
        this._content.style.alignContent = 'center';
        this._card.appendChild(this._content);
      }

      if (!this._ispanel()) {
        const show_header = this._config.header ? this._config.header : 'yes';

        if (show_header == 'yes') {
          (this._card as any).header = this._config.name ? this._config.name : 'Floor 3d';
        } else {
          (this._card as any).header = '';
        }
      }

      // A new preview while a simulation is on: it got its states before it was in the page.
      if (previewState.simulation) this._simulate();
      if (this._content && !this._renderer) {
        if (this._isEditorPreview() && previewState.paused) this._showPausedPreview();
        else this.display3dmodel();
      }

      if (!this._zoommenu) {
        this._zoommenu = document.createElement('div');
        this._zoommenu.style.position = 'absolute';
        this._zoommenu.style.top = '10px';
        this._zoommenu.style.right = '10px';
        this._zoommenu.style.zIndex = '1000';
        this._zoommenu.style.display = 'flex';
        this._zoommenu.style.gap = '6px';
        this._zoommenu.style.flexWrap = 'wrap';
        this._zoommenu.style.justifyContent = 'flex-end';
        this._card.appendChild(this._zoommenu);
      }
    }
  }

  private _render(): void {
    //render the model
    this._updateNearPlane(); // also when what is around the house has just been loaded
    this._env.aimTorch();
    this._draw();
    this._cameras.placePins();
    this._markers.place();
  }

  private _draw(): void {
    this._small.update();
    this._extras.update();
    if (!this._panel) {
      this._renderer.render(this._scene, this._camera);
      return;
    }
    const start = performance.now();
    this._renderer.render(this._scene, this._camera);
    this._panel.drawn(performance.now() - start);
  }

  // show_performance and adaptive_quality: how long the frames take, for the panel that shows it and for the
  // steps of the quality. A model that is loaded again starts from the quality of the configuration.
  private _initPerformance(): void {
    this._panel?.remove();
    this._panel = undefined;
    this._meter = undefined;
    this._lastDrawn = undefined;
    this._pace = switchOn(this._config, 'adaptive_quality', false) ? newPace() : undefined;
    if (!switchOn(this._config, 'show_performance', false)) return;
    this._meter = new FrameMeter();
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const card = this;
    this._panel = new PerformancePanel(
      {
        get card() {
          return card._card;
        },
        get renderer() {
          return card._renderer;
        },
        get shadows() {
          const casting = card._renderer.shadowMap.enabled ? card._shadowLights.filter((l) => l.castShadow) : [];
          const sun = casting.includes(card._env.sun);
          return { lamps: casting.length - (sun ? 1 : 0), sun };
        },
        get quality() {
          return card._pace && { step: card._pace.step, last: card._steps.length - 1 };
        },
        language: () => card._language(),
        t: (key, vars) => card._t(key, vars),
      },
      this._meter,
    );
  }

  // The loop is about to draw a frame: the one before it was on the screen until now.
  // limits: the least times the card itself leaves between two frames.
  private _measureLoop(now: number, limits: number[]): void {
    if (this._lastDrawn !== undefined) {
      this._meter?.add(now, now - this._lastDrawn);
      this._adapt(now - this._lastDrawn, dueFrame(limits, this._screen.interval));
    }
    this._lastDrawn = now;
  }

  // A frame drawn without the loop (the view turned by hand): how long it took is the time to the next
  // frame of the page, in which nothing is drawn for this.
  private _measureFrame(start: number): void {
    const pauses = this._pauses;
    requestAnimationFrame((time) => {
      if (pauses !== this._pauses) return; // the page was in the background, or the card away
      this._meter?.add(time, time - start);
      // Only frame after frame: a single one, for a change of state, says nothing about the speed.
      const follows = this._lastMeasured !== undefined && start - this._lastMeasured < FOLLOWING_MS;
      this._lastMeasured = time;
      if (!this._pace || !this._modelready) return;
      if (!follows) this._pace = pausePace(this._pace);
      else if (this._adapt(time - start, 0)) this._render();
    });
  }

  // The movement starts again after a pause.
  private _breakFrames(): void {
    this._pauses++;
    this._screen.pause();
    this._lastDrawn = undefined;
    this._lastMeasured = undefined;
    if (this._pace) this._pace = pausePace(this._pace);
  }

  // adaptive_quality: a frame took ms and was due in so many (dueFrame). True when the quality changed: the
  // canvas must be drawn in the same task, as a new resolution empties it.
  private _adapt(ms: number, due: number): boolean {
    if (!this._pace) return false;
    const before = this._pace.step;
    this._updateSteps();
    this._pace = nextPace(this._pace, ms, due, this._steps.length - 1);
    if (this._pace.step === before) return false;
    const { ratio } = this._steps[this._pace.step];
    if (ratio !== this._renderer.getPixelRatio()) this._renderer.setPixelRatio(ratio);
    this._extras.show(this._steps[this._pace.step].extras !== false);
    this._pickShadows();
    return true;
  }

  // The steps go down from what the configuration asks for. The lamps are those that would cast a shadow
  // without them: with extralightmode they change as the lamps are switched, and the steps with them.
  private _updateSteps(): void {
    const lamps = this._renderer.shadowMap.enabled ? this._shadowLamps().length : 0;
    const top: QualityStep = { ratio: this._topRatio, lamps };
    if (this._extras.on) top.extras = true;
    this._steps = qualitySteps(top, !this._fixedCanvas);
    const last = this._steps.length - 1;
    if (this._pace.step > last) this._pace = { ...this._pace, step: last };
  }

  // The lamps that cast a shadow as the configuration and the GPU allow: those that are on first, in the
  // order of the configuration.
  private _shadowLamps(): ShadowLight[] {
    const sun = this._env.sun;
    const lamps = this._shadowLights.filter((l) => l !== sun);
    const on = lamps.filter((l) => l.intensity > 0);
    const off = this._config.extralightmode == 'yes' ? [] : lamps.filter((l) => l.intensity <= 0);
    return on.concat(off).slice(0, Math.max(0, this._shadowBudget() - (sun && sun.castShadow ? 1 : 0)));
  }

  // The lamps that cast a shadow at this step of adaptive_quality.
  private _pickShadows(): void {
    this._updateSteps();
    const casting = this._shadowLamps().slice(0, this._steps[this._pace.step].lamps);
    this._shadowLights.forEach((light) => {
      const cast = casting.includes(light);
      if (light === this._env.sun || cast === light.castShadow) return;
      light.castShadow = cast;
      if (cast) this._redrawShadow(light);
    });
    // What moved while a lamp cast no shadow is waiting for it.
    this._renderer.shadowMap.needsUpdate = true;
  }

  // Objects of the model under a point of the screen (client coordinates), nearest first. Hidden
  // objects and those you see through are not in the way (opaqueHit); glass: true keeps the second,
  // for the picker of the editor.
  private _getintersect(clientX: number, clientY: number, glass = false): THREE.Intersection[] {
    if (!this._renderer || !this._camera || clientX === undefined || clientY === undefined) return [];
    const rect = this._renderer.domElement.getBoundingClientRect();
    if (!rect.width || !rect.height) return [];
    const mouse = new THREE.Vector2(
      ((clientX - rect.left) / rect.width) * 2 - 1,
      -((clientY - rect.top) / rect.height) * 2 + 1,
    );
    const raycaster = new THREE.Raycaster();
    raycaster.layers.enable(SMALL_LAYER); // hide_small_objects: a hidden object is still there for a tap
    raycaster.setFromCamera(mouse, this._camera);
    // A faded wall lets the tap through, to what is behind it.
    return raycaster
      .intersectObjects(this._raycasting, false)
      .filter((hit) => !hit.object.userData.f3dFaded && opaqueHit(hit, glass));
  }

  private _addInputListeners(): void {
    const el = this._content;
    el.addEventListener('pointerdown', this._iconPressListener, true);
    el.addEventListener('pointermove', this._iconDragListener, true);
    el.addEventListener('pointerdown', this._pointerDownListener);
    el.addEventListener('pointermove', this._pointerMoveListener);
    el.addEventListener('pointerleave', this._pointerLeaveListener);
    el.addEventListener('pointerup', this._pointerUpListener);
    el.addEventListener('pointercancel', this._pointerCancelListener);
    el.addEventListener('keydown', this._performActionListener);
    // With click on, a double click would toggle a light three times (two taps and the double click).
    if (this._config.click != 'yes') {
      el.addEventListener('dblclick', this._performActionListener);
    }
  }

  private _removeInputListeners(): void {
    const el = this._content;
    if (!el) return;
    el.removeEventListener('pointerdown', this._iconPressListener, true);
    el.removeEventListener('pointermove', this._iconDragListener, true);
    el.removeEventListener('pointerdown', this._pointerDownListener);
    el.removeEventListener('pointermove', this._pointerMoveListener);
    el.removeEventListener('pointerleave', this._pointerLeaveListener);
    this._names.hide();
    el.removeEventListener('pointerup', this._pointerUpListener);
    el.removeEventListener('pointercancel', this._pointerCancelListener);
    el.removeEventListener('keydown', this._performActionListener);
    el.removeEventListener('dblclick', this._performActionListener);
    this._cancelTap();
    this._clearPendingTap();
  }

  // The icons of the cameras and the markers are over the model, from far away in the middle of it: a tap is
  // for the icon, but a finger that moves on is for the view, as anywhere else. The camera controls take it
  // from there, and the canvas captures the pointer, so the icon gets no click.
  private _iconPressListener = (e: PointerEvent): void => {
    const icon = (e.target as Element)?.closest?.('.f3d-pin, .f3d-marker');
    if (icon) this._iconPresses.set(e.pointerId, { x: e.clientX, y: e.clientY });
    else this._iconPresses.delete(e.pointerId);
  };

  private _iconDragListener = (e: PointerEvent): void => {
    const start = this._iconPresses.get(e.pointerId);
    if (!start) return;
    if (!e.buttons)
      this._iconPresses.delete(e.pointerId); // let go meanwhile
    else if (Math.hypot(e.clientX - start.x, e.clientY - start.y) > 10) {
      this._iconPresses.delete(e.pointerId);
      const { pointerId, pointerType, isPrimary, clientX, clientY, buttons, ctrlKey, metaKey, shiftKey } = e;
      const press = { pointerId, pointerType, isPrimary, clientX, clientY, buttons, ctrlKey, metaKey, shiftKey };
      // The controls capture only the first finger: without this the end of a second one, cancelled by the
      // system, would go to the icon, and the controls would wait for it for ever.
      this._renderer.domElement.setPointerCapture(pointerId);
      // Not bubbling: for the card it is not the beginning of a tap.
      this._renderer.domElement.dispatchEvent(new PointerEvent('pointerdown', { ...press, button: 0 }));
    }
  };

  // Touch and mouse alike: a press that neither moves nor lasts is a tap, one held still is a long
  // press, anything else (rotating, panning, pinching) belongs to the camera controls.
  private _onPointerDown(e: PointerEvent): void {
    this._cancelTap();
    // show_object_names: Alt + click copies the name of the object, and is not a tap on it.
    if (this._names.altClick(e)) return;
    if (!e.isPrimary || (e.pointerType == 'mouse' && e.button != 0)) return;
    this._tapRadius = e.pointerType == 'mouse' ? TAP_RADIUS.mouse : TAP_RADIUS.touch;
    this._tap = { id: e.pointerId, x: e.clientX, y: e.clientY, t: performance.now(), long: false };
    this._longpressTimeout = setTimeout(() => this._onLongPress(), 550);
  }

  private _onPointerMove(e: PointerEvent): void {
    this._names.move(e);
    if (!this._tap) return;
    if (!e.isPrimary) {
      this._cancelTap(); // second finger: pinch
    } else if (e.pointerId == this._tap.id && Math.hypot(e.clientX - this._tap.x, e.clientY - this._tap.y) > 10) {
      this._cancelTap();
    }
  }

  private _onPointerUp(e: PointerEvent): void {
    const tap = this._tap;
    if (!tap || e.pointerId != tap.id) return;
    this._cancelTap();
    if (this._tapsForEditor) {
      // Picking objects for the card editor: the object goes to the editor, no action runs.
      const hit = this._getintersect(tap.x, tap.y, true).find((i) => i.object.name);
      if (!tap.long && hit) this._toEditor({ picked: hit.object.name, ...this._pickedPoint(hit) });
      return;
    }
    if (tap.long || performance.now() - tap.t >= 500) return;
    const intersects = this._nearLight(this._getintersect(tap.x, tap.y), tap.x, tap.y);
    const entity = this._entityAt(intersects);
    // With click: yes, an object with a tap_action or a double_tap_action runs its own taps.
    if (entity && this._hasOwnTap(entity)) this._ownTap(entity, intersects);
    else if (this._config.click == 'yes' || this._selectionModeEnabled) this._firEvent(intersects);
  }

  // A lamp is a few pixels wide on a phone: a tap that is not on an object that answers to it goes to the
  // nearest lamp within the size of a finger, unless something nearer to the camera hides that lamp.
  private _nearLight(intersects: THREE.Intersection[], x: number, y: number): THREE.Intersection[] {
    if (this._config.click != 'yes' || this._selectionModeEnabled || !this._camera) return intersects;
    const direct = this._entityAt(intersects);
    if (direct && (TAPPED_TYPES.includes(direct.type3d) || this._hasOwnTap(direct))) return intersects;
    const rect = this._renderer.domElement.getBoundingClientRect();
    const v = new THREE.Vector3();
    const found: { object: THREE.Object3D; point: THREE.Vector3; px: number }[] = [];
    this._config.entities.forEach((entity, i) => {
      if (entity.type3d != 'light' || !this._object_ids[i]) return;
      this._object_ids[i].objects.forEach(({ object_id }) => {
        const object = this._raycasting.find((o) => o.name === object_id) as THREE.Mesh;
        for (let o: THREE.Object3D = object; o; o = o.parent) if (!o.visible) return;
        const shape = object && object.geometry && object.geometry.attributes.position;
        if (!shape) return;
        // The point of the edges of its shape nearest to the tap on the screen. Its box would not do: that of
        // a chandelier close to the camera holds half the screen; nor its corners: a strip has them only at its ends.
        let best: { point: THREE.Vector3; px: number } | undefined;
        const index = object.geometry.index;
        const count = index ? index.count : shape.count;
        const every = 3 * Math.max(1, Math.floor(count / 3 / 1000));
        for (let k = 0; k + 2 < count; k += every) {
          const corners = [k, k + 1, k + 2].map((n) => {
            const at = new THREE.Vector3().fromBufferAttribute(shape, index ? index.getX(n) : n);
            const p = v.copy(at.applyMatrix4(object.matrixWorld)).applyMatrix4(this._camera.matrixWorldInverse);
            // Not behind the camera: z once projected doesn't tell, with a reversed depth buffer.
            const seen = p.z < -this._camera.near;
            p.applyMatrix4(this._camera.projectionMatrix);
            return {
              at,
              seen,
              x: ((p.x + 1) / 2) * rect.width + rect.left,
              y: ((1 - p.y) / 2) * rect.height + rect.top,
            };
          });
          if (corners.some((c) => !c.seen)) continue;
          corners.forEach((a, n) => {
            const b = corners[(n + 1) % 3];
            const [dx, dy] = [b.x - a.x, b.y - a.y];
            const t = THREE.MathUtils.clamp(((x - a.x) * dx + (y - a.y) * dy) / (dx * dx + dy * dy || 1), 0, 1);
            const px = Math.hypot(a.x + t * dx - x, a.y + t * dy - y);
            if (px <= this._tapRadius && (!best || px < best.px)) best = { point: a.at.clone().lerp(b.at, t), px };
          });
        }
        if (best) found.push({ object, ...best });
      });
    });
    found.sort((a, b) => a.px - b.px);
    for (const { object, point } of found) {
      const p = point.clone().project(this._camera);
      const first = this._getintersect(
        rect.left + ((p.x + 1) / 2) * rect.width,
        rect.top + ((1 - p.y) / 2) * rect.height,
      )[0];
      const distance = point.distanceTo(this._camera.position);
      if (first && first.object !== object && first.distance < distance - LAMP_BEHIND) continue; // hidden: a wall, a roof
      return [{ object, distance, point } as THREE.Intersection, ...intersects];
    }
    return intersects;
  }

  // The entity of the first object under the tap, unless the editor is selecting objects.
  private _entityAt(intersects: THREE.Intersection[]): EntityConfig | undefined {
    if (this._selectionModeEnabled || intersects.length == 0 || intersects[0].object.name == '') return undefined;
    const i = this._entityIndexForObject(intersects[0].object.name);
    return i < 0 ? undefined : this._config.entities[i];
  }

  // The action of Home Assistant an entity has for a tap ('tap'), a long press ('hold') or a double tap
  // ('double_tap'): undefined when it has none, and then the card does what it always did.
  private _haAction(entity: EntityConfig, which: 'tap' | 'hold' | 'double_tap'): ActionConfig | undefined {
    const config: any = entity[(which + '_action') as 'tap_action'];
    return config && typeof config === 'object' && typeof config.action === 'string' ? config : undefined;
  }

  // Only with click: yes, like the other taps on the model; with click off the card does what 2.14 did.
  private _hasOwnTap(entity: EntityConfig): boolean {
    if (this._config.click != 'yes') return false;
    return !!(this._haAction(entity, 'tap') || this._haAction(entity, 'double_tap'));
  }

  // Home Assistant runs it (confirmation, navigation, a service with its data and target...), as it
  // does for its own cards. "none" does nothing.
  private _runHaAction(entity: EntityConfig, which: 'tap' | 'hold' | 'double_tap'): void {
    if (this._haAction(entity, which)?.action === 'none') return;
    const config: any = { entity: entity.entity };
    (['tap', 'hold', 'double_tap'] as const).forEach((kind) => {
      const action = this._haAction(entity, kind);
      if (action) config[kind + '_action'] = action;
    });
    fireEvent(this, 'hass-action', { config, action: which });
  }

  // A tap on an object that has a tap_action or a double_tap_action. With a double_tap_action the tap
  // waits DOUBLE_TAP_MS for a second one on the same object; without, it answers at once.
  private _ownTap(entity: EntityConfig, intersects: THREE.Intersection[]): void {
    const single = (): void => {
      this._pendingTap = undefined;
      if (this._haAction(entity, 'tap')) this._runHaAction(entity, 'tap');
      else if (this._config.click == 'yes') this._firEvent(intersects); // no tap_action: action, as before
    };
    if (!this._haAction(entity, 'double_tap')) {
      this._flushPendingTap();
      single();
      return;
    }
    if (this._pendingTap && this._pendingTap.entity === entity) {
      this._clearPendingTap();
      this._runHaAction(entity, 'double_tap');
      return;
    }
    this._flushPendingTap(); // the first tap of another object doesn't wait any longer
    this._pendingTap = { entity, timer: setTimeout(single, DOUBLE_TAP_MS), run: single };
  }

  private _clearPendingTap(): void {
    if (this._pendingTap) clearTimeout(this._pendingTap.timer);
    this._pendingTap = undefined;
  }

  // Runs now the tap that was waiting for a second one.
  private _flushPendingTap(): void {
    const pending = this._pendingTap;
    if (!pending) return;
    clearTimeout(pending.timer);
    pending.run();
  }

  private _onLongPress(): void {
    this._longpressTimeout = null;
    if (!this._tap || this._picking) return;
    this._tap.long = true;
    const { x, y } = this._tap;
    this._longPressEvent(this._nearLight(this._getintersect(x, y), x, y));
  }

  private _cancelTap(): void {
    if (this._longpressTimeout) {
      clearTimeout(this._longpressTimeout);
      this._longpressTimeout = null;
    }
    this._tap = null;
  }

  // Index of the first entity bound to an object of the model, or -1.
  private _entityIndexForObject(name: string): number {
    for (let i = 0; i < this._config.entities.length; i++) {
      const ids = this._object_ids[i];
      if (ids && ids.objects.some((o) => o.object_id == name)) return i;
    }
    return -1;
  }

  // Tap on the model (click: yes, or selection mode in the editor).
  private _firEvent(intersects: THREE.Intersection[]): void {
    if (intersects.length == 0 || intersects[0].object.name == '') return;
    if (this._selectionModeEnabled) {
      this._defaultaction(intersects);
      return;
    }
    const i = this._entityIndexForObject(intersects[0].object.name);
    if (i < 0) return;
    const entity = this._config.entities[i];
    switch (entity.action) {
      case 'more-info':
        fireEvent(this, 'hass-more-info', { entityId: entity.entity });
        break;
      case 'overlay':
        if (this._overlay) {
          this._setoverlaycontent(entity.entity);
        }
        break;
      case 'default':
      default:
        this._defaultaction(intersects);
    }
  }

  // Long press on an object: its long_press_action or, with click on, the details of the entity.
  private _longPressEvent(intersects: THREE.Intersection[]): void {
    if (intersects.length == 0 || intersects[0].object.name == '' || this._selectionModeEnabled) return;
    const i = this._entityIndexForObject(intersects[0].object.name);
    if (i < 0) return;
    const entity = this._config.entities[i];
    if (this._haAction(entity, 'hold')) {
      this._runHaAction(entity, 'hold');
      return;
    }
    const action = entity.long_press_action || (this._config.click == 'yes' ? 'more-info' : undefined);
    switch (action) {
      case 'more-info':
        forwardHaptic('medium');
        fireEvent(this, 'hass-more-info', { entityId: entity.entity });
        break;
      case 'overlay':
        if (this._overlay) {
          this._setoverlaycontent(entity.entity);
        }
        break;
      case 'default':
        this._defaultaction(intersects);
        break;
    }
  }

  private _setoverlaycontent(entity_id: string): void {
    this._overlay_entity = entity_id;
    const name = this._hass.states[entity_id].attributes['friendly_name']
      ? this._hass.states[entity_id].attributes['friendly_name']
      : entity_id;
    this._overlay.textContent = name + ': ' + this._hass.states[entity_id].state;
    this._overlay_state = this._hass.states[entity_id].state;
  }

  private _defaultaction(intersects: THREE.Intersection[]): void {
    if (intersects.length > 0 && intersects[0].object && intersects[0].object.name != '') {
      const objectName = intersects[0].object.name;

      if (this._isEditMode() && this._config.editModeNotifications != 'no') {
        window.prompt('Object:', objectName);
      }
      console.log('Object:', objectName);

      if (this._selectionModeEnabled) {
        // Color objects blue when we click them, so we can build a list of
        // rooms and walls to control a light
        const object: any = intersects[0].object;
        if (!this._selectedmaterial) {
          const newMaterial: any = new THREE.MeshStandardMaterial({ color: 0x7777ff });
          this._selectedmaterial = newMaterial;
        }
        if (!this._initialobjectmaterials[objectName]) {
          this._initialobjectmaterials[objectName] = object.material;
        }
        if (this._selectedobjects.includes(objectName)) {
          this._selectedobjects = this._selectedobjects.filter((e) => e !== objectName);
          object.material = this._initialobjectmaterials[objectName];
        } else {
          this._selectedobjects.push(objectName);
          object.material = this._selectedmaterial;
        }
        this._selectedobjects = this._selectedobjects.sort();
        console.log('Selected object IDs:', this._selectedobjects);
        this._render();
        render(this._getSelectionBar(), this._selectionbar);
        return;
      }

      this._config.entities.forEach((entity, i) => {
        const details = ['camera', 'climate', 'alarm'].includes(entity.type3d); // the tap opens the entity
        if (entity.type3d == 'light' || entity.type3d == 'gesture' || details) {
          for (let j = 0; this._object_ids[i] && j < this._object_ids[i].objects.length; j++) {
            if (this._object_ids[i].objects[j].object_id == intersects[0].object.name) {
              if (entity.type3d == 'light') {
                forwardHaptic('light');
                this._hass.callService(entity.entity.split('.')[0], 'toggle', {
                  entity_id: entity.entity,
                });
              } else if (entity.type3d == 'gesture') {
                const { domain, service, data, target } = entity.gesture;
                const serviceData = { entity_id: entity.entity, ...(isObject(data) ? data : {}) };
                if (isObject(target) && Object.keys(target).length) {
                  this._hass.callService(domain, service, serviceData, target);
                } else {
                  this._hass.callService(domain, service, serviceData);
                }
              } else if (details) {
                // A camera shows its picture; a thermostat its temperature, to change it.
                fireEvent(this, 'hass-more-info', { entityId: entity.entity });
              }
              break;
            }
          }
        }
      });
    } else {
      const cameraData =
        'camera_position: { x: ' +
        this._camera.position.x +
        ', y: ' +
        this._camera.position.y +
        ', z: ' +
        this._camera.position.z +
        ' }\n' +
        'camera_rotate: { x: ' +
        this._camera.rotation.x +
        ', y: ' +
        this._camera.rotation.y +
        ', z: ' +
        this._camera.rotation.z +
        ' }\n' +
        'camera_target: { x: ' +
        this._controls.target.x +
        ', y: ' +
        this._controls.target.y +
        ', z: ' +
        this._controls.target.z +
        ' }';
      if (this._isEditMode() && this._config.editModeNotifications != 'no') {
        window.prompt('YAML:', cameraData);
      }
      console.log('YAML:', cameraData);
    }
  }

  // Double click (with click off) and keys: a key has no position, so it only logs the camera.
  private _performAction(e: any): void {
    if (this._tapsForEditor) return;
    const intersects = e && e.clientX !== undefined ? this._getintersect(e.clientX, e.clientY) : [];
    // An object with its own taps (tap_action, double_tap_action) runs those, not the action of its type.
    const entity = this._entityAt(intersects);
    if (entity && this._hasOwnTap(entity)) return;
    this._defaultaction(intersects);
  }

  // A model file that doesn't load (wrong path or name), or an error while it is set up: the loaders
  // report both here. The error used to be thrown again without its message.
  private _loadError(file: string): (error: any) => void {
    return (error: any): void => {
      console.error('floor3d-card: cannot load ' + file + ': ' + ((error && error.message) || error));
      this._showLoadError(file, error);
    };
  }

  // --- Editor (only the card in the preview of the card editor listens) ---------------------------

  private _toEditor(detail: any): void {
    if (!this._isEditorPreview()) return;
    window.dispatchEvent(new CustomEvent(PREVIEW_EVENT, { detail }));
  }

  // The card next to the card editor. Home Assistant sets preview on it, but also on every card of
  // the dashboard in edit mode (hui-view: element.preview = lovelace.editMode): those are inside a
  // view or a section, and must not answer the editor (they did, and "Use the current view" could
  // take the camera of the card behind the dialog) nor stay paused (after Save, the dashboard showed
  // "Preview paused"). Once disconnected, the answer of the last time it was connected.
  private _isEditorPreview(): boolean {
    if (!this.preview) return false;
    if (!this.isConnected) return !!this._wasEditorPreview;
    let node: any = this.parentNode || (this.getRootNode() as any).host;
    while (node) {
      if (DASHBOARD_TAGS.includes(node.nodeName)) {
        this._wasEditorPreview = false;
        return false;
      }
      node = node.parentNode || node.host;
    }
    this._wasEditorPreview = true;
    return true;
  }

  // The mode of the editor (preview.ts), for its preview only: undefined for any other card.
  private get _editorMode(): PreviewMode | undefined {
    return previewState.mode && this._isEditorPreview() ? previewState.mode : undefined;
  }

  // A tap on the model picks an object for the editor: a field of it waits for one (_pickMode), or the
  // editor is in Configure, where a tap opens the entity of the object. Nothing is asked of Home
  // Assistant then, neither by the model nor by the boxes and the icons.
  private get _picking(): boolean {
    return this._pickMode || this._editorMode === 'configure';
  }

  // Where a tap on the model goes: with selectionMode on, in Configure too, it lists the object as
  // always (its button in the card turns it off).
  private get _tapsForEditor(): boolean {
    return this._pickMode || (this._picking && !this._selectionModeEnabled);
  }

  private _applyPicking(): void {
    const picking = this._picking;
    if (!picking) this._names.hide();
    if (picking) this._clearPendingTap(); // a tap waiting for a second one runs nothing any more
    if (this._renderer)
      this._renderer.domElement.style.cursor = this._pickMode ? 'crosshair' : picking ? 'pointer' : '';
    // The icons of the cameras and the markers let the taps through to the model.
    this._cameras.setPicking(picking);
    this._markers.setPicking(picking);
  }

  // The simulation of the editor started, changed or ended (previewState.simulation): the states are
  // read again as when Home Assistant sends new ones, so that what moves moves, and at the end they
  // are the real ones of that moment.
  private _simulate(): void {
    this._simulationNotice?.remove();
    this._simulationNotice = undefined;
    if (previewState.simulation && this._card && this._isEditorPreview()) {
      this._simulationNotice = previewState.simulation.notice();
      this._card.appendChild(this._simulationNotice);
    }
    if (!this._realHass || !this._states) return;
    if (!this._modelready) {
      this._states = null; // still loading: the model starts from these states
    } else {
      if (!this._isVisible) this._openings.settle();
      // A light whose real state says no brightness or colour would keep the simulated ones, and the label
      // of a room an attribute, which it reads only when the state changes.
      this._hass = this._withSimulation(this._realHass);
      this._lamps.prepare();
      this._config.entities.forEach((entity, i) => {
        if (entity.type3d == 'light' || entity.type3d == 'room') this._states[i] = undefined;
      });
    }
    this.hass = this._realHass;
  }

  private _withSimulation(hass: HomeAssistant): HomeAssistant {
    return previewState.simulation && this._isEditorPreview() ? previewState.simulation.hass(hass) : hass;
  }

  private _onEditor(detail: any): void {
    if (!detail || !this._isEditorPreview()) return;
    if (detail.request === 'objects' && this._modelready) {
      this._toEditor({ objects: this._modelObjectNames(), model: modelOf(this._config) });
      if (this._shadowStatus) this._toEditor({ shadows: this._shadowStatus });
    }
    if (detail.request === 'camera') {
      // A paused preview has no camera: where the camera of the last live preview was.
      if (this._camera && this._controls) this._toEditor({ camera: this._cameraView() });
      else if (previewState.camera) this._toEditor({ camera: previewState.camera.view });
    }
    if ('pick' in detail) {
      this._pickMode = !!detail.pick;
      this._applyPicking();
    }
    if ('mode' in detail) this._applyPicking();
    if ('simulation' in detail) this._simulate();
    if ('highlight' in detail) this._setHighlight(detail.highlight || []);
    if (detail.request === 'snapshot') {
      // The preview is being paused: its picture stays on show in the cards created meanwhile.
      previewState.image = undefined;
      if (this._renderer && this._modelready) this._snapshot();
    }
    // The reload button loads the model from its files again (a model exported again).
    if (detail.request === 'reload') forgetModels();
    if (detail.request === 'reload' && this._renderer) {
      this.rerender();
    } else if (['reload', 'live', 'resume'].includes(detail.request) && this._pausedEl) {
      // The model, in place of the picture: to pick an object while the preview stays paused
      // (live), or because the pause ended (resume, reload).
      this._pausedEl.remove();
      this._pausedEl = undefined;
      this.display3dmodel();
    }
  }

  // The point of the model that was tapped, to place a camera there, and its level when the model has
  // more than one.
  private _pickedPoint(hit: THREE.Intersection): { point: number[]; level?: number } {
    this._bboxmodel.updateMatrixWorld(true);
    const p = this._bboxmodel.worldToLocal(hit.point.clone());
    const levels = (this._levels || []).filter((level) => level).length;
    const level = hit.object.userData ? hit.object.userData.level : undefined;
    return {
      point: [p.x, p.y, p.z].map((n) => Math.round(n)),
      ...(levels > 1 && level !== undefined ? { level } : {}),
    };
  }

  // The picture of the preview, kept for the cards created while it is paused.
  private _snapshot(): void {
    try {
      this._render(); // the drawing buffer can be read only in the task that draws it
      previewState.image = this._renderer.domElement.toDataURL('image/jpeg', 0.85);
    } catch {
      previewState.image = undefined;
    }
  }

  // Where the camera is, as the initial view and the views write it.
  private _cameraView(): { camera_position: any; camera_target: any; camera_rotate: any } {
    const { position, rotation } = this._camera;
    const target = this._controls.target;
    return {
      camera_position: { x: position.x, y: position.y, z: position.z },
      camera_target: { x: target.x, y: target.y, z: target.z },
      camera_rotate: { x: rotation.x, y: rotation.y, z: rotation.z },
    };
  }

  // The model and the initial view a remembered camera is for (see _rememberCamera).
  private _cameraKey(): string {
    const c = this._config;
    return JSON.stringify([c.path, c.objfile, c.camera_position, c.camera_target, c.camera_rotate]);
  }

  // The preview remembers where its camera is: Home Assistant creates the preview again at every
  // change of the configuration, and the new one went back to the initial view, so zoom and camera
  // had to be set again after each change (or each object picked). See _restoreCamera.
  private _rememberCamera(): void {
    if (!this._camera || !this._controls || !this._modelready || !this._isEditorPreview()) return;
    previewState.camera = { key: this._cameraKey(), view: this._cameraView() };
  }

  // A new preview goes back to the camera of the previous one, unless the initial view or the model
  // changed (then it shows the new initial view, as "Use the current view" does).
  private _restoreCamera(): void {
    const remembered = previewState.camera;
    if (!remembered || remembered.key !== this._cameraKey() || !this._isEditorPreview()) return;
    const { camera_position: p, camera_target: t } = remembered.view;
    this._camera.position.set(p.x, p.y, p.z);
    this._controls.target.set(t.x, t.y, t.z);
    this._controls.update();
    this._updateNearPlane();
  }

  // The preview of the card editor while it is paused (see preview.ts): the last picture of the
  // preview, or an empty box, with a label; the model loads when the editor asks for a reload.
  private _showPausedPreview(): void {
    const box = document.createElement('div');
    box.style.cssText = 'position: relative; width: 100%; min-height: 200px;';
    box.style.background =
      this._config.backgroundColor == 'sky' ? this._env.skyBackground() : this._config.backgroundColor || '#aaaaaa';
    if (previewState.image) {
      const img = document.createElement('img');
      img.src = previewState.image;
      img.alt = '';
      img.style.cssText = 'display: block; width: 100%;';
      box.appendChild(img);
    }
    const label = document.createElement('div');
    label.textContent = this._t('preview_paused');
    label.style.cssText =
      'position: absolute; top: 10px; left: 10px; padding: 6px 10px; border-radius: 8px; font-size: 14px;' +
      ' background: rgba(0, 0, 0, 0.55); color: white; border: 1px solid rgba(255, 255, 255, 0.6);';
    box.appendChild(label);
    this._content.appendChild(box);
    this._pausedEl = box;
    // The editor may be picking objects (those of a group, one tap after the other): it asks then
    // for the model.
    this._toEditor({ paused: true });
  }

  // An entity with objects of the model to act on (see createObjectGroupConfigArray): those without
  // are left out, the others go on. A tracker draws its own marker and needs none.
  private _hasObjects(entity: EntityConfig, i: number): boolean {
    return entity.type3d == 'tracker' || !!(this._object_ids[i] && this._object_ids[i].objects.length);
  }

  // Names of the objects of the model (without the level prefix), for the object menus of the editor.
  // Object ids with * (Lamp_*) become the objects of the model they match, as for an object group.
  // One that matches nothing stays as it is: the entity is then left out as for a missing object.
  private _expandObjectPatterns(): void {
    const names = this._modelObjectNames();
    (this._object_ids || []).forEach((item) => {
      if (!item.objects.some((o) => objectPattern(o.object_id))) return;
      item.objects = item.objects.flatMap((o) => {
        if (!objectPattern(o.object_id)) return [o];
        const found = matchObjects(o.object_id, names);
        if (found.length === 0) {
          console.warn('floor3d-card: no object of the model matches <' + o.object_id + '> (' + item.entity + ')');
          return [o];
        }
        return found.map((object_id) => ({ ...o, object_id }));
      });
    });
  }

  // An object of the scene by its name, for the state changes and the frames of an alarm: a search of
  // the scene goes through every object of the model, thousands in a model of Sweet Home 3D. An
  // object found is kept while it is still in the scene with that name; a name not found is searched
  // again every time, as its object may be added later (the light of a lamp, the box of a room).
  private _object(name: string): THREE.Object3D | undefined {
    // No name (an option left out, as the pane of a door): the names of three.js are strings, so the
    // search would find nothing.
    if (name === undefined || name === null) return undefined;
    const kept = this._found.get(name);
    if (kept && kept.name === name) {
      let root = kept;
      while (root.parent) root = root.parent;
      if (root === this._scene) return kept;
    }
    const found = this._scene.getObjectByName(name);
    if (found) this._found.set(name, found);
    else this._found.delete(name);
    return found;
  }

  private _modelObjectNames(): string[] {
    const names = new Set<string>();
    (this._raycastinglevels || []).forEach((level) => (level || []).forEach((o) => o.name && names.add(o.name)));
    return Array.from(names);
  }

  // The objects of the model that ids name: plain names, names with * and groups <name>.
  private _objectNamesFor(ids: string[]): string[] {
    const names = new Set<string>();
    const modelNames = this._modelObjectNames();
    const add = (id: string) => matchObjects(String(id), modelNames).forEach((name) => names.add(name));
    ids.forEach((id) => {
      const group = /^<(.*)>$/.exec(String(id));
      if (!group) add(id);
      else {
        const found = (this._config.object_groups || []).find((g) => g.object_group === group[1]);
        ((found && found.objects) || []).forEach((o) => add(o.object_id));
      }
    });
    return Array.from(names);
  }

  // A box around each object (a group <name> stands for its objects), drawn over everything.
  private _setHighlight(ids: string[], color: number | string = 0x03a9f4): void {
    if (!this._scene) return;
    this._highlightHelpers.forEach((helper) => {
      this._scene.remove(helper);
      (helper as THREE.BoxHelper).geometry.dispose();
      ((helper as THREE.BoxHelper).material as THREE.Material).dispose();
    });
    this._highlightHelpers = [];
    this._objectNamesFor(ids).forEach((name) => {
      const object = this._object(name);
      if (!object) return;
      const helper = new THREE.BoxHelper(object, color);
      const material = helper.material as THREE.LineBasicMaterial;
      material.depthTest = false;
      material.transparent = true;
      helper.renderOrder = 999;
      this._scene.add(helper);
      this._highlightHelpers.push(helper);
    });
    if (this._renderer && this._camera) this._render();
  }

  private _getZIndex(toCheck: any): string {
    let returnVal: string;

    if (toCheck == null) {
      returnVal = '0';
    }

    if (toCheck.parentNode == null) {
      return '0';
    }

    returnVal = getComputedStyle(toCheck).getPropertyValue('--dialog-z-index');
    if (returnVal == '') {
      returnVal = getComputedStyle(toCheck).getPropertyValue('z-index');
    }

    if (returnVal == '' || returnVal == 'auto') {
      if (toCheck.parentNode.constructor != null) {
        if (toCheck.parentNode.constructor.name == 'ShadowRoot') {
          return this._getZIndex(toCheck.parentNode.host);
        } else if (toCheck.parentNode.constructor.name == 'HTMLDocument') {
          return '0';
        } else {
          return this._getZIndex(toCheck.parentNode);
        }
      } else {
        returnVal = '0';
      }
    }
    return returnVal;
  }

  private _resizeCanvasDebounce(): void {
    window.clearTimeout(this._resizeTimeout);
    this._resizeTimeout = window.setTimeout(() => {
      this._resizeCanvas();
    }, 50);
  }

  private _resizeCanvas(): void {
    if (
      this._renderer.domElement.parentElement.clientWidth !== this._renderer.domElement.width ||
      this._renderer.domElement.parentElement.clientHeight !== this._renderer.domElement.height
    ) {
      this._camera.aspect =
        this._renderer.domElement.parentElement.clientWidth / this._renderer.domElement.parentElement.clientHeight;
      this._camera.updateProjectionMatrix();
      this._renderer.setSize(
        this._renderer.domElement.parentElement.clientWidth,
        this._renderer.domElement.parentElement.clientHeight,
        !this._issidebar(),
      );
      this._draw();
    }
    this._cameras.placePins();
    this._markers.place();
    this._boxes.place();
  }

  private _statewithtemplate(entity: EntityConfig): string {
    if (this._hass.states[entity.entity]) {
      let state = this._hass.states[entity.entity].state;
      // Simulated in the editor: on or open is what the lamp or the door shows, whatever the template
      // makes of the real states.
      if ((this._hass.states[entity.entity] as any).f3dSimulated && SIMULATED_TYPES.includes(entity.type3d))
        return state;

      if (entity.entity_template) {
        const trimmed = entity.entity_template.trim();

        if (trimmed.substring(0, 3) === '[[[' && trimmed.slice(-3) === ']]]' && trimmed.includes('$entity')) {
          // A numeric state is a number, as when it was pasted into the code ($entity > 25), and
          // '$entity' or "$entity" in quotes is still the text of the state.
          const code = trimmed.slice(3, -3).replace(/(['"])\$entity\1/g, '$f3dState');
          const value = state.trim() !== '' && !isNaN(Number(state)) ? Number(state) : state;
          try {
            state = runTemplate(value, state, code);
          } catch (error) {
            if (!this._templateErrors.has(entity.entity_template)) {
              this._templateErrors.add(entity.entity_template);
              console.warn('floor3d-card: entity_template of <' + entity.entity + '> failed: ' + error);
            }
          }
        }
      }
      return state;
    } else {
      return '';
    }
  }

  public set hass(hass: HomeAssistant) {
    try {
      //called by Home Assistant Lovelace when a change of state is detected in entities
      this._realHass = hass;
      hass = this._hass = this._withSimulation(hass);
      if (this._config.entities) {
        if (!this._states) {
          // The first states, or the states after a reload: the modules of the entity types read
          // theirs too.
          this._states = [];
          this._showers.reset();
          this._screens.reset();
          this._lamps.prepare();
          this._openings.prepare();
          this._texts.prepare();

          this._config.entities.forEach((entity) => {
            if (hass.states[entity.entity]) {
              this._states.push(this._statewithtemplate(entity));
            } else {
              console.warn('floor3d-card: entity <' + entity.entity + '> not found');
              // The states are read by the position of the entity in the config: keep them aligned.
              this._states.push('');
            }
          });
        }

        if (this._renderer && this._modelready) {
          let torerender = false;
          if (this._config.overlay) {
            if (this._config.overlay == 'yes') {
              if (this._overlay_entity) {
                if (this._overlay_state) {
                  if (this._overlay_state != hass.states[this._overlay_entity].state) {
                    this._setoverlaycontent(this._overlay_entity);
                  }
                }
              }
            }
          }
          this._config.entities.forEach((entity, i) => {
            if (hass.states[entity.entity] && this._hasObjects(entity, i)) {
              let state = this._statewithtemplate(entity);
              const handler = this._entityTypes[entity.type3d];
              if (handler && handler.refresh) {
                if (handler.refresh(entity, i, state)) torerender = true;
              } else if (this._states[i] !== state) {
                this._states[i] = state;
              }
            } else {
              if (!this._missingLogged) this._missingLogged = {};
              if (entity.entity && !this._missingLogged[entity.entity]) {
                this._missingLogged[entity.entity] = true;
                console.warn('floor3d-card: entity <' + entity.entity + '> not found');
              }
            }
          });
          this._env.update();
          this._weatherFx.update();
          this._roomFx.update();
          this._boxes.subscribeWeather();
          this._renderBoxes();
          this._updateStateColors();
          if (torerender) {
            this._render();
          }
        }
      }
    } catch (e) {
      console.error(e);
      throw new Error('Error in hass: ' + e);
    }
  }

  protected display3dmodel(): void {
    //load the model into the GL Renderer

    this._modelready = false;
    this._initPerformance();

    //create and initialize scene and camera

    this._scene = new THREE.Scene();
    this._found.clear();

    // The near plane follows the distance from the target (_updateNearPlane): 0.1 cm with a
    // standard depth buffer made coplanar surfaces flicker.
    this._camera = new THREE.PerspectiveCamera(45, 1, 5, 20000);

    // create and initialize renderer

    // The logarithmic depth buffer is costly on phones (no early depth test): it is off unless
    // log_depth: yes. Where EXT_clip_control exists a reversed depth buffer adds precision for free.
    const logDepth = this._config.log_depth == 'yes';
    this._renderer = new THREE.WebGLRenderer({
      antialias: true,
      alpha: true,
      logarithmicDepthBuffer: logDepth,
      reversedDepthBuffer: !logDepth && this._config.reversed_depth != 'no',
    });

    this._renderer.domElement.style.width = '100%';
    this._renderer.domElement.style.height = '100%';
    this._renderer.domElement.style.display = 'block';
    this._renderer.domElement.addEventListener('webglcontextrestored', this._contextRestoredListener);
    this._renderer.domElement.addEventListener('webglcontextlost', this._contextLostListener);

    // transparent: the card shows through; sky: a gradient behind the canvas that follows the sun.
    if (this._config.backgroundColor == 'transparent' || this._config.backgroundColor == 'sky') {
      this._renderer.setClearColor(0x000000, 0);
      this._env.updateSkyBackground(true);
    } else {
      this._scene.background = new THREE.Color(this._config.backgroundColor || '#aaaaaa');
    }

    // Colours in sRGB with light computed in linear space (three.js default since 0.152); the tone
    // mapping rolls off the highlights instead of clipping them.
    this._renderer.outputColorSpace = THREE.SRGBColorSpace;
    this._renderer.toneMapping = TONE_MAPPINGS[this._config.tone_mapping] ?? THREE.NeutralToneMapping;
    this._renderer.toneMappingExposure = this._num(this._config.exposure, 1);
    this._renderer.localClippingEnabled = true;

    if (!this._config.path || !this._config.objfile) {
      this._showNoModel();
      return;
    }
    let path = this._config.path;
    const lastChar = path.charAt(path.length - 1);
    if (lastChar == '.') {
      path = '';
    } else if (lastChar != '/') {
      path = path + '/';
    }

    let fileExt = this._config.objfile.split('?')[0].split('.').pop();

    this._showLoading(fileExt == 'obj' && this._config.mtlfile ? 'loading_materials' : 'loading_model');

    if (fileExt == 'obj') this._modeltype = ModelSource.OBJ;
    else if (fileExt == 'glb') this._modeltype = ModelSource.GLB;
    else return;
    void this._loadModel(path, fileExt);
  }

  // The model files, and what else changes how they load: the key of the model in the cache.
  private _modelKey(path: string): string {
    return [path, this._config.objfile, this._config.mtlfile || '', this._config.draco_decoder_path || ''].join('|');
  }

  // The model: a copy of the one a card being edited loaded a moment ago (model-cache.ts), else from
  // its files.
  private async _loadModel(path: string, fileExt: string): Promise<void> {
    const scene = this._scene;
    const cached = await takeModel(this._modelKey(path), path + this._config.objfile);
    if (scene !== this._scene) return; // the card was set up again meanwhile
    if (cached) {
      await this._showPreparing();
      if (scene === this._scene) this._onLoaded3DModel(cached, true);
      return;
    }
    if (fileExt == 'obj') {
      //waterfront format
      if (this._config.mtlfile && this._config.mtlfile != '') {
        const mtlLoader: MTLLoader = new MTLLoader();
        mtlLoader.setPath(path);
        const onError = this._loadError(path + this._config.mtlfile);
        mtlLoader.load(
          this._config.mtlfile,
          (materials) => scene === this._scene && this._onLoaded3DMaterials(materials, scene),
          (progress) => scene === this._scene && this._onLoadMaterialProgress(progress),
          (error) => scene === this._scene && onError(error),
        );
      } else {
        this._loadOBJ(path, scene);
      }
    } else {
      //glb format
      this._loadGLB(path, scene);
    }
  }

  // A .glb model, also one compressed with Draco or meshopt (glb.ts). The file is read first, and the
  // decoder it needs is loaded only then. A load whose scene is no longer the card's (the card was set
  // up again meanwhile, see rerender) ends without touching the new one: it would add its model to it
  // a second time.
  private _loadGLB(path: string, scene: THREE.Scene): void {
    const file = path + this._config.objfile;
    const failed = this._loadError(file);
    const onError = (error: any): void => {
      if (scene === this._scene) failed(error);
    };
    const fileLoader = new THREE.FileLoader();
    fileLoader.setResponseType('arraybuffer');
    fileLoader.load(
      file,
      async (data) => {
        try {
          await this._showPreparing();
          if (scene !== this._scene) return;
          const gltf = await parseGLB(data as ArrayBuffer, path, this._config.draco_decoder_path);
          if (scene === this._scene) this._onLoadedGLTF3DModel(gltf);
        } catch (error) {
          onError(error);
        }
      },
      (progress) => scene === this._scene && this._onloadedGLTF3DProgress(progress),
      onError,
    );
  }

  // An .obj model: read as text, then parsed once the loading screen says so (parsing a big OBJ takes
  // a while, and the screen used to stay at 100% meanwhile).
  private _loadOBJ(path: string, scene: THREE.Scene, materials?: MTLLoader.MaterialCreator): void {
    const file = path + this._config.objfile;
    const failed = this._loadError(file);
    const onError = (error: any): void => {
      if (scene === this._scene) failed(error);
    };
    new THREE.FileLoader().load(
      file,
      async (text) => {
        try {
          await this._showPreparing();
          if (scene !== this._scene) return;
          const objLoader = new OBJLoader();
          if (materials) objLoader.setMaterials(materials);
          this._onLoaded3DModel(objLoader.parse(text as string));
        } catch (error) {
          onError(error);
        }
      },
      (progress) => scene === this._scene && this._onLoadObjectProgress(progress),
      onError,
    );
  }

  // --- Loading screen: what the card is doing, a bar and the megabytes --------------------------

  private _loadingScreen(): HTMLElement {
    if (!this._loadingEl || !this._content.contains(this._loadingEl)) {
      const el = document.createElement('div');
      el.className = 'f3d-loading';
      el.innerHTML =
        '<svg class="f3d-icon" viewBox="0 0 24 24" aria-hidden="true"><path></path></svg>' +
        '<div class="f3d-title"></div><div class="f3d-bar"><div class="f3d-fill"></div></div><div class="f3d-detail"></div>';
      el.setAttribute('role', 'status');
      this._content.replaceChildren(el);
      this._loadingEl = el;
    }
    return this._loadingEl;
  }

  private _showLoading(step: string, progress?: ProgressEvent): void {
    if (!this._content || this._modelready) return;
    const el = this._loadingScreen();
    el.classList.remove('error');
    el.querySelector('path').setAttribute('d', mdiCubeOutline);
    el.querySelector('.f3d-title').textContent = this._t(step);
    // Without a Content-Length (a compressing proxy, for example) only the megabytes are known.
    const known = !!progress && progress.lengthComputable && progress.total > 0;
    const percent = known ? Math.min(100, (progress.loaded / progress.total) * 100) : 0;
    el.querySelector('.f3d-bar').classList.toggle('indeterminate', !known);
    (el.querySelector('.f3d-fill') as HTMLElement).style.width = known ? percent + '%' : '';
    const mb = (bytes: number): string =>
      (bytes / 1048576).toLocaleString(this._language(), { minimumFractionDigits: 1, maximumFractionDigits: 1 });
    el.querySelector('.f3d-detail').textContent = !progress
      ? ''
      : known
        ? Math.round(percent) + '% · ' + mb(progress.loaded) + ' / ' + mb(progress.total) + ' MB'
        : mb(progress.loaded) + ' MB';
  }

  // Before the long work on the model: the screen says so, and is drawn before that work starts.
  private async _showPreparing(): Promise<void> {
    this._showLoading('preparing');
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 100); // a hidden page draws no frames
      requestAnimationFrame(() =>
        setTimeout(() => {
          clearTimeout(timer);
          resolve();
        }, 0),
      );
    });
  }

  // A card without its model yet (just added from the card picker, or path or objfile left empty):
  // where to set it, in place of the loading screen.
  private _showNoModel(): void {
    if (!this._content) return;
    const el = this._loadingScreen();
    el.classList.remove('error');
    el.classList.add('setup');
    el.querySelector('path').setAttribute('d', mdiCubeOutline);
    el.querySelector('.f3d-title').textContent = this._t('no_model');
    el.querySelector('.f3d-detail').textContent = this._t('no_model_detail');
  }

  private _showLoadError(file: string, error: any): void {
    if (!this._content) return;
    const el = this._loadingScreen();
    el.classList.add('error');
    el.querySelector('path').setAttribute('d', mdiAlertCircleOutline);
    el.querySelector('.f3d-title').textContent = this._t('load_error');
    const reason = (error && error.message) || String(error || '');
    el.querySelector('.f3d-detail').textContent = file + (reason ? ': ' + reason : '');
  }

  private _onloadedGLTF3DProgress(_progress: ProgressEvent): void {
    this._showLoading('loading_model', _progress);
  }

  private _onLoadMaterialProgress(_progress: ProgressEvent): void {
    //progress function called at regular intervals during material loading process
    this._showLoading('loading_materials', _progress);
  }

  private _onLoadObjectProgress(_progress: ProgressEvent): void {
    //progress function called at regular intervals during object loading process
    this._showLoading('loading_model', _progress);
  }

  private _onLoadedGLTF3DModel(gltf: GLTF) {
    this._onLoaded3DModel(gltf.scene);
  }

  private _onLoaded3DModel(object: Object3D, cached = false): void {
    // Object Loaded Event: last root object passed to the function

    // A card being edited keeps a copy of the model as the file gave it, for the next preview.
    if (this.preview && !cached) {
      let path = this._config.path;
      if (!path.endsWith('/')) path += '/';
      void keepModel(this._modelKey(path), path + this._config.objfile, object);
    }

    this._initobjects(object);

    this._bboxmodel = new THREE.Object3D();

    this._levels.forEach((element) => {
      this._bboxmodel.add(element);
    });

    this._scene.add(this._bboxmodel);

    this._bboxmodel.updateMatrixWorld(true);

    // Shown only if setting up the model stops with an error; replaced by the model otherwise.
    this._showLoadError(this._config.objfile, this._t('setup_error'));

    if (this._config.show_axes) {
      if (this._config.show_axes == 'yes') {
        this._scene.add(new THREE.AxesHelper(300));
      }
    }

    if (this._config.shadow && this._config.shadow == 'yes') {
      // Shadow maps are redrawn only when something changes, and only for the lights that are on
      // (see _invalidateShadows). PCF with a radius gives the soft edges PCFSoftShadowMap gave.
      this._renderer.shadowMap.enabled = true;
      this._renderer.shadowMap.type = THREE.PCFShadowMap;
      this._renderer.shadowMap.autoUpdate = false;
    } else {
      this._renderer.shadowMap.enabled = false;
    }

    this._expandObjectPatterns();
    this._add3dObjects();

    if (this._content && this._renderer) {
      this._modelready = true;
      this._showRestoring(false);
      this._toEditor({ objects: this._modelObjectNames(), model: modelOf(this._config) });
      this._levelbar = document.createElement('div');
      this._zoombar = document.createElement('div');
      this._selectionbar = document.createElement('div');
      this._content.innerText = '';
      this._content.appendChild(this._levelbar);
      this._content.appendChild(this._zoombar);
      this._content.appendChild(this._selectionbar);
      this._content.appendChild(this._renderer.domElement);

      render(this._getSelectionBar(), this._selectionbar);

      this._addInputListeners();

      this._setCamera();
      this._texts.placeInfoSprites();

      this._controls = new OrbitControls(this._camera, this._renderer.domElement);

      // Phones report 3x or more: 9 times the pixels of 1x for a difference hard to see. With quality:
      // low, 1 (see pixelRatioLimit).
      this._topRatio = Math.min(window.devicePixelRatio || 1, pixelRatioLimit(this._config, this._lowQuality));
      this._renderer.setPixelRatio(this._topRatio);
      this._fixedCanvas = !!this._pace && this._issidebar();

      this._controls.maxPolarAngle = (0.85 * Math.PI) / 2;
      // camera_pan: ground. Two fingers move the view along the ground, never under it or up in the sky.
      if (this._config.camera_pan === 'ground') this._controls.screenSpacePanning = false;
      this._controls.addEventListener('change', this._changeListener);
      this._controls.addEventListener('start', this._controlsStartListener);

      this._setLookAt();

      this._controls.update();
      this._computeModelBounds();
      this._limitCamera();
      this._updateNearPlane();

      if (this._config.lock_camera == 'yes') {
        this._controls.enabled = false;
      }

      this._env.init();
      this._extras.init();
      this._weatherFx.init();

      this._applyShadowBudget();

      this._roomMaps.init();
      this._roomFx.init();

      this._walls.init();
      this._small.init();

      this._getOverlay();

      this._manageZoom();
      this._renderMenus();
      this._updateStateColors(true);

      this._setVisibleLevel(this._viewLevel(this._config.initialLevel));

      this._urlView = undefined; // a new model: the view of the page applies again
      this._applyUrlView(false);
      this._restoreCamera();
      this._restoreKeptView();
      this._rememberCamera();
      this._boxes.subscribeWeather();
      this._renderBoxes(true);

      this._resizeCanvas();

      if (this._ispanel() || this._issidebar()) {
        this._resizeObserver.observe(this._card);
      }
      this._startKiosk();
    }
  }

  private _initobjects(object: THREE.Object3D) {
    let level = 0;
    this._levels = [];
    this._levelMiddles = undefined;
    this._raycasting = [];
    this._raycastinglevels = [];
    //TODO: explore solution with layers

    this._levels[0] = new THREE.Object3D();
    this._raycastinglevels[0] = [];

    const regex = /lvl(\d{3})/;

    let imported_objects: THREE.Object3D[] = [];

    object.traverse((element) => {
      imported_objects.push(element);
    });

    imported_objects.forEach((element) => {
      let found;

      found = element.name.match(regex);

      if (found) {
        if (!this._levels[Number(found[1])]) {
          this._levels[Number(found[1])] = new THREE.Object3D();
          this._raycastinglevels[Number(found[1])] = [];
        }

        element.userData = { level: Number(found[1]) };
        element.name = element.name.slice(6);
        this._levels[Number(found[1])].add(element);
        level = Number(found[1]);
      } else {
        element.userData = { level: 0 };
        this._levels[0].add(element);
        level = 0;
      }

      element.receiveShadow = true;

      if (element.name.includes('transparent_slab')) {
        element.castShadow = true;
        if ((element as THREE.Mesh).material instanceof THREE.MeshPhongMaterial) {
          ((element as THREE.Mesh).material as THREE.MeshPhongMaterial).depthWrite = false;
        } else if ((element as THREE.Mesh).material instanceof THREE.MeshBasicMaterial) {
          ((element as THREE.Mesh).material as THREE.MeshBasicMaterial).depthWrite = false;
        } else if ((element as THREE.Mesh).material instanceof THREE.MeshStandardMaterial) {
          ((element as THREE.Mesh).material as THREE.MeshStandardMaterial).transparent = true;
          ((element as THREE.Mesh).material as THREE.MeshStandardMaterial).opacity = 0;
          ((element as THREE.Mesh).material as THREE.MeshStandardMaterial).depthWrite = false;
        }
        return;
      }

      if (this._modeltype == ModelSource.GLB) {
        if (element.name.includes('_hole_')) {
          element.castShadow = false;
          if ((element as THREE.Mesh).material instanceof THREE.MeshStandardMaterial) {
            ((element as THREE.Mesh).material as THREE.MeshStandardMaterial).transparent = true;
            ((element as THREE.Mesh).material as THREE.MeshStandardMaterial).opacity = 0;
          }
          return;
        }
      }

      this._raycastinglevels[level].push(element);

      if (element instanceof THREE.Mesh) {
        if (!Array.isArray((element as THREE.Mesh).material)) {
          if (((element as THREE.Mesh).material as THREE.Material).opacity != 1) {
            if ((element as THREE.Mesh).material instanceof THREE.MeshPhongMaterial) {
              ((element as THREE.Mesh).material as THREE.MeshPhongMaterial).depthWrite = false;
            } else if ((element as THREE.Mesh).material instanceof THREE.MeshBasicMaterial) {
              ((element as THREE.Mesh).material as THREE.MeshBasicMaterial).depthWrite = false;
            } else if ((element as THREE.Mesh).material instanceof THREE.MeshStandardMaterial) {
              ((element as THREE.Mesh).material as THREE.MeshBasicMaterial).depthWrite = false;
            }
            element.castShadow = false;
            return;
          }
        }
      }

      const shadow = this._config.shadow ? this._config.shadow : 'no';

      if (shadow == 'no') {
        element.castShadow = false;
      } else {
        element.castShadow = true;
      }

      return;
    });

    // By the number of the level, like _levels: a model may skip some (lvl000 and lvl002 only).
    this._displaylevels = [];
    this._levels.forEach((level, index) => {
      if (level) {
        this._displaylevels[index] = true;
        this._raycasting = this._raycasting.concat(this._raycastinglevels[index]);
      }
    });
  }

  // The level of a view or of initialLevel: -1 (all the levels) when it is empty.
  private _viewLevel(level: unknown): number {
    const n = level === undefined || level === null || String(level).trim() === '' ? NaN : Number(level);
    return Number.isInteger(n) && n >= 0 ? n : -1;
  }

  private _setVisibleLevel(level: number) {
    this._levels.forEach((element, i) => {
      if (level == -1) {
        this._displaylevels[i] = true;
      } else {
        this._displaylevels[i] = i == level;
      }
      element.visible = this._displaylevels[i];
    });
    this._updateRaycasting();
    this._showWithLevels();
    render(this._getLevelBar(), this._levelbar);
  }

  private _toggleVisibleLevel(level: number): void {
    this._levels.forEach((element, i) => {
      if (level == -1) {
        this._displaylevels[i] = true;
      } else if (level == i) {
        this._displaylevels[i] = !this._displaylevels[i];
      }
      element.visible = this._displaylevels[i];
    });
    this._updateRaycasting();
    this._showWithLevels();
  }

  // Shows the levels for which shown(level) is true and hides the others; false when nothing changed.
  private _applyLevels(shown: (level: number) => boolean): boolean {
    let changed = false;
    this._levels.forEach((element, i) => {
      const visible = shown(i);
      if (this._displaylevels[i] !== visible) changed = true;
      this._displaylevels[i] = visible;
      element.visible = visible;
    });
    if (!changed) return false;
    this._updateRaycasting();
    this._showWithLevels();
    if (this._levelbar) render(this._getLevelBar(), this._levelbar);
    this._scheduleRender();
    return true;
  }

  // The levels of some objects and those under them shown, the levels above hidden, so that the
  // objects can be seen (#28). A level is above when the middle of its height is higher than the
  // middle of the highest of their levels: the rule of the ground (see _showWithLevels), so that the
  // stairs of a basement that reach the ground floor don't make it a level above.
  private _levelsUpTo(levels: number[]): void {
    if (!this._displaylevels || !this._levels || this._levels.length < 2 || !levels.length) return;
    const middles = this._middles();
    const top = Math.max(...levels.map((level) => middles[level] ?? -Infinity));
    this._applyLevels((i) => levels.includes(i) || middles[i] <= top);
  }

  // The middle of the height of each level (-Infinity for an empty one), computed once per model.
  private _middles(): number[] {
    if (!this._levelMiddles) {
      this._levelMiddles = this._levels.map((level) => {
        const box = level ? new THREE.Box3().setFromObject(level) : null;
        return box && !box.isEmpty() ? (box.min.y + box.max.y) / 2 : -Infinity;
      });
    }
    return this._levelMiddles;
  }

  private _updateRaycasting() {
    this._raycasting = [];
    this._displaylevels.forEach((visible, index) => {
      if (visible && this._raycastinglevels[index]) {
        this._raycasting = this._raycasting.concat(this._raycastinglevels[index]);
      }
    });
  }

  private _getZoomBar(): TemplateResult {
    if (this._levels && this._config.kiosk !== 'yes') {
      // The original button bar, only when the views menu is hidden: they do the same thing.
      if (this._zoom.length > 0 && this._config.hideZoomMenu == 'yes') {
        return html`
          <div class="category" style="opacity: 0.5; position: absolute; bottom: 0px; left: 0px">
            ${this._getZoomButtons()}
          </div>
        `;
      } else {
        return html``;
      }
    } else {
      return html``;
    }
  }

  private _getZoomButtons(): TemplateResult[] {
    const iconArray: TemplateResult[] = [];

    iconArray.push(html`
      <div class="row" style="background-color:black;">
        <button class="f3d-bar-button" .index=${-1} @click=${this._handleZoomClick.bind(this)}>
          ${this._t('reset')}
        </button>
      </div>
    `);

    this._zoom.forEach((element, index) => {
      if (element) {
        iconArray.push(html`
          <div class="row" style="background-color:black;">
            <button class="f3d-bar-button" .index=${index} @click=${this._handleZoomClick.bind(this)}>
              ${element.name}
            </button>
          </div>
        `);
      }
    });

    return iconArray;
  }

  private _getZoomMenu(): TemplateResult {
    if (this._config.hideZoomMenu == 'yes' || this._config.kiosk === 'yes' || !this._levels || this._zoom.length == 0) {
      return html``;
    }
    // The placeholder comes back when the camera is moved by hand, so the same view can be picked again.
    return html`
      <select
        name="f3d-views"
        aria-label=${this._t('views')}
        @change=${this._handleZoomChange.bind(this)}
        style="font: inherit; font-size: 14px; padding: 6px 10px; border-radius: 8px; color-scheme: dark;
          background: rgba(0, 0, 0, 0.55); color: white; border: 1px solid rgba(255, 255, 255, 0.6);
          max-width: 60vw; cursor: pointer;"
      >
        <option value="" selected disabled hidden>${this._t('views')}</option>
        <option value="-1">${this._t('initial_view')}</option>
        ${this._zoom.map((zoom, index) => html`<option value="${index}">${zoom.name}</option>`)}
      </select>
    `;
  }

  private _handleZoomChange(ev: Event): void {
    ev.stopPropagation();
    const select = ev.target as HTMLSelectElement;
    this._zoomSelect = select;
    const index = parseInt(select.value);
    if (isNaN(index)) return;
    this._goToView(index);
  }

  // Shows a view (zoom area); -1 is the initial view. With animate the camera flies there. The
  // levels follow: the level of the view, or all of them when it has none; the initial view shows
  // initialLevel again.
  private _goToView(index: number, animate = true): void {
    if (index == -1) {
      this._setVisibleLevel(this._viewLevel(this._config.initialLevel));
      if (animate && this._config.camera_position && this._config.camera_target) {
        this._flyTo(this._config.camera_position, this._config.camera_target);
      } else {
        this._stopCameraTweens();
        this._setCamera();
        this._setLookAt();
        this._controls.update();
        this._render();
      }
      return;
    }
    const zoom = this._zoom[index];
    if (!zoom) return;
    this._setVisibleLevel(this._viewLevel(zoom.level));
    if (animate) {
      this._flyTo(zoom.position, zoom.target);
      return;
    }
    this._stopCameraTweens();
    this._camera.position.set(zoom.position.x, zoom.position.y, zoom.position.z);
    this._controls.target.set(zoom.target.x, zoom.target.y, zoom.target.z);
    this._controls.update();
    this._updateNearPlane();
    this._render();
  }

  // url_parameters.zoom names a query parameter of the page: with zoom: area, ?area=kitchen shows
  // the view called kitchen (case, spaces, _ and - don't count), for example after a button that
  // navigates to /dashboard/home?area=kitchen. The camera moves only when the parameter changes, so
  // it isn't pulled back when a dialog opens or closes. Idea from MephistoJB/floor3d-card.
  private _applyUrlView(animate: boolean): void {
    const param = this._config.url_parameters && this._config.url_parameters.zoom;
    if (!param || !this._modelready) return;
    const value = new URLSearchParams(window.location.search).get(String(param).trim());
    if (value === this._urlView) return;
    this._urlView = value;
    if (!value) return;
    const key = (name: string): string =>
      String(name)
        .trim()
        .toLowerCase()
        .replace(/[\s_-]+/g, '_');
    const index = this._zoom.findIndex((zoom) => zoom && key(zoom.name) === key(value));
    if (index < 0) {
      console.warn('floor3d-card: no view (zoom area) called <' + value + '>, from ?' + param + '=' + value);
      return;
    }
    this._goToView(index, animate);
  }

  // Smooth camera move to a view: position and target together.
  private _flyTo(position: THREE.Vector3, target: THREE.Vector3): void {
    this._stopCameraTweens();
    this._flight = { position, target };
    const update = () => this._controls.update();
    const done = () => {
      this._cameraTweens = this._cameraTweens.filter((t) => t.isPlaying());
      this._updateNearPlane();
      this._startOrStopAnimationLoop();
    };
    this._cameraTweens = [
      tween(this._camera.position).to({ x: position.x, y: position.y, z: position.z }, 700),
      tween(this._controls.target).to({ x: target.x, y: target.y, z: target.z }, 700),
    ];
    this._cameraTweens.forEach((t) => t.easing(Easing.Cubic.InOut).onUpdate(update).onComplete(done).start());
    this._startOrStopAnimationLoop();
  }

  private _stopCameraTweens(): void {
    this._cameraTweens.forEach((t) => t.stop());
    this._cameraTweens = [];
  }

  // The language of the card (see pickLanguage): its language option, else the one of the user.
  private _language(): string {
    return pickLanguage(
      this._config && this._config.language,
      this._hass && this._hass.locale && this._hass.locale.language,
      this._hass && this._hass.language,
    );
  }

  private _t(key: string, vars: { [name: string]: string | number } = {}): string {
    return localize('common.' + key, this._language(), vars);
  }
  private _getLevelBar(): TemplateResult {
    if (this._levels) {
      if (this._levels.length > 1 && (this._config.hideLevelsMenu == null || this._config.hideLevelsMenu == 'no')) {
        return html` <div class="category" style="opacity: 0.5; position: absolute">${this._getLevelIcons()}</div> `;
      } else {
        return html``;
      }
    } else {
      return html``;
    }
  }

  private _getLevelIcons(): TemplateResult[] {
    const iconArray: TemplateResult[] = [];

    iconArray.push(html`
      <div class="row" style="background-color:black;">
        <font color="white">
          <ha-icon
            .icon=${`mdi:format-list-numbered`}
            style="opacity: 100%;"
            class="ha-icon-large"
            .index=${-1}
            @click=${this._handleLevelClick.bind(this)}
          >
          </ha-icon>
        </font>
      </div>
    `);

    this._levels.forEach((element, index) => {
      if (element) {
        iconArray.push(html`
          <div class="row" style="background-color:black;">
            <font color="white">
              <ha-icon
                .icon=${`mdi:numeric-${index}-box-multiple`}
                style=${this._displaylevels[index] ? 'opacity: 100%;' : 'opacity: 60%;'}
                class="ha-icon-large"
                .index=${index}
                @click=${this._handleLevelClick.bind(this)}
              >
              </ha-icon>
            </font>
          </div>
        `);
      }
    });

    return iconArray;
  }

  private _getSelectionBar(): TemplateResult {
    if (this._config.selectionMode == 'yes') {
      const buttonArray: TemplateResult[] = [];
      buttonArray.push(html`
        <div class="row" style="background-color:black;">
          <button class="f3d-bar-button" @click=${this._handleClearSelectionsClick.bind(this)}>
            ${this._t('clear_selections', { count: this._selectedobjects.length })}
          </button>
        </div>
      `);

      buttonArray.push(html`
        <div class="row" style="background-color:black;">
          <button class="f3d-bar-button" @click=${this._handleToggleSelectionMode.bind(this)}>
            ${this._t(this._selectionModeEnabled ? 'disable_selection' : 'enable_selection')}
          </button>
        </div>
      `);

      return html`
        <div class="category" style="opacity: 0.5; position: absolute; bottom: 0px; right: 0px">${buttonArray}</div>
      `;
    } else {
      return html``;
    }
  }

  private _setSelectionMaterials(show: boolean): void {
    this._selectedobjects.forEach((objectName) => {
      let object: any = this._object(objectName);
      if (object) {
        object.material = show ? this._selectedmaterial : this._initialobjectmaterials[objectName];
      }
    });
    this._render();
  }

  private _handleClearSelectionsClick(ev): void {
    ev.stopPropagation();
    this._setSelectionMaterials(false);
    this._selectedobjects = [];
    render(this._getSelectionBar(), this._selectionbar);
  }

  private _handleToggleSelectionMode(ev): void {
    ev.stopPropagation();
    this._selectionModeEnabled = !this._selectionModeEnabled;
    this._setSelectionMaterials(this._selectionModeEnabled);
    render(this._getSelectionBar(), this._selectionbar);
  }

  // The buttons of the views (hideZoomMenu: yes) jump to the view, the menu flies there.
  private _handleZoomClick(ev): void {
    ev.stopPropagation();
    this._goToView(ev.currentTarget.index, false);
  }

  private _handleLevelClick(ev): void {
    ev.stopPropagation();

    this._toggleVisibleLevel(ev.target.index);

    render(this._getLevelBar(), this._levelbar);

    this._render();
  }

  private _getOverlay(): void {
    if (this._config.overlay == 'yes') {
      const overlay = document.createElement('div');
      overlay.id = 'overlay';
      overlay.className = 'overlay';
      overlay.style.setProperty('position', 'absolute');
      if (this._config.overlay_alignment) {
        switch (this._config.overlay_alignment) {
          case 'top-left':
            overlay.style.setProperty('top', '0px');
            overlay.style.setProperty('left', '0px');
            break;
          case 'top-right':
            overlay.style.setProperty('top', '0px');
            overlay.style.setProperty('right', '0px');
            break;
          case 'bottom-left':
            overlay.style.setProperty('bottom', '0px');
            overlay.style.setProperty('left', '0px');
            break;
          case 'bottom-right':
            overlay.style.setProperty('bottom', '0px');
            overlay.style.setProperty('right', '0px');
            break;
          default:
            overlay.style.setProperty('top', '0px');
            overlay.style.setProperty('left', '0px');
        }
      }
      if (this._config.overlay_width) {
        overlay.style.setProperty('width', this._config.overlay_width + '%');
      } else {
        overlay.style.setProperty('width', '33%');
      }
      if (this._config.overlay_height) {
        overlay.style.setProperty('height', this._config.overlay_height + '%');
      } else {
        overlay.style.setProperty('height', '20%');
      }

      if (this._config.overlay_bgcolor) {
        overlay.style.setProperty('background-color', this._config.overlay_bgcolor);
      } else {
        overlay.style.setProperty('background-color', 'transparent');
      }
      if (this._config.overlay_fgcolor) {
        overlay.style.setProperty('color', this._config.overlay_fgcolor);
      } else {
        overlay.style.setProperty('color', 'black');
      }
      if (this._config.overlay_font) {
        overlay.style.fontFamily = this._config.overlay_font;
      }
      if (this._config.overlay_fontsize) {
        overlay.style.fontSize = this._config.overlay_fontsize;
      }

      overlay.style.setProperty('overflow', 'hidden');
      overlay.style.setProperty('white-space', 'nowrap');
      let zindex = '';

      try {
        zindex = this._getZIndex(this._renderer.domElement.parentNode);
      } catch {
        // No z-index found up the page: the default below.
      }

      if (zindex) {
        overlay.style.setProperty('z-index', (Number(zindex) + 1).toString(10));
      } else {
        overlay.style.setProperty('z-index', '999');
      }

      (this._renderer.domElement.parentNode as HTMLElement).style.setProperty('position', 'relative');
      this._renderer.domElement.parentNode.appendChild(overlay);
      this._overlay = overlay;
    }
  }

  private _setCamera(): void {
    // The box of the model in its own coordinates: the initial view centres it as the loading did,
    // also once it is centred (the bottom was lifted again to the height it has in the file).
    const box: THREE.Box3 = new THREE.Box3()
      .setFromObject(this._bboxmodel)
      .translate(this._bboxmodel.position.clone().negate());

    this._bboxmodel.position.x = -(box.max.x - box.min.x) / 2;
    this._bboxmodel.position.y = -box.min.y;
    this._bboxmodel.position.z = -(box.max.z - box.min.z) / 2;
    this._openings.placeCoverPlanes();
    this._walls.place();

    if (this._config.camera_position) {
      this._camera.position.set(
        this._config.camera_position.x,
        this._config.camera_position.y,
        this._config.camera_position.z,
      );
    } else {
      this._camera.position.set(box.max.x * 1.3, box.max.y * 5, box.max.z * 1.3);
    }

    if (this._config.camera_rotate) {
      this._camera.rotation.set(
        this._config.camera_rotate.x,
        this._config.camera_rotate.y,
        this._config.camera_rotate.z,
      );
    } else {
      this._camera.rotation.set(0, 0, 0);
    }

    this._camera.updateProjectionMatrix();
  }

  private _setLookAt(): void {
    const box: THREE.Box3 = new THREE.Box3().setFromObject(this._bboxmodel);

    if (this._config.camera_target) {
      this._controls.target.set(
        this._config.camera_target.x,
        this._config.camera_target.y,
        this._config.camera_target.z,
      );
    } else {
      this._camera.lookAt(box.max.multiplyScalar(0.5));
    }
    this._camera.updateProjectionMatrix();
  }

  private _onLoaded3DMaterials(materials: MTLLoader.MaterialCreator, scene: THREE.Scene): void {
    // Materials Loaded Event: last root material passed to the function
    materials.preload();
    let path = this._config.path;
    const lastChar = path.substr(-1);
    if (lastChar != '/') {
      path = path + '/';
    }
    this._loadOBJ(path, scene, materials);
  }

  // What the card does with the entities of each type3d: setup when the model is loaded, show once
  // all of them are set up, refresh when Home Assistant sends new states (true: something changed,
  // render again). The state of a type without refresh is kept (alarm and climate are tinted by
  // _updateStateColors, gesture and camera are read on a tap).
  private _entityTypes: { [type3d: string]: EntityHandler } = {
    light: this._lamps.handler,
    color: {
      setup: (_, i) => this._setupColor(i),
      show: (entity, i) => this._updatecolor(entity, i),
      // With color.light, also when the light changes colour or brightness.
      refresh: (entity, i, state) => {
        if (this._states[i] === state && JSON.stringify(this._lightGlow(entity) || null) === this._glows[i]) {
          return false;
        }
        this._states[i] = state;
        this._updatecolor(entity, i);
        return true;
      },
    },
    hide: {
      show: (entity, i) => this._updatehide(entity, i),
      refresh: this._onNewState((entity, i) => this._updatehide(entity, i)),
    },
    show: {
      show: (entity, i) => this._updateshow(entity, i),
      refresh: this._onNewState((entity, i) => this._updateshow(entity, i)),
    },
    door: this._openings.door,
    cover: this._openings.cover,
    text: this._texts.text,
    rotate: this._rotating.handler,
    room: this._texts.room,
    info: this._texts.info,
    shower: this._showers.handler,
    tracker: this._trackers.handler,
    image: this._screens.handler,
  };

  // The refresh of a type whose objects follow only the state (see entity-types.ts).
  private _onNewState(apply: (entity: EntityConfig, i: number) => boolean | void): EntityHandler['refresh'] {
    return onNewState(this._entityHost(), apply);
  }

  // What the modules of the entity types read of the card.
  private _entityHost(): EntityHost {
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const card = this;
    return {
      get config() {
        return card._config;
      },
      get hass() {
        return card._hass;
      },
      get scene() {
        return card._scene;
      },
      get model() {
        return card._bboxmodel;
      },
      get objectIds() {
        return card._object_ids;
      },
      get states() {
        return card._states;
      },
      num: (value, fallback) => card._num(value, fallback),
      scheduleRender: () => card._scheduleRender(),
      animate: () => card._startOrStopAnimationLoop(),
      get levels() {
        return card._levels;
      },
      render: () => card._render(),
      enableShadow: (light, bias) => card._enableShadow(light, bias),
      refreshLightShadow: (light) => card._refreshLightShadow(light as ShadowLight),
      manageLightShadows: (light) => card._manage_light_shadows(light),
      invalidateShadows: () => card._invalidateShadows(),
      objectNamesFor: (ids) => card._objectNamesFor(ids),
      stateWithTemplate: (entity) => card._statewithtemplate(entity),
      levelShown: (level) => card._levelShown(level),
      object: (name) => card._object(name),
    };
  }

  private _add3dObjects(): void {
    try {
      // Add-Modify the objects bound to the entities in the card config
      if (this._states && this._config.entities) {
        this._rotating.reset();
        this._openings.reset();
        this._to_animate = false;
        this._zoom = [];

        this._config.entities.forEach((entity, i) => {
          try {
            if (this._hass.states[entity.entity] && this._hasObjects(entity, i)) {
              const handler = this._entityTypes[entity.type3d];
              if (handler && handler.setup) handler.setup(entity, i);
            }
          } catch (error) {
            // An entity set up wrongly (a door without its type, for example) is left out and the
            // rest of the model is shown. The card editor makes such entities while they are filled in.
            console.warn('floor3d-card: entity <' + entity.entity + '> left out: ' + error);
          }
        });
        this._config.entities.forEach((entity, i) => {
          if (entity.entity === '' || !this._hasObjects(entity, i)) return;
          try {
            const handler = this._entityTypes[entity.type3d];
            if (handler && handler.show) handler.show(entity, i);
          } catch (error) {
            console.warn('floor3d-card: entity <' + entity.entity + '> not updated: ' + error);
          }
        });
      }
    } catch (e) {
      console.error(e);
      throw new Error('Error adding 3D Object: ' + e);
    }
  }

  // color: the materials of the objects, kept to go back to them, and copies to colour.
  private _setupColor(i: number): void {
    // Clone Material to allow object color changes based on Color Conditions Objects
    let j = 0;
    this._object_ids[i].objects.forEach((element) => {
      let _foundobject: any = this._scene.getObjectByName(element.object_id);
      this._initialmaterial[i][j] = _foundobject.material;
      if (!Array.isArray(_foundobject.material)) {
        this._clonedmaterial[i][j] = _foundobject.material.clone();
      }
      j = j + 1;
    });
  }

  // manage all entity types

  private _manageZoom(): void {
    if (this._config.zoom_areas) {
      this._config.zoom_areas.forEach((element) => {
        // For each element of the Zoom Area array calculate zoom position and initialize zoom array

        if (element.object_id && element.object_id != '') {
          let _foundobject: any = this._scene.getObjectByName(element.object_id);

          if (_foundobject && _foundobject instanceof THREE.Mesh) {
            const _targetMesh: THREE.Mesh = _foundobject as THREE.Mesh;
            let targetBox = new THREE.Box3().setFromObject(_targetMesh);

            let targetVector: THREE.Vector3 = new THREE.Vector3();
            targetVector.addVectors(targetBox.min, targetBox.max.sub(targetBox.min).multiplyScalar(0.5));

            let positionVector: THREE.Vector3;
            if (element.direction) {
              positionVector = new THREE.Vector3(element.direction.x, element.direction.y, element.direction.z);
            } else {
              positionVector = new THREE.Vector3(0, 1, 0);
            }
            positionVector.normalize();
            positionVector.multiplyScalar(element.distance ? element.distance : 500);
            positionVector.add(targetVector);

            let rotationVector: THREE.Vector3;
            if (element.rotation) {
              rotationVector = new THREE.Vector3(element.rotation.x, element.rotation.y, element.rotation.z);
            } else {
              rotationVector = new THREE.Vector3(0, 0, 0);
            }

            this._zoom.push({
              name: element.zoom,
              target: targetVector,
              position: positionVector,
              rotation: rotationVector,
              level: element.level,
            });
          }
        } else if (element.camera_position && element.camera_target) {
          const positionVector = new THREE.Vector3(
            element.camera_position.x,
            element.camera_position.y,
            element.camera_position.z,
          );
          const targetVector = new THREE.Vector3(
            element.camera_target.x,
            element.camera_target.y,
            element.camera_target.z,
          );
          let rotationVector: THREE.Vector3;
          if (element.camera_rotate) {
            rotationVector = new THREE.Vector3(
              element.camera_rotate.x,
              element.camera_rotate.y,
              element.camera_rotate.z,
            );
          } else {
            rotationVector = new THREE.Vector3(0, 0, 0);
          }
          this._zoom.push({
            name: element.zoom,
            target: targetVector,
            position: positionVector,
            rotation: rotationVector,
            level: element.level,
          });
        }
      });

      render(this._getZoomBar(), this._zoombar);
    }
  }

  // A level shown now (undefined: no level, always shown).
  private _levelShown(level: number | undefined): boolean {
    return level === undefined || !this._displaylevels || this._displaylevels[level] !== false;
  }

  // What follows the levels shown: the boxes of the info type, the labels of the rooms, and the
  // ground, which opens over the levels under it when only those are shown (a basement under
  // ground_floor_level), so that they can be seen with the ground around the house (until 2.12.1
  // all of it hid). A level is under the ground when the middle of its height is: in 2.11.3 its top
  // had to be, and the stairs or the walls of a basement that reach a little above the ground kept
  // the ground over it.
  private _showWithLevels(): void {
    this._texts.showLevels();
    this._roomFx.update();
    this._roomMaps.showLevels();
    this._env.followLevels(this._levels, (level) => this._levelShown(level));
  }

  private _num(value: any, fallback: number): number {
    const n = Number(value);
    return value === undefined || value === null || value === '' || isNaN(n) ? fallback : n;
  }

  // Let a light cast shadows. Its shadow map is drawn once now and then only when needed, see
  // _invalidateShadows.
  private _enableShadow(light: ShadowLight, bias: number): void {
    light.castShadow = true;
    light.shadow.bias = bias;
    light.shadow.radius = 2; // soft edges with PCF
    light.shadow.autoUpdate = false;
    // Even for a light that is off: the shadow of a point light that was never drawn leaves its
    // cube sampler bound to a plain texture, and WebGL 2 then refuses every lit draw call (the
    // house disappeared, only the room colours and labels were left).
    light.shadow.needsUpdate = true;
    light.userData.shadowStale = false;
    if (this._renderer) this._renderer.shadowMap.needsUpdate = true;
    if (light instanceof THREE.PointLight || light instanceof THREE.SpotLight) {
      // Default near 0.5 wastes depth precision in a model in centimetres; nothing is drawn past the light's reach.
      light.shadow.camera.near = 2;
      light.shadow.camera.far = light.distance > 0 ? light.distance : 1000;
    }
    this._shadowLights.push(light);
  }

  // Each shadow is a texture unit in the shaders: past the limit of the GPU (16 on phones) they no
  // longer compile, and the objects of that material vanish. The units the materials of the model
  // take stay for them (see _materialTextures): at least two, for a TV screen showing a picture
  // (see _showPicture). Each shadow also takes a varying (a vec4 passed from the vertex to the
  // fragment shader), and the position and normal take 2 more, clipping planes one, the texture
  // coordinates one for every two textures: at least 6 stay for them. With 32 texture units and 31
  // varyings (some desktop GPUs) the varyings were the limit, and from 28 shadows the shaders failed.
  // The sun comes first, then the lights in config order.
  // max_shadows (or quality: low, see shadowLimit) lowers it: so many lamps, plus the sun.
  private _shadowBudget(): number {
    const caps = this._renderer.capabilities;
    const textures = this._textureUnits ? this._textureUnits.units : 2;
    const gpu = Math.max(
      2,
      Math.min(caps.maxTextures - textures, caps.maxVaryings - Math.max(6, 4 + Math.ceil(textures / 2))),
    );
    const limit = shadowLimit(this._config, this._lowQuality);
    if (limit === undefined) return gpu;
    const sun = this._env.sun && this._env.sun.castShadow ? 1 : 0;
    return Math.min(gpu, limit + sun);
  }

  // The texture units of the material of the model that takes the most, among those lit by the
  // lamps (and so drawn with their shadows): its textures, and the lookup table of the lighting of
  // the standard material (GLB models). A GLB material with base colour, normal, roughness,
  // metalness, occlusion and emissive textures takes 7: with the 14 shadows of a phone it went past
  // the 16 units and its objects vanished.
  private _materialTextures(): { units: number; material: string } {
    const most = { units: 2, material: '' };
    const lit = (m: any): boolean =>
      m.isMeshLambertMaterial || m.isMeshPhongMaterial || m.isMeshStandardMaterial || m.isMeshToonMaterial;
    this._scene.traverse((object: any) => {
      const materials = Array.isArray(object.material) ? object.material : object.material ? [object.material] : [];
      materials.forEach((material: any) => {
        if (!lit(material)) return;
        let units = material.isMeshStandardMaterial ? 1 : 0; // the lookup table (dfgLUT)
        if (material.transmission > 0) units++; // what is behind a transparent material
        // displacementMap is read by the vertex shader, which has units of its own.
        Object.keys(material).forEach((key) => {
          if (key !== 'displacementMap' && material[key] && material[key].isTexture) units++;
        });
        if (units > most.units) {
          most.units = units;
          most.material = material.name || material.type;
        }
      });
    });
    return most;
  }

  private _applyShadowBudget(): void {
    this._textureUnits = this._materialTextures();
    const budget = this._shadowBudget();
    const ordered = this._shadowLights
      .filter((l) => l === this._env.sun)
      .concat(this._shadowLights.filter((l) => l !== this._env.sun));
    const extralightmode = this._config.extralightmode == 'yes';
    let dropped: ShadowLight[] = [];
    if (extralightmode) {
      // Every light keeps its shadow set up, and only the lights that are on cast it, up to the
      // budget (see _manage_light_shadows).
      let casting = 0;
      ordered.forEach((light) => {
        light.castShadow = (light === this._env.sun || light.intensity > 0) && casting < budget;
        if (light.castShadow) casting++;
      });
      this._shadowLights = ordered;
    } else {
      dropped = ordered.slice(budget);
      dropped.forEach((light) => {
        light.castShadow = false;
      });
      if (dropped.length > 0) {
        const material =
          this._textureUnits.units > 2
            ? ' (the material ' +
              this._textureUnits.material +
              ' of the model takes ' +
              this._textureUnits.units +
              ' texture units)'
            : '';
        console.warn(
          'floor3d-card: ' +
            dropped.length +
            ' lights over the limit of ' +
            budget +
            ' shadows' +
            material +
            ', without shadow: ' +
            dropped.map((l) => l.name).join(', '),
        );
      }
      this._shadowLights = ordered.slice(0, budget);
    }
    // For the editor: the entities whose lights are left without shadow, by their position in the
    // config (-1: a light of no entity).
    this._shadowStatus = {
      budget,
      lights: ordered.length,
      dropped: Array.from(new Set(dropped.map((l) => (l.userData.entityIndex ?? -1) as number))),
      extralightmode,
      textures: this._textureUnits.units,
      material: this._textureUnits.material,
    };
    this._toEditor({ shadows: this._shadowStatus });
  }

  // Something moved (a door, a cover, an object shown or hidden): the shadow maps of the lights
  // that are on are redrawn at the next frame, the others as soon as they are switched on.
  private _invalidateShadows(): void {
    for (const light of this._shadowLights) {
      if (light.intensity > 0) {
        light.shadow.needsUpdate = true;
        light.userData.shadowStale = false;
      } else {
        light.userData.shadowStale = true;
      }
    }
    if (this._renderer) this._renderer.shadowMap.needsUpdate = true;
  }

  // A light was switched on or changed: redraw its shadow map only if it is out of date
  // (or always, with force, when the light itself moved).
  private _refreshLightShadow(light: ShadowLight, force = false): void {
    // adaptive_quality: a lamp switched on takes the shadow of one that is off.
    if (this._pace?.step && light !== this._env.sun) this._pickShadows();
    this._redrawShadow(light, force);
  }

  private _redrawShadow(light: ShadowLight, force = false): void {
    if (!light.castShadow || !light.shadow) return;
    const missing = !light.shadow.map; // never drawn: it must exist even while the light is off
    if (!missing && light.intensity <= 0) return;
    if (missing || force || light.userData.shadowStale !== false) {
      light.shadow.needsUpdate = true;
      light.userData.shadowStale = false;
      if (this._renderer) this._renderer.shadowMap.needsUpdate = true;
    }
  }

  // extralightmode: a light casts its shadow only while it is on, and only if the lights already
  // casting one leave room in the budget of the GPU. Before, a light could go past the budget and
  // the shaders no longer compiled. A light switched off leaves its place to one that is on
  // without shadow.
  private _manage_light_shadows(light: THREE.Light): void {
    if (this._config.shadow != 'yes' || !this._shadowLights.includes(light as ShadowLight)) return;
    if (light.intensity <= 0) {
      if (!light.castShadow) return;
      light.castShadow = false;
      const waiting = this._shadowLights.find((l) => l !== light && !l.castShadow && l.intensity > 0);
      if (waiting) {
        waiting.castShadow = true;
        this._refreshLightShadow(waiting, true);
      }
    } else if (!light.castShadow) {
      const casting = this._shadowLights.filter((l) => l.castShadow).length;
      light.castShadow = casting < this._shadowBudget();
    }
  }

  // One render per frame even when many updates arrive together. None while the animation loop
  // runs: it renders anyway.
  private _scheduleRender(): void {
    if (this._renderPending || this._to_animate) return;
    this._renderPending = true;
    requestAnimationFrame((time) => {
      this._renderPending = false;
      if (!this._renderer) return;
      this._render();
      if (this._meter || this._pace) this._measureFrame(time);
    });
  }

  // Centre and radius of the model, once it has been placed by _setCamera.
  private _computeModelBounds(): void {
    const sphere = new THREE.Box3().setFromObject(this._bboxmodel).getBoundingSphere(new THREE.Sphere());
    this._modelCenter = sphere.center;
    this._modelRadius = Math.max(sphere.radius, 100);
  }

  // How near and how far the camera goes. Without limits a few pinches took it a centimetre from its target,
  // where nothing moves any more, or kilometres away, where nothing is drawn. The views of the
  // configuration are always within the limits.
  private _limitCamera(): void {
    const r = this._modelRadius;
    const at = (p: any): THREE.Vector3 | undefined => (p ? new THREE.Vector3(+p.x, +p.y, +p.z) : undefined);
    const views = [
      [at(this._config.camera_position), at(this._config.camera_target)],
      ...(this._config.zoom_areas || []).map((z: any) => [at(z.camera_position), at(z.camera_target)]),
    ].filter(([position, target]) => position && target);
    // The views of an object have a distance instead (500 by default, see _manageZoom).
    const objectViews = (this._config.zoom_areas || []).filter((z: any) => z.object_id);
    const distances = [
      ...views.map(([position, target]) => position.distanceTo(target)),
      ...objectViews.map((z: any) => Number(z.distance || 500)),
    ].filter((d) => d > 0);
    const targets = views.map(([, target]) => target.distanceTo(this._modelCenter));
    const num = (value: unknown, fallback: number): number => {
      const n = value === undefined || value === null || value === '' ? NaN : Number(value);
      return n > 0 ? n : fallback;
    };
    const c = this._controls;
    c.minDistance = num(this._config.camera_min_distance, Math.min(0.1 * r, ...distances.map((d) => d / 2)));
    c.maxDistance = Math.max(
      num(this._config.camera_max_distance, Math.max(14 * r, ...distances.map((d) => d * 1.2))),
      c.minDistance,
    );
    c.cursor.copy(this._modelCenter);
    c.maxTargetRadius = Math.max(6 * r, ...targets.map((d) => d * 1.1));
  }

  // Near plane proportional to the distance from the target: with a standard depth buffer a
  // fixed 0.1 cm near plane made nearby surfaces flicker. The far plane takes in the whole model and
  // what is around it (tracker.model): it was fixed at 20000, and a wide model was cut off there.
  private _updateNearPlane(): void {
    if (!this._camera || !this._controls) return;
    const near = THREE.MathUtils.clamp(this._camera.position.distanceTo(this._controls.target) / 150, 1, 25);
    const reach = Math.max(this._trackers.reach, this._modelRadius || 0);
    const wanted = this._camera.position.distanceTo(this._modelCenter || this._controls.target) + reach;
    const far = Math.max(20000, Math.ceil(wanted / 5000) * 5000);
    if (Math.abs(near - this._camera.near) > 0.1 || far !== this._camera.far) {
      this._camera.near = near;
      this._camera.far = far;
      this._camera.updateProjectionMatrix();
    }
  }

  // --- Boxes in the corners (corner-boxes.ts) --------------------------------------------------------

  // Weather, what is on or open, energy, people, alarm panel and chips, then the picture of the
  // cameras. Each is drawn again only when what it shows changes.
  private _renderBoxes(force = false): void {
    if (!this._card || !this._hass || !this._modelready) return;
    this._boxes.renderAll(force);
    this._cameras.render(force);
    this._markers.render(force);
    this._boxes.placeIfChanged(force);
  }

  // What the boxes in the corners read of the card, and what a tap on them asks of the model.
  private _boxesHost(): BoxesHost {
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const card = this;
    return {
      get element() {
        return card;
      },
      get config() {
        return card._config;
      },
      get hass() {
        return card._hass;
      },
      get connected() {
        return card.isConnected;
      },
      get card() {
        return card._card;
      },
      get content() {
        return card._content;
      },
      get levelbar() {
        return card._levelbar;
      },
      get zoommenu() {
        return card._zoommenu;
      },
      get zoombar() {
        return card._zoombar;
      },
      get selectionbar() {
        return card._selectionbar;
      },
      get rooms() {
        return card._roomMaps.views;
      },
      get shownStatus() {
        return card._shownStatus;
      },
      get picking() {
        return card._picking;
      },
      t: (key, vars) => card._t(key, vars),
      language: () => card._language(),
      num: (value, fallback) => card._num(value, fallback),
      toggleStatus: (kind, indices) => card._toggleStatus(kind, indices),
      showRoom: (room, ids) => card._showRoom(room as RoomView, ids),
      roomView: (name) => card._roomView(name),
      renderBoxes: (force) => card._renderBoxes(force),
      beforePlace: () => card._cameras.sizePopup(),
    };
  }

  // A tap on a kind of the status box (#28): the first shows all its objects, the next ones each
  // entity in turn when there are several, and the one after the last ends it, as does a second tap
  // with a single entity. At the end the levels and the camera go back (see _endShown).
  private _toggleStatus(kind: StatusKind, indices: number[]): void {
    if (this._shownStatus === kind) {
      const step = this._statusStep + 1;
      if (this._statusIndices.length < 2 || step > this._statusIndices.length) {
        this._endShown();
        return;
      }
      this._statusStep = step;
      this._showStatus(kind, [this._statusIndices[step - 1]]);
      return;
    }
    // The levels and the camera as they were before the first tap: they come back at the end.
    if (!this._shownStatus) {
      if (this._displaylevels) this._levelsBefore = this._displaylevels.slice();
      this._cameraBefore = { position: this._camera.position.clone(), target: this._controls.target.clone() };
    }
    this._statusIndices = indices.slice();
    this._statusStep = 0;
    this._showStatus(kind, indices);
  }

  // The objects of some entities of the status box outlined, and the camera on them.
  private _showStatus(kind: StatusKind, indices: number[]): void {
    const ids = indices.flatMap((i) =>
      ((this._object_ids && this._object_ids[i] && this._object_ids[i].objects) || []).map((o) => o.object_id),
    );
    this._cameraShown = this._showObjects(ids, STATUS_COLORS[kind]);
    if (this._displaylevels) this._levelsShown = this._displaylevels.slice();
    this._shownStatus = kind;
    this._boxes.renderStatus(true);
  }

  // Outlines objects of the model (drawn over everything) and flies the camera to them, for ten
  // seconds or until the next one.
  private _showObjects(ids: string[], color: string): CameraPlace | undefined {
    window.clearTimeout(this._shownTimer);
    this._setHighlight(ids, color);
    const place = this._flyToObjects(ids);
    this._shownTimer = window.setTimeout(() => this._endShown(), 10000);
    return place;
  }

  private _endShown(): void {
    window.clearTimeout(this._shownTimer);
    this._shownTimer = undefined;
    this._setHighlight([]);
    if (this._shownStatus) {
      // The end of the status box: the levels go back as they were, unless they were changed
      // meanwhile (the buttons of the levels, a view, a tap on the energy or people box).
      const before = this._levelsBefore;
      const unchanged = JSON.stringify(this._displaylevels) === JSON.stringify(this._levelsShown);
      if (before && unchanged) this._applyLevels((i) => before[i] !== false);
      // The camera and its zoom too, unless they were moved: the camera is where the last tap took
      // it, or on its way there.
      const shown = this._cameraShown;
      const still =
        shown &&
        this._flight === shown &&
        (this._cameraTweens.some((t) => t.isPlaying()) ||
          (this._camera.position.distanceTo(shown.position) < 1 && this._controls.target.distanceTo(shown.target) < 1));
      if (this._cameraBefore && still) this._flyTo(this._cameraBefore.position, this._cameraBefore.target);
      this._levelsBefore = this._levelsShown = undefined;
      this._cameraBefore = this._cameraShown = undefined;
      this._statusIndices = [];
      this._statusStep = 0;
      this._shownStatus = undefined;
      this._boxes.renderStatus(true);
    }
    this._render();
  }

  private _flyToObjects(ids: string[]): CameraPlace | undefined {
    const box = new THREE.Box3();
    const levels = new Set<number>();
    this._objectNamesFor(ids).forEach((name) => {
      const object = this._object(name);
      if (!object) return;
      box.union(new THREE.Box3().setFromObject(object));
      if (object.userData && object.userData.level !== undefined) levels.add(object.userData.level);
    });
    return box.isEmpty() ? undefined : this._flyToBox(box, Array.from(levels));
  }

  // The room of the card with this name: its floor, to go to it.
  private _roomView(name: string): RoomView | undefined {
    return this._roomMaps.find(name);
  }

  private _showRoom(room: RoomView | undefined, ids: string[]): void {
    if (!room) return;
    window.clearTimeout(this._shownTimer);
    this._setHighlight(ids, '#ffffff');
    this._flyToRoom(room);
    this._shownTimer = window.setTimeout(() => this._endShown(), 10000);
  }

  // What the torch, the sky, the sun and the ground read of the card (environment.ts).
  private _environmentHost(): EnvironmentHost {
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const card = this;
    return {
      get config() {
        return card._config;
      },
      get hass() {
        return card._hass;
      },
      get scene() {
        return card._scene;
      },
      get camera() {
        return card._camera;
      },
      get renderer() {
        return card._renderer;
      },
      get model() {
        return card._bboxmodel;
      },
      get modelCenter() {
        return card._modelCenter;
      },
      get modelRadius() {
        return card._modelRadius;
      },
      num: (value, fallback) => card._num(value, fallback),
      levelMiddles: () => card._middles(),
      scheduleRender: () => card._scheduleRender(),
      enableShadow: (light, bias) => card._enableShadow(light, bias),
      refreshLightShadow: (light) => card._refreshLightShadow(light),
      sunMapSize: () => (card._lowQuality ? LOW_SUN_MAP : SUN_MAP),
    };
  }

  // What the weather effects read of the card: the model, the states, and the button that turns them off
  // on this device (remembered with the folded boxes).
  private _weatherHost(): WeatherEffectsHost {
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const card = this;
    return {
      get config() {
        return card._config;
      },
      get hass() {
        return card._hass;
      },
      get scene() {
        return card._scene;
      },
      get model() {
        return card._bboxmodel;
      },
      get modelRadius() {
        return card._modelRadius;
      },
      get lowQuality() {
        return card._lowQuality;
      },
      num: (value, fallback) => card._num(value, fallback),
      animate: () => card._startOrStopAnimationLoop(),
      scheduleRender: () => card._scheduleRender(),
      isOff: () => card._boxes.isCollapsed(WEATHER_OFF_KEY),
      setOff: (off) => card._boxes.setCollapsed(WEATHER_OFF_KEY, off),
      t: (key) => card._t(key),
    };
  }

  // What the animations of the rooms read of the card: the model, the rooms, the objects of the entities, and
  // the button that turns them off on this device (remembered with the folded boxes).
  private _roomFxHost(): RoomEffectsHost {
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const card = this;
    return {
      get config() {
        return card._config;
      },
      get hass() {
        return card._hass;
      },
      get scene() {
        return card._scene;
      },
      get model() {
        return card._bboxmodel;
      },
      get camera() {
        return card._camera;
      },
      get modelRadius() {
        return card._modelRadius;
      },
      get lowQuality() {
        return card._lowQuality;
      },
      room: (name) => card._roomMaps.find(name),
      objects: (index) =>
        ((card._object_ids[index] && card._object_ids[index].objects) || [])
          .map((o) => card._object(o.object_id))
          .filter((o) => !!o),
      object: (name) => card._object(name),
      levelShown: (level) => card._levelShown(level),
      num: (value, fallback) => card._num(value, fallback),
      animate: () => card._startOrStopAnimationLoop(),
      scheduleRender: () => card._scheduleRender(),
      isOff: () => card._boxes.isCollapsed(ROOM_FX_OFF_KEY),
      setOff: (off) => card._boxes.setCollapsed(ROOM_FX_OFF_KEY, off),
      t: (key) => card._t(key),
    };
  }

  // --- Walls (walls.ts) ----------------------------------------------------------------------------

  // What the walls read of the card.
  private _wallsHost(): WallsHost {
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const card = this;
    return {
      get config() {
        return card._config;
      },
      get scene() {
        return card._scene;
      },
      get model() {
        return card._bboxmodel;
      },
      get camera() {
        return card._camera;
      },
      get target() {
        return card._controls.target;
      },
      objectNamesFor: (ids) => card._objectNamesFor(ids),
      num: (value, fallback) => card._num(value, fallback),
      scheduleRender: () => card._scheduleRender(),
      animate: () => card._startOrStopAnimationLoop(),
    };
  }

  // What the reflections and the indirect light read of the card.
  private _extrasHost(): LightExtrasHost {
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const card = this;
    return {
      get reflections() {
        return switchOn(card._config, 'reflections', false);
      },
      get indirect() {
        return switchOn(card._config, 'indirect_light', false);
      },
      get scene() {
        return card._scene;
      },
      get model() {
        return card._bboxmodel;
      },
      get levels() {
        return card._levels.filter((level) => level).length;
      },
      get sun() {
        return card._env.sun;
      },
      get day() {
        return card._env.day;
      },
      // The materials of the entities with a color, and those under a tint or a selection.
      get spares() {
        const spares: THREE.Material[] = [];
        const add = (m: THREE.Material | THREE.Material[]): void => {
          (Array.isArray(m) ? m : [m]).forEach((one) => one && spares.push(one));
        };
        (card._initialmaterial || []).concat(card._clonedmaterial || []).forEach((own) => own.forEach(add));
        Object.values(card._initialobjectmaterials).forEach(add);
        // Of every level: _raycasting has only those on show.
        card._raycastinglevels
          .flat()
          .forEach(({ userData }) => [userData.baseMaterial, userData.tintMaterial].forEach(add));
        return spares;
      },
    };
  }

  // What the small objects read of the card.
  private _smallHost(): SmallObjectsHost {
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const card = this;
    return {
      get on() {
        return switchOn(card._config, 'hide_small_objects', false);
      },
      get selecting() {
        return card._selectionModeEnabled;
      },
      get config() {
        return card._config;
      },
      get model() {
        return card._bboxmodel;
      },
      get objects() {
        return card._raycastinglevels.flat();
      },
      get camera() {
        return card._camera;
      },
      get renderer() {
        return card._renderer;
      },
      objectNamesFor: (ids) => card._objectNamesFor(ids),
    };
  }

  // --- Rooms (rooms.ts) ----------------------------------------------------------------------------

  // What the rooms read of the card.
  private _roomsHost(): RoomsHost {
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const card = this;
    return {
      get config() {
        return card._config;
      },
      get hass() {
        return card._hass;
      },
      get scene() {
        return card._scene;
      },
      t: (key, vars) => card._t(key, vars),
      language: () => card._language(),
      num: (value, fallback) => card._num(value, fallback),
      levelShown: (level) => card._levelShown(level),
      renderMenus: () => card._renderMenus(),
      setMapMode: (mode) => card._setMapMode(mode),
    };
  }

  // --- Kiosk (kiosk.ts) -----------------------------------------------------------------------------

  // What the tour of kiosk: yes reads of the card: the views, and the flight to one of them.
  private _kioskHost() {
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const card = this;
    return {
      get config() {
        return card._config;
      },
      views: (): number[] => (card._zoom || []).map((zoom, index) => (zoom ? index : -1)).filter((i) => i >= 0),
      show: (index: number): void => {
        if (card._modelready && card._renderer && card._controls) card._goToView(index);
      },
      // An alarm of a room on, that alarm_view showed: the camera stays on it.
      hold: (): boolean => card._config.alarm_view == 'yes' && card._roomMaps.alarm,
    };
  }

  // The tour starts once the model is shown, but not in the preview of the card editor: there the
  // camera is where the editor puts it.
  private _startKiosk(): void {
    if (this._isEditorPreview()) this._kiosk.stop();
    else this._kiosk.start();
  }

  // --- Cameras (camera-overlay.ts) -----------------------------------------------------------------

  // What the cameras on screen read of the card.
  private _camerasHost(): CamerasHost {
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const card = this;
    return {
      get config() {
        return card._config;
      },
      get hass() {
        return card._hass;
      },
      get connected() {
        return card.isConnected;
      },
      get card() {
        return card._card;
      },
      get content() {
        return card._content;
      },
      get canvas() {
        return card._renderer ? card._renderer.domElement : undefined;
      },
      get camera() {
        return card._camera;
      },
      get model() {
        return card._bboxmodel;
      },
      get picking() {
        return card._picking;
      },
      t: (key, vars) => card._t(key, vars),
      language: () => card._language(),
      num: (value, fallback) => card._num(value, fallback),
      levelShown: (level) => card._levelShown(level),
      renderBoxes: (force) => card._renderBoxes(force),
      object: (name) => card._object(name),
    };
  }

  private _namesHost(): ObjectNamesHost {
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const card = this;
    return {
      get card() {
        return card._card;
      },
      get config() {
        return card._config;
      },
      get editorPreview() {
        return card._isEditorPreview() && previewState.mode !== 'live';
      },
      t: (key) => card._t(key),
      nameAt: (x, y) => card._getintersect(x, y)[0]?.object.name || undefined,
    };
  }

  // Menus at the top right: views and, with rooms configured, the room colours.
  private _renderMenus(): void {
    if (this._zoommenu)
      render(
        html`${this._getZoomMenu()}${this._roomMaps.menu()}${this._cameras.button(() => this._renderMenus())}${this._weatherFx.button(() => this._renderMenus())}${this._roomFx.button(() => this._renderMenus())}`,
        this._zoommenu,
      );
    this._boxes.place();
  }

  private _setMapMode(mode: string): void {
    this._roomMaps.setMode(mode);
    this._updateStateColors(true);
    this._renderMenus();
  }

  // Doors and windows (state_colors: yes), alarm and climate objects, and room colours: recomputed
  // when one of their entities, or the alarm, changes. Only the sensors of the map on show count,
  // so that plugs reporting their power every second don't redraw the card while it shows another map.
  private _updateStateColors(force = false): void {
    if (!this._hass || !this._scene || !this._modelready) return;
    const doors = this._config.state_colors == 'yes' ? this._config.entities.filter((e) => e.type3d == 'door') : [];
    const marked = this._config.entities.filter((e) => e.type3d == 'alarm' || e.type3d == 'climate');
    const ids = [
      this._config.alarm_entity,
      ...doors.map((e) => e.entity),
      ...marked.map((e) => e.entity),
      ...this._roomMaps.watched(),
    ];
    const deps = ids.map((id) => (id ? this._hass.states[id] : undefined));
    if (
      !force &&
      this._colorDeps &&
      deps.length == this._colorDeps.length &&
      deps.every((d, k) => d === this._colorDeps[k])
    )
      return;
    this._colorDeps = deps;

    // Openings: amber when open, red with the alarm armed, blinking red when it goes off.
    const alarm = this._config.alarm_entity ? this._hass.states[this._config.alarm_entity] : undefined;
    const alarmState = alarm ? alarm.state : '';
    const armed = alarmState.startsWith('armed') || ['arming', 'pending', 'triggered'].includes(alarmState);
    const openColor = new THREE.Color(
      armed ? this._config.alarm_color || '#ff3b30' : this._config.open_color || '#ffb020',
    );
    let anyOpen = false;
    this._config.entities.forEach((entity, i) => {
      if (!doors.includes(entity)) return;
      const open = isOpen(this._states[i]);
      anyOpen = anyOpen || open;
      this._tintObjects(i, open ? openColor : null, armed ? 0.9 : 0.6);
    });
    const pulse = alarmState == 'triggered' && anyOpen;
    if (pulse != this._alarmPulse) {
      this._alarmPulse = pulse;
      this._startOrStopAnimationLoop();
    }

    // Objects of an alarm (a leak sensor under the dishwasher) blink in the colour of its kind;
    // heaters and coolers glow while they heat or cool.
    let alarmObjects = false;
    this._config.entities.forEach((entity, i) => {
      const stateObj = this._hass.states[entity.entity];
      if (entity.type3d == 'alarm') {
        const on = activeAlarms([stateObj]);
        alarmObjects = alarmObjects || on.length > 0;
        const color = on.length ? (entity.alarm && entity.alarm.color) || on[0].color : null;
        this._tintObjects(i, color ? new THREE.Color(color) : null, 1.2);
      } else if (entity.type3d == 'climate') {
        const options = entity.climate || {};
        const action = climateAction(stateObj, options.mode == 'cool' ? 'cool' : 'heat');
        const colors = { heat: options.heat_color, cool: options.cool_color, dry: options.dry_color };
        const color = action ? colors[action] || CLIMATE_COLORS[action] : null;
        this._tintObjects(i, color ? new THREE.Color(color) : null, this._num(options.glow, 0.8));
      }
    });

    // Rooms
    const alarmed = this._roomMaps.color();
    const blinking = alarmObjects || this._roomMaps.alarm;
    if (blinking != this._roomAlarms) {
      this._roomAlarms = blinking;
      this._startOrStopAnimationLoop();
    }
    // alarm_view: the camera goes to the first room whose alarm goes on.
    if (alarmed.length && this._config.alarm_view == 'yes' && this._camera && this._controls)
      this._flyToRoom(alarmed[0]);
    this._scheduleRender();
  }

  // The camera goes to a room (an alarm went on there), seen from the same side as before, from
  // high enough to see all of it; the level of the room is shown if it was hidden.
  private _flyToRoom(room: RoomView): void {
    this._flyToBox(room.box, room.level !== undefined ? [room.level] : []);
  }

  // The camera above a box, from the side it was looking from, high enough to see all of it, and
  // from at least 65° above it, so that the walls of the room don't hide what is inside (37° until
  // 2.12.1). The levels of the box and those under it are shown, the levels above hidden (#28).
  private _flyToBox(box: THREE.Box3, levels: number[]): CameraPlace {
    const target = box.getCenter(new THREE.Vector3());
    const size = box.getSize(new THREE.Vector3());
    const direction = this._camera.position.clone().sub(this._controls.target);
    if (direction.lengthSq() < 1e-6) direction.set(0, 1, 1);
    direction.normalize();
    const lowest = THREE.MathUtils.degToRad(MIN_FLIGHT_ELEVATION);
    if (direction.y < Math.sin(lowest)) {
      // The same side, higher up.
      const side = new THREE.Vector2(direction.x, direction.z);
      if (side.lengthSq() < 1e-6) side.set(0, 1);
      side.normalize().multiplyScalar(Math.cos(lowest));
      direction.set(side.x, Math.sin(lowest), side.y);
    }
    const distance = Math.max(size.x, size.z, 300) * 1.8;
    // The levels first: those hidden don't stand in the way.
    this._levelsUpTo(levels);
    const position = target.clone().add(this._clearSide(box, target, direction, distance).multiplyScalar(distance));
    this._flyTo(position, target);
    return this._flight;
  }

  // The side the camera comes from: the side it looked from, unless something of the levels on show
  // stands between it and the box (#28: the wall in front of a radiator under its window). Then the
  // sides next to it, every 45° around, and last almost from above.
  private _clearSide(
    box: THREE.Box3,
    target: THREE.Vector3,
    direction: THREE.Vector3,
    distance: number,
  ): THREE.Vector3 {
    const up = new THREE.Vector3(0, 1, 0);
    const sides = [0, 1, 7, 2, 6, 3, 5, 4].map((k) => direction.clone().applyAxisAngle(up, (k * Math.PI) / 4));
    const high = THREE.MathUtils.degToRad(85);
    const above = new THREE.Vector3(direction.x, 0, direction.z);
    if (above.lengthSq() < 1e-6) above.set(0, 0, 1);
    above.normalize().multiplyScalar(Math.cos(high)).setY(Math.sin(high));
    sides.push(above);
    return sides.find((side) => this._seen(box, target, target.clone().addScaledVector(side, distance))) || above;
  }

  // Nothing of the levels on show between a point and the middle of a box. What is inside the box (the
  // objects themselves) doesn't count, nor a hidden object or one you see through (the glass of a window).
  private _seen(box: THREE.Box3, target: THREE.Vector3, from: THREE.Vector3): boolean {
    const raycaster = new THREE.Raycaster(from, target.clone().sub(from).normalize(), 0, from.distanceTo(target));
    raycaster.layers.enable(SMALL_LAYER);
    const inside = box.clone().expandByScalar(5);
    return !raycaster
      .intersectObjects(this._raycasting || [], false)
      .some((hit) => !inside.containsPoint(hit.point) && opaqueHit(hit));
  }

  // Alarms on: the rooms blink between faint and strong, the objects of type alarm glow in step,
  // about once per second.
  private _pulseAlarms(now: number): void {
    const k = 0.5 + 0.5 * Math.sin((now / 1000) * Math.PI * 2);
    this._roomMaps.pulse(k);
    this._config.entities.forEach((entity, i) => {
      if (entity.type3d != 'alarm' || !this._object_ids[i]) return;
      this._object_ids[i].objects.forEach((o) => {
        const obj: any = this._object(o.object_id);
        const tint = obj && obj.material === obj.userData.tintMaterial ? obj.userData.tintMaterial : null;
        if (!tint) return;
        (Array.isArray(tint) ? tint : [tint]).forEach((m) => {
          if (m.emissive) m.emissiveIntensity = (m.userData.tintIntensity || 1) * (0.25 + 0.75 * k);
        });
      });
    });
  }

  // Glow on the objects of an entity (null: back to their own materials). The tinted materials are
  // copies, so objects sharing a material with the rest of the house are not affected.
  private _tintObjects(index: number, color: THREE.Color | null, intensity: number): void {
    if (!this._object_ids[index]) return;
    this._object_ids[index].objects.forEach((o) => {
      const obj: any = this._object(o.object_id);
      if (!obj || !obj.material) return;
      if (!obj.userData.baseMaterial) obj.userData.baseMaterial = obj.material;
      if (!color) {
        obj.material = obj.userData.baseMaterial;
        return;
      }
      if (!obj.userData.tintMaterial) {
        const base = obj.userData.baseMaterial;
        obj.userData.tintMaterial = Array.isArray(base) ? base.map((m) => m.clone()) : base.clone();
      }
      const materials = Array.isArray(obj.userData.tintMaterial)
        ? obj.userData.tintMaterial
        : [obj.userData.tintMaterial];
      materials.forEach((m) => {
        if (m.emissive) {
          m.emissive.copy(color);
          m.emissiveIntensity = intensity;
          m.userData.tintIntensity = intensity;
        }
      });
      obj.material = obj.userData.tintMaterial;
    });
  }

  // Alarm triggered: the open doors and windows blink (about once per second).
  private _pulseOpenings(now: number): void {
    const k = 0.25 + 0.75 * (0.5 + 0.5 * Math.sin((now / 1000) * Math.PI * 2));
    this._config.entities.forEach((entity, i) => {
      if (entity.type3d != 'door' || !isOpen(this._states[i]) || !this._object_ids[i]) return;
      this._object_ids[i].objects.forEach((o) => {
        const obj: any = this._object(o.object_id);
        const tint = obj && obj.userData.tintMaterial;
        if (!tint) return;
        (Array.isArray(tint) ? tint : [tint]).forEach((m) => {
          if (m.emissive) m.emissiveIntensity = (m.userData.tintIntensity || 0.9) * k;
        });
      });
    });
  }

  // color: the colour of the first colorcondition that fits the state (a state, then above/below, then a gradient: see colorcondition.ts), glowing in
  // it with the glow of the condition (none without); else, with color.light: yes, the colour of the
  // light while it is on (see _lightGlow); else the material of the model. Objects of several
  // materials keep them.
  private _updatecolor(item: EntityConfig, index: number): void {
    const glow = this._lightGlow(item);
    this._glows[index] = JSON.stringify(glow || null);
    let j = 0;
    this._object_ids[index].objects.forEach((element) => {
      const _object: any = this._object(element.object_id);

      if (_object) {
        const initial: any = this._initialmaterial[index][j];
        const cloned: any = this._clonedmaterial[index][j];
        let color: string | undefined;
        let emissive: { color: string; intensity: number } | undefined;
        // A state, then limits (above, below), then a gradient: see colorcondition.ts.
        const choice = chooseColor(item.colorcondition, this._states[index], colorAt, colorHex);
        if (choice) {
          const colorarray = String(choice.color).split(',');
          color =
            colorarray.length == 3
              ? rgbToHex(Number(colorarray[0]), Number(colorarray[1]), Number(colorarray[2]))
              : choice.color;
          // glow: the objects also shine in that colour, so that a dark object or one with a
          // texture (a console that turns on) shows it.
          const shine = this._num(choice.glow, NaN);
          if (shine >= 0) emissive = { color, intensity: shine };
        }
        if (color === undefined && glow) {
          color = glow.color;
          emissive = { color: glow.color, intensity: glow.glow };
        }
        if (color !== undefined && cloned && !Array.isArray(_object.material)) {
          _object.material = cloned;
          cloned.color.set(color);
          // The glow of the light, or none: the one of the material of the model.
          if (cloned.emissive && initial && initial.emissive) {
            if (emissive) {
              cloned.emissive.set(emissive.color);
              cloned.emissiveIntensity = emissive.intensity;
            } else {
              cloned.emissive.copy(initial.emissive);
              cloned.emissiveIntensity = initial.emissiveIntensity;
            }
          }
        } else if (color === undefined && initial) {
          _object.material = initial;
        }
      }
      j += 1;
    });
  }

  // color.light: yes: while the entity is on, the colour its light reports (white when none) and
  // a glow as strong as glow (1 when missing, 0 none) times the brightness of the light. A LED
  // strip coloured as its light. Undefined while it is off, or without color.light.
  private _lightGlow(item: EntityConfig): { color: string; glow: number } | undefined {
    if (!item.color || !switchOn(item.color, 'light', false) || !this._hass) return undefined;
    const stateObj = this._hass.states[item.entity];
    if (!stateObj || stateObj.state !== 'on') return undefined;
    const rgb = (lightColor(stateObj) || [255, 255, 255]).map((v) => Math.max(0, Math.min(255, Math.round(v))));
    const brightness = Number(stateObj.attributes.brightness);
    const level = brightness > 0 ? Math.min(brightness, 255) / 255 : 1;
    return {
      color: rgbToHex(rgb[0], rgb[1], rgb[2]),
      glow: Math.round(Math.max(0, this._num(item.color.glow, 1)) * level * 1000) / 1000,
    };
  }

  private _updatehide(entity: EntityConfig, index: number): void {
    // hide the object when the state is equal to the configured value
    this._object_ids[index].objects.forEach((element) => {
      //object clickable: check layers solution
      const _object: any = this._object(element.object_id);

      if (_object) {
        if (this._states[index] == entity.hide.state) {
          //TODO: Layers to hide ?
          _object.visible = false;
        } else {
          _object.visible = true;
        }
      }
    });
    this._invalidateShadows();
  }

  private _updateshow(entity: EntityConfig, index: number): void {
    // hide the object when the state is equal to the configured value
    this._object_ids[index].objects.forEach((element) => {
      const _object: any = this._object(element.object_id);

      if (_object) {
        if (this._states[index] == entity.show.state) {
          _object.visible = true;
        } else {
          //TODO: Layers to hide ?
          _object.visible = false;
        }
      }
    });
    this._invalidateShadows();
  }

  // end of manage entity types

  private _needsAnimationLoop() {
    // Showers, rotations, tweens (doors, covers, camera moves) and trackers still gliding or
    // fading (the model may not be loaded yet)
    return (
      this._showers.running ||
      this._rotating.moving ||
      playing().length > 0 ||
      this._trackers.needAnimation() ||
      this._walls.fading ||
      this._alarmPulse ||
      this._roomAlarms ||
      this._weatherFx.running ||
      this._roomFx.running
    );
  }

  // If every rotating entity and Tween is stopped, disable animation
  private _startOrStopAnimationLoop() {
    if (!this._renderer) return;
    // The loop runs only while the card is visible. It is (re)armed every time it is
    // needed: setAnimationLoop is idempotent, and _to_animate alone could be stale.
    if (this._isVisible !== false && this._needsAnimationLoop()) {
      if (!this._to_animate) {
        this._lastFrameTime = null;
        this._breakFrames();
        this._lastShadowTime = performance.now(); // nothing has moved yet
      }
      this._to_animate = true;
      this._renderer.setAnimationLoop((time) => this._animationLoop(time));
    } else {
      this._to_animate = false;
      this._lastFrameTime = null;
      if (this._renderer) {
        this._renderer.setAnimationLoop(null);
      }
    }
  }

  private _animationLoop(time?: number) {
    const now = time !== undefined ? time : performance.now();
    if (this._pace) this._screen.tick(now);
    // max_fps: a frame that comes too soon is left out, and the time is counted from the last one
    // that was drawn, so what moves keeps its speed. A few ms of slack: the screen's frames come
    // every 16.7 ms, a little early or late, and one at 33.2 ms must count for 30 fps.
    if (this._frameMs && this._lastFrameTime != null && now - this._lastFrameTime < this._frameMs - FRAME_SLACK_MS)
      return;
    // Seconds since the previous frame, capped so that a pause does not make things jump.
    const clockDelta = this._lastFrameTime != null ? Math.min((now - this._lastFrameTime) / 1000, 0.1) : 1 / 60;
    this._lastFrameTime = now;

    // What moves in this frame, read before updateTweens() lets the tweens that end now go.
    const rotating = this._rotating.moving;
    const tweening = playing().length > 0;
    const objectTweens = tweening && playing().some((t) => !this._cameraTweens.includes(t));
    const showering = this._showers.running;

    this._rotating.turn(clockDelta);

    // Step proportional to elapsed time (60 fps = 1 step), capped after long pauses.
    this._showers.animate(clockDelta * 60);
    this._walls.step(clockDelta);
    this._weatherFx.step(clockDelta, now);
    this._roomFx.step(clockDelta);

    updateTweens();

    this._trackers.animate(clockDelta);
    if (this._alarmPulse) this._pulseOpenings(now);
    if (this._roomAlarms) this._pulseAlarms(now);

    // Only moving objects change the shadows (not the shower, the trackers or the camera). Redrawing
    // every shadow map at every frame of a door is dozens of passes over the whole model per frame:
    // they follow the door a few times per second and take its final position when it stops.
    const objectsStopped = objectTweens && !playing().some((t) => !this._cameraTweens.includes(t));
    if ((rotating || objectTweens) && (objectsStopped || now - this._lastShadowTime >= MOVING_SHADOW_MS)) {
      this._lastShadowTime = now;
      this._invalidateShadows();
    }

    // Trackers, the shower and the weather do not need every frame of the display (the last one is always drawn).
    const light = !rotating && !tweening;
    const slow =
      light &&
      (showering ||
        this._alarmPulse ||
        this._roomAlarms ||
        this._trackers.needAnimation() ||
        this._weatherFx.running ||
        this._roomFx.running);
    const throttled = slow && now - this._lastRenderTime < LIGHT_ANIMATION_FRAME_MS;
    if (!throttled && (this._isVisible || this._needsAnimationLoop())) {
      this._lastRenderTime = now;
      if (this._meter || this._pace)
        this._measureLoop(now, [this._frameMs - FRAME_SLACK_MS, slow ? LIGHT_ANIMATION_FRAME_MS : 0]);
      this._render();
    }

    // Tween onComplete runs while the tween is still listed: stop here once nothing is left.
    if (!this._needsAnimationLoop()) {
      this._startOrStopAnimationLoop();
    }
  }

  protected render(): TemplateResult | void {
    if (this._config.show_error) {
      return this._showError(this._t('show_error'));
    }

    let htmlHeight: string;
    // The panel view adds the safe areas of the phone (the status bar, the bar of the gestures) to the page:
    // without taking them off the page was higher than the screen, and it scrolled under the fingers.
    if (this._ispanel())
      htmlHeight =
        'calc(100vh - var(--header-height) - var(--safe-area-inset-top, 0px) - var(--safe-area-inset-bottom, 0px))' +
        '; touch-action: none';
    else htmlHeight = 'auto';

    return html`
      <ha-card
        tabindex="0"
        .style=${`${
          this._config.style ||
          'overflow: hidden; width: auto; height: ' + htmlHeight + '; position: relative; isolation: isolate;'
        }`}
        id="${this._card_id}"
      >
      </ha-card>
    `;
  }

  private _showWarning(warning: string): TemplateResult {
    return html`<hui-warning>${warning}</hui-warning>`;
  }

  private _showError(error: string): TemplateResult {
    const errorCard = document.createElement('hui-error-card');
    errorCard.setConfig({
      type: 'error',
      error,
      origConfig: this._config,
    });

    return html`${errorCard}`;
  }

  static get styles(): CSSResultGroup {
    return cardStyles;
  }
}

// The original card (adizanni/floor3d-card) defines the same elements: when both are loaded, the first
// one stays and the other one leaves it alone instead of failing. The card picker of Home Assistant
// lists this card under its name in HACS, and only when it is the one defined: until 2.12.1 it also
// listed it when the original was, with the same name as the original.
if (!customElements.get('floor3d-card')) {
  customElements.define('floor3d-card', Floor3dCard);
  (window as any).customCards = (window as any).customCards || [];
  (window as any).customCards.push({
    type: 'floor3d-card',
    name: 'floor3d-card mod',
    preview: true,
    description: 'A custom card to visualize and activate entities in a live 3D model',
  });
} else {
  console.warn(
    'floor3d-card mod: custom:floor3d-card is already defined by another resource, probably the original card',
  );
}
