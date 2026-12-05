// Tests of src/room-fx.ts, the animations of the rooms: npm test (Node 22 or newer).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import {
  AIR_COLORS,
  FADE_SECONDS,
  LOOKS,
  SLEEP_STATES,
  ageAt,
  airOf,
  fadeStep,
  fxCount,
  fxSpecs,
  ids,
  isAsleep,
  isPlaying,
  motion,
  newMotion,
  sleepStates,
} from '../src/room-fx.ts';
import { EFFECTS } from '../src/editor-schema.ts';
import { climateAction } from '../src/maps.ts';

const air = (stateObj, mode) => airOf(climateAction(stateObj, mode));
const climate = (state, attributes = {}) => ({ entity_id: 'climate.x', state, attributes });

test('ids: one entity or a list, without empty ones', () => {
  assert.deepEqual(ids('media_player.a'), ['media_player.a']);
  assert.deepEqual(ids([' media_player.a ', '', 3, 'media_player.b']), ['media_player.a', 'media_player.b']);
  assert.deepEqual(ids(undefined), []);
  assert.deepEqual(ids(''), []);
});

test('sleepStates and isAsleep: on, sleeping and asleep unless the person says others; a text with commas', () => {
  assert.deepEqual(sleepStates(undefined), SLEEP_STATES);
  assert.deepEqual(sleepStates([]), SLEEP_STATES);
  assert.deepEqual(sleepStates(''), SLEEP_STATES);
  assert.deepEqual(sleepStates(['Night', ' dnd ']), ['night', 'dnd']);
  assert.deepEqual(sleepStates('night, dnd,'), ['night', 'dnd']);
  assert.equal(isAsleep('on', SLEEP_STATES), true);
  assert.equal(isAsleep('sleeping', SLEEP_STATES), true);
  assert.equal(isAsleep('asleep', SLEEP_STATES), true);
  assert.equal(isAsleep('off', SLEEP_STATES), false);
  assert.equal(isAsleep('unavailable', SLEEP_STATES), false);
  assert.equal(isAsleep(undefined, SLEEP_STATES), false);
  // Its own states replace the usual ones, whatever the case.
  assert.equal(isAsleep('Night', ['night']), true);
  assert.equal(isAsleep('on', ['night']), false);
});

test('isPlaying: only a media player that is playing', () => {
  assert.equal(isPlaying('playing'), true);
  for (const state of ['paused', 'idle', 'off', 'on', 'standby', 'buffering', 'unavailable', undefined])
    assert.equal(isPlaying(state), false, String(state));
});

test('airOf with climateAction: cold while a climate cools, warm while it heats, none when idle, off, drying or missing', () => {
  assert.equal(air(climate('cool', { hvac_action: 'cooling' })), 'cool');
  assert.equal(air(climate('heat', { hvac_action: 'heating' })), 'heat');
  assert.equal(air(climate('heat', { hvac_action: 'preheating' })), 'heat');
  assert.equal(air(climate('heat', { hvac_action: 'idle' })), null);
  assert.equal(air(climate('off', { hvac_action: 'off' })), null);
  assert.equal(air(climate('cool', { hvac_action: 'fan' })), null);
  assert.equal(air(climate('dry', { hvac_action: 'drying' })), null);
  assert.equal(air(climate('unavailable')), null);
  assert.equal(air(undefined), null);
  // Without hvac_action: the mode, the temperature and the target tell it (climateAction of maps.ts).
  assert.equal(air(climate('cool', { current_temperature: 27, temperature: 24 })), 'cool');
  assert.equal(air(climate('cool', { current_temperature: 22, temperature: 24 })), null);
  assert.equal(air(climate('heat', { current_temperature: 18, temperature: 21 })), 'heat');
  assert.equal(air(climate('heat', { current_temperature: 21, temperature: 21 })), null);
  // Another entity gives what its mode says while it is on.
  const plug = (state) => ({ entity_id: 'switch.stove', state, attributes: {} });
  assert.equal(air(plug('on')), 'heat');
  assert.equal(air(plug('on'), 'cool'), 'cool');
  assert.equal(air(plug('off')), null);
});

