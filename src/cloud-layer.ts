// weather_clouds: layer. The clouds as one wide sheet over the house and what is around it, as on a weather
// map seen from above, in place of the puffs of the ring: how much of the sky they cover comes from
// cloud_coverage of the weather entity (or from its condition), they drift with its wind, and they thin
// out over the house and when the camera comes close, so that the model can always be seen. Two discs with
// the same shader: the map (under the camera, over everything) and, with the camera near the ground, the
// sky (high up, behind the roofs). The pattern is one small texture made once: a few reads per pixel.
import * as THREE from 'three';

const NOISE = 256;
const TURN = 1000; // the drift starts again after this many tiles, whole for every scale of the shader

// A tile of soft noise, evened out: as many dark points as light ones, so that a threshold covers the part
// of the sky it says.
function noiseTile(size: number, cells: number, octaves: number, seed: number): Float32Array {
  const out = new Float32Array(size * size);
  const hash = (x: number, y: number, o: number): number => {
    const n = Math.sin(x * 127.1 + y * 311.7 + o * 74.7 + seed) * 43758.5453;
    return n - Math.floor(n);
  };
  let gain = 1;
  for (let o = 0; o < octaves; o++) {
    const c = cells << o;
    for (let j = 0; j < size; j++) {
      const v = (j / size) * c;
      const y = Math.floor(v);
      const fy = (v - y) * (v - y) * (3 - 2 * (v - y));
      for (let i = 0; i < size; i++) {
        const u = (i / size) * c;
        const x = Math.floor(u);
        const fx = (u - x) * (u - x) * (3 - 2 * (u - x));
        const a = hash(x, y, o);
        const b = hash((x + 1) % c, y, o);
        const d = hash(x, (y + 1) % c, o);
        const e = hash((x + 1) % c, (y + 1) % c, o);
        out[j * size + i] += gain * (a + (b - a) * fx + (d - a) * fy + (a - b - d + e) * fx * fy);
      }
    }
    gain *= 0.52;
  }
  const order = Array.from(out.keys()).sort((p, q) => out[p] - out[q]);
  order.forEach((k, rank) => (out[k] = rank / (order.length - 1)));
  return out;
}

function noiseTexture(): THREE.DataTexture {
  const wide = noiseTile(NOISE, 4, 5, 1.7);
  const fine = noiseTile(NOISE, 8, 5, 9.2);
  const data = new Uint8Array(NOISE * NOISE * 4);
  for (let k = 0; k < NOISE * NOISE; k++) data.set([wide[k] * 255, fine[k] * 255, 0, 255], k * 4);
  const texture = new THREE.DataTexture(data, NOISE, NOISE);
  texture.wrapS = texture.wrapT = THREE.RepeatWrapping;
  texture.magFilter = THREE.LinearFilter;
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  texture.generateMipmaps = true;
  texture.needsUpdate = true;
  return texture;
}

// The map follows the height of the camera, so that it is always under it; the sky stays high.
const VERTEX = `
uniform float uFloor, uSky, uMap;
varying vec3 vWorld;
void main() {
  vec4 w = modelMatrix * vec4(position, 1.0);
  w.y = uMap > 0.5 ? uFloor + min(uSky, 0.55 * max(cameraPosition.y - uFloor, 0.0)) : uFloor + uSky;
  vWorld = w.xyz;
  gl_Position = projectionMatrix * viewMatrix * w;
}`;

const FRAGMENT = `
precision highp float;
uniform sampler2D uNoise;
uniform vec2 uDrift, uSun;
uniform vec3 uCentre, uTint;
uniform vec2 uHouse;
uniform float uFloor, uSky, uMap, uRadius, uTile, uCover, uOpacity, uClear, uNear, uDark, uFlash;
varying vec3 vWorld;
float heap(vec2 p) {
  vec2 bend = texture2D(uNoise, p * 0.5 + uDrift * 0.5).rg - 0.5;
  float wide = texture2D(uNoise, p + bend * 0.16 + uDrift).r;
  float fine = texture2D(uNoise, p * 3.0 - bend * 0.22 + uDrift * 4.0).g;
  float w = mix(0.40, 0.16, smoothstep(uNear * 1.2, uNear * 4.0, cameraPosition.y - uFloor)); // finer from near
  return wide * (1.0 - w) + fine * w;
}
void main() {
  float up = cameraPosition.y - uFloor;
  vec3 ray = vWorld - cameraPosition;
  // Looking along the ground the clouds are up in the sky, not a veil over the streets and the roofs.
  float map = smoothstep(uNear * 0.55, uNear, up) * smoothstep(0.25, 0.6, viewMatrix[1][2]);
  float part = uMap > 0.5 ? map : (1.0 - map) * smoothstep(0.0, 0.06, normalize(ray).y);
  if (part < 0.01) discard;
  vec2 ground = uMap > 0.5 ? cameraPosition.xz + ray.xz * (up / max(-ray.y, 1.0)) : vWorld.xz;
  vec2 p = mix(ground, vWorld.xz, 0.35) / uTile;
  float h = heap(p);
  float lit = heap(p + uSun * 0.028);
  float edge = mix(0.86, 0.10, uCover);
  float body = smoothstep(edge, edge + 0.34, h);
  float thick = smoothstep(edge + 0.08, edge + 0.62, h);
  float veil = 0.45 * smoothstep(0.75, 1.0, uCover);
  float alpha = max(body * mix(0.62, 1.0, thick), veil) * uOpacity;
  float shade = clamp(0.80 + (h - lit) * 1.25 - thick * uDark, 0.32, 1.0);
  vec2 off = max(abs(ground - uCentre.xz) - uHouse, 0.0) / uHouse.y;
  float house = 1.0 - smoothstep(0.0, 0.8, length(off));
  if (uMap > 0.5) alpha *= mix(1.0, uClear, house) * mix(0.85, 1.0, smoothstep(uNear, uNear * 3.5, up));
  alpha *= part * (1.0 - smoothstep(0.6, 1.0, length(ground - uCentre.xz) / uRadius));
  if (alpha < 0.004) discard;
  gl_FragColor = vec4(min(uTint * shade + uFlash * 0.55, 1.0), alpha);
}`;

