// Card editor built on the components of Home Assistant (ha-form and its selectors, ha-sortable,
// ha-expansion-panel), like the editors of the built-in cards: Home Assistant 2024.1 or newer.
//
// The config goes through normalizeConfig() when it comes in and cleanConfig() when it goes out
// (config.ts). Home Assistant passes back every config the editor sends; the editor keeps its own
// copy, which holds the rows still empty (left out of the YAML), and goes on from it.
//
// The editor talks to the card shown next to it (the preview) through window events: it asks for
// the names of the objects of the model and for the current view, and turns on picking objects with
// a tap and highlighting them (see _onPreview() and the "Editor" part of floor3d-card.ts).
import { LitElement, html, css, nothing, TemplateResult, CSSResultGroup } from 'lit';
import { property, state } from 'lit/decorators.js';
import { repeat } from 'lit/directives/repeat.js';
import { fireEvent, HomeAssistant, LovelaceCardEditor } from './ha';
import {
  mdiAlertOutline,
  mdiArrowLeft,
  mdiCameraOutline,
  mdiChevronRight,
  mdiCursorDefaultClickOutline,
  mdiDelete,
  mdiDragHorizontalVariant,
  mdiGestureTap,
  mdiPause,
  mdiPencil,
  mdiPlay,
  mdiPlus,
  mdiRefresh,
} from '@mdi/js';
import {
  cleanConfig,
  copy,
  isObject,
  matchObjects,
  modelOf,
  normalizeConfig,
  objectPattern,
  switchDefaults,
  switchOn,
  valueDefaults,
} from './config';
import { CARD_VERSION, EDITOR_EVENT, PREVIEW_EVENT } from './const';
import { previewState } from './preview';
import { ObjectNames, Problem, findProblems, objectProblem } from './problems';
import {
  SimulatedValues,
  Simulation,
  Simulator,
  simulationNotice,
  simulatorOf,
  valuesOf,
  weatherChange,
  weatherOf,
  weatherSimulator,
} from './simulation';
import {
  ARRAY_VECTORS,
  BLOCK_SWITCHES,
  SECTIONS,
  TYPES,
  Schema,
  VECTOR_HEADINGS,
  cameraPlaceSchema,
  cameraPopupSchema,
  cameraSchema,
  colorConditionSchema,
  colorGradientSchema,
  imageOverrideSchema,
  entityActionsSchema,
  entitySchema,
  groupSchema,
  headingKey,
  helperFor,
  labelFor,
  localizeSchema,
  objectField,
  objectListField,
  MAP_KEYS,
  mapSchema,
  personSchema,
  markerSchema,
  markerPlaceSchema,
  roomAlarmsSchema,
  roomEffectsSchema,
  roomSchema,
  roomSensorsSchema,
  simulatorSchema,
  typeSchema,
  vector,
  zoomObjectSchema,
  zoomSchema,
} from './editor-schema';
import { pickLanguage } from './localize/localize';
import { ROOM_KEYS } from './maps';
import { point } from './cameras';
import { weatherClouds } from './sky';
import { bearingDegrees } from './weather-fx';
import { Translator, translator } from './localize/editor';

type ListKey = 'entities' | 'object_groups' | 'zoom_areas' | 'rooms' | 'maps' | 'people' | 'cameras' | 'markers';
type View = { list?: ListKey; index?: number };
// Where a picked object goes: a field of the config (path of keys), or the objects of a group. point:
// the point of the model that was tapped, for the place of a camera (path: its position).
type PickTarget = { path: (string | number)[]; add?: boolean; point?: boolean };

// Home Assistant builds the preview again, model included, at every config it gets: the config goes
// to it this long after the last change, and at once when a field is left or something is clicked.
const CONFIG_DELAY_MS = 1000;
// Problems shown before the button that shows them all.
const FEW_PROBLEMS = 4;
// Configure: the second tap of two this close is not another tap on the object.
const SECOND_TAP_MS = 350;

// Switches written 'yes'/'no' in the YAML and shown as toggles, with the value used when missing: the
// list of config.ts (sky, no longer used, has no toggle).
const SWITCHES: { [key: string]: 'yes' | 'no' } = Object.fromEntries(
  Object.entries(switchDefaults()).filter(([key]) => key !== 'sky'),
);

// Top-level switches: 'yes'/'no' in the config, true/false in the form.
function switchesToForm(object: any, switches: { [key: string]: 'yes' | 'no' }): any {
  const data = { ...object };
  Object.entries(switches).forEach(([key, fallback]) => {
    const value = data[key] ?? fallback;
    data[key] = value === true || value === 'yes';
  });
  return data;
}

function switchesFromForm(data: any, original: any, switches: { [key: string]: 'yes' | 'no' }): any {
  const object = { ...data };
  Object.entries(switches).forEach(([key, fallback]) => {
    if (typeof object[key] !== 'boolean') return;
    const value = object[key] ? 'yes' : 'no';
    // Left out while it is the default and wasn't written before.
    if (value === fallback && (original || {})[key] === undefined) delete object[key];
    else object[key] = value;
  });
  return object;
}

// The top-level options in the form: switches as toggles, and the values left out because they are
// the default (language: auto, camera_popup_duration: 20...) shown as they are used.
function topToForm(config: any): any {
  const data = { ...valueDefaults(), ...switchesToForm(config, SWITCHES) };
  Object.entries(valueDefaults()).forEach(([key, value]) => {
    if (data[key] === undefined || data[key] === null || data[key] === '') data[key] = value;
  });
  return data;
}

// Values cleared in a form: removed from the config.
function dropEmpty(object: any): any {
  Object.keys(object).forEach((key) => {
    if (object[key] === undefined || object[key] === '' || object[key] === null) delete object[key];
  });
  return object;
}

// An entity in the form: yes/no switches of its options block as toggles, [x, y, z] lists as vectors.
function entityToForm(entity: any): any {
  const data = { ...entity };
  Object.entries(BLOCK_SWITCHES).forEach(([block, switches]) => {
    if (isObject(data[block]) || data.type3d === block) data[block] = switchesToForm(data[block] || {}, switches);
  });
  // light_object alone also means one light for all the objects (as in floor3dx-card).
  if (isObject(entity.light) && entity.light.light_object && entity.light.single == null) data.light.single = true;
  Object.entries(ARRAY_VECTORS).forEach(([block, keys]) => {
    if (!isObject(data[block])) return;
    data[block] = { ...data[block] };
    keys.forEach((key) => {
      const value = data[block][key];
      if (Array.isArray(value)) data[block][key] = { x: value[0], y: value[1], z: value[2] };
    });
  });
  return data;
}

function entityFromForm(data: any, original: any): any {
  const entity = dropEmpty({ ...data });
  if (entity.effect === 'none') delete entity.effect; // no animation is the same as without the option
  Object.entries(BLOCK_SWITCHES).forEach(([block, switches]) => {
    if (isObject(entity[block])) entity[block] = switchesFromForm(entity[block], (original || {})[block], switches);
  });
  const light = entity.light;
  const before = isObject((original || {}).light) ? original.light : {};
  if (isObject(light) && light.light_object) {
    if (light.single !== 'yes')
      delete light.light_object; // one light switched off: its object goes too
    else if (before.single == null) delete light.single; // light_object alone says it
  }
  Object.entries(ARRAY_VECTORS).forEach(([block, keys]) => {
    if (!isObject(entity[block])) return;
    keys.forEach((key) => {
      const value = entity[block][key];
      if (!isObject(value)) return;
      const list = [value.x, value.y, value.z];
      // Written as [x, y, z] once complete; while being typed it stays { x, y, z }.
      if (list.every((n) => typeof n === 'number' && isFinite(n))) entity[block][key] = list;
      else if (list.every((n) => n === undefined || n === null)) delete entity[block][key];
    });
  });
  Object.keys(entity).forEach((key) => {
    if (isObject(entity[key])) dropEmpty(entity[key]);
  });
  return entity;
}

// Buttons, links, menu entries and tabs of Home Assistant (button, ha-button, ha-icon-button,
// ha-list-item...): a tap on one may save, close or leave the editor (see _flushListener).
const CONTROL = /^(button|a)$|-(button|item|tab)$/;
const CONTROL_ROLES = ['button', 'link', 'menuitem', 'tab'];
const isControl = (el: EventTarget): boolean =>
  el instanceof Element && (CONTROL.test(el.localName) || CONTROL_ROLES.includes(el.getAttribute('role') || ''));

// Components of Home Assistant used by the editor. They are defined once any built-in editor with
// forms has been loaded: in the card dialog they usually are; otherwise the editors of the entities
// and tile cards load them.
const HA_COMPONENTS = ['ha-form', 'ha-expansion-panel'];
const haComponentsDefined = (): Promise<unknown> =>
  Promise.all(HA_COMPONENTS.map((name) => customElements.whenDefined(name)));

// true once the components are there; false when they aren't after 5 seconds (Home Assistant older
// than 2024.1, or a very slow one: the editor still comes when they arrive, see connectedCallback).
async function loadHaComponents(): Promise<boolean> {
  if (HA_COMPONENTS.every((name) => customElements.get(name))) return true;
  try {
    const helpers = await (window as any).loadCardHelpers();
    for (const config of [
      { type: 'entities', entities: [] },
      { type: 'tile', entity: 'sun.sun' },
    ]) {
      const card = await helpers.createCardElement(config);
      await (card.constructor as any).getConfigElement?.();
    }
  } catch (e) {
    // Home Assistant without loadCardHelpers: too old for this editor.
  }
  return Promise.race([
    haComponentsDefined().then(() => true),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 5000)),
  ]);
}

// The field with this name in a form of Home Assistant, which keeps each of its fields, and each grid of
// fields, in a shadow root: what it draws for it, when it is there.
function fieldIn(form: Element, name: string, depth = 0): Element | undefined {
  const inside = Array.from((form.shadowRoot || form).querySelectorAll('*')) as any[];
  const field = inside.find((el) => (el.name ?? el.schema?.name) === name);
  if (field || depth > 3) return field;
  for (const el of inside) {
    const found = el.shadowRoot && el.localName.startsWith('ha-form') ? fieldIn(el, name, depth + 1) : undefined;
    if (found) return found;
  }
  return undefined;
}

