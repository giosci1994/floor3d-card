// The animations of the rooms: notes that rise from a room or an object while a media player plays, cold
// or warm air while a climate cools or heats, Z letters over a person who sleeps. What asks for each one is
// in the options rooms[].music, rooms[].air, entities[].effect and people[].sleep_entity (room-fx.ts, tested
// in Node, which also has how a particle moves). Each kind is one Points object, made once when the model is
// set up, with the particles of all its emitters (a size for each one, a colour with alpha) and moved in
// place at every frame: nothing is made while it runs. They all live in the group f3d_room_fx of the scene;
// without the options none of it exists. The card is reached only through RoomEffectsHost.
import * as THREE from 'three';
import { html, TemplateResult } from 'lit';
import type { HomeAssistant } from './ha';
import type { RoomView } from './rooms';
import { switchOn } from './config';
import { climateAction } from './maps';
import { markerList } from './markers';
import { softSpot } from './weather-effects';
import {
  AIR_COLORS,
  Air,
  FxKind,
  FxSpec,
  LOOKS,
  Motion,
  ageAt,
  airOf,
  fadeStep,
  fxCount,
  fxSpecs,
  isAsleep,
  isPlaying,
  motion,
  newMotion,
} from './room-fx';

export interface RoomEffectsHost {
  readonly config: any;
  readonly hass?: HomeAssistant;
  readonly scene: THREE.Scene;
  readonly model: THREE.Object3D; // its matrix puts the positions of the markers in the world
  readonly camera?: THREE.Camera; // the Z letters drift to its right
  readonly modelRadius?: number;
  readonly lowQuality: boolean; // quality: low: fewer particles
  room(name: string): RoomView | undefined;
  objects(index: number): THREE.Object3D[]; // the objects of an entity of the card
  object(name: string): THREE.Object3D | undefined;
  levelShown(level: number | undefined): boolean;
  num(value: unknown, fallback: number): number;
  animate(): void; // starts or stops the animation loop, as the animations need it
  scheduleRender(): void;
  isOff(): boolean; // the button: off on this device
  setOff(off: boolean): void;
  t(key: string): string;
}

// In the boxes folded on this device (corner-boxes.ts): the button of the animations is off.
export const ROOM_FX_OFF_KEY = 'room_fx';

const NOTE_COLORS = ['#ffd166', '#ff7eb6', '#7dd3fc', '#b8f27c'];
const SLEEP_COLOR = '#dbe7ff';

// What one layer (a Points object) draws.
interface Layer {
  points: THREE.Points;
  position: Float32Array;
  color: Float32Array; // r, g, b, alpha of each particle
  size: Float32Array; // of each particle, from 0 to 1 of the size of the material
  next: number; // the next free particle
  active: number; // the emitters of the layer on show
  dirty: boolean; // particles were hidden: the buffers go to the GPU once more
}

// The particles of an emitter in a layer.
interface Part {
  layer: Layer;
  first: number;
  count: number;
}

interface Emitter {
  spec: FxSpec;
  parts: Part[];
  seeds: Float32Array; // two numbers of each particle: where it starts, how it sways
  watched: string[];
  prev: unknown[]; // the states of the watched entities at the last update
  target: boolean; // it has to be on
  level: number; // 0 to 1: it comes in and goes out slowly
  air: Air | null;
  drawn: boolean; // it is on show
  // Where it is: a point, or an object it follows; its extent, and where its level and its object are.
  anchored: boolean;
  origin: THREE.Vector3;
  follow?: THREE.Object3D;
  up: number; // over what it follows
  seen?: THREE.Object3D; // it shows with this object and every object it is in
  levelId?: number; // and with this level
  halfW: number;
  halfD: number;
  rise: number;
}

// A note: the head, the stem and the flag, white with a dark edge (the colour of a particle tints the white).
function noteTexture(beamed: boolean): THREE.Texture {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 128;
  const g = canvas.getContext('2d');
  const head = (x: number, y: number): void => {
    g.beginPath();
    g.ellipse(x, y, 17, 12, -0.45, 0, Math.PI * 2);
    g.fill();
  };
  const draw = (): void => {
    g.lineCap = 'round';
    g.lineJoin = 'round';
    if (beamed) {
      head(40, 96);
      head(88, 84);
      g.beginPath();
      g.moveTo(54, 92);
      g.lineTo(54, 30);
      g.lineTo(102, 18);
      g.lineTo(102, 80);
      g.stroke();
      g.beginPath();
      g.moveTo(54, 30);
      g.lineTo(102, 18);
      g.lineTo(102, 34);
      g.lineTo(54, 46);
      g.fill();
    } else {
      head(48, 98);
      g.beginPath();
      g.moveTo(62, 94);
      g.lineTo(62, 22);
      g.bezierCurveTo(70, 44, 100, 48, 98, 76);
      g.stroke();
    }
  };
  g.fillStyle = g.strokeStyle = 'rgba(0, 0, 0, 0.7)';
  g.lineWidth = 20;
  draw();
  g.fillStyle = g.strokeStyle = '#ffffff';
  g.lineWidth = 11;
  draw();
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  return texture;
}

