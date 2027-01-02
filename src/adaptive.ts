// adaptive_quality: while the frames are slow the card gives up a little quality at a time, and takes it
// back when there is room. What the configuration asks for (quality, max_pixel_ratio, max_shadows) is the
// first step: the others only go down from it, and nothing is written in the configuration.
// Here are the steps and the decision, a function of the time the frames take. This module reads nothing
// of the card or of the page, for the unit tests.

// What the card draws at a step.
export interface QualityStep {
  ratio: number; // the pixel ratio of the canvas
  lamps: number; // the lamps that cast a shadow, the sun aside
  extras?: boolean; // reflections and indirect_light; missing without them
}

const RATIOS = [0.75, 0.5]; // of the resolution of the configuration: about a half, then a quarter of the pixels
const MIN_RATIO = 0.75; // the resolution doesn't go under this (unless the configuration does)
const LAMPS = [0.5, 0.25]; // of the lamps with a shadow; the last one keeps it

// The steps from what the configuration asks for: first the reflections and the indirect light go, if there
// are any, then the resolution, then the shadows of the lamps, a half and a quarter of them. A step that
// changes nothing is left out. resize: the resolution can change.
export function qualitySteps(top: QualityStep, resize = true): QualityStep[] {
  const steps = [{ ...top }];
  const add = (change: Partial<QualityStep>): void => {
    const last = steps[steps.length - 1];
    const next = { ...last, ...change };
    if (next.ratio < last.ratio || next.lamps < last.lamps || (last.extras && !next.extras)) steps.push(next);
  };
  if (top.extras) add({ extras: false });
  if (resize) RATIOS.forEach((share) => add({ ratio: Math.max(top.ratio * share, Math.min(top.ratio, MIN_RATIO)) }));
  LAMPS.forEach((share) => add({ lamps: Math.min(top.lamps, Math.max(1, Math.floor(top.lamps * share))) }));
  return steps;
}

const WINDOW_MS = 1000; // the frames are judged together, a second of them at a time...
const WINDOW_FRAMES = 4; // ...and at least these
const SLOW_WINDOWS = 3; // down after so many slow seconds in a row
const RISE_MS = 10000; // up after this long of fast frames without slower ones...
const MAX_RISE_MS = 600000; // ...twice as long each time the step above was too slow again, up to this
const TRIAL_MS = 30000; // a step up is good once it has lasted this long
const SETTLE_MS = 1000; // the frames after a change don't count: new shaders, shadows drawn again
const PAUSE_MS = 2000; // longer than this is no frame: the page was in the background, the device asleep

// The refresh of the screen, from the times the page calls the card, also for the frames it leaves out: the
// middle one of the last ones. 60 a second until it is known; slower than 30 a second it is the device that
// is slow, not the screen.
export class ScreenClock {
  private _last?: number;
  private _gaps: number[] = [];

  public tick(time: number): void {
    if (this._last !== undefined && time > this._last && time - this._last <= PAUSE_MS) {
      this._gaps.push(time - this._last);
      if (this._gaps.length > 15) this._gaps.shift();
    }
    this._last = time;
  }

  // The next call doesn't follow the last one.
  public pause(): void {
    this._last = undefined;
  }

  public get interval(): number {
    if (this._gaps.length < 5) return 1000 / 60;
    const middle = this._gaps.slice().sort((a, b) => a - b)[this._gaps.length >> 1];
    return Math.min(Math.max(middle, 4), 34);
  }
}

// The time of a frame on a device that keeps up, when the card itself draws fewer than the screen shows; 0
// when it doesn't. The limits come one after the other, as in the animation loop (max_fps, with its slack,
// then the 30 a second of what moves slowly), and a frame is shown only at the times of the screen.
export function dueFrame(limits: number[], screen: number): number {
  return limits
    .filter((limit) => limit > 0)
    .reduce((due, limit) => Math.ceil(limit / (due || screen) - 1e-6) * (due || screen), 0);
}

// The mean time over which the frames are slow (under 25 a second) and under which they are fast (over 40).
// Frames that are due later than that are slow when they take a third longer, fast when they are on time.
export function slowFrame(due: number): number {
  return Math.max(40, due * 1.35);
}
export function fastFrame(due: number): number {
  return Math.max(25, due * 1.1);
}

export interface Pace {
  step: number; // 0: as the configuration asks
  // The window: the time its frames took, the time they were due (dueFrame), and how many they are.
  time: number;
  due: number;
  frames: number;
  slow: number; // slow windows in a row
  fast: number; // milliseconds of fast frames since the last that weren't
  settle: number; // milliseconds still to leave out
  rise: number; // milliseconds of fast frames before the next step up
  trial: number; // milliseconds since the last step up, while it is on trial; -1: none
}

export const newPace = (): Pace => ({
  step: 0,
  time: 0,
  due: 0,
  frames: 0,
  slow: 0,
  fast: 0,
  settle: SETTLE_MS,
  rise: RISE_MS,
  trial: -1,
});

// The movement stopped, or the card was not seen. What was slow before it is forgotten: only frames that
// stay slow count. What was fast is kept: a card that moves for a moment now and then (a door, a flight of
// the camera) goes back up too.
export function pausePace(pace: Pace): Pace {
  const next = pace.frames >= WINDOW_FRAMES ? judge(pace) : { ...pace, time: 0, due: 0, frames: 0 };
  next.slow = 0;
  return next;
}

// The frames of the window: slow, fast or in between.
function judge(pace: Pace): Pace {
  const mean = pace.time / pace.frames;
  const due = pace.due / pace.frames;
  const next = { ...pace, time: 0, due: 0, frames: 0 };
  next.slow = mean > slowFrame(due) ? pace.slow + 1 : 0;
  next.fast = mean < fastFrame(due) ? pace.fast + pace.time : 0;
  if (pace.trial >= 0) next.trial = pace.trial + pace.time;
  if (next.trial >= TRIAL_MS && !next.slow) {
    next.trial = -1;
    next.rise = RISE_MS;
  }
  return next;
}

// A frame that took ms and was due in so many (see dueFrame): the pace after it, one step up or down at
// most. last: the last of the steps.
export function nextPace(pace: Pace, ms: number, due: number, last: number): Pace {
  if (!(ms > 0) || ms > PAUSE_MS) return pausePace(pace);
  if (pace.settle > 0) return { ...pace, settle: pace.settle - ms };
  const open = { ...pace, time: pace.time + ms, due: pace.due + due, frames: pace.frames + 1 };
  const next = open.time < WINDOW_MS || open.frames < WINDOW_FRAMES ? open : judge(open);
  if (next.slow >= SLOW_WINDOWS && next.step < last) {
    // Too slow again after a step up: the next one waits longer, so that the card doesn't go up and down.
    const rise = next.trial >= 0 ? Math.min(next.rise * 2, MAX_RISE_MS) : next.rise;
    return { ...newPace(), step: next.step + 1, rise };
  }
  if (next.fast >= next.rise && next.step > 0) return { ...newPace(), step: next.step - 1, rise: next.rise, trial: 0 };
  return next;
}
