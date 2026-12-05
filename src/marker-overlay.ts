// The markers of the card on screen (their settings in markers.ts): a chip with the icon and the
// state of an entity over a point of the model or over an object, placed again at every frame; a tap
// opens the entity. The card is reached only through CamerasHost, as the icons of the cameras.
import { html, nothing, render } from 'lit';
import * as THREE from 'three';
import { switchOn } from './config';
import { CamerasHost, placeOver } from './camera-overlay';
import { CornerBoxes } from './corner-boxes';
import { MarkerItem, markerActive, markerList } from './markers';

const HOLD_MS = 550; // a press this long is a long press (as on the model)
const DOUBLE_TAP_MS = 250; // a marker with a double_tap_action waits this long for a second tap

export class MarkerOverlay {
  // The layer of the markers, each marker with its element, and what they showed last.
  private _layer?: HTMLElement;
  private _marks: { el: HTMLElement; marker: MarkerItem }[] = [];
  private _key?: string;
  // A long press under way, whether it went off (the click that follows is not a tap), and the first
  // tap of a marker with a double_tap_action, waiting to see if a second one comes.
  private _holdTimer?: number;
  private _held = false;
  private _pending?: { el: EventTarget; timer: number; run: () => void };

  constructor(
    private host: CamerasHost,
    private boxes: CornerBoxes,
  ) {}

  // The card is gone from the page: no long press or tap left waiting.
  public disconnect(): void {
    this._release();
    this._clearPending();
  }

  // The markers let the taps through to the model while the editor picks a point.
  public setPicking(picking: boolean): void {
    if (this._layer) this._layer.classList.toggle('picking', picking);
  }

  // markers_show: each marker with its icon and, unless state: no, its state as Home Assistant writes
  // it (in the language of the user, with its unit); in the colour of the theme while the entity is on
  // or open, faded while it is unavailable.
  public render(force: boolean): void {
    const markers = switchOn(this.host.config, 'markers_show', true) ? markerList(this.host.config.markers) : [];
    const hass: any = this.host.hass;
    const states = hass.states;
    const key = JSON.stringify([markers, markers.map((m) => states[m.entity] || null), hass.language]);
    if (!force && key === this._key) return;
    this._key = key;
    if (!markers.length) {
      this._clearPending();
      if (this._layer) this._layer.remove();
      this._layer = undefined;
      this._marks = [];
      return;
    }
    if (!this._layer) {
      this._layer = document.createElement('div');
      this._layer.className = 'f3d-pins f3d-markers';
      this._layer.classList.toggle('picking', !!this.host.picking);
      // A tap on a marker is for the marker: not a tap on the model behind it.
      ['pointerdown', 'dblclick', 'keydown'].forEach((type) =>
        this._layer.addEventListener(type, (ev) => ev.stopPropagation()),
      );
    }
    // In the box of the model, as the icons of the cameras (camera-overlay.ts).
    const parent = this.host.content || this.host.card;
    if (this._layer.parentNode !== parent) parent.insertBefore(this._layer, parent.firstChild);
    render(
      html`${markers.map((m) => {
        const stateObj = states[m.entity];
        const name = m.name || String((stateObj && stateObj.attributes.friendly_name) || m.entity);
        const unit = stateObj ? stateObj.attributes.unit_of_measurement : undefined;
        const value = !stateObj
          ? ''
          : typeof hass.formatEntityState === 'function'
            ? hass.formatEntityState(stateObj)
            : stateObj.state + (unit ? ' ' + unit : '');
        const icon = m.icon || (stateObj && (stateObj.attributes.icon as string | undefined));
        const off = !stateObj || stateObj.state === 'unavailable';
        return html`<button
          class="f3d-marker ${markerActive(stateObj && stateObj.state) ? 'on' : ''} ${off ? 'off' : ''}"
          title=${value ? name + ': ' + value : name}
          aria-label=${value ? name + ': ' + value : name}
          @click=${(ev: Event) => this._tap(ev, m)}
          @pointerdown=${(ev: PointerEvent) => this._press(ev, m)}
          @pointerup=${() => this._release()}
          @pointercancel=${() => this._release()}
          @pointerleave=${() => this._release()}
          @contextmenu=${(ev: Event) => m.hold_action && ev.preventDefault()}
        >
          ${
            icon || !stateObj
              ? html`<ha-icon icon=${icon || 'mdi:map-marker'}></ha-icon>`
              : html`<ha-state-icon .hass=${hass} .stateObj=${stateObj}></ha-state-icon>`
          }
          ${m.state && value ? html`<span>${value}</span>` : nothing}
        </button>`;
      })}`,
      this._layer,
    );
    const elements = Array.from(this._layer.querySelectorAll('.f3d-marker')) as HTMLElement[];
    this._marks = elements.map((el, i) => ({ el, marker: markers[i] }));
    this.place();
  }

