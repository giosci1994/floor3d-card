// The problems of a configuration (src/problems.ts): what the panel of the editor lists, and what it must
// not. npm test (Node 22 or newer).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { modelOf, normalizeConfig, objectPattern } from '../src/config.ts';
import { MAP_KEYS, SECTIONS, TYPES } from '../src/editor-schema.ts';
import { ROOM_KEYS } from '../src/maps.ts';
import { ObjectNames, findProblems, objectProblem } from '../src/problems.ts';

const names = (...list) => new ObjectNames(list, objectPattern);
const MODEL = names('lamp_1', 'lamp_2', 'floor_living', 'floor_bed', 'door', 'pane', 'wall_1', 'sofa');
const STATES = Object.fromEntries(
  ['light.a', 'light.b', 'sensor.t', 'binary_sensor.d', 'weather.home', 'person.g', 'camera.c', 'sun.sun'].map((id) => [
    id,
    { state: 'unavailable' },
  ]),
);
const known = (extra = {}) => ({
  states: STATES,
  objects: MODEL,
  types: TYPES.map(([type]) => type),
  mapKeys: MAP_KEYS,
  roomKeys: ROOM_KEYS,
  ...extra,
});
const card = (extra = {}) => normalizeConfig({ path: '/local/floor3d/', objfile: 'home.obj', entities: [], ...extra });
// Each problem in a few words: where it is, what it is.
const found = (config, extra) =>
  findProblems(card(config), known(extra)).map(
    (p) =>
      (p.list ? p.list + '.' + p.index : p.section) +
      '.' +
      p.field +
      (p.row === undefined ? '' : '#' + p.row) +
      ' ' +
      p.text +
      (p.vars.id ? ' ' + p.vars.id : ''),
  );
const lamp = { entity: 'light.a', type3d: 'light', object_id: 'lamp_1' };

const VALID = {
  sun: 'yes',
  sun_entity: 'sun.sun',
  sun_roof: ['floor_living', 'floor_bed'],
  sun_power: 2,
  sky_power: 'sensor.t',
  globalLightPower: '0.4',
  walls: 'fade',
  weather: 'weather.home',
  chips: ['light.a', { entity: 'light.b', name: 'B' }],
  people: [{ entity: 'person.g', room: 'sensor.t' }],
  cameras: [
    { entity: 'camera.c', position: [0, 0, 0] },
    { entity: 'camera.c', popup_on: 'binary_sensor.d' },
  ],
  markers: [
    { entity: 'sensor.t', object_id: 'sofa' },
    { entity: 'sensor.t', position: [0, 1, 2] },
  ],
  maps: [{ key: 'ozone', name: 'Ozone' }, { key: 'humidity' }],
  rooms: [
    {
      name: 'Living',
      object_id: 'floor_living',
      temperature: 'sensor.t',
      ozone: 'sensor.t',
      alarms: ['binary_sensor.d'],
    },
    { name: 'Bed', object_id: '<beds>' },
  ],
  object_groups: [{ object_group: 'beds', objects: ['floor_bed', 'lamp_*'] }],
  zoom_areas: [
    { zoom: 'Sofa', object_id: 'sofa' },
    { zoom: 'Above', camera_position: { x: 0, y: 1, z: 2 }, camera_target: { x: 0, y: 0, z: 0 } },
  ],
  entities: [
    { ...lamp, light: { light_object: 'lamp_2', light_target: 'sofa' } },
    { ...lamp, object_id: 'lamp_*' },
    { ...lamp, type3d: 'color', object_id: '<beds>' },
    {
      entity: 'binary_sensor.d',
      type3d: 'door',
      object_id: 'door',
      door: { doortype: 'swing', side: 'left', direction: 'inner', pane: 'pane', tilt: 'binary_sensor.d' },
    },
    { entity: 'light.a', type3d: 'tracker', tracker: { sensor_x: 'sensor.t', sensor_y: 'sensor.t' } },
    { entity: 'light.a', type3d: 'hide', object_id: 'window_hole_3' }, // the card doesn't list these
  ],
};

test('a valid configuration has no problems, whatever the states are', () => {
  assert.deepEqual(found(VALID), []);
  assert.deepEqual(found({}), []);
});