// A Z, white with a dark edge.
function zTexture(): THREE.Texture {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 128;
  const g = canvas.getContext('2d');
  g.lineJoin = 'miter';
  g.lineCap = 'butt';
  g.miterLimit = 6;
  const draw = (): void => {
    g.beginPath();
    g.moveTo(28, 30);
    g.lineTo(100, 30);
    g.lineTo(28, 98);
    g.lineTo(100, 98);
    g.stroke();
  };
  g.strokeStyle = 'rgba(0, 0, 0, 0.7)';
  g.lineWidth = 30;
  draw();
  g.strokeStyle = '#ffffff';
  g.lineWidth = 16;
  draw();
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  return texture;
}

// The top and the middle of the objects, in the world.
const topOf = (objects: THREE.Object3D[]): { box: THREE.Box3; ok: boolean } => {
  const box = new THREE.Box3();
  objects.forEach((o) => box.expandByObject(o));
  return { box, ok: !box.isEmpty() };
};

// An object is seen when it and all the objects it is in are visible (a hidden level hides it).
function seenObject(object: THREE.Object3D | undefined): boolean {
  for (let o = object; o; o = o.parent) if (!o.visible) return false;
  return true;
}

// The level of an object: the first of its ancestors that has one.
function levelOf(object: THREE.Object3D): number | undefined {
  for (let o = object; o; o = o.parent) if (o.userData && o.userData.level !== undefined) return o.userData.level;
  return undefined;
}

export class RoomEffects {
  private _group?: THREE.Group;
  private _layers: { [name: string]: Layer } = {};
  private _emitters: Emitter[] = [];
  private _radius = 100;
  private _time = 0; // seconds of animation
  private _running = false;
  private _off = false; // the button: off on this device
  private _motion: Motion = newMotion();
  private _tmp = new THREE.Vector3();
  private _box = new THREE.Box3();

  constructor(private host: RoomEffectsHost) {}

  // There is something to show: an option asks for it and the room or the object is there.
  public get enabled(): boolean {
    return this._emitters.length > 0;
  }

  // Something is on or going out: the animation loop has to run.
  public get running(): boolean {
    return this._running;
  }

  // The model is loaded again: the scene is a new one.
  public reset(): void {
    this._group = undefined;
    this._layers = {};
    this._emitters = [];
    this._running = false;
  }

  // Once the rooms are made. Without the options (or with nothing they can be drawn on), nothing is made.
  public init(): void {
    this.reset();
    const radius = this.host.modelRadius;
    if (!radius) return;
    this._radius = radius;
    const specs = fxSpecs(this.host.config);
    const emitters: Emitter[] = [];
    specs.forEach((spec) => {
      const emitter = this._emitter(spec);
      if (emitter) emitters.push(emitter);
    });
    if (!emitters.length) return;

    // A layer for each thing drawn, with room for the particles of all its emitters.
    const wanted: { [name: string]: number } = {};
    const split = (n: number): number[] => [Math.ceil(n / 2), Math.floor(n / 2)];
    emitters.forEach((e) => {
      const n = fxCount(e.spec.kind, this.host.lowQuality);
      if (e.spec.kind === 'music') split(n).forEach((c, k) => (wanted['note' + k] = (wanted['note' + k] || 0) + c));
      else wanted[e.spec.kind] = (wanted[e.spec.kind] || 0) + n;
    });
    const group = new THREE.Group();
    group.name = 'f3d_room_fx';
    const textures: { [name: string]: () => THREE.Texture } = {
      note0: () => noteTexture(false),
      note1: () => noteTexture(true),
      air: () => softSpot(),
      sleep: () => zTexture(),
    };
    const sizes: { [name: string]: number } = {
      note0: LOOKS.music.size,
      note1: LOOKS.music.size,
      air: LOOKS.air.size,
      sleep: LOOKS.sleep.size,
    };
    Object.entries(wanted).forEach(([name, count]) => {
      this._layers[name] = this._layer(name, textures[name](), sizes[name] * radius, count);
      group.add(this._layers[name].points);
    });
    // The particles of each emitter, and where it starts.
    emitters.forEach((e) => {
      const n = fxCount(e.spec.kind, this.host.lowQuality);
      const counts = e.spec.kind === 'music' ? split(n) : [n];
      counts.forEach((count, k) => {
        const layer = this._layers[e.spec.kind === 'music' ? 'note' + k : e.spec.kind];
        e.parts.push({ layer, first: layer.next, count });
        layer.next += count;
      });
      e.seeds = new Float32Array(n * 2);
      for (let k = 0; k < n * 2; k++) e.seeds[k] = Math.random();
      this._paint(e);
    });
    this._emitters = emitters;
    this.host.scene.add(group);
    this._group = group;
    this.update(true);
  }

