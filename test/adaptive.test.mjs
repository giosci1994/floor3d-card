// Tests of src/adaptive.ts: npm test (Node 22 or newer). The frames are numbers: no test waits for them.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  ScreenClock,
  dueFrame,
  fastFrame,
  newPace,
  nextPace,
  pausePace,
  qualitySteps,
  slowFrame,
} from '../src/adaptive.ts';

const LAST = 4;
// Frames of ms one after the other for so many seconds; seen gets the step after each of them.
function run(pace, ms, seconds, { due = 0, last = LAST, seen } = {}) {
  for (let t = 0; t < seconds * 1000; t += typeof ms === 'function' ? ms(pace) : ms) {
    const before = pace.step;
    pace = nextPace(pace, typeof ms === 'function' ? ms(pace) : ms, due, last);
    assert.ok(Math.abs(pace.step - before) <= 1, 'one step at a time');
    if (pace.step !== before) seen?.push(pace.step);
  }
  return pace;
}

test('adaptive steps: the resolution first, then the shadows of the lamps, never over the configuration', () => {
  assert.deepEqual(qualitySteps({ ratio: 2, lamps: 14 }), [
    { ratio: 2, lamps: 14 },
    { ratio: 1.5, lamps: 14 },
    { ratio: 1, lamps: 14 },
    { ratio: 1, lamps: 7 },
    { ratio: 1, lamps: 3 },
  ]);
  for (const ratio of [0.5, 0.75, 1, 1.25, 2, 3])
    for (const lamps of [0, 1, 2, 4, 14]) {
      const steps = qualitySteps({ ratio, lamps });
      assert.deepEqual(steps[0], { ratio, lamps }, 'the first one is the configuration');
      steps.slice(1).forEach((step, i) => {
        assert.ok(step.ratio <= steps[i].ratio && step.lamps <= steps[i].lamps, 'only down');
        assert.ok(step.ratio < steps[i].ratio || step.lamps < steps[i].lamps, 'each one changes something');
        assert.ok(step.ratio >= Math.min(ratio, 0.75), 'still to be read');
        assert.ok(step.lamps >= Math.min(lamps, 1), 'a lamp keeps its shadow');
      });
    }
});

test('adaptive steps: the reflections and the indirect light are the first to go, and stay away', () => {
  const steps = qualitySteps({ ratio: 2, lamps: 4, extras: true });
  assert.deepEqual(steps.slice(0, 3), [
    { ratio: 2, lamps: 4, extras: true },
    { ratio: 2, lamps: 4, extras: false },
    { ratio: 1.5, lamps: 4, extras: false },
  ]);
  assert.ok(steps.slice(1).every((step) => step.extras === false));
  assert.equal(steps.length, qualitySteps({ ratio: 2, lamps: 4 }).length + 1);
  assert.equal(qualitySteps({ ratio: 0.5, lamps: 0, extras: true }).length, 2);
});

test('adaptive steps: nothing to give up, or a canvas whose resolution cannot change', () => {
  assert.equal(qualitySteps({ ratio: 0.5, lamps: 0 }).length, 1);
  assert.equal(qualitySteps({ ratio: 0.75, lamps: 1 }).length, 1);
  assert.deepEqual(
    qualitySteps({ ratio: 2, lamps: 4 }, false).map((s) => s.ratio),
    [2, 2, 2],
  );
});

test('adaptive quality: slow frames go down a step at a time to the last one, with a wait between them', () => {
  const seen = [];
  let pace = run(newPace(), 60, 3.5, { seen });
  assert.deepEqual(seen, [], 'not for a few slow seconds');
  pace = run(pace, 60, 2, { seen });
  assert.deepEqual(seen, [1]);
  pace = run(pace, 60, 60, { seen });
  assert.deepEqual(seen, [1, 2, 3, 4], 'and it stops there');
  assert.equal(pace.step, LAST);
  assert.equal(run(newPace(), 60, 60, { last: 0 }).step, 0, 'nothing to give up');
});

test('adaptive quality: a few slow frames (a shader, a model that loads) are not a slow device', () => {
  let pace = newPace();
  for (let i = 0; i < 20; i++) {
    pace = run(pace, 16.7, 4);
    pace = nextPace(pace, 900, 0, LAST);
  }
  assert.equal(pace.step, 0);
});

test('adaptive quality: fast frames go back up, later than they came down', () => {
  const seen = [];
  let pace = run(newPace(), 60, 30, { seen });
  assert.equal(pace.step, LAST);
  seen.length = 0;
  pace = run(pace, 16.7, 8, { seen });
  assert.deepEqual(seen, [], 'not at once');
  pace = run(pace, 16.7, 60, { seen });
  assert.deepEqual(seen, [3, 2, 1, 0], 'a step at a time to the configuration');
  assert.equal(run(pace, 16.7, 60).step, 0, 'never over it');
});

test('adaptive quality: frames in between, or that go from one side to the other, change nothing', () => {
  const start = { ...newPace(), step: 2 };
  for (const ms of [26, 30, 33.3, 39]) {
    const seen = [];
    run(start, ms, 600, { seen });
    assert.deepEqual(seen, [], ms + ' ms');
  }
  // Two seconds slow, two fast.
  const seen = [];
  let pace = start;
  for (let i = 0; i < 100; i++) pace = run(run(pace, 50, 2, { seen }), 16.7, 2, { seen });
  assert.deepEqual(seen, []);
  for (let due = 0; due < 1000; due += 0.5) assert.ok(fastFrame(due) + 5 < slowFrame(due), 'apart: ' + due);
});