test('the problems asked for: one each, where it is', () => {
  assert.deepEqual(
    found({
      weather: 'weather.gone',
      rooms: [{ name: 'Living', object_id: 'floor_gone' }],
      entities: [
        lamp,
        { ...lamp, entity: 'light.gone' },
        { ...lamp, object_id: 'lamp_9' },
        { ...lamp, object_id: '<lamps>' },
        { entity: 'light.a', type3d: 'light' },
        { entity: 'light.a', object_id: 'lamp_1' },
      ],
    }),
    [
      'boxes.weather entity_missing weather.gone',
      'entities.1.entity entity_missing light.gone',
      'entities.2.object_id object_missing lamp_9',
      'entities.3.object_id group_missing lamps',
      'entities.4.object_id no_object',
      'entities.5.type3d no_type',
      'rooms.0.object_id object_missing floor_gone',
    ],
  );
});

test('the other fields of an entity: its other objects and its other entities', () => {
  const entity = (type3d, block, object_id = 'door') => ({ entity: 'light.a', type3d, object_id, [type3d]: block });
  assert.deepEqual(
    found({
      entities: [
        entity('light', { light_object: 'x1', light_target: 'x2' }),
        entity('light', { light_target: 'x2', light_direction: { x: 1, y: 0, z: 0 } }),
        entity('door', { doortype: 'swing', direction: 'outer', hinge: 'x3', pane: 'pan*', tilt: 'x.tilt' }),
        entity('cover', { side: 'up', pane: 'x4', slats: 'lam*' }),
        entity('rotate', { hinge: '<x5>', speed_entity: 'x.speed', angle_entity: 'x.angle' }),
        { entity: 'light.a', type3d: 'tracker', tracker: { sensor_x: 'x.x', zone: 'sensor.t' } },
        entity('image', { overrides: [{ entity: 'light.a' }, { entity: 'x.tv' }] }),
        entity('fan', {}),
        { entity: '' },
        'light.a',
        entity('light', null),
      ],
    }),
    [
      'entities.0.light_object object_missing x1',
      'entities.0.light_target object_missing x2',
      'entities.2.hinge object_missing x3',
      'entities.2.pane no_star_here pan*',
      'entities.2.tilt entity_missing x.tilt',
      'entities.3.pane object_missing x4',
      'entities.4.hinge no_group_here <x5>',
      'entities.4.speed_entity entity_missing x.speed',
      'entities.4.angle_entity entity_missing x.angle',
      'entities.5.sensor_x entity_missing x.x',
      'entities.6.entity#1 entity_missing x.tv',
      'entities.7.type3d type_unknown fan',
      'entities.8.entity no_entity',
      'entities.9.type3d no_type',
      'entities.9.object_id no_object',
    ],
  );
});

test('the sections and the other lists', () => {
  assert.deepEqual(
    found({
      walls: 'low',
      walls_objects: 'muro_*',
      globalLightPower: 'sensor.gone',
      sun: 'yes',
      sun_roof: ['floor_living', 'g1', 'g2', 'g3', 'g4', '<beds>'],
      energy_plugs: ['sensor.t', 'sensor.p'],
      chips: ['light.a', { entity: 'light.c' }],
      people: ['person.x'],
      cameras: ['camera.c', { entity: 'camera.x', popup_on: ['event.x'] }],
      markers: [{ entity: 'sensor.t' }, { entity: 'sensor.t', object_id: 'gone' }, { entity: '' }],
      maps: [{ name: 'Ozone' }, { key: 'ozone' }],
      rooms: [{ name: 'A' }, { name: 'B', object_id: 'floor_*', ozone: 'sensor.o3', music: 'media_player.x' }],
      object_groups: [{ object_group: 'empty', objects: [] }, { objects: ['sofa', 'a', 'b', 'c', 'd'] }],
      zoom_areas: [{ zoom: '', object_id: 'gone' }],
      entities: [{ ...lamp, object_id: '<empty>' }],
    }),
    [
      'model.walls_objects no_match muro_*',
      'light.globalLightPower entity_missing sensor.gone',
      'light.sun_roof roof_plain <beds>',
      'light.sun_roof object_missing g1, g2, g3…',
      'boxes.energy_plugs entity_missing sensor.p',
      'boxes.chips entity_missing light.c',
      'entities.0.object_id group_empty empty',
      'object_groups.1.object_group no_name',
      'object_groups.1.objects object_missing a, b, c…',
      'zoom_areas.0.zoom no_name',
      'zoom_areas.0.object_id object_missing gone',
      'rooms.0.object_id no_floor',
      'rooms.1.object_id no_star_here floor_*',
      'rooms.1.ozone entity_missing sensor.o3',
      'rooms.1.music entity_missing media_player.x',
      'maps.0.key map_key',
      'people.0.entity entity_missing person.x',
      'cameras.0.position camera_place',
      'cameras.1.entity entity_missing camera.x',
      'cameras.1.popup_on entity_missing event.x',
      'markers.0.object_id marker_place',
      'markers.1.object_id object_missing gone',
      'markers.2.entity no_entity',
    ],
  );
  assert.deepEqual(found({ objfile: '' }), ['model.objfile no_model']);
  assert.deepEqual(found({ path: '' }), ['model.path no_model']);
  assert.deepEqual(found({ objfile: 'home.zip?v=2' }), ['model.objfile model_type home.zip?v=2']);
  assert.deepEqual(found({ objfile: 'home.glb?v=2' }), []);
});