export class Floor3dCardEditor extends LitElement implements LovelaceCardEditor {
  @property({ attribute: false }) public hass?: HomeAssistant;
  @state() private _config?: any;
  @state() private _view: View = {};
  @state() private _expanded: string[] = [];
  @state() private _mode: 'loading' | 'ready' | 'unsupported' = 'loading';
  @state() private _modelObjects: string[] = [];
  @state() private _listObjects: string[] = [];
  @state() private _objectsModel?: string; // the model those of _modelObjects are of (modelOf in config.ts)
  @state() private _allProblems = false; // the panel of the problems shows them all
  private _known?: { model: string[]; list: string[]; names: ObjectNames };
  @state() private _picking?: PickTarget;
  @state() private _paused = false; // preview paused (see preview.ts)
  // An entity being made for an object tapped in the preview that none uses: shown after the last one
  // of the list, and in the configuration only once its entity is chosen.
  @state() private _draft?: any;
  // Live: the preview is the card as on the dashboard, without the tools of the editor; else Configure.
  @state() private _live = false;
  // The states made up for the preview (simulation.ts), and whether there are any. Never in the config.
  private _simulation = new Simulation();
  @state() private _simulating = false;
  // A press on the preview in Configure, not let go yet: the config waits (see _flushListener).
  private _pressing = false;
  private _pickedAt = -Infinity; // when the last object was tapped in the preview
  // Shadows of the preview: the limit of the GPU of this device, the lights with shadows, the
  // entities (by position) whose lights are left without, and the material of the model that takes
  // the most texture units (they lower the limit).
  @state() private _shadows?: {
    budget: number;
    lights: number;
    dropped: number[];
    extralightmode: boolean;
    textures?: number;
    material?: string;
  };
  private _held?: string;
  private _pending?: any; // config waiting to be sent to Home Assistant
  private _timer?: number;
  private _flushListener = (ev?: Event): void => {
    // In Configure a tap on the preview opens the entity of the object: with a change still waiting,
    // Home Assistant would build the preview again under the finger and the tap would be lost. The
    // change goes a moment after the finger is up. Any other press sends it at once.
    if (ev && ev.type === 'pointerdown') this._pressing = previewState.mode === 'configure' && this._inPreview(ev);
    if (this._pressing && ev && ev.type !== 'focusin') return;
    // While an object group is open its objects come one after the other (picked in the preview,
    // chosen in the menu, taken out): Home Assistant would build the preview again after each of
    // them, back at its first view. So the config waits: leaving a field, a tap on the editor or on
    // the preview don't send it. It goes when the group is closed, with a tap on a button outside
    // the editor and the preview (Save, the X of the dialog, "Show code editor"), or when such a
    // button gets the focus (Save from the keyboard). A tap on the background of the dialog, on its
    // scroll bar or a swipe on a phone sent it until 2.12.1: the tenth time of #25.
    if (this._groupOpen && ev && !this._onControlOutside(ev)) return;
    if (ev && ev.type === 'focusin' && !this._groupOpen) return; // without a group, focus sends nothing
    this._flush();
  };

  // A tap on a control outside the editor and the preview, or the focus coming to one.
  private _onControlOutside(ev: Event): boolean {
    if (ev.type === 'focusout') return false;
    const path = ev.composedPath();
    return !path.includes(this) && !this._inPreview(ev) && path.some(isControl);
  }

  // The press on the preview is over: the change that was waiting goes.
  private _releaseListener = (): void => {
    if (!this._pressing) return;
    this._pressing = false;
    if (this._pending && !this._groupOpen) this._flushLater();
  };

  private _flushLater(): void {
    window.clearTimeout(this._timer);
    this._timer = window.setTimeout(() => {
      if (!this._pressing) this._flush();
    }, CONFIG_DELAY_MS);
  }

  // A tap on the card next to the editor (the preview).
  private _inPreview(ev: Event): boolean {
    return ev.composedPath().some((el) => (el as Element).localName === 'floor3d-card');
  }

  // An object group open in the editor (see _flushListener).
  private get _groupOpen(): boolean {
    return this._view.list === 'object_groups' && this._view.index !== undefined;
  }
  private _internal?: any;
  private _keys = new WeakMap<Record<string, unknown>, string>();
  private _objectlist?: string;
  private _previewListener = (ev: Event): void => this._onPreview((ev as CustomEvent).detail);
  private _translator?: Translator & { language: string };

  // The texts in the language of the card (its language option, else the one of the user).
  private get _tr(): Translator {
    const language = pickLanguage(
      this._config && this._config.language,
      this.hass && this.hass.locale && this.hass.locale.language,
      this.hass && this.hass.language,
    );
    if (!this._translator || this._translator.language !== language)
      this._translator = { ...translator(language), language };
    return this._translator;
  }

  private _t(key: string, vars?: { [name: string]: string | number }): string {
    return this._tr.t(key, vars);
  }

  public connectedCallback(): void {
    super.connectedCallback();
    window.addEventListener(PREVIEW_EVENT, this._previewListener);
    // Leaving a field, or a click anywhere (the Save button of the dialog included), sends the config
    // waiting: Home Assistant always has the last one.
    this.addEventListener('focusout', this._flushListener);
    window.addEventListener('pointerdown', this._flushListener, true);
    window.addEventListener('focusin', this._flushListener, true);
    window.addEventListener('pointerup', this._releaseListener, true);
    window.addEventListener('pointercancel', this._releaseListener, true);
    this._paused = previewState.paused;
    previewState.mode = this._live ? 'live' : 'configure';
    this._toPreview({ mode: previewState.mode });
    this._toPreview({ request: 'objects' });
    if (this._mode === 'loading') {
      loadHaComponents().then((ready) => {
        if (this._mode !== 'loading') return;
        if (ready) this._mode = 'ready';
        else {
          // The YAML editor is still there; the form comes if the components arrive after all.
          this._mode = 'unsupported';
          haComponentsDefined().then(() => (this._mode = 'ready'));
        }
      });
    }
  }

  public disconnectedCallback(): void {
    super.disconnectedCallback();
    window.removeEventListener(PREVIEW_EVENT, this._previewListener);
    this.removeEventListener('focusout', this._flushListener);
    window.removeEventListener('pointerdown', this._flushListener, true);
    window.removeEventListener('focusin', this._flushListener, true);
    window.removeEventListener('pointerup', this._releaseListener, true);
    window.removeEventListener('pointercancel', this._releaseListener, true);
    this._stopSimulation();
    previewState.mode = undefined;
    this._pressing = false;
    this._flush();
    // The next editor starts with a live preview; a preview still paused shows the model.
    const paused = previewState.paused;
    previewState.paused = false;
    this._toPreview({ pick: false, mode: undefined, highlight: [], ...(paused ? { request: 'resume' } : {}) });
  }

  public setConfig(config: any): void {
    const json = JSON.stringify(config);
    const own = this._internal && json === this._held;
    this._held = json;
    if (!own) {
      // A config written elsewhere (the YAML editor): it wins over the one waiting to be sent.
      window.clearTimeout(this._timer);
      this._pending = undefined;
      this._draft = undefined;
    }
    const normalized: any = normalizeConfig(own ? this._internal : config);
    if (!Array.isArray(normalized.entities)) normalized.entities = [];
    if (!this._config) this._expanded = normalized.entities.length ? ['entities'] : ['model'];
    this._config = normalized;
    this._loadObjectList();
  }

  // --- Config changes -------------------------------------------------------------------------

  private _update(config: any): void {
    this._config = config;
    this._internal = normalizeConfig(config);
    this._pending = cleanConfig(config);
    this._checkSimulation();
    window.clearTimeout(this._timer);
    if (this._groupOpen) {
      // The config waits until the group is closed (see _flushListener); the preview outlines its
      // objects now.
      this._highlightCurrent();
    } else {
      this._flushLater();
    }
  }

  // Sends the config waiting, if any: true when Home Assistant got a new one (and so builds the
  // preview again).
  private _flush(): boolean {
    window.clearTimeout(this._timer);
    this._timer = undefined;
    const clean = this._pending;
    this._pending = undefined;
    if (!clean) return false;
    const json = JSON.stringify(clean);
    if (json === this._held) return false; // same YAML (a row still empty was added): nothing to send
    this._held = json;
    fireEvent(this, 'config-changed', { config: clean });
    return true;
  }

  // Pause and reload of the preview, at the top of the editor and of each item.
  private _previewButtons(): TemplateResult {
    return html`
      <ha-icon-button
        .label=${this._t(this._paused ? 'ui.resume_preview' : 'ui.pause_preview')}
        .path=${this._paused ? mdiPlay : mdiPause}
        @click=${() => this._setPaused(!this._paused)}
      ></ha-icon-button>
      <ha-icon-button
        .label=${this._t('ui.reload_preview')}
        .path=${mdiRefresh}
        @click=${() => this._reloadPreview()}
      ></ha-icon-button>
    `;
  }

  private _setPaused(paused: boolean): void {
    this._paused = paused;
    previewState.paused = paused;
    if (paused) {
      previewState.image = undefined;
      this._toPreview({ request: 'snapshot' });
    } else {
      this._reloadPreview();
    }
  }

  // The config waiting, if any, makes Home Assistant build the preview again; otherwise the preview
  // loads the model again.
  private _reloadPreview(): void {
    if (!this._flush()) this._toPreview({ request: 'reload' });
  }

  private _setTop(data: any): void {
    this._update(dropEmpty(switchesFromForm(data, this._config, SWITCHES)));
  }

  private _list(key: ListKey): any[] {
    return Array.isArray(this._config[key]) ? this._config[key] : [];
  }

  private _setList(key: ListKey, list: any[]): void {
    this._update({ ...this._config, [key]: list });
  }

  // An item of a list; after the last entity, the one being made for a tapped object (_draft).
  private _item(key: ListKey, index: number): any {
    const list = this._list(key);
    return key === 'entities' && index === list.length ? this._draft : list[index];
  }

