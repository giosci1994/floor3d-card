// The weather in 3D (weather_effects): rain, snow, clouds, lightning and wind in the space around the
// house, from the weather entity of the card (weather). Only in a ring around the model, from its box
// and a margin out to a few metres: never over the roof, never in the rooms. One geometry for each kind
// (lines for the rain, points for the snow, the clouds and the bolt), made once when the model is set
// up and moved in place at every frame: nothing is made while it runs. It all lives in the objects of
// the scene called f3d_weather; with the option off none of it exists. The card is reached only through
// WeatherEffectsHost; the choices that need no three.js are in weather-fx.ts, tested in Node.
import * as THREE from 'three';
import { html, TemplateResult } from 'lit';
import { switchOn } from './config';
import { CloudLayer } from './cloud-layer';
import type { HomeAssistant } from './ha';
import {
  FLASH_SECONDS,
  Look,
  Ring,
  Wind,
  cloudAlpha,
  flashLevel,
  hasLook,
  insideRect,
  ringAround,
  ringPoint,
  strikeGap,
  weatherLook,
  windPush,
} from './weather-fx';

export interface WeatherEffectsHost {
  readonly config: any;
  readonly hass?: HomeAssistant;
  readonly scene: THREE.Scene;
  readonly model: THREE.Object3D; // the box of the model, centred
  readonly modelRadius?: number;
  readonly lowQuality: boolean; // quality: low: half the drops, flakes and clouds
  num(value: unknown, fallback: number): number;
  animate(): void; // starts or stops the animation loop, as the effects need it
  scheduleRender(): void;
  isOff(): boolean; // the button: off on this device
  setOff(off: boolean): void;
  t(key: string): string;
}

// How many there are with weather_density 1 (the density and quality: low scale them).
const RAIN_DROPS = 1800;
const SNOW_FLAKES = 1600;
const CLOUDS = 14;
const PUFFS = 9; // the points of a cloud
const BOLT_POINTS = 120;
const BOLT_KINK = 10; // the bolt changes its way every so many points

// Speeds are in radii of the house per second, so that a house in metres and one in centimetres look
// alike; the rain falls fast and the snow slowly.
const RAIN_FALL = 1.2;
const RAIN_TILT = 0.7; // how far the rain leans in a gale: horizontal speed over fall speed
const RAIN_STREAK = 0.05; // seconds of fall a drop draws behind it
const SNOW_FALL = 0.14;
const SNOW_WIND = 0.35; // the speed of the snow sideways in a gale
const SNOW_SWAY = 0.06;
const CLOUD_DRIFT = 0.02; // the clouds of a calm day, and what a gale adds
const CLOUD_GALE = 0.06;
const SPREAD = 0.3; // the clouds are this wide, and the puffs this big, in radii
const PUFF_SIZE = 0.26;
const FLAKE_SIZE = 0.026;
const BOLT_SIZE = 0.05;
const SKY_TOP = 0.45; // the rain starts this high over the house, and the clouds a little higher

// In the boxes folded on this device (corner-boxes.ts): the button of the effects is off.
export const WEATHER_OFF_KEY = 'weather_fx';
const LOW = 0.5; // quality: low

const NO_LOOK: Look = { rain: 0, snow: 0, clouds: 0, lightning: false };
const clamp = (x: number, a: number, b: number): number => Math.min(b, Math.max(a, x));

// A soft round spot, white at the middle and clear at the edge: the flakes, the puffs of the clouds and
// the glow of the bolt.
export function softSpot(): THREE.Texture {
  const size = 64;
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  const g = canvas.getContext('2d');
  const gradient = g.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
  gradient.addColorStop(0, 'rgba(255,255,255,1)');
  gradient.addColorStop(0.35, 'rgba(255,255,255,0.7)');
  gradient.addColorStop(1, 'rgba(255,255,255,0)');
  g.fillStyle = gradient;
  g.fillRect(0, 0, size, size);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  return texture;
}