test('what is not known is not checked: the objects before the model, the entities before Home Assistant', () => {
  const wrong = {
    sun: 'yes',
    sun_roof: ['gone'],
    walls: 'fade',
    weather: 'weather.gone',
    rooms: [{ name: 'A', object_id: 'gone' }],
    object_groups: [{ object_group: 'g', objects: ['gone'] }],
    entities: [
      { ...lamp, object_id: 'gone' },
      { ...lamp, object_id: 'gone*' },
      { ...lamp, object_id: '<none>' },
    ],
  };
  assert.deepEqual(found(wrong, { objects: undefined }), [
    'boxes.weather entity_missing weather.gone',
    'entities.2.object_id group_missing none',
  ]);
  assert.ok(!found(wrong, { states: undefined }).some((p) => p.includes('entity_missing')));
});

test('no false alarm: what the documentation writes, and what the card does without', () => {
  const tracker = { entity: 'light.a', type3d: 'tracker', object_id: 'person_tracker_1' };
  const door = (block) => ({ entity: 'binary_sensor.d', type3d: 'door', object_id: 'door', door: block });
  assert.deepEqual(
    found({
      entities: [
        tracker,
        { entity: 'light.a', object_id: 'sofa', effect: 'music' },
        { entity: 'light.a', object_id: 'sofa', tap_action: { action: 'toggle' } },
        door({ doortype: 'swing', direction: 'inner', hinge: 'pane' }),
        door({ doortype: 'swing', swing_direction: 'outer', swing_side: 'left' }),
        door({ doortype: 'slide', slide_side: 'left' }),
        { entity: 'light.a', type3d: 'cover', object_id: 'door', cover: { motion: 'none', slats: 'pane' } },
      ],
      // Empty lines, and a marker without its list: nothing the editor has a line for.
      maps: [null],
      rooms: [null],
      cameras: [null],
      markers: { entity: 'x.gone', object_id: 'sofa' },
    }),
    [],
  );
  // The configuration of the test page, with the objects and the entities it names.
  const page = normalizeConfig(JSON.parse(fs.readFileSync(new URL('config.json', import.meta.url), 'utf8')));
  const everything = { has: () => true };
  const seen = findProblems(page, known({ states: new Proxy({}, { has: () => true }), objects: everything }));
  assert.deepEqual(seen, []);
});

test('doors, covers, views and points: what they can not do without', () => {
  const at = (type3d, block) => ({ entity: 'light.a', type3d, object_id: 'door', [type3d]: block });
  assert.deepEqual(
    found({
      entities: [
        at('door', {}),
        at('door', { doortype: 'swing' }),
        at('door', { doortype: 'slide', direction: 'inner' }),
        at('cover', {}),
      ],
      zoom_areas: [{ zoom: 'A' }, { zoom: 'B', camera_position: { x: 0, y: 1, z: 2 } }],
      markers: [
        { entity: 'light.a', position: { x: 1 } },
        { entity: 'light.a', position: { x: 1, y: 2, z: 0 } },
      ],
      object_groups: [{ object_group: 'floors', objects: ['floor_*'] }],
      rooms: [{ name: 'A', object_id: '<floors>' }],
    }),
    [
      'entities.0.doortype door_type',
      'entities.1.side move_side',
      'entities.1.direction door_direction',
      'entities.2.side move_side',
      'entities.3.side move_side',
      'zoom_areas.0.camera_position view_place',
      'zoom_areas.1.camera_target view_target',
      'rooms.0.object_id no_star_here floor_*',
      'markers.0.object_id marker_place',
    ],
  );
});