  // A tap on a marker. With tap_action or double_tap_action and click: yes (as for the objects of the
  // model) Home Assistant runs them; otherwise, or without a tap_action, the entity opens as before.
  // With a double_tap_action the tap waits DOUBLE_TAP_MS for a second one on the same marker.
  private _tap(ev: Event, m: MarkerItem): void {
    ev.stopPropagation();
    if (this._held) {
      this._held = false; // the click after a long press that already ran its hold_action
      return;
    }
    const open = (): void => this.boxes.moreInfo(m.entity);
    if (!switchOn(this.host.config, 'click', false) || !(m.tap_action || m.double_tap_action)) {
      this._flushPending();
      open();
      return;
    }
    const single = (): void => {
      this._pending = undefined;
      if (m.tap_action) this.boxes.runAction(m.entity, m, 'tap');
      else open();
    };
    if (!m.double_tap_action) {
      this._flushPending();
      single();
      return;
    }
    const el = ev.currentTarget as EventTarget;
    if (this._pending && this._pending.el === el) {
      this._clearPending();
      this.boxes.runAction(m.entity, m, 'double_tap');
      return;
    }
    this._flushPending(); // the first tap on another marker doesn't wait any longer
    this._pending = { el, timer: window.setTimeout(single, DOUBLE_TAP_MS), run: single };
  }

  // A press on a marker with a hold_action: held still for HOLD_MS, it runs the action (the card does
  // the same on the model, with hold_action in both cases of click).
  private _press(ev: PointerEvent, m: MarkerItem): void {
    this._release();
    this._held = false;
    if (!m.hold_action || !ev.isPrimary || (ev.pointerType === 'mouse' && ev.button !== 0)) return;
    this._holdTimer = window.setTimeout(() => {
      this._holdTimer = undefined;
      this._held = true;
      this.boxes.runAction(m.entity, m, 'hold');
    }, HOLD_MS);
  }

  private _release(): void {
    clearTimeout(this._holdTimer);
    this._holdTimer = undefined;
  }

  private _clearPending(): void {
    if (this._pending) clearTimeout(this._pending.timer);
    this._pending = undefined;
  }

  // Runs now the tap that was waiting for a second one.
  private _flushPending(): void {
    const pending = this._pending;
    if (!pending) return;
    clearTimeout(pending.timer);
    pending.run();
  }

  // After every frame: each marker over its point of the model, or over the middle of the top of its
  // object, hidden with the level of the object (or its own level) and while the object is hidden.
  public place(): void {
    if (!this._layer || !this._marks.length || !this.host.model) return;
    const matrix = this.host.model.matrixWorld;
    placeOver(
      this._layer,
      this._marks.map(({ el, marker }) => {
        if (marker.position) {
          return { el, level: marker.level, point: new THREE.Vector3(...marker.position).applyMatrix4(matrix) };
        }
        const object = this.host.object(marker.object_id);
        if (!object || !seen(object)) return { el };
        const box = new THREE.Box3().setFromObject(object);
        if (box.isEmpty()) return { el };
        return {
          el,
          level: marker.level !== undefined ? marker.level : levelOf(object),
          point: new THREE.Vector3((box.min.x + box.max.x) / 2, box.max.y, (box.min.z + box.max.z) / 2),
        };
      }),
      this.host,
    );
  }
}

// An object is seen when it and all the objects it is in are visible (a hidden level hides it).
function seen(object: THREE.Object3D): boolean {
  for (let o = object; o; o = o.parent) if (!o.visible) return false;
  return true;
}

// The level of an object: the first of its ancestors that has one.
function levelOf(object: THREE.Object3D): number | undefined {
  for (let o = object; o; o = o.parent) if (o.userData && o.userData.level !== undefined) return o.userData.level;
  return undefined;
}