  // The emitter of one option, or nothing when its room or its object is not in the model.
  private _emitter(spec: FxSpec): Emitter | undefined {
    const R = this._radius;
    const look = LOOKS[spec.kind];
    const emitter: Emitter = {
      spec,
      parts: [],
      seeds: new Float32Array(0),
      watched: [spec.entity, ...(spec.place ? [spec.place] : [])],
      prev: [],
      target: false,
      level: 0,
      air: null,
      drawn: false,
      anchored: false,
      origin: new THREE.Vector3(),
      up: 0,
      halfW: 0,
      halfD: 0,
      rise: look.rise * R,
    };
    if (spec.kind === 'sleep') {
      emitter.halfW = 0.07 * R; // how far the letters drift to the side
      return emitter; // where the person is, is found when they sleep
    }
    if (spec.room !== undefined) {
      const view = this.host.room(spec.room);
      if (!view) return undefined; // the room has no floor in the model: the card said so
      this._atRoom(emitter, view, 0.02 * R, 0.3);
      return emitter;
    }
    const objects = this.host.objects(spec.index).filter((o) => !!o);
    const top = topOf(objects);
    if (!top.ok) return undefined;
    emitter.seen = objects[0];
    emitter.levelId = levelOf(objects[0]);
    this._atBox(emitter, top.box, 0.01 * R, 0.2);
    return emitter;
  }

  // The middle of the floor of a room, from the top of the floor: the emitter spreads over share of it.
  private _atRoom(emitter: Emitter, view: RoomView, lift: number, share: number): void {
    emitter.seen = view.overlays[0] ? view.overlays[0].parent : undefined;
    emitter.levelId = view.level;
    this._atBox(emitter, view.box, lift, share);
  }

  private _atBox(emitter: Emitter, box: THREE.Box3, lift: number, share: number): void {
    const R = this._radius;
    box.getCenter(emitter.origin);
    emitter.origin.y = box.max.y + lift;
    emitter.halfW = Math.max(share * (box.max.x - box.min.x), 0.02 * R);
    emitter.halfD = Math.max(share * (box.max.z - box.min.z), 0.02 * R);
    emitter.anchored = true;
  }

