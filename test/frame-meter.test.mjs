// Tests of src/frame-meter.ts: npm test (Node 22 or newer).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FrameMeter } from '../src/frame-meter.ts';

test('frame meter: frames per second from the time of the frames, whatever the gaps between them', () => {
  const meter = new FrameMeter();
  let time = 1000;
  for (let i = 0; i < 90; i++) meter.add((time += 20), 20);
  assert.equal(Math.round(meter.rate(time)), 50);
  // A finger that stops and goes on: the time in between is of no frame.
  for (let i = 0; i < 10; i++) meter.add((time += 90), 20);
  assert.equal(Math.round(meter.rate(time)), 50);
});

test('frame meter: a still card has no rate, and so has a frame for a change of state', () => {
  const meter = new FrameMeter();
  assert.equal(meter.rate(0), undefined);
  meter.add(1000, 16);
  meter.add(1016, 16);
  assert.equal(meter.rate(1020), undefined, 'a frame or two are not a movement');
  meter.add(1032, 16);
  assert.ok(meter.rate(1040) > 60);
  assert.equal(meter.rate(2100), undefined, 'a second after the last frame');
});

test('frame meter: a device that takes more than a second for a frame still has its rate', () => {
  const meter = new FrameMeter();
  for (let time = 1500; time <= 6000; time += 1500) meter.add(time, 1500);
  assert.ok(Math.abs(meter.rate(6100) - 1 / 1.5) < 0.01);
});

test('frame meter: a pause is not a frame, and the frames before it are forgotten', () => {
  const meter = new FrameMeter();
  let time = 1000;
  for (let i = 0; i < 60; i++) meter.add((time += 20), 20);
  meter.add((time += 3600000), 3600000);
  assert.equal(meter.rate(time), undefined);
  for (let i = 0; i < 60; i++) meter.add((time += 20), 20);
  assert.equal(Math.round(meter.rate(time)), 50);
  assert.equal(meter.rate(time + 1100), undefined);
});
