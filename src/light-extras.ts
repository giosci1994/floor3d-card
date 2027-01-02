// reflections and indirect_light: what makes the light of the house look fuller, for the devices that can
// afford it. Both are off by default, and the first thing adaptive_quality gives up (show).
// - reflections: the shiny materials of the model (floors, glass, metal) mirror a small drawing of the
//   surroundings, made here: a clear horizon, a darker ceiling and floor, four windows. Not the house
//   itself: that would be the whole scene drawn six times more.
// - indirect_light: the light of the sun and of the lamps that are on, once it has bounced around: a
//   single light without shadows, the same in the whole house, that follows them.
// The card is reached only through LightExtrasHost.
import * as THREE from 'three';
import { shine, surroundings } from './surroundings';

const FACE = 32; // the side of each of the six faces of the surroundings, in pixels
const NIGHT = 0.12; // share of the reflections left at night, with sun: yes
const BOUNCED = 0.8; // light of the lamps that is still there after the first surface it meets
const SUN_BOUNCED = 0.14; // the same of the sun, of which only a part comes in

export interface LightExtrasHost {
  readonly reflections: boolean; // the options
  readonly indirect: boolean;
  readonly scene: THREE.Scene;
  readonly model: THREE.Object3D; // the box of the model, centred
  readonly levels: number; // how many floors it has
  readonly sun?: THREE.DirectionalLight;
  readonly day: number; // share of daylight, from 0 to 1; 1 without the sun
  readonly spares: THREE.Material[]; // the materials objects go back to, that no object may have now
}

// The direction of a point of each face of a cube texture; s and t from -1 to 1, t downwards.
const FACES: ((s: number, t: number) => [number, number, number])[] = [
  (s, t) => [1, -t, -s],
  (s, t) => [-1, -t, s],
  (s, t) => [s, 1, t],
  (s, t) => [s, -1, -t],
  (s, t) => [s, -t, 1],
  (s, t) => [-s, -t, -1],
];

function surroundingsTexture(): THREE.CubeTexture {
  const faces = FACES.map((direction) => {
    const data = new Uint8Array(FACE * FACE * 4);
    for (let i = 0; i < FACE * FACE; i++) {
      const s = (((i % FACE) + 0.5) / FACE) * 2 - 1;
      const t = ((Math.floor(i / FACE) + 0.5) / FACE) * 2 - 1;
      const [x, y, z] = direction(s, t);
      const length = Math.hypot(x, y, z);
      data.set([...surroundings(x / length, y / length, z / length), 255], i * 4);
    }
    const face = new THREE.DataTexture(data, FACE, FACE);
    face.needsUpdate = true;
    return face;
  });
  const cube = new THREE.CubeTexture(faces as any);
  cube.name = 'f3d_surroundings';
  cube.colorSpace = THREE.SRGBColorSpace;
  cube.generateMipmaps = true;
  cube.minFilter = THREE.LinearMipmapLinearFilter;
  cube.magFilter = THREE.LinearFilter;
  cube.needsUpdate = true;
  return cube;
}

export class LightExtras {
  private _cube?: THREE.CubeTexture;
  private _shown = true; // false: given up by adaptive_quality
  private _day?: number; // the share of daylight the reflections have now
  private _materials = new Set<THREE.Material>(); // the shiny ones met so far
  private _light?: THREE.HemisphereLight;
  private _lamps: (THREE.PointLight | THREE.SpotLight)[] = [];
  private _surface = 1; // the walls, floors and ceilings the light bounces on, in square centimetres

  constructor(private host: LightExtrasHost) {}

  // One of the two is on: adaptive_quality has something to give up.
  public get on(): boolean {
    return !!(this._cube || this._light);
  }

  // Once the model is set up, its lamps too, and before the shadows are counted: a shiny material takes a
  // texture unit more.
  public init(): void {
    this.reset();
    if (this.host.reflections) this._initReflections();
    if (this.host.indirect) this._initIndirect();
    this.update();
  }

  // The model is loaded again.
  public reset(): void {
    this._cube?.dispose();
    this._cube = undefined;
    this._light = undefined;
    this._lamps = [];
    this._materials.clear();
    this._shown = true;
    this._day = undefined;
  }