  // One layer: its particles hidden, all at once in a geometry that is not made again.
  private _layer(name: string, map: THREE.Texture, size: number, count: number): Layer {
    const position = new Float32Array(count * 3);
    const color = new Float32Array(count * 4);
    const sizes = new Float32Array(count);
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(position, 3).setUsage(THREE.DynamicDrawUsage));
    geometry.setAttribute('color', new THREE.BufferAttribute(color, 4).setUsage(THREE.DynamicDrawUsage));
    geometry.setAttribute('aSize', new THREE.BufferAttribute(sizes, 1).setUsage(THREE.DynamicDrawUsage));
    const material = new THREE.PointsMaterial({
      map,
      size,
      sizeAttenuation: true,
      vertexColors: true,
      transparent: true,
      depthWrite: false,
    });
    // The size of each particle: the size of the material times its own number.
    material.onBeforeCompile = (shader) => {
      shader.vertexShader = shader.vertexShader
        .replace('uniform float size;', 'uniform float size;\nattribute float aSize;')
        .replace('gl_PointSize = size;', 'gl_PointSize = size * aSize;');
    };
    const points = new THREE.Points(geometry, material);
    points.name = 'f3d_room_fx_' + name;
    points.frustumCulled = false; // they move all over the house
    points.renderOrder = 6; // after the glass of the windows and the ground
    points.visible = false;
    return { points, position, color, size: sizes, next: 0, active: 0, dirty: false };
  }

  // The colour of the particles of an emitter: the notes in turn, the air blue or orange, the Z letters pale.
  private _paint(e: Emitter): void {
    const c = new THREE.Color();
    let j = 0;
    e.parts.forEach((part) => {
      for (let k = 0; k < part.count; k++, j++) {
        const i = (part.first + k) * 4;
        if (e.spec.kind === 'music') c.set(NOTE_COLORS[j % NOTE_COLORS.length]);
        else if (e.spec.kind === 'air') c.set(AIR_COLORS[e.air || 'cool']);
        else c.set(SLEEP_COLOR);
        part.layer.color[i] = c.r;
        part.layer.color[i + 1] = c.g;
        part.layer.color[i + 2] = c.b;
      }
      part.layer.points.geometry.attributes.color.needsUpdate = true;
    });
  }

  // --- What the states say ---------------------------------------------------------------------------------

  // At every update of the states, when the button changes and when a level is shown or hidden: each emitter
  // is on or off by its entity. Nothing changes unless a state has (Home Assistant gives a new object for
  // each change), nothing is made, and the loop starts or stops as the animations need it.
  public update(force = false): void {
    if (!this._group) return;
    const hass = this.host.hass;
    if (!hass) return;
    let changed = false;
    for (const e of this._emitters) {
      let differs = force || e.prev.length === 0;
      for (let k = 0; k < e.watched.length; k++) {
        const state = hass.states[e.watched[k]];
        if (state !== e.prev[k]) differs = true;
        e.prev[k] = state;
      }
      if (!differs) continue;
      const state: any = hass.states[e.spec.entity];
      let target = false;
      if (e.spec.kind === 'music') {
        target = !!state && isPlaying(state.state);
      } else if (e.spec.kind === 'air') {
        const air = airOf(climateAction(state, e.spec.mode));
        if (air && air !== e.air) {
          e.air = air;
          this._paint(e);
        }
        target = !!air;
      } else {
        target = !!state && isAsleep(state.state, e.spec.states);
        if (target) this._findPerson(e);
      }
      if (target !== e.target) changed = true;
      e.target = target;
    }
    this._off = this.host.isOff();
    const running = this._isRunning();
    if (running !== this._running || changed) {
      this._running = running;
      this.host.animate();
      this.host.scheduleRender();
    }
  }

  // Something is on show or has to be: the animation loop runs for it.
  private _isRunning(): boolean {
    return this._emitters.some((e) => e.drawn || (e.target && !this._off && this._shown(e)));
  }

  // Where a sleeping person is: over their tracker, else over their marker, else in the room their
  // room entity names.
  private _findPerson(e: Emitter): void {
    const R = this._radius;
    const config = this.host.config;
    const person = e.spec.person;
    e.follow = undefined;
    e.seen = undefined;
    e.levelId = undefined;
    e.anchored = false;
    const entities: any[] = Array.isArray(config.entities) ? config.entities : [];
    const tracker = entities.find((x) => x && x.type3d === 'tracker' && x.entity === person);
    const group = tracker ? this.host.object(tracker.object_id + '_tracker') : undefined;
    if (tracker && group) {
      const options = tracker.tracker || {};
      e.follow = group;
      e.up = this.host.num(options.height, 150) + 3 * this.host.num(options.size, 15) + 0.02 * R;
      e.anchored = true;
      return;
    }
    const marker = markerList(config.markers).find((m) => m.entity === person);
    if (marker && switchOn(config, 'markers_show', true)) {
      if (marker.position) {
        e.origin.set(...marker.position).applyMatrix4(this.host.model.matrixWorld);
        e.origin.y += 0.04 * R;
        e.levelId = marker.level;
        e.anchored = true;
        return;
      }
      const object = marker.object_id ? this.host.object(marker.object_id) : undefined;
      const box = object ? this._box.setFromObject(object) : undefined;
      if (object && box && !box.isEmpty()) {
        box.getCenter(e.origin);
        e.origin.y = box.max.y + 0.04 * R;
        e.seen = object;
        e.levelId = marker.level !== undefined ? marker.level : levelOf(object);
        e.anchored = true;
        return;
      }
    }
    const name = e.spec.place && this.host.hass ? this.host.hass.states[e.spec.place] : undefined;
    const wanted = name ? String(name.state).trim().toLowerCase() : '';
    const rooms: any[] = Array.isArray(config.rooms) ? config.rooms : [];
    const room = rooms.find(
      (r) =>
        r &&
        String(r.name || r.object_id || '')
          .trim()
          .toLowerCase() === wanted,
    );
    const view = room && wanted ? this.host.room(String(room.name || room.object_id)) : undefined;
    if (view) {
      this._atRoom(e, view, 0.1 * R, 0);
      e.halfW = 0.07 * R;
      e.halfD = 0;
    }
  }

  // --- One frame ----------------------------------------------------------------------------------------------

  // dt: seconds since the last frame (at most 0.1).
  public step(dt: number): void {
    if (!this._running) return;
    this._time += dt;
    for (const name in this._layers) this._layers[name].active = 0;
    for (const e of this._emitters) {
      e.level = fadeStep(e.level, e.target && !this._off, dt);
      if (e.level > 0 && this._shown(e)) this._move(e);
      else if (e.drawn) this._hide(e);
      if (e.drawn) for (const part of e.parts) part.layer.active++;
    }
    for (const name in this._layers) {
      const layer = this._layers[name];
      layer.points.visible = layer.active > 0;
      if (layer.active > 0 || layer.dirty) {
        layer.points.geometry.attributes.position.needsUpdate = true;
        layer.points.geometry.attributes.color.needsUpdate = true;
        layer.points.geometry.attributes.aSize.needsUpdate = true;
        layer.dirty = false;
      }
    }
    // The last frame of the animations that end is the one that clears them: the loop stops after it.
    this._running = this._isRunning();
  }

  // The emitter has a place, and its object and its level are shown.
  private _shown(e: Emitter): boolean {
    if (!e.anchored) return false;
    if (e.follow) return e.follow.visible;
    return this.host.levelShown(e.levelId) && (!e.seen || seenObject(e.seen));
  }

  private _hide(e: Emitter): void {
    e.drawn = false;
    e.parts.forEach((part) => {
      for (let k = 0; k < part.count; k++) part.layer.color[(part.first + k) * 4 + 3] = 0;
      part.layer.dirty = true;
    });
  }

  // The particles of an emitter where they are now.
  private _move(e: Emitter): void {
    const kind: FxKind = e.spec.kind;
    const look = LOOKS[kind];
    const m = this._motion;
    const n = e.seeds.length / 2;
    const o = this._tmp;
    if (e.follow) o.copy(e.follow.position).setY(e.follow.position.y + e.up);
    else o.copy(e.origin);
    // The Z letters drift to the right of the viewer.
    let rx = 1;
    let ry = 0;
    let rz = 0;
    if (kind === 'sleep' && this.host.camera) {
      const el = this.host.camera.matrixWorld.elements;
      rx = el[0];
      ry = el[1];
      rz = el[2];
    }
    let j = 0;
    for (const part of e.parts) {
      const layer = part.layer;
      for (let k = 0; k < part.count; k++, j++) {
        const age = ageAt(this._time, look.period, j, n);
        motion(kind, e.air, age, e.seeds[j * 2], e.seeds[j * 2 + 1], m);
        const i = part.first + k;
        const p = i * 3;
        if (kind === 'sleep') {
          layer.position[p] = o.x + rx * m.x * e.halfW;
          layer.position[p + 1] = o.y + m.y * e.rise + ry * m.x * e.halfW;
          layer.position[p + 2] = o.z + rz * m.x * e.halfW;
        } else {
          layer.position[p] = o.x + m.x * e.halfW;
          layer.position[p + 1] = o.y + m.y * e.rise;
          layer.position[p + 2] = o.z + m.z * e.halfD;
        }
        layer.color[i * 4 + 3] = m.alpha * e.level;
        layer.size[i] = m.size;
      }
    }
    e.drawn = true;
  }

  // --- The button -----------------------------------------------------------------------------------------------

  // A button by the menus that turns the animations off and on again, on this device. Only when an option
  // asks for them and the model has what they need.
  public button(onChange: () => void): TemplateResult {
    // Not in kiosk mode, which has no buttons.
    if (!this.enabled || this.host.config.kiosk === 'yes') return html``;
    const off = this.host.isOff();
    return html`<button
      class="f3d-menu-button f3d-room-fx-button ${off ? 'off' : ''}"
      aria-label=${this.host.t('room_effects')}
      aria-pressed=${off ? 'false' : 'true'}
      title=${this.host.t('room_effects')}
      @click=${(ev: Event) => {
        ev.stopPropagation();
        this.host.setOff(!off);
        this.update(true);
        onChange();
      }}
    >
      <ha-icon icon=${off ? 'mdi:music-note-off' : 'mdi:music-note'}></ha-icon>
    </button>`;
  }
}