  private _setItem(key: ListKey, index: number, item: any): void {
    if (this._draft && key === 'entities' && index === this._list(key).length) {
      if (!item.entity) {
        this._draft = item;
        this._highlightCurrent();
        return;
      }
      this._draft = undefined; // it has its entity: an entity as the others from now on
      item = { entity: item.entity, ...item }; // written first, as in the others
    }
    const list = this._list(key).slice();
    list[index] = item;
    this._setList(key, list);
  }

  // A stable key for each row, so that dragging and editing keep the row elements.
  private _key(item: any): string {
    if (!isObject(item)) return String(item);
    if (!this._keys.has(item)) this._keys.set(item, Math.random().toString(36).slice(2));
    return this._keys.get(item) as string;
  }

  // --- Preview (the card next to the editor) ------------------------------------------------------

  private _toPreview(detail: any): void {
    window.dispatchEvent(new CustomEvent(EDITOR_EVENT, { detail }));
  }

  private _onPreview(detail: any): void {
    if (!detail) return;
    if (detail.objects) {
      this._modelObjects = detail.objects;
      this._objectsModel = detail.model ?? modelOf(this._config);
      // The preview is created again at every change of the config: it gets the state again.
      this._toPreview({ mode: previewState.mode, ...(this._picking ? { pick: true } : {}) });
      this._highlightCurrent();
    }
    if (detail.shadows) this._shadows = detail.shadows;
    // A new preview showing the picture of the pause, while objects are being picked: the model.
    if (detail.paused && (this._picking || this._simulating || this._live)) this._toPreview({ request: 'live' });
    if (detail.picked) {
      const second = performance.now() - this._pickedAt < SECOND_TAP_MS;
      this._pickedAt = performance.now();
      if (this._picking) this._onPicked(detail.picked, detail);
      else if (!second) this._openObject(detail.picked);
    }
    if (detail.camera && this._cameraTarget) {
      const target = this._cameraTarget;
      this._cameraTarget = undefined;
      this._applyCamera(target, detail.camera);
    }
  }

  private _cameraTarget?: { list?: ListKey; index?: number };

  private _useCurrentView(list?: ListKey, index?: number): void {
    // A paused preview answers with the camera of the last live one: the pause stays.
    this._cameraTarget = { list, index };
    this._toPreview({ request: 'camera' });
  }

  private _applyCamera(target: { list?: ListKey; index?: number }, camera: any): void {
    const round = (v: any): any => ({ x: +v.x.toFixed(2), y: +v.y.toFixed(2), z: +v.z.toFixed(2) });
    const values = {
      camera_position: round(camera.camera_position),
      camera_target: round(camera.camera_target),
      camera_rotate: {
        x: +camera.camera_rotate.x.toFixed(4),
        y: +camera.camera_rotate.y.toFixed(4),
        z: +camera.camera_rotate.z.toFixed(4),
      },
    };
    if (target.list) {
      const item = { ...this._list(target.list)[target.index as number], ...values };
      this._setItem(target.list, target.index as number, item);
    } else {
      this._update({ ...this._config, ...values });
    }
  }

  private _startPick(target: PickTarget): void {
    const same = this._picking && JSON.stringify(this._picking) === JSON.stringify(target);
    this._picking = same ? undefined : target;
    // Objects are picked in the model: a paused preview showing its picture loads it, and the
    // pause stays (before, picking resumed the preview, which went back to the initial view).
    if (!same && this._paused) this._toPreview({ request: 'live' });
    this._toPreview({ pick: !same });
  }

  // The entities that use an object, by their position: those whose object_id names it, alone, with *
  // or in its group; when there are none, those that have it in their options (the pane or the hinge
  // of a door, the object of a light).
  private _entitiesOf(name: string): number[] {
    const names = (id: any): boolean => (objectPattern(id) ? matchObjects(id, [name]).length > 0 : id === name);
    const entities = this._list('entities').map((item) => (isObject(item) ? item : {}));
    const find = (uses: (entity: any) => boolean): number[] =>
      entities.map((entity, i) => (uses(entity) ? i : -1)).filter((i) => i >= 0);
    const found = find((entity) => {
      const group = /^<(.*)>$/.exec(entity.object_id);
      if (!group) return names(entity.object_id);
      const objects = this._list('object_groups').find((g) => isObject(g) && g.object_group === group[1])?.objects;
      return (objects || []).some((o: any) => names(isObject(o) ? o.object_id : o));
    });
    if (found.length) return found;
    return find(({ door, cover, light }) => [door?.pane, door?.hinge, cover?.pane, light?.light_object].includes(name));
  }

