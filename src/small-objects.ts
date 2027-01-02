// hide_small_objects: what is only a few pixels on the screen, from where the camera is, is not drawn: in a
// house with thousands of objects the cups, the handles and the books cost as much as the walls (a draw
// call each) and from afar nobody sees them. They come back as the camera gets near.
// Never what the configuration names: the objects of an entity, a room, a view, a marker, a camera. A
// hidden object leaves the layer the camera draws, and nothing else: it is still there for a tap, and the
// shadow maps are drawn with it, so that no shadow comes and goes.
// The card is reached only through SmallObjectsHost.
import * as THREE from 'three';
import { namesIn } from './config';

export const SMALL_LAYER = 1; // the layer of the hidden objects
const HIDE_PX = 6; // smaller than this on the screen: hidden...
const SHOW_PX = 7; // ...until it is this large again, so that it doesn't flicker at the limit

export interface SmallObjectsHost {
  readonly on: boolean; // the option
  readonly selecting: boolean; // selectionMode: a tap colours any object, so all of them are drawn
  readonly config: any;
  readonly model: THREE.Object3D; // the box of the model, centred
  readonly objects: THREE.Object3D[]; // the objects of the model, of every level
  readonly camera: THREE.PerspectiveCamera;
  readonly renderer: THREE.WebGLRenderer;
  objectNamesFor(ids: string[]): string[]; // names, names with * and <groups>
}

export class SmallObjects {
  private _meshes: { mesh: THREE.Object3D; center: THREE.Vector3; size: number }[] = [];
  private _key = '';
  private _shadowMap?: unknown; // the one of the renderer that draws the hidden objects too

  constructor(private host: SmallObjectsHost) {}

  // Once the model is set up and centred: the objects that may be hidden, with their size. They don't
  // move: what moves is in the configuration.
  public init(): void {
    this._meshes = [];
    this._key = '';
    if (!this.host.on) return;
    const kept = new Set(this.host.objectNamesFor(namesIn(this.host.config)));
    const { model } = this.host;
    model.updateMatrixWorld(true);
    this.host.objects.forEach((object) => {
      const mesh = object as THREE.Mesh;
      if (!mesh.isMesh || !mesh.geometry || kept.has(mesh.name)) return;
      // Many copies in one object, or one that bends (GLB): its geometry doesn't tell where it reaches.
      if ((mesh as THREE.InstancedMesh).isInstancedMesh || (mesh as THREE.SkinnedMesh).isSkinnedMesh) return;
      if (!mesh.geometry.boundingSphere) mesh.geometry.computeBoundingSphere();
      const sphere = mesh.geometry.boundingSphere.clone().applyMatrix4(mesh.matrixWorld);
      if (!(sphere.radius > 0)) return;
      // From the model, which is centred again with the initial view.
      this._meshes.push({ mesh, center: sphere.center.sub(model.position), size: sphere.radius * 2 });
    });
  }

  // Before every frame: what is too small from here. Nothing to do while the camera stays where it is.
  public update(): void {
    if (!this._meshes.length) return;
    this._keepShadows();
    const { camera, renderer, model, selecting } = this.host;
    const height = renderer.domElement.clientHeight;
    if (!height) return; // off the page (the picture kept for the preview) or in a hidden tab: as it was
    const eye = camera.position.clone().sub(model.position);
    const key = [eye.x, eye.y, eye.z, height, camera.fov, selecting].join();
    if (key === this._key) return;
    this._key = key;
    // The height of the canvas in pixels for one unit at the distance of one unit.
    const scale = height / 2 / Math.tan(THREE.MathUtils.degToRad(camera.fov / 2));
    this._meshes.forEach(({ mesh, center, size }) => {
      const hidden = !mesh.layers.isEnabled(0);
      const pixels = selecting ? Infinity : (size * scale) / Math.max(eye.distanceTo(center), 1e-3);
      const hide = pixels < (hidden ? SHOW_PX : HIDE_PX);
      if (hide !== hidden) mesh.layers.set(hide ? SMALL_LAYER : 0);
    });
  }

  // The shadow maps are drawn with the objects on the layers of the camera: for them, the hidden ones too.
  // A context given back by the browser comes with new shadow maps.
  private _keepShadows(): void {
    const { renderer, camera } = this.host;
    const shadowMap = renderer.shadowMap;
    if (this._shadowMap === shadowMap) return;
    this._shadowMap = shadowMap;
    const draw = shadowMap.render;
    shadowMap.render = (lights, scene, view) => {
      camera.layers.enable(SMALL_LAYER);
      draw.call(shadowMap, lights, scene, view);
      camera.layers.disable(SMALL_LAYER);
    };
  }
}
