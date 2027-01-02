// How fast the card draws while something moves: the frames of the last second, each with the time it
// took on the screen (from one frame to the next). The card draws only when something changes, so a
// frame for a change of state says nothing about its speed: the rate is known only while frame follows
// frame. This module reads nothing of the card or of the page, for the unit tests.

const SECOND = 1000;
const PAUSE = 2000; // longer than this is no frame: the page was in the background, the device asleep
const MOVING_FRAMES = 3; // fewer frames than these in a second: the card is still

export class FrameMeter {
  private _frames: { time: number; ms: number }[] = [];

  // A frame that ended at time and took ms.
  public add(time: number, ms: number): void {
    if (ms > PAUSE) {
      this._frames = [];
      return;
    }
    this._frames.push({ time, ms });
    this._forget(time);
  }

  // Frames per second over the last second; undefined while nothing moves.
  public rate(now: number): number | undefined {
    this._forget(now);
    if (this._frames.length < MOVING_FRAMES) return undefined;
    const total = this._frames.reduce((sum, frame) => sum + frame.ms, 0);
    return total > 0 ? (this._frames.length * SECOND) / total : undefined;
  }

  private _forget(now: number): void {
    // A frame counts for a second after its end, or as long as it took on a device slower than that.
    while (this._frames.length && now - this._frames[0].time > Math.max(SECOND, 3 * this._frames[0].ms))
      this._frames.shift();
  }
}