test('fxSpecs: nothing without the options, and one spec for each room, entity and person that asks', () => {
  assert.deepEqual(fxSpecs({}), []);
  assert.deepEqual(
    fxSpecs({
      rooms: [{ name: 'Living', object_id: 'floor', temperature: 'sensor.t', climate: 'climate.x' }],
      entities: [
        { entity: 'light.a', type3d: 'light', object_id: 'lamp' },
        { entity: 'climate.y', effect: 'none' },
      ],
      people: ['person.a', { entity: 'person.b', room: 'sensor.b_room' }],
    }),
    [],
    'the options that are already there ask for nothing',
  );
  const specs = fxSpecs({
    rooms: [
      { name: 'Living', object_id: 'floor_living', music: 'media_player.stereo', air: 'climate.living' },
      { object_id: 'floor_bed', air: ['climate.bed', 'switch.stove'] },
      { name: 'Hall', object_id: 'floor_hall' },
    ],
    entities: [
      { entity: 'light.a', type3d: 'light', object_id: 'lamp' },
      { entity: 'media_player.tv', type3d: 'color', object_id: 'tv', effect: 'music' },
      { entity: 'climate.split', type3d: 'climate', object_id: 'split', effect: 'air', climate: { mode: 'cool' } },
      { entity: 'switch.stove', type3d: 'gesture', object_id: 'stove', effect: 'air' },
    ],
    people: [
      'person.a',
      { entity: 'person.b', room: 'sensor.b_room', sleep_entity: 'binary_sensor.bed_b' },
      { entity: 'person.c', sleep_entity: 'input_boolean.night', sleep_states: 'night, dnd' },
      { entity: 'person.d', sleep_entity: '  ' },
    ],
  });
  assert.deepEqual(specs, [
    { kind: 'music', entity: 'media_player.stereo', room: 'Living' },
    { kind: 'air', entity: 'climate.living', room: 'Living' },
    { kind: 'air', entity: 'climate.bed', room: 'floor_bed' },
    { kind: 'air', entity: 'switch.stove', room: 'floor_bed' },
    { kind: 'music', entity: 'media_player.tv', index: 1 },
    { kind: 'air', entity: 'climate.split', index: 2, mode: 'cool' },
    { kind: 'air', entity: 'switch.stove', index: 3, mode: 'heat' },
    {
      kind: 'sleep',
      entity: 'binary_sensor.bed_b',
      person: 'person.b',
      place: 'sensor.b_room',
      states: SLEEP_STATES,
    },
    { kind: 'sleep', entity: 'input_boolean.night', person: 'person.c', place: undefined, states: ['night', 'dnd'] },
  ]);
});

test('motion: notes rise, cold air sinks, warm air rises, a Z grows as it goes up; all fade in and out', () => {
  const out = newMotion();
  for (const [kind, air] of [
    ['music', null],
    ['air', 'cool'],
    ['air', 'heat'],
    ['sleep', null],
  ]) {
    for (const [a, b] of [
      [0, 0],
      [0.3, 0.9],
      [0.999, 0.5],
    ]) {
      let before = null;
      for (let k = 0; k <= 100; k++) {
        const age = k / 100;
        const m = motion(kind, air, age, a, b, out);
        assert.equal(m, out, 'the same object is filled: nothing is made');
        for (const key of ['x', 'y', 'z', 'size', 'alpha']) assert.ok(Number.isFinite(m[key]), `${kind} ${key}`);
        assert.ok(m.x >= -1.2 && m.x <= 1.2 && m.z >= -1 && m.z <= 1, `${kind} x, z in the extent`);
        assert.ok(m.y >= 0 && m.y <= 1, `${kind} y from the bottom to the top of its way: ${m.y}`);
        assert.ok(m.size > 0 && m.size <= 1.0001, `${kind} size ${m.size}`);
        assert.ok(m.alpha >= 0 && m.alpha <= 1, `${kind} alpha ${m.alpha}`);
        if (k === 0 || k === 100) assert.ok(m.alpha < 0.01, `${kind} is clear at the ends of its life: ${m.alpha}`);
        if (k === 50) assert.ok(m.alpha > 0.4, `${kind} shows in the middle: ${m.alpha}`);
        if (before) {
          if (kind === 'air' && air === 'cool') assert.ok(m.y <= before.y, 'cold air goes down');
          else assert.ok(m.y >= before.y, kind + ' ' + air + ' goes up');
          if (kind === 'sleep') assert.ok(m.size >= before.size, 'a Z grows');
        }
        before = { y: m.y, size: m.size };
      }
    }
  }
});

