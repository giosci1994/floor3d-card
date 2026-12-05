// The name of the object under the mouse (show_object_names): a small box that follows the pointer
// with the name as the model has it, to write in object_id; Alt + click, or the button of the box,
// copies it. Only with a mouse: a finger has no pointer to rest on an object. The card is reached only
// through ObjectNamesHost.
import { mdiContentCopy } from '@mdi/js';
import { switchOn } from './config';

export interface ObjectNamesHost {
  readonly card: HTMLElement; // the box goes in it, over the canvas
  readonly config: any;
  readonly editorPreview: boolean; // the card next to the card editor: names always on
  t(key: string): string;
  nameAt(clientX: number, clientY: number): string | undefined; // the object under that point of the screen
}

const REST_MS = 400; // a pointer still for this long leaves the box where it is, so that its button can be reached
const REACH_PX = 28; // ...and the box stays while the pointer is this close to it
const HIDE_MS = 250; // the pointer left the model: the box goes, unless it is on its way to the box
const COPIED_MS = 1200;

// The text in the clipboard: the modern way where the page allows it (https), else the old one, which
// also works from http://address:8123.
export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // refused (no permission, no focus): the old way
  }
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.style.cssText = 'position:fixed;top:0;left:0;opacity:0;pointer-events:none';
    document.body.appendChild(area);
    area.select();
    const done = document.execCommand('copy');
    area.remove();
    return done;
  } catch {
    return false;
  }
}

export class ObjectNames {
  private _box?: HTMLElement;
  private _label?: HTMLElement;
  private _name?: string;
  private _last?: { x: number; y: number };
  private _frame?: number;
  private _restTimer?: number;
  private _hideTimer?: number;
  private _copiedTimer?: number;
  private _resting = false;
  private _copied = false; // the box says "Copied" for a moment

  constructor(private host: ObjectNamesHost) {}

  public enabled(): boolean {
    return this.host.editorPreview || switchOn(this.host.config, 'show_object_names', false);
  }

  // The pointer moved over the model: the box follows it, once a frame at most. A finger, a pen or a
  // drag of the camera (a button held) hide it.
  public move(e: PointerEvent): void {
    if (!this.enabled()) return;
    if (e.pointerType !== 'mouse' || e.buttons !== 0) {
      this.hide();
      return;
    }
    clearTimeout(this._hideTimer);
    clearTimeout(this._restTimer);
    this._restTimer = window.setTimeout(() => (this._resting = true), REST_MS);
    // At rest the box stays where it is while the pointer goes towards its button.
    if (this._resting && this._near(e.clientX, e.clientY)) return;
    this._resting = false;
    this._last = { x: e.clientX, y: e.clientY };
    if (this._frame === undefined) this._frame = requestAnimationFrame(() => this._update());
  }

  // The pointer left the model.
  public leave(): void {
    clearTimeout(this._hideTimer);
    this._hideTimer = window.setTimeout(() => this.hide(), HIDE_MS);
  }

  // Alt + click on an object copies its name; false when it isn't one (the click goes on as always).
  public altClick(e: PointerEvent): boolean {
    if (!this.enabled() || !e.altKey || e.pointerType !== 'mouse' || e.button !== 0) return false;
    const name = this.host.nameAt(e.clientX, e.clientY);
    if (!name) return false;
    this._show(name, e.clientX, e.clientY);
    this._copy(name);
    return true;
  }

  public hide(): void {
    clearTimeout(this._restTimer);
    clearTimeout(this._hideTimer);
    if (this._frame !== undefined) cancelAnimationFrame(this._frame);
    this._frame = undefined;
    this._resting = false;
    this._name = undefined;
    this._copied = false;
    if (this._box) this._box.hidden = true;
  }

  public disconnect(): void {
    this.hide();
    clearTimeout(this._copiedTimer);
    this._box?.remove();
    this._box = this._label = undefined;
  }

  private _update(): void {
    this._frame = undefined;
    if (!this._last) return;
    const name = this.host.nameAt(this._last.x, this._last.y);
    if (!name) {
      if (this._box) this._box.hidden = true;
      this._name = undefined;
      return;
    }
    this._show(name, this._last.x, this._last.y);
  }

  private _near(x: number, y: number): boolean {
    if (!this._box || this._box.hidden) return false;
    const r = this._box.getBoundingClientRect();
    return x >= r.left - REACH_PX && x <= r.right + REACH_PX && y >= r.top - REACH_PX && y <= r.bottom + REACH_PX;
  }

  private _build(): HTMLElement {
    if (this._box && this.host.card.contains(this._box)) return this._box;
    const box = document.createElement('div');
    box.className = 'f3d-name-box';
    box.hidden = true;
    const label = document.createElement('span');
    label.className = 'f3d-name';
    const button = document.createElement('button');
    button.className = 'f3d-name-copy';
    button.type = 'button';
    button.title = button.ariaLabel = this.host.t('object_name_copy');
    button.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${mdiContentCopy}"></path></svg>`;
    button.addEventListener('click', (ev) => {
      ev.stopPropagation();
      if (this._name) this._copy(this._name);
    });
    box.append(label, button);
    // The box is not part of the model: a press on it is not a tap, and the pointer on it keeps it.
    ['pointerdown', 'pointerup', 'dblclick'].forEach((type) =>
      box.addEventListener(type, (ev) => ev.stopPropagation()),
    );
    box.addEventListener('pointerenter', () => clearTimeout(this._hideTimer));
    box.addEventListener('pointerleave', () => this.leave());
    this.host.card.appendChild(box);
    this._box = box;
    this._label = label;
    return box;
  }

  // The box with the name, next to the pointer and inside the card.
  private _show(name: string, clientX: number, clientY: number): void {
    const box = this._build();
    // Over the same object the box stays as it is, with its "Copied"; over another it is the name again.
    if (name !== this._name) this._setCopied(false);
    this._name = name;
    this._label!.textContent = this._copied ? this.host.t('object_name_copied') : name;
    box.hidden = false;
    const card = this.host.card.getBoundingClientRect();
    const width = box.offsetWidth;
    const height = box.offsetHeight;
    let x = clientX - card.left + 14;
    let y = clientY - card.top + 14;
    if (x + width > card.width - 4) x = clientX - card.left - 14 - width;
    if (y + height > card.height - 4) y = clientY - card.top - 14 - height;
    box.style.left = Math.max(4, x) + 'px';
    box.style.top = Math.max(4, y) + 'px';
  }

  // "Copied" in the box for a moment.
  private async _copy(name: string): Promise<void> {
    if (!(await copyText(name)) || !this._box || this._name !== name) return;
    this._setCopied(true);
    this._copiedTimer = window.setTimeout(() => this._setCopied(false), COPIED_MS);
  }

  private _setCopied(copied: boolean): void {
    clearTimeout(this._copiedTimer);
    this._copied = copied;
    if (!this._box || !this._label) return;
    this._box.classList.toggle('copied', copied);
    this._label.textContent = copied ? this.host.t('object_name_copied') : (this._name ?? '');
  }
}