test('what is switched off is not checked', () => {
  const off = { energy_power: 'x.p', energy_show: 'no', chips: ['x.c'], chips_show: false, sun_roof: ['x'], sun: 'no' };
  assert.deepEqual(found({ ...off, people: ['x.p'], people_show: 'no', walls: 'none', walls_objects: 'x' }), []);
  assert.deepEqual(
    found({ markers: [{ entity: 'x.m' }], markers_show: 'no', cameras: ['camera.c'], cameras_show: 'no' }),
    [],
  );
  // The Z letters of a person need no box.
  const asleep = { people: [{ entity: 'person.g', sleep_entity: 'x.sleep' }], people_show: 'no' };
  assert.deepEqual(found(asleep), ['people.0.sleep_entity entity_missing x.sleep']);
});

test('objectProblem: groups by their name, also a number; names with *; a corrected name is no problem', () => {
  const config = { object_groups: [{ object_group: 7, objects: [{ object_id: 'a' }] }] };
  assert.equal(objectProblem(config, '<7>', undefined), undefined);
  assert.equal(objectProblem(config, '<8>', undefined).text, 'group_missing');
  assert.equal(objectProblem(config, 'a*', names('b')).text, 'no_match');
  assert.equal(objectProblem(config, 'b*', names('b')), undefined);
  assert.equal(objectProblem(config, undefined, names('b')), undefined);
  assert.equal(objectProblem(config, '', names('b')), undefined);
});

test('a thousand objects and a hundred names with *: looked for once', () => {
  const objects = names(...Array.from({ length: 5000 }, (_, k) => 'object_' + k));
  const entities = Array.from({ length: 300 }, (_, k) => ({ ...lamp, object_id: `x${k}_*` }));
  const config = card({ entities });
  assert.equal(findProblems(config, known({ objects })).length, 300);
  const start = performance.now();
  for (let k = 0; k < 20; k++) findProblems(config, known({ objects }));
  assert.ok(performance.now() - start < 1000, 'twenty more times: ' + (performance.now() - start) + ' ms');
});

test('the configuration is only read', () => {
  const config = card(VALID);
  const before = JSON.stringify(config);
  findProblems(config, known({ objects: names('x') }));
  assert.equal(JSON.stringify(config), before);
});

test('modelOf: the same model, whatever else changes', () => {
  assert.equal(modelOf(card({ name: 'A' })), modelOf(card({ name: 'B', mtlfile: 'x.mtl' })));
  assert.notEqual(modelOf(card()), modelOf(card({ objfile: 'other.obj' })));
  assert.equal(modelOf(undefined), modelOf({}));
});

test('every problem has its text in every language, and its section is one of the editor', () => {
  const source = fs.readFileSync(new URL('../src/problems.ts', import.meta.url), 'utf8');
  const texts = new Set([
    ...[...source.matchAll(/add\([^;]*?'(\w+)'(?:, \{[^}]*\})?\);/g)].map((m) => m[1]),
    ...[...source.matchAll(/text: '(\w+)'/g)].map((m) => m[1]),
    ...[...source.matchAll(/\? '(\w+)' : '(\w+)', vars/g)].flatMap((m) => [m[1], m[2]]),
  ]);
  assert.ok(texts.size >= 18, [...texts].join(' '));
  for (const language of ['en', 'it', 'de']) {
    const { problems, sections, ui } = JSON.parse(
      fs.readFileSync(new URL(`../src/localize/editor/${language}.json`, import.meta.url)),
    );
    for (const text of texts) assert.ok(problems[text], `${language}: ${text}`);
    for (const key of ['title', 'count_one', 'count_other', 'all', 'fewer', 'objects_later', 'shadows'])
      assert.ok(problems[key], `${language}: ${key}`);
    for (const [, section] of source.matchAll(/section: '(\w+)'/g)) {
      assert.ok(SECTIONS.some((s) => s.key === section) && sections[section], section);
    }
    for (const list of ['entities', 'object_groups', 'zoom_areas', 'rooms', 'maps', 'people', 'cameras', 'markers'])
      assert.ok(ui['title_' + list], `${language}: title_${list}`);
  }
});