export class WeatherEffects {
  private _group?: THREE.Group;
  private _ring?: Ring;
  private _clip?: THREE.Plane[]; // the house: nothing is drawn inside it, whatever the size of a puff
  private _radius = 100;
  private _floor = 0; // the height of the ground, and of the top of the rain
  private _top = 0;
  private _look: Look = NO_LOOK;
  private _wind: Wind = { x: 1, z: 0, strength: 0 };
  private _light = 1; // 0.3 at night to 1 by day: the drops and clouds are not lit, so they are dimmed
  private _key?: string;
  private _point = { x: 0, z: 0 };

  // The rain: a segment for each drop, from its head to its tail.
  private _rain?: THREE.LineSegments;
  private _rainPos?: Float32Array;
  private _rainState?: Float32Array; // x, y, z, speed of each drop
  private _rainActive = 0;
  // The snow.
  private _snow?: THREE.Points;
  private _snowPos?: Float32Array;
  private _snowSpeed?: Float32Array;
  private _snowPhase?: Float32Array;
  private _snowActive = 0;
  // The clouds: a few puffs each, that drift together.
  private _clouds?: THREE.Points;
  private _cloudPos?: Float32Array;
  private _cloudColor?: Float32Array; // r, g, b, alpha of each puff
  private _cloudCentre?: Float32Array; // x, y, z of each cloud
  private _cloudOffset?: Float32Array; // where each puff is from the middle of its cloud
  private _cloudsActive = 0;
  // The lightning.
  private _bolt?: THREE.Points;
  private _boltPos?: Float32Array;
  private _strikeAt = -1; // when the next strike comes
  private _strikeStart = -1000000;
  private _flash = 0;
  private _texture?: THREE.Texture;
  private _layer?: CloudLayer; // weather_clouds: layer, in place of the puffs
  private _cover = 0;

  constructor(private host: WeatherEffectsHost) {}

  public get enabled(): boolean {
    return switchOn(this.host.config, 'weather_effects', false);
  }

  // The effects are drawing something that moves: the animation loop has to run.
  public get running(): boolean {
    return !!this._group && (hasLook(this._look) || (!!this._layer && this._cover > 0));
  }

  // The model is loaded again: the scene is a new one.
  public reset(): void {
    this._group = this._rain = this._snow = this._clouds = this._bolt = undefined;
    this._texture = this._layer = undefined;
    this._cover = 0;
    this._look = NO_LOOK;
    this._key = undefined;
  }