  // adaptive_quality: given up, or back.
  public show(shown: boolean): void {
    if (!this.on || shown === this._shown) return;
    this._shown = shown;
    if (this._light) this._light.visible = shown;
    this._day = undefined;
    this.update();
  }

  // Before every frame: the lights it follows are as they will be drawn.
  public update(): void {
    if (this._cube && this.host.day !== this._day) this._reflect();
    if (this._light && this._shown) this._bounce();
  }

  private _initReflections(): void {
    let shiny = false;
    this._eachMaterial((material) => {
      const share = shine(material);
      // Kept in the material: the copies the card makes of it (a wall that fades, a lamp that glows) mirror too.
      if (!share) return;
      material.userData.f3dShine = share;
      shiny = true;
    });
    if (shiny) this._cube = surroundingsTexture();
  }

  private _eachMaterial(see: (material: any) => void): void {
    this.host.model.traverse((object) => {
      const { material } = object as THREE.Mesh;
      if (Array.isArray(material)) material.forEach(see);
      else if (material) see(material);
    });
    this.host.spares.forEach(see);
  }

  private _reflect(): void {
    this._day = this.host.day;
    const level = NIGHT + (1 - NIGHT) * this._day;
    this._eachMaterial((material) => material.userData.f3dShine && this._materials.add(material));
    this._materials.forEach((material: any) => {
      const share = material.userData.f3dShine * level;
      material.envMap = this._shown ? this._cube : null;
      if (material.isMeshStandardMaterial) {
        material.envMapIntensity = share;
      } else {
        // Back to the one of three.js when given up: it is part of the shader also without a texture.
        material.combine = this._shown ? THREE.AddOperation : THREE.MultiplyOperation;
        material.reflectivity = share;
      }
    });
  }

  private _initIndirect(): void {
    this._light = new THREE.HemisphereLight(0xffffff, 0xffffff, 0);
    this._light.name = 'f3d_indirect';
    this.host.scene.add(this._light);
    this.host.model.traverse((object) => {
      if (object instanceof THREE.PointLight || object instanceof THREE.SpotLight) this._lamps.push(object);
    });
    const size = new THREE.Box3().setFromObject(this.host.model).getSize(new THREE.Vector3());
    this._surface = Math.max(1, 4 * size.x * size.z * this.host.levels);
  }

  // The light the lamps send out, spread over the surfaces of the house, and a part of what the sun gives
  // to a floor. From below a little warmer and darker, as a floor gives it back.
  private _bounce(): void {
    const sum = new THREE.Color(0, 0, 0);
    const add = (color: THREE.Color, amount: number): void => {
      sum.r += color.r * amount;
      sum.g += color.g * amount;
      sum.b += color.b * amount;
    };
    this._lamps.forEach((lamp) => {
      if (lamp.intensity > 0 && shownInScene(lamp))
        add(lamp.color, (BOUNCED * lamp.intensity * solidAngle(lamp)) / this._surface);
    });
    const { sun } = this.host;
    if (sun && sun.intensity > 0) {
      const direction = sun.position.clone().sub(sun.target.position).normalize();
      add(sun.color, SUN_BOUNCED * sun.intensity * Math.max(0, direction.y));
    }
    const intensity = Math.max(sum.r, sum.g, sum.b);
    this._light.intensity = intensity;
    if (!intensity) return;
    this._light.color.setRGB(sum.r / intensity, sum.g / intensity, sum.b / intensity);
    this._light.groundColor.copy(this._light.color).multiply(FLOOR);
  }
}

const FLOOR = new THREE.Color(0.8, 0.68, 0.55);

// How wide a lamp shines: all around, or the cone of a spot.
function solidAngle(lamp: THREE.PointLight | THREE.SpotLight): number {
  return 2 * Math.PI * (1 - Math.cos(lamp instanceof THREE.SpotLight ? lamp.angle : Math.PI));
}

// A lamp of a level that is hidden gives no light.
function shownInScene(object: THREE.Object3D | null): boolean {
  for (let o = object; o; o = o.parent) if (!o.visible) return false;
  return true;
}