test('ageAt: the particles of an emitter are spread over its life and start again when it ends', () => {
  const period = 4;
  const ages = Array.from({ length: 4 }, (_, i) => ageAt(1, period, i, 4));
  assert.deepEqual(
    ages.map((a) => Math.round(a * 100) / 100),
    [0.25, 0.5, 0.75, 0],
  );
  for (let t = 0; t < 20; t += 0.37) for (let i = 0; i < 6; i++) assert.ok(ageAt(t, period, i, 6) < 1);
  assert.ok(Math.abs(ageAt(0, period, 0, 3) - ageAt(period, period, 0, 3)) < 1e-9, 'periodic');
  // A second later it has aged by a quarter of its life.
  assert.ok(Math.abs(ageAt(2, period, 0, 3) - ageAt(1, period, 0, 3) - 0.25) < 1e-9);
});

test('fxCount: fewer with quality: low, and every kind has some; three Z letters', () => {
  for (const kind of Object.keys(LOOKS)) {
    assert.ok(fxCount(kind, true) < fxCount(kind, false), kind);
    assert.ok(fxCount(kind, true) >= 2, kind);
  }
  assert.equal(fxCount('sleep', false), 3, 'three Z');
});

test('fadeStep: in and out in FADE_SECONDS, never past 0 and 1', () => {
  let level = 0;
  for (let t = 0; t < FADE_SECONDS - 0.001; t += 0.05) level = fadeStep(level, true, 0.05);
  assert.ok(level > 0.9 && level < 1.0001, 'almost in: ' + level);
  for (let k = 0; k < 20; k++) level = fadeStep(level, true, 0.05);
  assert.equal(level, 1);
  for (let k = 0; k < 40; k++) level = fadeStep(level, false, 0.05);
  assert.equal(level, 0);
});

test('AIR_COLORS: blue for the cold and orange for the warm, the ones of the rooms and objects that heat or cool', () => {
  assert.equal(AIR_COLORS.cool, '#38bdf8');
  assert.equal(AIR_COLORS.heat, '#ff6a00');
});

test('texts: the editor and the card have the texts of the animations in the languages they have', () => {
  const read = (path) => JSON.parse(fs.readFileSync(new URL(path, import.meta.url), 'utf8'));
  for (const lang of ['en', 'it', 'de']) {
    const texts = read(`../src/localize/editor/${lang}.json`);
    for (const name of ['music', 'air', 'effect', 'sleep_entity', 'sleep_states']) {
      assert.ok(texts.labels[name], `${lang}: label ${name}`);
      assert.ok(texts.helpers[name], `${lang}: help ${name}`);
    }
    for (const value of EFFECTS) assert.ok(texts.options.effect[value], `${lang}: option ${value}`);
    assert.ok(texts.headings.room_effects, `${lang}: heading`);
  }
  const names = new Set();
  for (const lang of ['en', 'it', 'de', 'nb']) {
    const text = read(`../src/localize/languages/${lang}.json`).common.room_effects;
    assert.ok(text, `${lang}: the button`);
    names.add(text);
  }
  assert.equal(names.size, 4, 'each language has its own');
});

test('fxSpecs: a person written alone, not in a list, also has the Z letters', () => {
  const specs = fxSpecs({ people: { entity: 'person.mario', sleep_entity: 'input_boolean.notte' } });
  assert.equal(specs.length, 1);
  assert.equal(specs[0].kind, 'sleep');
  assert.equal(specs[0].person, 'person.mario');
});