export interface CloudLayerSettings {
  radius: number; // of the model
  floor: number;
  centre: THREE.Vector3;
  half: { x: number; z: number }; // half the sides of the house
  reach: number; // how far the clouds go, in the units of the model
  opacity: number;
  clear: number; // how much is left of them over the house, 0 to 1
}

export class CloudLayer {
  public readonly group = new THREE.Group();
  private _uniforms: { [name: string]: THREE.IUniform };
  private _drift = new THREE.Vector2(0.137, 0.421);
  private _speed = new THREE.Vector2();
  private _tile: number;

  constructor(s: CloudLayerSettings) {
    this.group.name = 'f3d_weather_layer';
    this._tile = s.radius * 17;
    this._uniforms = {
      uNoise: { value: noiseTexture() },
      uDrift: { value: this._drift },
      uSun: { value: new THREE.Vector2(0.7, -0.7) },
      uCentre: { value: s.centre.clone() },
      uTint: { value: new THREE.Color(1, 1, 1) },
      uHouse: { value: new THREE.Vector2(s.half.x, s.half.z) },
      uFloor: { value: s.floor },
      uSky: { value: s.radius * 6 },
      uRadius: { value: s.reach },
      uTile: { value: this._tile },
      uCover: { value: 0 },
      uOpacity: { value: s.opacity },
      uClear: { value: s.clear },
      uNear: { value: s.radius },
      uDark: { value: 0.2 },
      uFlash: { value: 0 },
    };
    const geometry = new THREE.CircleGeometry(s.reach, 48);
    geometry.rotateX(-Math.PI / 2);
    for (const map of [0, 1]) {
      const material = new THREE.ShaderMaterial({
        uniforms: { ...this._uniforms, uMap: { value: map } },
        vertexShader: VERTEX,
        fragmentShader: FRAGMENT,
        transparent: true,
        depthWrite: false,
        depthTest: map === 0,
        side: THREE.DoubleSide,
        toneMapped: false,
      });
      const mesh = new THREE.Mesh(geometry, material);
      mesh.name = map ? 'f3d_weather_map' : 'f3d_weather_sky';
      mesh.position.set(s.centre.x, 0, s.centre.z);
      mesh.frustumCulled = false; // the shader moves it
      mesh.renderOrder = 4; // over the house, under the rain
      mesh.castShadow = mesh.receiveShadow = false;
      mesh.raycast = () => undefined; // taps go through
      this.group.add(mesh);
    }
    this.group.visible = false;
    // The scene that is thrown away frees the textures it finds in the materials: this one is in a uniform.
    const texture = this._uniforms.uNoise.value as THREE.Texture;
    (this.group.children[0] as THREE.Mesh<THREE.BufferGeometry, THREE.Material>).material.addEventListener(
      'dispose',
      () => texture.dispose(),
    );
  }

  // cover: 0 to 1; light: 0.3 at night to 1 by day; grey: rain or snow; wind: where it blows to.
  public look(
    cover: number,
    light: number,
    grey: boolean,
    wind: { x: number; z: number; strength: number },
    sun?: THREE.Vector2,
  ): void {
    const u = this._uniforms;
    this.group.visible = cover > 0.03;
    u.uCover.value = cover;
    u.uDark.value = grey ? 0.34 : 0.1 + 0.16 * cover;
    const base = (grey ? 0.86 : 1) * light;
    (u.uTint.value as THREE.Color).setRGB(base * 0.98, base * 0.99, base * (light < 0.6 ? 1.12 : 1.02));
    if (sun) (u.uSun.value as THREE.Vector2).copy(sun);
    const speed = (0.012 + 0.05 * wind.strength) * 0.27; // tiles per second
    this._speed.set(-wind.x * speed, -wind.z * speed);
  }

  public step(dt: number, flash: number): void {
    this._drift.addScaledVector(this._speed, dt);
    this._drift.x %= TURN;
    this._drift.y %= TURN;
    this._uniforms.uFlash.value = flash;
  }
}