  // Configure: an object tapped in the preview. Its entity opens, or the next one when several use it
  // and one of them is open already; for an object none uses, a new one with the object written in.
  private _openObject(name: string): void {
    const used = this._entitiesOf(name);
    if (this._draft && !used.length && this._draft.object_id === name) return; // it is being made already
    if (used.length) {
      const open = this._view.list === 'entities' ? used.indexOf(this._view.index as number) : -1;
      this._edit('entities', used[(open + 1) % used.length]);
    } else {
      this._edit('entities', this._list('entities').length);
      this._draft = { entity: '', object_id: name };
    }
    // On a narrow screen the preview is under the editor: what was opened comes into view.
    void this.updateComplete.then(() =>
      this.shadowRoot?.querySelector('.subheader')?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }),
    );
  }

  private _onPicked(name: string, detail: any = {}): void {
    const target = this._picking as PickTarget;
    if (target.point) {
      // The place of a camera: the point, and its level when the model has more than one.
      if (!Array.isArray(detail.point)) return;
      this._picking = undefined;
      this._toPreview({ pick: false });
      const [list, index] = target.path as [ListKey, number];
      const current = this._list(list)[index];
      const item = { ...(isObject(current) ? current : { entity: current }), position: detail.point };
      if (detail.level !== undefined) item.level = detail.level;
      this._setItem(list, index, item);
      return;
    }
    if (target.add) {
      // Objects of a group: a tap adds the object, a second tap takes it out.
      const [list, index] = target.path as [ListKey, number];
      const group = { ...this._list(list)[index] };
      const objects = (group.objects || []).slice();
      const at = objects.findIndex((o) => (isObject(o) ? o.object_id : o) === name);
      if (at >= 0) objects.splice(at, 1);
      else objects.push({ object_id: name });

      this._setItem(list, index, { ...group, objects });
    } else {
      this._picking = undefined;
      this._toPreview({ pick: false });
      const [list, index] = target.path as [ListKey, number];
      if (this._draft && this._item(list, index) === this._draft) {
        this._setItem(list, index, { ...this._draft, object_id: name });
      } else this._setPath(target.path, name);
    }
  }

  // Sets config[path[0]][path[1]]... = value.
  private _setPath(path: (string | number)[], value: any): void {
    const config = copy(this._config);
    let object = config;
    path.slice(0, -1).forEach((key) => {
      if (object[key] === undefined) object[key] = {};
      object = object[key];
    });
    object[path[path.length - 1]] = value;
    this._update(config);
  }

  // --- Configure and Live ----------------------------------------------------------------------------

  // The preview changes what a tap does, not where its camera is: it is not built again, unless a
  // change was still waiting. Never in the config.
  private _setLive(live: boolean): void {
    if (live === this._live) return;
    if (live) {
      if (this._picking) this._startPick(this._picking);
      this._stopSimulation(); // the real states
    }
    this._live = live;
    previewState.mode = live ? 'live' : 'configure';
    // Live shows what was set up until now, the objects of an open group too.
    if (live) this._flush();
    if (live && this._paused) this._toPreview({ request: 'live' });
    this._toPreview({ mode: previewState.mode });
    this._highlightCurrent();
  }

  private _renderMode(): TemplateResult {
    const button = (live: boolean, text: string, icon: string): TemplateResult => html`
      <button aria-pressed=${this._live === live ? 'true' : 'false'} @click=${() => this._setLive(live)}>
        <ha-svg-icon .path=${icon}></ha-svg-icon>${text}
      </button>
    `;
    return html`
      <div class="mode" role="group">
        ${button(false, this._t('ui.mode_configure'), mdiPencil)}
        ${button(true, this._t('ui.mode_live'), mdiGestureTap)}
      </div>
    `;
  }

  // --- Simulator -----------------------------------------------------------------------------------

  // An entity tried in the preview with these values: the preview draws it so, Home Assistant hears
  // nothing of it. It lasts, whatever the real states do, until the simulation is turned off, the
  // editor is closed or its preview goes Live.
  private _simulate(id: string, simulator: Simulator, values: SimulatedValues): void {
    this._simulation.set(id, simulator, values);
    previewState.simulation = {
      hass: (hass) => this._simulation.hass(hass),
      notice: () =>
        simulationNotice(this._t('ui.simulating'), this._t('ui.stop_simulation'), () => this._stopSimulation()),
    };
    this._simulating = true;
    // A preview showing the picture of the pause has nothing to move: the model.
    if (this._paused) this._toPreview({ request: 'live' });
    this._toPreview({ simulation: true });
    this.requestUpdate();
  }

  // An entity taken out of the card, or that is of another type now, is no longer simulated. The weather
  // is not one of its entities: it is, as long as it is the weather of the card.
  private _checkSimulation(): void {
    if (!this._simulating) return;
    const gone = this._simulation.keep((id) => [
      ...this._list('entities')
        .filter((item) => isObject(item) && item.entity === id)
        .map((item) => simulatorOf(item, this.hass?.states[id])?.kind),
      ...(this._config.weather === id ? ['weather'] : []),
    ]);
    if (!this._simulation.active) this._stopSimulation();
    else if (gone) this._toPreview({ simulation: true });
  }

  private _stopSimulation(): void {
    if (!this._simulating) return;
    this._simulation.clear();
    this._simulating = false;
    previewState.simulation = undefined;
    this._toPreview({ simulation: false });
  }

  private _renderSimulating(): TemplateResult | typeof nothing {
    if (!this._simulating) return nothing;
    return html`
      <div class="simulating" role="status">
        <span>${this._t('ui.simulating')}</span>
        <button class="stop" @click=${() => this._stopSimulation()}>${this._t('ui.stop_simulation')}</button>
      </div>
    `;
  }

  // Try it: a light on or off, its brightness and colour; an opening open or closed; a cover at a position.
  private _renderSimulator(entity: any): TemplateResult | typeof nothing {
    const simulator = simulatorOf(entity, this.hass?.states[entity.entity]);
    return this._renderTry(entity.entity, simulator, this._t('headings.simulator'));
  }

  // The weather: its condition, its clouds and its wind, with a line when the options of the card leave
  // some of it out of sight.
  private _renderWeatherSimulator(): TemplateResult | typeof nothing {
    const id = this._config.weather;
    const sky = this._config.backgroundColor === 'sky' && switchOn(this._config, 'sky_clouds', true);
    const note = !switchOn(this._config, 'weather_effects', false)
      ? this._t('ui.weather_effects_off')
      : this._config.weather_clouds !== 'layer' && !sky
        ? this._t('ui.weather_clouds_puffs')
        : undefined;
    return this._renderTry(id, weatherSimulator(this.hass?.states[id]), this._t('headings.weather_simulator'), note);
  }

  private _renderTry(
    id: string,
    simulator: Simulator,
    heading: string,
    note?: string,
  ): TemplateResult | typeof nothing {
    if (!simulator) return nothing;
    const real = this.hass.states[id];
    const weather = simulator.kind === 'weather';
    const values =
      this._simulation.values(id, simulator) ||
      (weather
        ? weatherOf(real, weatherClouds, bearingDegrees(real.attributes.wind_bearing))
        : valuesOf(simulator, real));
    const data = Object.fromEntries(Object.entries(values).map(([key, value]) => ['simulated_' + key, value]));
    return html`
      <div class="simulator">
        ${this._form(
          simulatorSchema(simulator, values.on),
          data,
          (changed) => {
            const next: SimulatedValues = Object.fromEntries(
              Object.entries(changed).map(([key, value]) => [key.replace('simulated_', ''), value]),
            );
            this._simulate(id, simulator, weather ? weatherChange(values, next, weatherClouds) : next);
          },
          heading,
        )}
        ${note ? html`<div class="hint">${note}</div>` : nothing}
        <div class="hint">${this._t('ui.simulator_hint')}</div>
      </div>
    `;
  }

  // The objects shown in the preview while a row is under the mouse or an item is edited.
  private _highlight(ids: string[]): void {
    if (this._live) ids = [];
    this._toPreview({ highlight: ids.filter((id) => typeof id === 'string' && id !== '') });
  }

  private _highlightCurrent(): void {
    const { list, index } = this._view;
    this._highlight(list && index !== undefined ? this._itemObjects(list, this._item(list, index)) : []);
  }

  private _itemObjects(list: ListKey, item: any): string[] {
    if (!isObject(item) || list === 'maps' || list === 'people' || list === 'cameras') return [];
    if (list === 'markers') return item.object_id ? [item.object_id] : [];
    if (list === 'object_groups') return (item.objects || []).map((o) => (isObject(o) ? o.object_id : o));
    return [item.object_id];
  }

  // Objects offered in the object menus: groups first, then the objects of the model.
  private _objectOptions(): string[] {
    const groups = this._list('object_groups')
      .filter((g) => isObject(g) && g.object_group)
      .map((g) => '<' + g.object_group + '>');
    const names = Array.from(new Set([...this._modelObjects, ...this._listObjects])).sort((a, b) =>
      a.toLowerCase().localeCompare(b.toLowerCase()),
    );
    return [...groups, ...names];
  }

  // objectlist: a JSON file next to the model whose keys are the names of the objects.
  private _loadObjectList(): void {
    const { path, objectlist } = this._config || {};
    const url = objectlist && path ? path.replace(/\/?$/, '/') + objectlist : undefined;
    if (url === this._objectlist) return;
    this._objectlist = url;
    this._listObjects = [];
    if (!url) return;
    fetch(url)
      .then((response) => (response.ok ? response.json() : {}))
      .then((json) => {
        if (this._objectlist === url) this._listObjects = Object.keys(json || {});
      })
      .catch(() => undefined);
  }

  protected updated(changed: Map<string, any>): void {
    if (changed.has('_view') || changed.has('_draft')) this._highlightCurrent();
    if (changed.has('_view')) {
      // An object group closed: what changed in it goes now (see _flushListener).
      const before = changed.get('_view');
      if (before && before.list === 'object_groups' && before.index !== undefined && !this._groupOpen) this._flush();
    }
  }

  // --- Rendering ---------------------------------------------------------------------------------

  protected render(): TemplateResult | typeof nothing {
    if (!this.hass || !this._config) return nothing;
    if (this._mode !== 'ready')
      return html`<div class="loading">${this._t(this._mode === 'loading' ? 'ui.loading' : 'ui.unsupported')}</div>`;
    if (this._live)
      return html`${this._renderMode()}
        <div class="hint">${this._t('ui.live_hint')}</div>`;
    const { list, index } = this._view;
    if (list && index !== undefined && this._item(list, index) !== undefined) {
      return this._renderItemEditor(list, index);
    }
    return html`
      ${this._renderMode()}
      <div class="version">floor3d-card ${CARD_VERSION} ${this._previewButtons()}</div>
      ${this._renderSimulating()} ${this._renderProblems(this._problems())}
      <div class="hint tap">${this._t('ui.configure_hint')}</div>
      ${SECTIONS.map((section) =>
        this._renderPanel(section.key, this._t('sections.' + section.key), section.icon, () =>
          this._renderContent(section.content(this._config), this._config, (data) => this._setTop(data), true),
        ),
      )}
      ${this._renderPanel(
        'entities',
        this._t('ui.entities', { count: this._list('entities').length }),
        'mdi:format-list-bulleted',
        () => this._renderList('entities', this._t('ui.add_entity'), { entity: '' }),
      )}
      ${this._renderPanel(
        'object_groups',
        this._t('ui.object_groups', { count: this._list('object_groups').length }),
        'mdi:group',
        () => this._renderList('object_groups', this._t('ui.add_group'), { object_group: '', objects: [] }),
      )}
      ${this._renderPanel(
        'zoom_areas',
        this._t('ui.views', { count: this._list('zoom_areas').length }),
        'mdi:magnify-expand',
        () => this._renderList('zoom_areas', this._t('ui.add_view'), { zoom: '' }),
      )}
    `;
  }

  private _renderPanel(
    key: string,
    title: string,
    icon: string,
    content: () => TemplateResult | TemplateResult[],
  ): TemplateResult {
    const expanded = this._expanded.includes(key);
    return html`
      <ha-expansion-panel
        outlined
        .header=${title}
        .expanded=${expanded}
        @expanded-changed=${(ev: CustomEvent) => {
          const now = ev.detail.expanded;
          if (now !== this._expanded.includes(key)) {
            this._expanded = now ? [...this._expanded, key] : this._expanded.filter((k) => k !== key);
          }
        }}
      >
        <ha-icon slot="leading-icon" .icon=${icon}></ha-icon>
        <div class="panel">${expanded ? content() : nothing}</div>
      </ha-expansion-panel>
    `;
  }

  // Forms, headings and the parts that aren't plain fields, in the order of the schema.
  private _renderContent(
    items: (Schema[] | string)[],
    data: any,
    onChange: (data: any) => void,
    top = false,
    list?: ListKey,
    index?: number,
  ): TemplateResult[] {
    return items.map((item) => {
      if (typeof item !== 'string') {
        return this._form(item, top ? topToForm(data) : entityToForm(data), (value) =>
          onChange(top ? value : entityFromForm(value, data)),
        );
      }
      switch (item) {
        case 'sun_roof':
          return this._form(
            [objectListField('sun_roof', this._objectOptions())],
            { sun_roof: Array.isArray(data.sun_roof) ? data.sun_roof : [] },
            (value) => onChange({ ...topToForm(data), sun_roof: value.sun_roof?.length ? value.sun_roof : undefined }),
            this._t('headings.sun_roof'),
          );
        case 'rooms':
          return html`
            <div class="heading">${this._t('headings.rooms')}</div>
            ${this._renderList('rooms', this._t('ui.add_room'), { name: '' })}
          `;
        case 'maps':
          return html`
            <div class="heading">${this._t('headings.maps')}</div>
            <div class="hint">${this._t('ui.maps_hint')}</div>
            ${this._renderList('maps', this._t('ui.add_map'), { key: '' })}
          `;
        case 'people_list':
          return this._renderList('people', this._t('ui.add_person'), { entity: '' });
        case 'cameras_list':
          return this._renderList('cameras', this._t('ui.add_camera'), { entity: '' });
        case 'markers_list':
          return this._renderList('markers', this._t('ui.add_marker'), { entity: '' });
        case 'colorcondition':
          return this._renderColorConditions(list as ListKey, index as number, data);
        case 'image_overrides':
          return this._renderImageOverrides(list as ListKey, index as number, data);
        case 'shadow_status':
          return this._renderShadowStatus();
        case 'weather_simulator':
          return html`${this._renderWeatherSimulator()}`;
        default:
          if (VECTOR_HEADINGS.includes(item)) {
            // A vector inside the options block: block.key
            const [block, key] = item.split('.');
            return this._form(
              [{ name: block, type: 'grid', schema: [vector(key)] }],
              entityToForm(data),
              (value) => onChange(entityFromForm(value, data)),
              this._t(headingKey(item)),
            );
          }
          return html`<div class="heading">${this._t('headings.' + item)}</div>`;
      }
    });
  }

  private _form(schema: Schema[], data: any, onChange: (data: any) => void, heading?: string): TemplateResult {
    // A vector alone gets its name above it (ha-form shows no label for a grid).
    const vectorAlone = schema.length === 1 && VECTOR_HEADINGS.includes(schema[0].name);
    const title = heading ?? (vectorAlone ? this._t(headingKey(schema[0].name)) : undefined);
    const { lookup } = this._tr;
    return html`
      ${title ? html`<div class="heading">${title}</div>` : nothing}
      <ha-form
        .hass=${this.hass}
        .data=${data}
        .schema=${localizeSchema(schema, lookup)}
        .computeLabel=${labelFor(lookup)}
        .computeHelper=${helperFor(lookup)}
        @value-changed=${(ev: CustomEvent) => {
          ev.stopPropagation();
          onChange(ev.detail.value);
        }}
      ></ha-form>
    `;
  }

  // --- Lists ---------------------------------------------------------------------------------------

  // An object id that the model doesn't have (a group: that the card doesn't define).
  private _missing(id: string): boolean {
    if (!id) return false;
    const problem = objectProblem(this._config, id, this._objectNames());
    return !!problem && problem.text !== 'group_empty';
  }

  // The objects an id can name: those of the model and of its list. Undefined while there are none.
  private _objectNames(): ObjectNames | undefined {
    const [model, list] = [this._modelObjects, this._listObjects];
    if (!model.length && !list.length) return undefined;
    if (this._known?.model !== model || this._known.list !== list)
      this._known = { model, list, names: new ObjectNames([...model, ...list], objectPattern) };
    return this._known.names;
  }

  // --- Problems ------------------------------------------------------------------------------------

  // The names come with the preview, for the model it shows: until those of the model of the configuration
  // are here, the objects are not checked.
  private get _objectsKnown(): boolean {
    return this._modelObjects.length > 0 && this._objectsModel === modelOf(this._config);
  }

  // What is wrong in the configuration (problems.ts), as it is now: a problem corrected is no longer there.
  private _problems(): Problem[] {
    const { states, config } = this.hass;
    // While Home Assistant starts, the entities come one after the other.
    const started = !config?.state || config.state === 'RUNNING';
    const problems = findProblems(this._config, {
      states: started && states && Object.keys(states).length ? states : undefined,
      objects: this._objectsKnown ? this._objectNames() : undefined,
      types: TYPES.map(([type]) => type),
      mapKeys: MAP_KEYS,
      roomKeys: ROOM_KEYS,
    });
    const s = this._shadows;
    // The lights left without shadow by the GPU: the section of the light says which and what to do. Not when
    // the limit is the one chosen (max_shadows, quality), nor from a paused preview, which may be behind.
    const chosen = Number(this._config.max_shadows ?? NaN) >= 0 || ['low', 'auto'].includes(this._config.quality);
    if (this._shadowsOver && !s.extralightmode && !chosen && !this._paused)
      problems.push({
        text: 'shadows',
        vars: { lights: String(s.lights), budget: String(s.budget) },
        section: 'light',
        field: 'shadow',
      });
    return problems;
  }

  private get _shadowsOver(): boolean {
    return switchOn(this._config, 'shadow', false) && !!this._shadows && this._shadows.lights > this._shadows.budget;
  }

  // The panel: each problem is a button that opens its field. In an item, those of the item. Nothing when
  // there are none.
  private _renderProblems(problems: Problem[], item = false): TemplateResult | typeof nothing {
    if (!problems.length) return nothing;
    const count = problems.length;
    const shown = item || this._allProblems || count <= FEW_PROBLEMS + 1 ? problems : problems.slice(0, FEW_PROBLEMS);
    return html`
      <div class="problems" role="region" aria-label=${this._t('problems.title')}>
        ${
          item
            ? nothing
            : html`<div class="count">
                <ha-svg-icon .path=${mdiAlertOutline}></ha-svg-icon>${this._t(
                  count === 1 ? 'problems.count_one' : 'problems.count_other',
                  { count },
                )}
              </div>`
        }
        <div class="list">
          ${shown.map(
            (problem) => html`
              <button class="problem" @click=${() => this._openProblem(problem)}>
                <span class="what">
                  ${item ? nothing : html`<b>${this._problemPlace(problem)}</b>`}
                  <span>${this._t('problems.' + problem.text, problem.vars)}</span>
                </span>
                <ha-svg-icon .path=${mdiChevronRight}></ha-svg-icon>
              </button>
            `,
          )}
        </div>
        ${
          item || count <= FEW_PROBLEMS + 1
            ? nothing
            : html`<button class="all" @click=${() => (this._allProblems = !this._allProblems)}>
                ${this._t(this._allProblems ? 'problems.fewer' : 'problems.all', { count })}
              </button>`
        }
        ${item || this._objectsKnown ? nothing : html`<div class="hint">${this._t('problems.objects_later')}</div>`}
      </div>
    `;
  }

  // Which item it is, or which section.
  private _problemPlace({ list, index, section }: Problem): string {
    if (!list) return this._t('sections.' + section);
    return this._t('ui.title_' + list) + ' · ' + this._describe(list, this._list(list)[index], index).primary;
  }

  private _openProblem({ list, index, section, field, row }: Problem): void {
    if (this._picking) this._startPick(this._picking);
    // A section that opens takes a moment: its fields are where they will stay after it.
    const opens = !list && !this._expanded.includes(section);
    if (list) {
      if (this._view.list !== list || this._view.index !== index) this._edit(list, index);
    } else {
      this._view = {};
      if (opens) this._expanded = [...this._expanded, section];
    }
    void this.updateComplete.then(() => window.setTimeout(() => this._showField(field, row), opens ? 350 : 0));
  }

  // Brings a field into view and outlines it for a moment.
  private _showField(name: string, row?: number): void {
    // A point is a grid of three numbers, with a name of its own.
    const has = (schema: Schema[]): boolean => schema.some((s) => s.name === name || (!!s.schema && has(s.schema)));
    const all = row === undefined ? 'ha-form' : '.row.condition ha-form';
    const forms = Array.from(this.shadowRoot.querySelectorAll<any>(all)).slice(row ?? 0);
    const form = forms.find((f) => f.schema && has(f.schema));
    // The objects of a group are rows, not a field.
    const field = (form && fieldIn(form, name)) || form || this.shadowRoot.querySelector('.rows');
    if (!field) return;
    const still = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    field.scrollIntoView({ block: 'center', behavior: still ? 'auto' : 'smooth' });
    const outline = { outline: '2px solid var(--primary-color, #03a9f4)', outlineOffset: '4px' };
    field.animate([outline, { ...outline, offset: 0.7 }, { ...outline, outlineColor: 'transparent' }], 2500);
  }

  // The objects of an entity: those of its group, or those its name with * matches.
  private _entityParts(id: string): string[] {
    if (!id) return [];
    const group = /^<(.*)>$/.exec(id);
    if (group) {
      const found = this._list('object_groups').find((g) => isObject(g) && g.object_group === group[1]);
      return found ? (found.objects || []).map((o) => (isObject(o) ? o.object_id : o)).filter((o) => o) : [];
    }
    if (objectPattern(id)) return matchObjects(id, Array.from(new Set([...this._modelObjects, ...this._listObjects])));
    return [id];
  }

  // The object of an entity in its line: a name with * says how many objects it matches.
  private _objectText(id: string): string {
    if (!id) return this._t('ui.no_object');
    if (this._missing(id)) return this._t('ui.not_in_model', { id });
    const known = Array.from(new Set([...this._modelObjects, ...this._listObjects]));
    if (!objectPattern(id) || known.length === 0) return id;
    const count = matchObjects(id, known).length;
    return this._t(count === 1 ? 'ui.matches_one' : 'ui.matches_other', { id, count });
  }

  private _describe(
    list: ListKey,
    item: any,
    index: number,
  ): { icon: string; primary: string; secondary: string; warning?: boolean } {
    if (list === 'entities') {
      const entity = isObject(item) ? item : { entity: item };
      const type = TYPES.find(([value]) => value === entity.type3d);
      const state = entity.entity && this.hass?.states[entity.entity];
      // The object_id of a tracker is only a name for what it draws.
      const tracker = entity.type3d === 'tracker';
      const missing = !tracker && this._missing(entity.object_id);
      const parts = [
        type ? this._t('types.' + type[0]) : this._t('ui.no_type'),
        tracker ? entity.object_id || '' : this._objectText(entity.object_id),
      ].filter((p) => p);
      if (entity.entity && !state) parts.unshift(this._t('ui.entity_not_found'));
      const noShadow = this._noShadow(index);
      if (noShadow) parts.push(this._t('ui.no_shadow'));
      return {
        icon: type ? type[1] : 'mdi:help-circle-outline',
        primary: this._entityName(entity),
        secondary: parts.join(' · '),
        warning: !state || !type || (!entity.object_id && !tracker) || missing || noShadow,
      };
    }
    if (list === 'object_groups') {
      const count = (item.objects || []).length;
      return {
        icon: 'mdi:group',
        primary: item.object_group || this._t('ui.no_name'),
        secondary: this._t(count === 1 ? 'ui.objects_one' : 'ui.objects_other', { count }),
        warning: !item.object_group,
      };
    }
    if (list === 'maps') {
      const preset = MAP_KEYS.includes(item.key);
      const range = [item.min, item.max].every((v) => v !== undefined && v !== '')
        ? `${item.min}–${item.max}${item.unit ? ' ' + item.unit : ''}`
        : '';
      return {
        icon: preset ? 'mdi:map-legend' : 'mdi:map-plus',
        primary: item.name || (preset ? this._t('options.map_key.' + item.key) : item.key) || this._t('ui.no_name'),
        secondary: [preset ? this._t('ui.map_preset') : this._t('ui.map_custom'), range].filter((p) => p).join(' · '),
        warning: !item.key,
      };
    }
    if (list === 'people') {
      const person = isObject(item) ? item : { entity: item };
      return {
        icon: 'mdi:account',
        primary: this._entityName(person),
        secondary: person.room
          ? this._t('ui.person_room', { room: this._entityName({ entity: person.room }) })
          : this._t('ui.no_room'),
        warning: !person.entity || !this.hass?.states[person.entity],
      };
    }
    if (list === 'cameras') {
      const camera = isObject(item) ? item : { entity: item };
      const placed = point(camera.position) !== undefined;
      const sensors = (
        Array.isArray(camera.popup_on) ? camera.popup_on : camera.popup_on ? [camera.popup_on] : []
      ).filter((id) => id).length;
      const parts = [this._t(placed ? 'ui.camera_on_map' : 'ui.camera_not_on_map')];
      if (sensors)
        parts.push(this._t(sensors === 1 ? 'ui.popup_sensors_one' : 'ui.popup_sensors_other', { count: sensors }));
      return {
        icon: camera.icon || 'mdi:cctv',
        primary: this._entityName(camera),
        secondary: parts.join(' · '),
        warning: !camera.entity || !this.hass?.states[camera.entity] || (!placed && !sensors),
      };
    }
    if (list === 'markers') {
      const marker = isObject(item) ? item : { entity: item };
      const placed = point(marker.position) !== undefined;
      return {
        icon: marker.icon || 'mdi:map-marker',
        primary: this._entityName(marker),
        secondary: placed
          ? this._t('ui.marker_point')
          : marker.object_id
            ? this._t('ui.around', { id: marker.object_id })
            : this._t('ui.marker_not_placed'),
        warning: !marker.entity || !this.hass?.states[marker.entity] || (!placed && !marker.object_id),
      };
    }
    if (list === 'zoom_areas') {
      const kind = item.object_id
        ? this._t('ui.around', { id: item.object_id })
        : this._t(item.camera_position ? 'ui.camera_position' : 'ui.not_set');
      return {
        icon: 'mdi:magnify-expand',
        primary: item.zoom || this._t('ui.no_name'),
        secondary: kind,
        warning: !item.zoom,
      };
    }
    const missing = this._missing(item.object_id);
    return {
      icon: 'mdi:floor-plan',
      primary: item.name || this._t('ui.no_name'),
      secondary: item.object_id
        ? missing
          ? this._t('ui.not_in_model', { id: item.object_id })
          : item.object_id
        : this._t('ui.no_object'),
      warning: !item.object_id || missing,
    };
  }

  private _entityName(entity: any): string {
    const state = entity.entity && this.hass?.states[entity.entity];
    return state ? state.attributes.friendly_name || entity.entity : entity.entity || this._t('ui.no_entity');
  }

  // The lights of the entity at this position are drawn without shadow: the GPU of this device draws
  // no more (see _shadowBudget in floor3d-card.ts).
  private _noShadow(index: number): boolean {
    const shadow = this._config.shadow === 'yes' || this._config.shadow === true;
    return shadow && !!this._shadows && this._shadows.dropped.includes(index);
  }

  // How many shadows the preview draws, against the limit of the GPU of this device. Past it, the
  // last lights get none and their light goes through the walls.
  private _renderShadowStatus(): TemplateResult {
    const s = this._shadows;
    if (!s) return html``;
    const counts = { lights: s.lights, budget: s.budget };
    if (!this._shadowsOver) return html`<div class="hint">${this._t('ui.shadows_ok', counts)}</div>`;
    if (s.extralightmode) return html`<ha-alert alert-type="info">${this._t('ui.shadows_extra', counts)}</ha-alert>`;
    const entities = this._list('entities');
    const names = s.dropped.map((i) =>
      entities[i] !== undefined
        ? this._entityName(isObject(entities[i]) ? entities[i] : { entity: entities[i] })
        : this._t('ui.other_lights'),
    );
    // A material of the model with many textures takes units the shadows could have.
    const material =
      s.textures && s.textures > 2
        ? ' ' + this._t('ui.shadows_material', { material: s.material || '', textures: s.textures })
        : '';
    return html`<ha-alert alert-type="warning"
      >${this._t('ui.shadows_over', { ...counts, names: names.join(', ') }) + material}</ha-alert
    >`;
  }

  private _renderList(list: ListKey, addLabel: string, newItem: any): TemplateResult {
    const items = this._list(list);
    return html`
      <ha-sortable
        handle-selector=".handle"
        @item-moved=${(ev: CustomEvent) => this._moveItem(list, ev.detail.oldIndex, ev.detail.newIndex)}
      >
        <div class="rows">
          ${repeat(
            items,
            (item) => this._key(item),
            (item, index) => {
              const d = this._describe(list, item, index);
              return html`
                <div
                  class="row"
                  @mouseenter=${() => this._highlight(this._itemObjects(list, item))}
                  @mouseleave=${() => this._highlight([])}
                >
                  <div class="handle"><ha-svg-icon .path=${mdiDragHorizontalVariant}></ha-svg-icon></div>
                  <ha-icon class="type" .icon=${d.icon}></ha-icon>
                  <div class="info" @click=${() => this._edit(list, index)}>
                    <span class="primary">${d.primary}</span>
                    <span class="secondary ${d.warning ? 'warning' : ''}">${d.secondary}</span>
                  </div>
                  <ha-icon-button
                    .label=${this._t('ui.edit')}
                    .path=${mdiPencil}
                    @click=${() => this._edit(list, index)}
                  ></ha-icon-button>
                  <ha-icon-button
                    .label=${this._t('ui.remove')}
                    .path=${mdiDelete}
                    @click=${() => this._removeItem(list, index)}
                  ></ha-icon-button>
                </div>
              `;
            },
          )}
        </div>
      </ha-sortable>
      <ha-button class="add" @click=${() => this._addItem(list, newItem)}>
        <ha-svg-icon slot="start" .path=${mdiPlus}></ha-svg-icon>${addLabel}
      </ha-button>
    `;
  }

  private _moveItem(list: ListKey, from: number, to: number): void {
    const items = this._list(list).slice();
    items.splice(to, 0, items.splice(from, 1)[0]);
    this._setList(list, items);
  }

  private _removeItem(list: ListKey, index: number): void {
    const items = this._list(list).slice();
    items.splice(index, 1);
    this._highlight([]);
    this._setList(list, items);
  }

  private _addItem(list: ListKey, item: any): void {
    const items = [...this._list(list), copy(item)];
    this._setList(list, items);
    this._edit(list, items.length - 1);
  }

  private _edit(list: ListKey, index: number): void {
    this._draft = undefined;
    this._view = { list, index };
  }

  private _back(): void {
    if (this._picking) this._startPick(this._picking);
    this._view = {};
    this._draft = undefined;
    this._highlight([]);
  }

  // --- Item editors --------------------------------------------------------------------------------

  private _renderItemEditor(list: ListKey, index: number): TemplateResult {
    const item = this._item(list, index);
    const draft = !!item && item === this._draft;
    const set = (value: any): void => this._setItem(list, index, value);
    let content: TemplateResult | TemplateResult[];
    if (list === 'entities') content = this._renderEntity(index, isObject(item) ? item : { entity: item }, set);
    else if (list === 'object_groups') content = this._renderGroup(index, item, set);
    else if (list === 'zoom_areas') content = this._renderZoom(index, item, set);
    else if (list === 'maps') content = this._renderMap(item, set);
    else if (list === 'people')
      content = this._form(personSchema(), isObject(item) ? item : { entity: item }, (value) => {
        const next = dropEmpty({ ...value });
        if (Array.isArray(next.sleep_states) && next.sleep_states.length === 0) delete next.sleep_states;
        set(next);
      });
    else if (list === 'cameras') content = this._renderCamera(index, isObject(item) ? item : { entity: item }, set);
    else if (list === 'markers') content = this._renderMarker(index, isObject(item) ? item : { entity: item }, set);
    else content = this._renderRoom(index, item, set);
    return html`
      ${this._renderMode()}
      <div class="subheader">
        <ha-icon-button
          .label=${this._t('ui.back')}
          .path=${mdiArrowLeft}
          @click=${() => this._back()}
        ></ha-icon-button>
        <span class="title">${draft ? this._t('ui.title_new_entity') : this._t('ui.title_' + list)}</span>
        ${this._previewButtons()}
      </div>
      ${
        draft
          ? html`<div class="hint tap">${this._t('ui.draft_hint', { id: item.object_id })}</div>`
          : this._renderProblems(
              this._problems().filter((p) => p.list === list && p.index === index),
              true,
            )
      }
      ${this._renderSimulating()} ${list === 'entities' && !draft ? this._renderShared(item) : nothing}
      ${list === 'entities' && isObject(item) ? this._renderSimulator(item) : nothing} ${content}
    `;
  }

  // Several entities on the same object: a tap on it in the preview opens them in turn.
  private _renderShared(item: any): TemplateResult | typeof nothing {
    const id = isObject(item) && this._entityParts(item.object_id)[0];
    const count = id ? this._entitiesOf(id).length : 0;
    if (count < 2) return nothing;
    return html`<div class="hint tap">${this._t('ui.shared_object', { id, count })}</div>`;
  }

  // Object field with the button that picks the object in the preview.
  private _objectRow(
    path: (string | number)[],
    schema: Schema[],
    data: any,
    onChange: (data: any) => void,
  ): TemplateResult {
    const active = this._picking && JSON.stringify(this._picking.path) === JSON.stringify(path);
    return html`
      <div class="object-row">
        ${this._form(schema, data, onChange)}
        <ha-icon-button
          class=${active ? 'picking' : ''}
          .label=${this._t('ui.pick')}
          .path=${mdiCursorDefaultClickOutline}
          @click=${() => this._startPick({ path })}
        ></ha-icon-button>
      </div>
      ${active ? html`<div class="hint">${this._t('ui.tap_object')}</div>` : nothing}
    `;
  }

  private _renderEntity(index: number, entity: any, set: (value: any) => void): TemplateResult[] {
    const onChange = (value: any): void => {
      // A new type: the options block of the previous one goes away.
      if (value.type3d !== entity.type3d && entity.type3d && value[entity.type3d] !== undefined) {
        delete value[entity.type3d];
      }
      set(value);
    };
    const objects = this._objectOptions();
    return [
      this._form(entitySchema(), { ...entityToForm(entity), effect: entity.effect ?? 'none' }, (value) =>
        onChange(entityFromForm(value, entity)),
      ),
      this._objectRow(
        ['entities', index, 'object_id'],
        [{ ...objectField('object_id', objects), helper_key: 'object_id_entity' }],
        entity,
        (value) => onChange(dropEmpty({ ...entity, object_id: value.object_id })),
      ),
      ...(entity.type3d
        ? [
            html`<div class="heading">
              ${this._t('headings.type_options', { type: this._t('types.' + entity.type3d) })}
            </div>`,
            ...this._renderContent(
              typeSchema(entity.type3d, objects, entity, this._entityParts(entity.object_id)),
              entity,
              onChange,
              false,
              'entities',
              index,
            ),
          ]
        : []),
      html`
        <ha-expansion-panel outlined .header=${this._t('ui.actions_panel')}>
          <div class="panel">
            ${this._form(entityActionsSchema(entity), entity, (value) => onChange(dropEmpty({ ...value })))}
          </div>
        </ha-expansion-panel>
      `,
    ];
  }

  private _renderColorConditions(list: ListKey, index: number, entity: any): TemplateResult {
    const conditions: any[] = Array.isArray(entity.colorcondition) ? entity.colorcondition : [];
    const glow = entity.type3d === 'color';
    return this._renderRows(
      this._t('headings.colorcondition'),
      conditions,
      (next) => this._setItem(list, index, { ...entity, colorcondition: next }),
      // A row with a gradient has its points, any other the state or the limits and a colour.
      (row) => (Array.isArray(row.gradient) ? colorGradientSchema(glow) : colorConditionSchema(glow)),
      this._t('ui.add_colour'),
      { state: '', color: '' },
      { label: this._t('ui.add_gradient'), blank: { gradient: [] } },
    );
  }

  // image.overrides: the picture of the screen while another entity is in a state.
  private _renderImageOverrides(list: ListKey, index: number, entity: any): TemplateResult {
    const image = entity.image && typeof entity.image === 'object' ? entity.image : {};
    const overrides: any[] = Array.isArray(image.overrides) ? image.overrides : [];
    return this._renderRows(
      this._t('headings.image_overrides'),
      overrides,
      (next) =>
        this._setItem(list, index, { ...entity, image: { ...image, overrides: next.length ? next : undefined } }),
      imageOverrideSchema(),
      this._t('ui.add_override'),
      { entity: '', state: '', picture: '' },
    );
  }

  // Rows of a list inside an entity (colours of the states, pictures of the screen): moved by their
  // handle, each with its fields and a button to remove it, and a button to add one.
  private _renderRows(
    heading: string,
    rows: any[],
    set: (next: any[]) => void,
    schema: Schema[] | ((row: any) => Schema[]),
    add: string,
    blank: any,
    // A second button that adds a row of another kind.
    other?: { label: string; blank: any },
  ): TemplateResult {
    return html`
      <div class="heading">${heading}</div>
      <ha-sortable
        handle-selector=".handle"
        @item-moved=${(ev: CustomEvent) => {
          const next = rows.slice();
          next.splice(ev.detail.newIndex, 0, next.splice(ev.detail.oldIndex, 1)[0]);
          set(next);
        }}
      >
        <div class="rows">
          ${repeat(
            rows,
            (c) => this._key(c),
            (c, i) => html`
              <div class="row condition">
                <div class="handle"><ha-svg-icon .path=${mdiDragHorizontalVariant}></ha-svg-icon></div>
                ${this._form(typeof schema === 'function' ? schema(c) : schema, c, (value) => {
                  const next = rows.slice();
                  next[i] = dropEmpty({ ...value });
                  set(next);
                })}
                <ha-icon-button
                  .label=${this._t('ui.remove')}
                  .path=${mdiDelete}
                  @click=${() => set(rows.filter((_, j) => j !== i))}
                ></ha-icon-button>
              </div>
            `,
          )}
        </div>
      </ha-sortable>
      <ha-button class="add" @click=${() => set([...rows, { ...blank }])}>
        <ha-svg-icon slot="start" .path=${mdiPlus}></ha-svg-icon>${add}
      </ha-button>
      ${
        other
          ? html`<ha-button class="add" @click=${() => set([...rows, JSON.parse(JSON.stringify(other.blank))])}>
              <ha-svg-icon slot="start" .path=${mdiPlus}></ha-svg-icon>${other.label}
            </ha-button>`
          : nothing
      }
    `;
  }

  private _renderGroup(index: number, group: any, set: (value: any) => void): TemplateResult[] {
    const objects: any[] = group.objects || [];
    const idOf = (o: any): string => (isObject(o) ? o.object_id : o);
    const path = ['object_groups', index, 'objects'];
    const active = this._picking && JSON.stringify(this._picking.path) === JSON.stringify(path);
    const setObjects = (next: any[]): void => set({ ...group, objects: next });
    return [
      this._form(groupSchema(), group, (value) => set(dropEmpty({ ...value }))),
      html`
        <div class="heading">${this._t('headings.objects')}</div>
        <ha-sortable
          handle-selector=".handle"
          @item-moved=${(ev: CustomEvent) => {
            const next = objects.slice();
            next.splice(ev.detail.newIndex, 0, next.splice(ev.detail.oldIndex, 1)[0]);
            setObjects(next);
          }}
        >
          <div class="rows">
            ${repeat(
              objects,
              (o) => this._key(o),
              (o, i) => html`
                <div
                  class="row"
                  @mouseenter=${() => this._highlight([idOf(o)])}
                  @mouseleave=${() => this._highlightCurrent()}
                >
                  <div class="handle"><ha-svg-icon .path=${mdiDragHorizontalVariant}></ha-svg-icon></div>
                  <div class="info">
                    <span class="primary">${idOf(o) || this._t('ui.no_object_title')}</span>
                    ${
                      this._objectsKnown && this._missing(idOf(o))
                        ? html`<span class="secondary warning"
                            >${this._t('problems.object_missing', { id: idOf(o) })}</span
                          >`
                        : nothing
                    }
                  </div>
                  <ha-icon-button
                    .label=${this._t('ui.remove')}
                    .path=${mdiDelete}
                    @click=${() => setObjects(objects.filter((_, j) => j !== i))}
                  ></ha-icon-button>
                </div>
              `,
            )}
          </div>
        </ha-sortable>
        <div class="object-row">
          ${this._form(
            [
              objectField(
                'add',
                this._objectOptions().filter((o) => !o.startsWith('<')),
              ),
            ],
            {},
            (value) => {
              if (value.add) setObjects([...objects, { object_id: value.add }]);
            },
            '',
          )}
          <ha-icon-button
            class=${active ? 'picking' : ''}
            .label=${this._t('ui.pick')}
            .path=${mdiCursorDefaultClickOutline}
            @click=${() => this._startPick({ path, add: true })}
          ></ha-icon-button>
        </div>
        ${active ? html`<div class="hint">${this._t('ui.tap_objects')}</div>` : nothing}
      `,
    ];
  }

  private _renderZoom(index: number, zoom: any, set: (value: any) => void): TemplateResult[] {
    const onChange = (value: any): void => set(entityFromForm(value, zoom));
    return [
      this._form(zoomSchema(), zoom, onChange),
      html`
        <div class="heading-row">
          <div class="heading">${this._t('headings.camera')}</div>
          <ha-button appearance="plain" size="s" @click=${() => this._useCurrentView('zoom_areas', index)}>
            <ha-svg-icon slot="start" .path=${mdiCameraOutline}></ha-svg-icon>${this._t('ui.use_current_view')}
          </ha-button>
        </div>
      `,
      this._form([vector('camera_position')], zoom, onChange),
      this._form([vector('camera_target')], zoom, onChange),
      this._form([vector('camera_rotate')], zoom, onChange),
      html`<div class="heading">${this._t('headings.around_object')}</div>
        <div class="hint">${this._t('ui.around_object_hint')}</div>`,
      this._objectRow(['zoom_areas', index, 'object_id'], zoomObjectSchema(this._objectOptions()), zoom, onChange),
      this._form([vector('direction')], zoom, onChange, this._t('headings.direction')),
      this._form([vector('rotation')], zoom, onChange, this._t('headings.rotation')),
    ];
  }

  private _renderRoom(index: number, room: any, set: (value: any) => void): TemplateResult[] {
    // presence, alarms and power: one entity or a list. The picker of several entities works on a
    // list (given a single entity, it would change it into a list at once); one entity is written
    // back as it was.
    const multiple = ['presence', 'alarms', 'power'];
    const data = { ...room };
    multiple.forEach((key) => (data[key] = room[key] ? (Array.isArray(room[key]) ? room[key] : [room[key]]) : []));
    const onChange = (value: any): void => {
      const next = dropEmpty({ ...value });
      multiple.forEach((key) => {
        if (!Array.isArray(next[key])) return;
        if (next[key].length === 0) delete next[key];
        else if (next[key].length === 1) next[key] = next[key][0];
      });
      set(next);
    };
    // The maps of the configuration that aren't ready ones: a sensor field each.
    const custom = this._list('maps').filter(
      (m) => isObject(m) && m.key && !MAP_KEYS.includes(m.key) && !ROOM_KEYS.includes(m.key),
    );
    return [
      this._objectRow(['rooms', index, 'object_id'], roomSchema(this._objectOptions()), data, onChange),
      this._form(roomSensorsSchema(custom), data, onChange, this._t('headings.map_sensors')),
      this._form(roomAlarmsSchema(), data, onChange, this._t('headings.alarms_climate')),
      this._form(roomEffectsSchema(), data, onChange, this._t('headings.room_effects')),
    ];
  }

  // A camera: the camera; its place on the map, typed or picked in the preview (the point of the model
  // tapped, with its level); the sensors that make its picture pop up.
  private _renderCamera(index: number, camera: any, set: (value: any) => void): TemplateResult[] {
    const position = camera.position;
    const data = {
      ...camera,
      position: Array.isArray(position) ? { x: position[0], y: position[1], z: position[2] } : position,
      popup_on: Array.isArray(camera.popup_on) ? camera.popup_on : camera.popup_on ? [camera.popup_on] : [],
    };
    const onChange = (value: any): void => {
      const next = dropEmpty({ ...value });
      if (isObject(next.position)) {
        const list = [next.position.x, next.position.y, next.position.z];
        // Written as [x, y, z] once complete; while being typed it stays { x, y, z }.
        if (list.every((n) => typeof n === 'number' && isFinite(n))) next.position = list;
        else if (list.every((n) => n === undefined || n === null)) delete next.position;
      }
      if (Array.isArray(next.popup_on) && next.popup_on.length === 0) delete next.popup_on;
      set(next);
    };
    const path = ['cameras', index, 'position'];
    const active = this._picking && JSON.stringify(this._picking.path) === JSON.stringify(path);
    return [
      this._form(cameraSchema(), data, onChange),
      html`
        <div class="heading-row">
          <div class="heading">${this._t('headings.camera_place')}</div>
          <ha-button
            appearance="plain"
            size="s"
            class=${active ? 'picking' : ''}
            @click=${() => this._startPick({ path, point: true })}
          >
            <ha-svg-icon slot="start" .path=${mdiCursorDefaultClickOutline}></ha-svg-icon>${this._t('ui.pick')}
          </ha-button>
        </div>
        ${active ? html`<div class="hint">${this._t('ui.tap_point')}</div>` : nothing}
      `,
      this._form(cameraPlaceSchema(), data, onChange),
      this._form(cameraPopupSchema(), data, onChange, this._t('headings.camera_popup_on')),
    ];
  }

  // A marker: the entity, its name, icon and whether its state shows; its place, a point of the model
  // (typed, or picked in the preview with its level) or an object (chosen or picked).
  private _renderMarker(index: number, marker: any, set: (value: any) => void): TemplateResult[] {
    const position = marker.position;
    const data = {
      ...marker,
      position: Array.isArray(position) ? { x: position[0], y: position[1], z: position[2] } : position,
      state: marker.state !== 'no' && marker.state !== false,
    };
    const onChange = (value: any): void => {
      const next = dropEmpty({ ...value });
      if (isObject(next.position)) {
        const list = [next.position.x, next.position.y, next.position.z];
        // Written as [x, y, z] once complete; while being typed it stays { x, y, z }.
        if (list.every((n) => typeof n === 'number' && isFinite(n))) next.position = list;
        else if (list.every((n) => n === undefined || n === null)) delete next.position;
      }
      if (next.state === false) next.state = 'no';
      else delete next.state;
      set(next);
    };
    const path = ['markers', index, 'position'];
    const active = this._picking && JSON.stringify(this._picking.path) === JSON.stringify(path);
    return [
      this._form(markerSchema(), data, onChange),
      html`
        <div class="heading-row">
          <div class="heading">${this._t('headings.marker_place')}</div>
          <ha-button
            appearance="plain"
            size="s"
            class=${active ? 'picking' : ''}
            @click=${() => this._startPick({ path, point: true })}
          >
            <ha-svg-icon slot="start" .path=${mdiCursorDefaultClickOutline}></ha-svg-icon>${this._t('ui.pick')}
          </ha-button>
        </div>
        ${active ? html`<div class="hint">${this._t('ui.tap_marker_point')}</div>` : nothing}
      `,
      this._form(markerPlaceSchema(), data, onChange),
      html`<div class="hint">${this._t('ui.marker_or_object')}</div>`,
      this._objectRow(
        ['markers', index, 'object_id'],
        [
          objectField(
            'object_id',
            this._objectOptions().filter((o) => !o.startsWith('<')),
          ),
        ],
        data,
        (value) => onChange({ ...data, object_id: value.object_id }),
      ),
    ];
  }

  private _renderMap(map: any, set: (value: any) => void): TemplateResult[] {
    return [
      this._form(mapSchema(), map, (value) => {
        const next = dropEmpty({ ...value });
        if (Array.isArray(next.colors)) {
          next.colors = next.colors.filter((c: any) => typeof c === 'string' && c.trim() !== '');
          if (next.colors.length === 0) delete next.colors;
        }
        set(next);
      }),
      html`<div class="hint">${this._t('ui.map_hint')}</div>`,
    ];
  }

  static get styles(): CSSResultGroup {
    return css`
      :host {
        display: block;
      }
      .version {
        display: flex;
        align-items: center;
        justify-content: flex-end;
        font-size: 12px;
        color: var(--secondary-text-color);
        margin-bottom: 4px;
      }
      .loading {
        padding: 16px;
        color: var(--secondary-text-color);
      }
      ha-expansion-panel {
        display: block;
        margin-bottom: 8px;
        --expansion-panel-content-padding: 0;
        border-radius: 6px;
      }
      ha-expansion-panel ha-icon[slot='leading-icon'] {
        color: var(--secondary-text-color);
      }
      .panel {
        padding: 12px;
        display: flex;
        flex-direction: column;
        gap: 8px;
      }
      .heading {
        font-weight: 500;
        margin-top: 8px;
        color: var(--primary-text-color);
      }
      .heading-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        margin-top: 8px;
      }
      .heading-row .heading {
        margin-top: 0;
      }
      .hint {
        font-size: 12px;
        color: var(--secondary-text-color);
      }
      .hint.tap {
        margin-bottom: 12px;
      }
      ha-alert {
        display: block;
        margin: 8px 0;
      }
      .mode {
        display: flex;
        margin-bottom: 8px;
        border: 1px solid var(--divider-color);
        border-radius: 22px;
        overflow: hidden;
      }
      .mode button {
        flex: 1;
        display: flex;
        align-items: center;
        justify-content: center;
        gap: 8px;
        min-height: 44px;
        border: 0;
        background: none;
        color: var(--primary-text-color);
        font: inherit;
        font-weight: 500;
        cursor: pointer;
      }
      .mode button[aria-pressed='true'] {
        background: var(--primary-color);
        color: var(--text-primary-color, white);
      }
      .mode button:focus-visible {
        outline: 2px solid var(--primary-text-color);
        outline-offset: -4px;
        border-radius: 22px;
      }
      .simulating {
        display: flex;
        align-items: center;
        gap: 8px;
        margin: 8px 0;
        padding: 6px 6px 6px 12px;
        border-radius: 8px;
        background: #b45309;
        color: white;
        font-size: 14px;
      }
      .simulating span {
        flex: 1;
      }
      .simulating .stop {
        font: inherit;
        font-weight: 500;
        min-height: 36px;
        padding: 0 12px;
        border: 0;
        border-radius: 18px;
        background: white;
        color: #92400e;
        cursor: pointer;
      }
      .simulator {
        display: flex;
        flex-direction: column;
        gap: 4px;
        margin: 8px 0 16px;
        padding: 4px 12px 12px;
        border: 1px solid var(--divider-color);
        border-radius: 8px;
      }
      .problems {
        margin: 8px 0 12px;
        border: 1px solid var(--warning-color, #ffa600);
        border-radius: 8px;
        overflow: hidden;
      }
      .problems .count {
        display: flex;
        align-items: center;
        gap: 8px;
        padding: 10px 12px 6px;
        font-weight: 500;
      }
      .problems .count ha-svg-icon {
        color: var(--warning-color, #ffa600);
      }
      /* With many of them the list scrolls: the editor stays within reach. */
      .problems .list {
        max-height: 50vh;
        overflow-y: auto;
      }
      .problems button {
        display: flex;
        align-items: center;
        gap: 8px;
        width: 100%;
        min-height: 44px;
        padding: 6px 12px;
        border: 0;
        background: none;
        color: var(--primary-text-color);
        font: inherit;
        text-align: start;
        cursor: pointer;
      }
      .problems button:hover {
        background: var(--secondary-background-color);
      }
      .problems button:focus-visible {
        outline: 2px solid var(--primary-color);
        outline-offset: -2px;
      }
      .problems .problem + .problem {
        border-top: 1px solid var(--divider-color);
      }
      .problems .what {
        flex: 1;
        min-width: 0;
        display: flex;
        flex-direction: column;
        font-size: 13px;
        line-height: 1.4;
        overflow-wrap: anywhere;
      }
      .problems .what b {
        font-size: 14px;
        font-weight: 500;
      }
      .problems .problem ha-svg-icon {
        flex: none;
        color: var(--secondary-text-color);
      }
      .problems .all {
        justify-content: center;
        border-top: 1px solid var(--divider-color);
        color: var(--primary-color);
        font-weight: 500;
      }
      .problems .hint {
        padding: 6px 12px 10px;
      }
      .rows {
        display: flex;
        flex-direction: column;
      }
      .row {
        display: flex;
        align-items: center;
        gap: 4px;
        border-bottom: 1px solid var(--divider-color);
        min-height: 52px;
      }
      .row.condition ha-form {
        flex: 1;
      }
      .row:hover {
        background: var(--secondary-background-color);
      }
      .handle {
        cursor: grab;
        padding: 0 8px;
        color: var(--secondary-text-color);
        display: flex;
      }
      .row ha-icon.type {
        color: var(--secondary-text-color);
        margin-right: 8px;
      }
      .info {
        flex: 1;
        display: flex;
        flex-direction: column;
        cursor: pointer;
        overflow: hidden;
        padding: 6px 0;
      }
      .info span {
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .secondary {
        font-size: 12px;
        color: var(--secondary-text-color);
      }
      .secondary.warning {
        color: var(--warning-color);
      }
      .add {
        align-self: flex-start;
        margin-top: 8px;
      }
      .subheader {
        display: flex;
        align-items: center;
        gap: 8px;
        font-size: 18px;
        margin-bottom: 8px;
      }
      .subheader .title {
        flex: 1;
      }
      .object-row {
        display: flex;
        align-items: flex-start;
        gap: 4px;
      }
      .object-row ha-form {
        flex: 1;
      }
      .object-row ha-icon-button {
        margin-top: 4px;
      }
      ha-icon-button.picking {
        color: var(--primary-color);
        background: rgba(var(--rgb-primary-color), 0.15);
        border-radius: 50%;
      }
      ha-button.picking {
        background: rgba(var(--rgb-primary-color), 0.15);
        border-radius: 18px;
      }
    `;
  }
}

// Same element name as the editor of the original card: see the end of floor3d-card.ts.
if (!customElements.get('floor3d-card-editor')) customElements.define('floor3d-card-editor', Floor3dCardEditor);