  // Once the model is centred. With weather_effects off, nothing is made.
  public init(): void {
    this.reset();
    const radius = this.host.modelRadius;
    if (!this.enabled || !radius) return;
    this._radius = radius;
    const box = new THREE.Box3().setFromObject(this.host.model);
    this._ring = ringAround({ minX: box.min.x, maxX: box.max.x, minZ: box.min.z, maxZ: box.max.z }, radius);
    this._floor = box.min.y + this.host.num(this.host.config.ground_floor_level, 0);
    this._top = box.max.y + SKY_TOP * radius;
    const { inner: i } = this._ring;
    // Where the fragments inside the house are cut: all four planes at once (the hole of the ground).
    this._clip = [
      new THREE.Plane(new THREE.Vector3(-1, 0, 0), i.minX),
      new THREE.Plane(new THREE.Vector3(1, 0, 0), -i.maxX),
      new THREE.Plane(new THREE.Vector3(0, 0, -1), i.minZ),
      new THREE.Plane(new THREE.Vector3(0, 0, 1), -i.maxZ),
    ];

    const group = new THREE.Group();
    group.name = 'f3d_weather';
    this._texture = softSpot();
    const density = clamp(this.host.num(this.host.config.weather_density, 1), 0.1, 3);
    const amount = density * (this.host.lowQuality ? LOW : 1);
    this._buildRain(group, Math.max(20, Math.round(RAIN_DROPS * amount)));
    this._buildSnow(group, Math.max(20, Math.round(SNOW_FLAKES * amount)));
    this._buildClouds(group, Math.max(2, Math.round(CLOUDS * amount)));
    this._buildBolt(group);
    group.children.forEach((child) => {
      child.visible = false;
      child.frustumCulled = false; // they move all over the ring
      child.renderOrder = 5; // after the glass of the windows and the ground
    });
    if (this.host.config.weather_clouds === 'layer') {
      const centre = box.getCenter(new THREE.Vector3());
      const size = box.getSize(new THREE.Vector3());
      this._layer = new CloudLayer({
        radius,
        floor: this._floor,
        centre,
        half: { x: size.x / 2, z: size.z / 2 },
        reach: this.host.num(this.host.config.weather_clouds_radius, 6 * radius),
        opacity: clamp(this.host.num(this.host.config.weather_clouds_opacity, 0.85), 0, 1),
        clear: clamp(this.host.num(this.host.config.weather_clouds_house, 0.3), 0, 1),
      });
      group.add(this._layer.group);
      // From over the clouds the rain and the snow, which are only around the house, are not seen.
      for (const fall of [this._rain, this._snow]) {
        const material = fall.material as THREE.LineBasicMaterial | THREE.PointsMaterial;
        const full = material.opacity;
        fall.onBeforeRender = (_renderer, _scene, camera) => {
          const up = (camera.position.y - this._floor) / radius;
          material.opacity = full * (1 - THREE.MathUtils.smoothstep(up, 2.6, 4));
        };
      }
    }
    this.host.scene.add(group);
    this._group = group;
    this.update(true);
  }

  private _material<T extends THREE.Material>(material: T): T {
    material.transparent = true;
    material.depthWrite = false;
    material.clippingPlanes = this._clip;
    material.clipIntersection = true;
    return material;
  }

  // A point of the ring in this._point.
  private _spot(): void {
    ringPoint(Math.random(), Math.random(), Math.random(), this._ring, this._point);
  }