test('adaptive quality: a step that is always too slow is tried less and less', () => {
  // Step 1 is fast, step 0 slow: up and down for ever without the longer and longer wait.
  const seen = [];
  run(newPace(), (pace) => (pace.step ? 16.7 : 60), 3600, { seen });
  const ups = seen.filter((step) => step === 0).length;
  assert.ok(ups >= 2 && ups <= 10, 'times up in an hour: ' + ups);
  // A device that became fast again stays up, and the next time it waits as at the start.
  const pace = run({ ...newPace(), step: 1, rise: 80000 }, 16.7, 130);
  assert.deepEqual([pace.step, pace.rise, pace.trial], [0, 10000, -1]);
});

// The frames of the animation loop on a screen of so many hertz and a device that keeps up: max_fps with 4 ms
// of slack, then at most one every 33 ms for what moves slowly (_animationLoop in floor3d-card.ts).
function loop(hertz, fps, slowly) {
  const clock = new ScreenClock();
  const drawn = [];
  let taken = -Infinity;
  for (let i = 0; drawn.length < 40; i++) {
    const now = (i * 1000) / hertz;
    clock.tick(now);
    if (fps && now - taken < 1000 / fps - 4) continue;
    taken = now;
    if (slowly && drawn.length && now - drawn[drawn.length - 1] < 33) continue;
    drawn.push(now);
  }
  const ms = (drawn[39] - drawn[9]) / 30;
  return { ms, due: dueFrame([fps ? 1000 / fps - 4 : 0, slowly ? 33 : 0], clock.interval) };
}

test('adaptive quality: the frames the card holds back are not slow on any screen, and it goes back up', () => {
  for (const hertz of [48, 50, 60, 72, 75, 90, 100, 120, 144, 165, 240])
    for (const fps of [0, 1, 2, 5, 10, 13, 15, 18, 20, 23, 24, 25, 26, 28, 30, 36, 40, 45, 50, 60, 100])
      for (const slowly of [false, true]) {
        const { ms, due } = loop(hertz, fps, slowly);
        const name = `max_fps ${fps} at ${hertz} Hz${slowly ? ', slow movers' : ''}: ${ms} ms, due ${due}`;
        if (fps || slowly) assert.ok(Math.abs(ms - due) < 1, name);
        assert.ok(ms < slowFrame(due) * 0.9, name);
        assert.ok(ms < fastFrame(due), name);
        assert.equal(run(newPace(), ms, 60, { due }).step, 0, name);
        assert.equal(run({ ...newPace(), step: 2 }, ms, 120, { due }).step, 0, name + ': back up');
      }
});

test('adaptive quality: frames slower than the limits of the card are slow', () => {
  assert.ok(run(newPace(), 50, 60, { due: 100 / 3 }).step > 0, '20 frames a second with max_fps 30');
  assert.ok(run(newPace(), 150, 60, { due: 100 }).step > 0, '7 with max_fps 10');
  // The clock of the screen: a device that is always slow is not a slow screen.
  const clock = new ScreenClock();
  assert.equal(clock.interval, 1000 / 60, 'not known yet');
  for (let i = 0; i < 30; i++) clock.tick(i * 70);
  assert.equal(clock.interval, 34);
  clock.pause();
  for (let i = 0; i < 30; i++) clock.tick(1e6 + i * 8);
  assert.equal(clock.interval, 8);
  assert.ok(70 > slowFrame(dueFrame([29.3], 34)), 'and its frames are slow');
  assert.equal(dueFrame([], 8), 0);
  assert.equal(dueFrame([-4, 0], 8), 0);
});

test('adaptive quality: a pause is not slow, and what was slow before it is forgotten', () => {
  let pace = newPace();
  for (let i = 0; i < 50; i++) {
    pace = run(pace, 60, 3); // slow, but not for long
    pace = i % 2 ? pausePace(pace) : nextPace(pace, 3600000, 0, LAST); // the page in the background
  }
  assert.equal(pace.step, 0);
  assert.equal(pausePace({ ...pace, step: 3 }).step, 3, 'the step stays');
  for (const ms of [0, -5, NaN, Infinity]) assert.equal(nextPace({ ...newPace(), step: 1 }, ms, 0, LAST).step, 1);
});

test('adaptive quality: short movements bring the quality back too, unless they are slow', () => {
  const moves = (ms, count) => {
    let pace = { ...newPace(), step: 1, settle: 0 };
    for (let i = 0; i < count; i++) pace = pausePace(run(pace, ms, 0.7)); // a door, a flight of the camera
    return pace.step;
  };
  assert.equal(moves(16.7, 10), 1, 'not at once');
  assert.equal(moves(16.7, 20), 0);
  assert.equal(moves(30, 100), 1, 'in between');
  assert.equal(moves(60, 100), 1);
});

test('adaptive quality: fast movements of different kinds, one after the other, are fast', () => {
  let pace = newPace();
  for (let i = 0; i < 100; i++) pace = run(run(pace, 16.7, 0.4), 100 / 3, 0.4, { due: 100 / 3 });
  assert.equal(pace.step, 0);
  pace = { ...newPace(), step: 3 };
  for (let i = 0; i < 100; i++) pace = run(run(pace, 16.7, 0.4), 100 / 3, 0.4, { due: 100 / 3 });
  assert.equal(pace.step, 0);
});
