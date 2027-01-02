// show_performance: a small panel with what the last frame cost and how fast the card draws: frames per
// second while something moves, the time to draw a frame, and the numbers of three.js (renderer.info). It
// is written by a timer after a frame was drawn, never by a frame of its own: a card that is still stays
// still, and the panel says so. The card is reached only through PerformanceHost.
import type { WebGLRenderer } from 'three';
import { html, nothing, render } from 'lit';
import { FrameMeter } from './frame-meter';

export interface PerformanceHost {
  readonly card: HTMLElement; // the panel goes in it, over the canvas
  readonly renderer?: WebGLRenderer;
  readonly shadows: { lamps: number; sun: boolean }; // the lights that cast a shadow now
  readonly quality?: { step: number; last: number }; // the step of adaptive_quality, when it is on
  language(): string;
  t(key: string, vars?: { [name: string]: string | number }): string;
}

const WRITE_MS = 250; // the panel is written at most this often

export class PerformancePanel {
  private _el?: HTMLElement;
  private _timer?: number;
  private _drawing: number[] = []; // the times to draw the frames since the panel was written
  private _drawMs = 0;

  constructor(
    private host: PerformanceHost,
    private meter: FrameMeter,
  ) {}

  // A frame was drawn, and took ms of the processor.
  public drawn(ms: number): void {
    this._drawing.push(ms);
    this.refresh();
  }

  public refresh(): void {
    if (this._timer === undefined) this._timer = window.setTimeout(() => this._write(), WRITE_MS);
  }

  // The card is out of the page: refresh() when it is back.
  public pause(): void {
    window.clearTimeout(this._timer);
    this._timer = undefined;
  }

  // The card is set up again, perhaps without the panel.
  public remove(): void {
    this.pause();
    this._el?.remove();
    this._el = undefined;
  }

  private _write(): void {
    this._timer = undefined;
    const { renderer, card } = this.host;
    if (!renderer || !card) return;
    if (this._drawing.length) {
      this._drawMs = this._drawing.reduce((sum, ms) => sum + ms, 0) / this._drawing.length;
      this._drawing = [];
    }
    const fps = this.meter.rate(performance.now());
    // Once more after the last frame, to say that the card is still.
    if (fps !== undefined) this.refresh();
    if (!this._el) {
      this._el = document.createElement('div');
      this._el.className = 'f3d-performance';
    }
    if (this._el.parentNode !== card) card.appendChild(this._el);
    render(this._content(renderer, fps), this._el);
  }

  private _content(renderer: WebGLRenderer, fps: number | undefined): unknown {
    const number = (value: number, decimals = 0): string =>
      value.toLocaleString(this.host.language(), { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
    const t = (key: string, vars?: { [name: string]: string | number }): string => this.host.t('perf_' + key, vars);
    const { render: drawn, memory } = renderer.info;
    const canvas = renderer.domElement;
    const { lamps, sun } = this.host.shadows;
    const shadows = [
      lamps === 1 ? t('lamp') : lamps || !sun ? t('lamps', { count: lamps }) : '',
      sun ? t('sun') : '',
    ].filter((s) => s);
    // Only some browsers tell the memory of the page (Chromium), and none the one of the GPU.
    const heap = (performance as any).memory?.usedJSHeapSize;
    const quality = this.host.quality;
    const row = (key: string, value: string) =>
      html`<span>${t(key)}</span><span class="value" data-key=${key}>${value}</span>`;
    return html`
      ${row('fps', fps === undefined ? t('still') : number(fps))} ${row('draw', number(this._drawMs, 1) + ' ms')}
      ${row('triangles', number(drawn.triangles))} ${row('calls', number(drawn.calls))}
      ${row('textures', number(memory.textures))} ${row('geometries', number(memory.geometries))}
      ${row('resolution', `${canvas.width} × ${canvas.height} (${number(renderer.getPixelRatio(), 2)}×)`)}
      ${row('shadows', shadows.join(' + '))}
      ${
        quality
          ? row('quality', quality.step ? t('reduced', { step: quality.step, last: quality.last }) : t('full'))
          : nothing
      }
      ${heap > 0 ? row('memory', number(heap / 1048576) + ' MB') : nothing}
    `;
  }
}