  private _buildRain(group: THREE.Group, count: number): void {
    this._rainState = new Float32Array(count * 4);
    for (let k = 0; k < count; k++) {
      this._spot();
      this._rainState.set(
        [
          this._point.x,
          this._floor + Math.random() * (this._top - this._floor),
          this._point.z,
          0.8 + 0.4 * Math.random(),
        ],
        k * 4,
      );
    }
    this._rainPos = new Float32Array(count * 6);
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(this._rainPos, 3).setUsage(THREE.DynamicDrawUsage));
    geometry.setDrawRange(0, 0);
    this._rain = new THREE.LineSegments(
      geometry,
      this._material(new THREE.LineBasicMaterial({ color: 0xc4d8f2, opacity: 0.75 })),
    );
    this._rain.name = 'f3d_weather_rain';
    group.add(this._rain);
  }

  private _buildSnow(group: THREE.Group, count: number): void {
    this._snowPos = new Float32Array(count * 3);
    this._snowSpeed = new Float32Array(count);
    this._snowPhase = new Float32Array(count);
    for (let k = 0; k < count; k++) {
      this._spot();
      this._snowPos.set([this._point.x, this._floor + Math.random() * (this._top - this._floor), this._point.z], k * 3);
      this._snowSpeed[k] = 0.6 + 0.8 * Math.random();
      this._snowPhase[k] = Math.random() * Math.PI * 2;
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(this._snowPos, 3).setUsage(THREE.DynamicDrawUsage));
    geometry.setDrawRange(0, 0);
    this._snow = new THREE.Points(
      geometry,
      this._material(
        new THREE.PointsMaterial({
          map: this._texture,
          size: FLAKE_SIZE * this._radius,
          sizeAttenuation: true,
          opacity: 0.95,
        }),
      ),
    );
    this._snow.name = 'f3d_weather_snow';
    group.add(this._snow);
  }

  private _buildClouds(group: THREE.Group, count: number): void {
    const r = this._radius;
    this._cloudCentre = new Float32Array(count * 3);
    this._cloudOffset = new Float32Array(count * PUFFS * 3);
    for (let c = 0; c < count; c++) {
      this._spot();
      this._cloudCentre.set([this._point.x, this._top + (0.04 + 0.1 * Math.random()) * r, this._point.z], c * 3);
      for (let p = 0; p < PUFFS; p++) {
        // A blob a little longer than it is high, thicker in the middle.
        const k = (c * PUFFS + p) * 3;
        this._cloudOffset[k] = (Math.random() + Math.random() - 1) * SPREAD * r;
        this._cloudOffset[k + 1] = (Math.random() - 0.5) * 0.06 * r;
        this._cloudOffset[k + 2] = (Math.random() + Math.random() - 1) * 0.6 * SPREAD * r;
      }
    }
    this._cloudPos = new Float32Array(count * PUFFS * 3);
    this._cloudColor = new Float32Array(count * PUFFS * 4).fill(1);
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(this._cloudPos, 3).setUsage(THREE.DynamicDrawUsage));
    geometry.setAttribute('color', new THREE.BufferAttribute(this._cloudColor, 4).setUsage(THREE.DynamicDrawUsage));
    geometry.setDrawRange(0, 0);
    this._clouds = new THREE.Points(
      geometry,
      this._material(
        new THREE.PointsMaterial({
          map: this._texture,
          size: PUFF_SIZE * r,
          sizeAttenuation: true,
          vertexColors: true,
          opacity: 0.7,
        }),
      ),
    );
    this._clouds.name = 'f3d_weather_clouds';
    group.add(this._clouds);
    this._cloudsActive = 0;
    this._moveClouds(0);
  }

  private _buildBolt(group: THREE.Group): void {
    this._boltPos = new Float32Array(BOLT_POINTS * 3);
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(this._boltPos, 3).setUsage(THREE.DynamicDrawUsage));
    this._bolt = new THREE.Points(
      geometry,
      this._material(
        new THREE.PointsMaterial({
          map: this._texture,
          color: 0xdfe9ff,
          size: BOLT_SIZE * this._radius,
          sizeAttenuation: true,
          blending: THREE.AdditiveBlending,
          opacity: 0,
        }),
      ),
    );
    this._bolt.name = 'f3d_weather_bolt';
    group.add(this._bolt);
  }

  // --- What the weather says ----------------------------------------------------------------------------

  // At every update of the states, and when the button changes: the look of the weather entity, the wind
  // and the light of the day, and what is shown with them. Nothing changes, nothing is drawn again,
  // unless one of them has.
  public update(force = false): void {
    if (!this._group) return;
    const hass = this.host.hass;
    const entity = hass && this.host.config.weather ? hass.states[this.host.config.weather] : undefined;
    const off = this.host.isOff();
    const look = off || !entity ? NO_LOOK : weatherLook(entity.state);
    const attributes = (entity && entity.attributes) || {};
    const north = this.host.config.north;
    const wind = windPush(attributes.wind_bearing, attributes.wind_speed, attributes.wind_speed_unit, {
      x: this.host.num(north && north.x, 0),
      z: this.host.num(north && north.z, -1),
    });
    const sun = hass && hass.states[this.host.config.sun_entity || 'sun.sun'];
    const elevation = sun ? Number(sun.attributes.elevation) : NaN;
    // 0.3 at night, 1 by day, in steps of 0.05.
    const light = isNaN(elevation)
      ? 1
      : Math.round((0.3 + 0.7 * THREE.MathUtils.smoothstep(elevation, -3, 8)) * 20) / 20;
    // The part of the sky under the clouds: what the entity says, or else what its condition means.
    const said = Number(attributes.cloud_coverage);
    const cover =
      !this._layer || off || !entity
        ? 0
        : attributes.cloud_coverage == null || isNaN(said)
          ? entity.state === 'partlycloudy'
            ? 0.45
            : clamp(look.clouds, 0, 1)
          : Math.round(clamp(said, 0, 100)) / 100;
    const azimuth = sun ? Number(sun.attributes.azimuth) : NaN;
    const key = [
      look === NO_LOOK ? '' : entity.state,
      cover,
      isNaN(azimuth) ? '' : Math.round(azimuth / 5),
      wind.x.toFixed(3),
      wind.z.toFixed(3),
      wind.strength,
      light,
    ].join('|');
    if (!force && key === this._key) return;
    this._key = key;
    const before = this.running;
    this._cover = cover;
    this._look = look;
    this._wind = wind;
    this._light = light;
    this._apply();
    if (this._layer) {
      let side: THREE.Vector2 | undefined;
      if (!isNaN(azimuth)) {
        const nx = this.host.num(north && north.x, 0);
        const nz = this.host.num(north && north.z, -1);
        const l = Math.hypot(nx, nz) || 1;
        const a = (azimuth * Math.PI) / 180;
        side = new THREE.Vector2((nx * Math.cos(a) - nz * Math.sin(a)) / l, (nz * Math.cos(a) + nx * Math.sin(a)) / l);
      }
      this._layer.look(cover, light, look.rain > 0 || look.snow > 0 || look.lightning, wind, side);
    }
    // A look that begins or ends starts or stops the animation loop; whatever is on show is drawn.
    if (before || this.running) this.host.animate();
    this.host.scheduleRender();
  }

  // How much of each kind is on show, and its colour for the light of the day.
  private _apply(): void {
    const look = this._look;
    const light = this._light;
    this._rainActive = Math.ceil((this._rainState.length / 4) * look.rain);
    this._snowActive = Math.ceil((this._snowPos.length / 3) * look.snow);
    this._cloudsActive = this._layer ? 0 : Math.ceil((this._cloudCentre.length / 3) * look.clouds);
    this._rain.visible = this._rainActive > 0;
    this._rain.geometry.setDrawRange(0, this._rainActive * 2);
    this._snow.visible = this._snowActive > 0;
    this._snow.geometry.setDrawRange(0, this._snowActive);
    this._clouds.visible = this._cloudsActive > 0;
    this._clouds.geometry.setDrawRange(0, this._cloudsActive * PUFFS);
    (this._rain.material as THREE.LineBasicMaterial).color.setRGB(0.78 * light, 0.85 * light, 0.95 * light);
    (this._snow.material as THREE.PointsMaterial).color.setRGB(light, light, light);
    this._bolt.visible = false;
    this._strikeAt = -1;
    this._flash = 0;
    this._moveClouds(0);
    this._tintClouds();
  }

  // The clouds are grey when it rains or snows, white when they only pass, and dim at night; a flash
  // makes them bright.
  private _tintClouds(): void {
    const dark = this._look.rain > 0 || this._look.snow > 0 || this._look.lightning ? 0.7 : 1;
    const base = dark * this._light;
    const c = (this._clouds.material as THREE.PointsMaterial).color;
    c.setRGB(
      base + this._flash * (1.4 - base),
      base + this._flash * (1.4 - base),
      base * 1.03 + this._flash * (1.5 - base),
    );
  }

  // --- One frame --------------------------------------------------------------------------------------

  // dt: seconds since the last frame (at most 0.1), now: its time in milliseconds.
  public step(dt: number, now: number): void {
    if (!this.running) return;
    if (this._rainActive > 0) this._stepRain(dt);
    if (this._snowActive > 0) this._stepSnow(dt, now / 1000);
    this._stepLightning(now);
    if (this._layer && this._cover > 0) this._layer.step(dt, this._flash);
    if (this._cloudsActive > 0) {
      this._moveClouds(dt);
      this._tintClouds();
    }
  }

  private _stepRain(dt: number): void {
    const R = this._radius;
    const ring = this._ring;
    const fall = RAIN_FALL * R;
    const lean = RAIN_TILT * this._wind.strength * fall;
    const hx = this._wind.x * lean;
    const hz = this._wind.z * lean;
    const s = this._rainState;
    const pos = this._rainPos;
    const height = this._top - this._floor;
    for (let i = 0; i < this._rainActive; i++) {
      const k = i * 4;
      const v = s[k + 3];
      let x = s[k] + hx * v * dt;
      let y = s[k + 1] - fall * v * dt;
      let z = s[k + 2] + hz * v * dt;
      if (y < this._floor) {
        y = this._top - Math.random() * 0.1 * height;
        this._spot(); // back into the ring: it left it, or went into the margin around the house
        x = this._point.x;
        z = this._point.z;
      } else if (insideRect(x, z, ring.inner) || !insideRect(x, z, ring.outer)) {
        this._spot(); // back into the ring: it left it, or went into the margin around the house
        x = this._point.x;
        z = this._point.z;
      }
      s[k] = x;
      s[k + 1] = y;
      s[k + 2] = z;
      const j = i * 6;
      pos[j] = x;
      pos[j + 1] = y;
      pos[j + 2] = z;
      pos[j + 3] = x - hx * v * RAIN_STREAK;
      pos[j + 4] = y + fall * v * RAIN_STREAK;
      pos[j + 5] = z - hz * v * RAIN_STREAK;
    }
    this._rain.geometry.attributes.position.needsUpdate = true;
  }

  private _stepSnow(dt: number, seconds: number): void {
    const R = this._radius;
    const ring = this._ring;
    const pos = this._snowPos;
    const side = SNOW_WIND * this._wind.strength * R;
    const hx = this._wind.x * side;
    const hz = this._wind.z * side;
    const sway = SNOW_SWAY * R;
    const height = this._top - this._floor;
    for (let i = 0; i < this._snowActive; i++) {
      const k = i * 3;
      const v = this._snowSpeed[i];
      const phase = this._snowPhase[i];
      let x = pos[k] + (hx * v + Math.sin(seconds * 1.1 + phase) * sway) * dt;
      let y = pos[k + 1] - SNOW_FALL * R * v * dt;
      let z = pos[k + 2] + (hz * v + Math.cos(seconds * 0.9 + phase) * sway) * dt;
      if (y < this._floor) {
        y = this._top - Math.random() * 0.1 * height;
        this._spot(); // back into the ring: it left it, or went into the margin around the house
        x = this._point.x;
        z = this._point.z;
      } else if (insideRect(x, z, ring.inner) || !insideRect(x, z, ring.outer)) {
        this._spot(); // back into the ring: it left it, or went into the margin around the house
        x = this._point.x;
        z = this._point.z;
      }
      pos[k] = x;
      pos[k + 1] = y;
      pos[k + 2] = z;
    }
    this._snow.geometry.attributes.position.needsUpdate = true;
  }

  // The clouds drift with the wind, and wrap around the edge of the ring where they can't be seen; each
  // puff fades out towards the house and the edge (cloudAlpha), and what is left is cut by the planes.
  private _moveClouds(dt: number): void {
    const ring = this._ring;
    const R = this._radius;
    const speed = (CLOUD_DRIFT + CLOUD_GALE * this._wind.strength) * R * dt;
    const pad = (SPREAD + PUFF_SIZE) * R;
    const wrapWidth = ring.outer.maxX - ring.outer.minX + 2 * pad;
    const wrapDepth = ring.outer.maxZ - ring.outer.minZ + 2 * pad;
    const band = 0.3 * R;
    const centre = this._cloudCentre;
    const offset = this._cloudOffset;
    const pos = this._cloudPos;
    const color = this._cloudColor;
    const active = this._cloudsActive;
    for (let c = 0; c < active; c++) {
      let x = centre[c * 3] + this._wind.x * speed;
      const z0 = centre[c * 3 + 2] + this._wind.z * speed;
      if (x > ring.outer.maxX + pad) x -= wrapWidth;
      else if (x < ring.outer.minX - pad) x += wrapWidth;
      let z = z0;
      if (z > ring.outer.maxZ + pad) z -= wrapDepth;
      else if (z < ring.outer.minZ - pad) z += wrapDepth;
      centre[c * 3] = x;
      centre[c * 3 + 2] = z;
      const y = centre[c * 3 + 1];
      for (let p = 0; p < PUFFS; p++) {
        const k = (c * PUFFS + p) * 3;
        const px = x + offset[k];
        const pz = z + offset[k + 2];
        pos[k] = px;
        pos[k + 1] = y + offset[k + 1];
        pos[k + 2] = pz;
        color[(c * PUFFS + p) * 4 + 3] = cloudAlpha(px, pz, ring, band);
      }
    }
    if (active > 0) {
      this._clouds.geometry.attributes.position.needsUpdate = true;
      this._clouds.geometry.attributes.color.needsUpdate = true;
    }
  }

  // A strike now and then, from a cloud down to the ground in the ring: a bolt for half a second, a flash
  // of the clouds.
  private _stepLightning(now: number): void {
    if (!this._look.lightning) return;
    if (this._strikeAt < 0) this._strikeAt = now + 0.4 * strikeGap(Math.random()) * 1000;
    if (now >= this._strikeAt) {
      this._strike();
      this._strikeStart = now;
      this._strikeAt = now + strikeGap(Math.random()) * 1000;
    }
    const t = (now - this._strikeStart) / 1000;
    const level = t < FLASH_SECONDS ? flashLevel(t) : 0;
    if (level === 0 && !this._bolt.visible && this._flash === 0) return;
    this._bolt.visible = level > 0;
    (this._bolt.material as THREE.PointsMaterial).opacity = level;
    this._flash = level;
  }

  // The path of a bolt: from the height of the clouds to the ground, a line that changes its way every few
  // points, and never goes into the house.
  private _strike(): void {
    const R = this._radius;
    this._spot();
    const top = this._top + 0.1 * R;
    const pos = this._boltPos;
    let x = this._point.x;
    let z = this._point.z;
    let fromX = x;
    let fromZ = z;
    let toX = x;
    let toZ = z;
    for (let p = 0; p < BOLT_POINTS; p++) {
      if (p % BOLT_KINK === 0) {
        fromX = x;
        fromZ = z;
        toX = x + (Math.random() - 0.5) * 0.1 * R;
        toZ = z + (Math.random() - 0.5) * 0.1 * R;
      }
      const f = (p % BOLT_KINK) / BOLT_KINK;
      const nx = fromX + (toX - fromX) * f;
      const nz = fromZ + (toZ - fromZ) * f;
      if (!insideRect(nx, nz, this._ring.inner)) {
        x = nx;
        z = nz;
      }
      const k = p * 3;
      pos[k] = x;
      pos[k + 1] = top - ((top - this._floor) * p) / (BOLT_POINTS - 1);
      pos[k + 2] = z;
    }
    this._bolt.geometry.attributes.position.needsUpdate = true;
  }

  // --- The button -----------------------------------------------------------------------------------------

  // A button by the menus that turns the effects off and on again, on this device. Only with the effects
  // on in the configuration.
  public button(onChange: () => void): TemplateResult {
    // Not in kiosk mode, which has no buttons.
    if (!this.enabled || this.host.config.kiosk === 'yes') return html``;
    const off = this.host.isOff();
    return html`<button
      class="f3d-menu-button f3d-weather-button ${off ? 'off' : ''}"
      aria-label=${this.host.t('weather_effects')}
      aria-pressed=${off ? 'false' : 'true'}
      title=${this.host.t('weather_effects')}
      @click=${(ev: Event) => {
        ev.stopPropagation();
        this.host.setOff(!off);
        this.update(true);
        onChange();
      }}
    >
      <ha-icon icon=${off ? 'mdi:weather-sunny' : 'mdi:weather-pouring'}></ha-icon>
    </button>`;
  }
}
