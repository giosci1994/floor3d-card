// The simulator of the card editor (src/simulation.ts): what can be tried on an entity, and the states
// it makes. npm test (Node 22 or newer).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { simulatorSchema } from '../src/editor-schema.ts';
import { Simulation, simulatorOf, valuesOf } from '../src/simulation.ts';

const entity = (entity_id, state, attributes = {}) => ({ entity_id, state, attributes });
const made = (real, simulator, values) => {
  const simulation = new Simulation();
  simulation.set(real.entity_id, simulator, values);
  return simulation.hass({ states: { [real.entity_id]: real } }).states[real.entity_id];
};

test('simulatorOf: what the light says it has, both when it does not say; only on and off for a switch', () => {
  const light = (modes, id = 'light.a') =>
    simulatorOf({ type3d: 'light' }, entity(id, 'on', modes ? { supported_color_modes: modes } : {}));
  assert.deepEqual(light(), { kind: 'light', brightness: true, color: true });
  assert.deepEqual(light(['onoff']), { kind: 'light', brightness: false, color: false });
  assert.deepEqual(light(['brightness']), { kind: 'light', brightness: true, color: false });
  assert.deepEqual(light(['color_temp']), { kind: 'light', brightness: true, color: false });
  assert.deepEqual(light(['color_temp', 'xy']), { kind: 'light', brightness: true, color: true });
  assert.deepEqual(light(undefined, 'switch.a'), { kind: 'light', brightness: false, color: false });
});

test('simulatorOf: doors and covers; nothing for the other types, a missing entity, a cover without motion', () => {
  const state = entity('cover.a', 'open');
  assert.deepEqual(simulatorOf({ type3d: 'door' }, state), { kind: 'door' });
  assert.deepEqual(simulatorOf({ type3d: 'cover' }, state), { kind: 'cover' });
  assert.equal(simulatorOf({ type3d: 'cover', cover: { motion: 'none' } }, state), undefined);
  assert.equal(simulatorOf({ type3d: 'text' }, state), undefined);
  assert.equal(simulatorOf({ type3d: 'door' }, undefined), undefined);
});

test('the states are written as the entity writes its own', () => {
  const door = { kind: 'door' };
  assert.equal(made(entity('binary_sensor.a', 'off'), door, { open: true }).state, 'on');
  assert.equal(made(entity('sensor.a', 'closed'), door, { open: true }).state, 'open');
  const garage = made(entity('cover.a', 'open', { current_position: 100 }), door, { open: false });
  assert.deepEqual([garage.state, garage.attributes.current_position], ['closed', 0]);
  const shade = made(entity('cover.a', 'closed', { friendly_name: 'Shade' }), { kind: 'cover' }, { position: 30 });
  assert.deepEqual([shade.state, shade.attributes], ['open', { friendly_name: 'Shade', current_position: 30 }]);
  const light = { kind: 'light', brightness: true, color: true };
  const real = entity('light.a', 'off', { brightness: null, rgb_color: null });
  assert.deepEqual(made(real, light, { on: true }).attributes, { brightness: 255, rgb_color: null });
  assert.deepEqual(made(real, light, { on: true, brightness: 1, color: [1, 2, 3] }).attributes, {
    brightness: 3,
    rgb_color: [1, 2, 3],
  });
  for (const values of [{ position: 0 }, { position: 64 }])
    assert.deepEqual(valuesOf({ kind: 'cover' }, made(entity('cover.a', 'open'), { kind: 'cover' }, values)), values);
});

test('the hass of the preview: its services do nothing, the real one is as it was, an unchanged state is the same object', async () => {
  const calls = [];
  const a = entity('light.a', 'off');
  const b = entity('light.b', 'on');
  const hass = { language: 'it', states: { 'light.a': a, 'light.b': b }, callService: (...call) => calls.push(call) };
  const simulation = new Simulation();
  assert.equal(simulation.hass(hass), hass, 'nothing simulated');
  simulation.set('light.a', { kind: 'light', brightness: false, color: false }, { on: true });
  simulation.set('light.gone', { kind: 'light', brightness: false, color: false }, { on: true });
  const one = simulation.hass(hass);
  assert.equal(await one.callService('light', 'turn_on'), undefined);
  assert.deepEqual(calls, []);
  assert.deepEqual([one.states['light.a'].state, one.states['light.b'], one.language], ['on', b, 'it']);
  assert.deepEqual(Object.keys(one.states), ['light.a', 'light.b'], 'no state for an entity that does not exist');
  assert.equal(simulation.hass(hass).states['light.a'], one.states['light.a']);
  assert.equal(hass.states['light.a'], a);
  simulation.clear();
  assert.equal(simulation.hass(hass), hass);
});

test('the texts of Configure and of the simulator are in every language of the editor', () => {
  const fields = [{ kind: 'light', brightness: true, color: true }, { kind: 'door' }, { kind: 'cover' }].flatMap(
    (simulator) => simulatorSchema(simulator).map((field) => field.name),
  );
  assert.equal(fields.length, 5);
  for (const language of ['en', 'it', 'de']) {
    const texts = JSON.parse(fs.readFileSync(new URL(`../src/localize/editor/${language}.json`, import.meta.url)));
    for (const name of fields) assert.ok(texts.labels[name], `${language}: ${name}`);
    for (const key of ['configure_hint', 'title_new_entity', 'draft_hint', 'shared_object'])
      assert.ok(texts.ui[key], `${language}: ${key}`);
    for (const key of ['mode_configure', 'mode_live', 'live_hint']) assert.ok(texts.ui[key], `${language}: ${key}`);
    for (const key of ['simulating', 'stop_simulation', 'simulator_hint']) assert.ok(texts.ui[key], key);
    assert.ok(texts.headings.simulator, language);
  }
});
