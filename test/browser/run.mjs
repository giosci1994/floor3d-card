// Browser tests: the built card (dist/) in headless Chromium with software WebGL (SwiftShader), on
// the generated test house of model.mjs. npm run build, then npm run test:browser. Chromium comes
// from Playwright: npx playwright install --only-shell chromium (the CI does it).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import zlib from 'node:zlib';
import { after, before, test } from 'node:test';
import { chromium } from 'playwright';
import { objFile, objectNames } from './model.mjs';
import { start } from './server.mjs';

const TIMEOUT = 180000;
let server;
let browser;

before(async () => {
  server = await start();
  // CHROMIUM_PATH: a Chromium already installed, of another version than the one of Playwright.
  browser = await chromium.launch({
    args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'],
    ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}),
  });
});
after(async () => {
  await browser?.close();
  await server?.close();
});

// --- Configurations and states ------------------------------------------------------------------

const lamps = (count, light = {}) =>
  Array.from({ length: count }, (_, k) => ({
    entity: `light.lamp_${k + 1}`,
    type3d: 'light',
    object_id: `lamp_${k + 1}`,
    light: { lumens: 300, ...light },
  }));

const house = (extra = {}) => ({
  type: 'custom:floor3d-card',
  path: '/local/floor3d/',
  objfile: 'home.obj',
  mtlfile: 'home.mtl',
  header: 'no',
  backgroundColor: '#121212',
  globalLightPower: 0.2,
  shadow: 'yes',
  sun: 'yes',
  sun_roof: ['floor_living', 'floor_bed'],
  // The card centres the model: the house is around the origin.
  camera_position: { x: 0, y: 1000, z: 850 },
  camera_target: { x: 0, y: 0, z: 0 },
  hideLevelsMenu: 'yes',
  entities: [],
  ...extra,
});

// The TV lights the room with the colour of its picture (one light more, with shadows).
const tv = {
  entity: 'media_player.tv',
  type3d: 'image',
  object_id: 'tv_screen',
  image: { lumens: 2, lighting_lumens: 300 },
};

const states = (extra = {}) => {
  const all = {
    'sun.sun': { state: 'above_horizon', attributes: { azimuth: 200, elevation: 35 } },
    'media_player.tv': { state: 'off', attributes: { friendly_name: 'TV' } },
    'light.group': { state: 'on', attributes: { brightness: 255, friendly_name: 'Group' } },
    'sensor.t_living': { state: '21.5', attributes: { unit_of_measurement: '°C' } },
    ...Object.fromEntries(
      Array.from({ length: 30 }, (_, k) => [`light.lamp_${k + 1}`, { state: 'on', attributes: { brightness: 60 } }]),
    ),
    ...extra,
  };
  return Object.fromEntries(Object.entries(all).map(([id, s]) => [id, { entity_id: id, ...s }]));
};

// --- The page -----------------------------------------------------------------------------------

let pages = 0;

// Opens the test page with the card on config and states, once the model is shown. errors collects
// the errors of the page and the shader errors of three.js. setup(page) runs before the page loads.
async function open(config, stateSet = states(), setup = undefined) {
  const name = 'case' + ++pages;
  server.put(name + '.json', config);
  server.put(name + '-states.json', stateSet);
  const page = await browser.newPage({ viewport: { width: 900, height: 700 } });
  await setup?.(page);
  const errors = [];
  page.on('pageerror', (e) => errors.push('page: ' + e.message));
  page.on('console', (m) => {
    if (m.type() === 'error' || /Shader Error|not valid|WebGL: INVALID/.test(m.text()))
      errors.push(m.text().split('\n')[0]);
  });
  await page.goto(`${server.url}/test/index.html?cfg=${name}.json&st=${name}-states.json`);
  await page.waitForFunction(() => window.__card && window.__card._modelready, null, { timeout: 120000 });
  await page.waitForTimeout(500);
  return { page, errors };
}

// Waits until fn (run in the page with arg) returns true: animations take their time on a slow
// computer, a fixed wait fails there. The message says what didn't happen.
const until = async (page, fn, arg, message, timeout = 15000) => {
  try {
    await page.waitForFunction(fn, arg, { timeout, polling: 50 });
  } catch (error) {
    throw new Error(message + ': ' + error.message.split('\n')[0]);
  }
};

// Until what moves has stopped (doors, covers, camera flights: their tweens end, and so does the
// animation loop), however slow the computer is.
const still = (page, message = 'the animations end') => until(page, () => !window.__card._to_animate, null, message);
// Until the card has followed a new size of its box: the boxes in the corners are placed again by a
// ResizeObserver, which runs in the frame after the change, before its paint; two frames later they
// are, however long a frame takes.
const resized = (page) =>
  page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
// Until fn (in the test) returns something true, polled; it gives it back.
const eventually = async (fn, message, timeout = 15000) => {
  const end = Date.now() + timeout;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > end) throw new Error(message + ': not within ' + timeout / 1000 + ' s');
    await new Promise((r) => setTimeout(r, 100));
  }
};
// Until the camera has arrived (other animations, as the blink of an alarm, may go on).
const flown = (page, message = 'the camera arrives') =>
  until(page, () => window.__card._cameraTweens.every((t) => !t.isPlaying()), null, message);

// The shadow limit as the card computes it, from the GPU of the page and the richest material.
const shadowState = (page) =>
  page.evaluate(() => {
    const card = window.__card;
    const caps = card._renderer.capabilities;
    return {
      status: card._shadowStatus,
      maxTextures: caps.maxTextures,
      maxVaryings: caps.maxVaryings,
      casting: card._shadowLights.filter((l) => l.castShadow).length,
    };
  });

// Mean brightness of the picture (0 to 1): a model that doesn't draw leaves the background.
const brightness = (page) =>
  page.evaluate(() => {
    const card = window.__card;
    card._render(); // the drawing buffer can be read only in the task that draws it
    const canvas = document.createElement('canvas');
    canvas.width = 64;
    canvas.height = 48;
    const g = canvas.getContext('2d');
    g.drawImage(card._renderer.domElement, 0, 0, 64, 48);
    const d = g.getImageData(0, 0, 64, 48).data;
    let sum = 0;
    for (let i = 0; i < d.length; i += 4) sum += 0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2];
    return sum / (64 * 48 * 255);
  });

const expectedLimit = (s, textures = 2) =>
  Math.max(2, Math.min(s.maxTextures - textures, s.maxVaryings - Math.max(6, 4 + Math.ceil(textures / 2))));

// --- Tests --------------------------------------------------------------------------------------

for (const [model, files] of [
  ['OBJ', { objfile: 'home.obj', mtlfile: 'home.mtl' }],
  ['GLB', { objfile: 'home.glb', mtlfile: undefined }],
]) {
  test(
    `${model} model, 30 lamps, TV and sun with shadows: drawn, no shader error, shadows within the GPU limit`,
    { timeout: TIMEOUT },
    async () => {
      const { page, errors } = await open(house({ ...files, entities: [tv, ...lamps(30)] }));
      const s = await shadowState(page);
      assert.equal(s.status.lights, 32, 'sun, TV and 30 lamps');
      assert.equal(s.status.budget, expectedLimit(s));
      assert.equal(s.casting, Math.min(32, s.status.budget));
      assert.equal(s.status.dropped.length, Math.max(0, 32 - s.status.budget));
      assert.ok((await brightness(page)) > 0.03, 'the model is drawn');
      assert.deepEqual(errors, []);
      await page.close();
    },
  );
}

test(
  'GLB material with 10 texture units: the shadow limit leaves them, no shader error',
  { timeout: TIMEOUT },
  async () => {
    const { page, errors } = await open(
      house({ objfile: 'rich.glb', mtlfile: undefined, entities: [tv, ...lamps(30)] }),
    );
    const s = await shadowState(page);
    assert.equal(s.status.textures, 10);
    assert.equal(s.status.material, 'wall');
    assert.equal(s.status.budget, expectedLimit(s, 10));
    assert.ok((await brightness(page)) > 0.03);
    assert.deepEqual(errors, []);
    await page.close();
  },
);

test(
  'Draco GLB: the decoder comes with the card (dist/), nothing is asked of other sites',
  { timeout: TIMEOUT },
  async () => {
    const outside = [];
    const decoder = [];
    const { page, errors } = await open(house({ objfile: 'draco.glb', mtlfile: undefined }), states(), (p) =>
      p.route('**/*', (route) => {
        const url = route.request().url();
        if (!url.startsWith(server.url)) {
          outside.push(url);
          return route.abort();
        }
        if (/\/floor3d-card-draco_(wasm_wrapper|decoder)-[\w-]+\.(js|wasm)$/.test(url)) decoder.push(url);
        return route.continue();
      }),
    );
    assert.deepEqual(outside, [], 'no request to other sites');
    assert.equal(decoder.length, 2, 'the wrapper and the .wasm of the card');
    const found = await page.evaluate(
      (names) => names.filter((n) => window.__card._scene.getObjectByName(n)),
      ['bed', 'wardrobe', 'tv_screen'],
    );
    assert.deepEqual(found, ['bed', 'wardrobe', 'tv_screen'], 'the objects of the model');
    assert.ok((await brightness(page)) > 0.03, 'the model is drawn');
    assert.deepEqual(errors, []);
    await page.close();
  },
);

test(
  'another card already defines floor3d-card and floor3d-card-editor: no error, a warning',
  { timeout: TIMEOUT },
  async () => {
    const page = await browser.newPage();
    const errors = [];
    const warnings = [];
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('console', (m) => (m.type() === 'warning' ? warnings : m.type() === 'error' ? errors : []).push(m.text()));
    // The original card, loaded first by another resource.
    await page.addInitScript(() => {
      class Original extends HTMLElement {
        setConfig() {}
      }
      customElements.define('floor3d-card', Original);
      customElements.define('floor3d-card-editor', class extends HTMLElement {});
      window.__original = Original;
    });
    server.put('defined.json', house());
    server.put('defined-states.json', states());
    await page.goto(`${server.url}/test/index.html?cfg=defined.json&st=defined-states.json`);
    await until(page, () => window.__card, null, 'the test page creates the card');
    const editor = fs.readdirSync(new URL('../../dist/', import.meta.url)).find((f) => /^floor3d-card-editor-/.test(f));
    await page.evaluate((file) => import('/' + file), editor);
    assert.ok(await page.evaluate(() => customElements.get('floor3d-card') === window.__original));
    assert.deepEqual(errors, []);
    assert.ok(warnings.some((w) => w.includes('custom:floor3d-card is already defined')));
    await page.close();
  },
);

test('one light for a lamp of several objects: in the middle, or on light_object', { timeout: TIMEOUT }, async () => {
  const group = (light) =>
    house({
      entities: [{ entity: 'light.group', type3d: 'light', object_id: 'lamp_*', light: { lumens: 3000, ...light } }],
    });
  const lights = (page) =>
    page.evaluate(() => {
      const found = [];
      window.__card._scene.traverse((o) => o.isLight && o.name.endsWith('_light') && found.push(o));
      const center = (name) => {
        const o = window.__card._scene.getObjectByName(name);
        const box = { min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] };
        o.updateWorldMatrix(true, true);
        o.traverse((m) => {
          if (!m.geometry) return;
          m.geometry.computeBoundingBox();
          const b = m.geometry.boundingBox.clone().applyMatrix4(m.matrixWorld);
          ['x', 'y', 'z'].forEach((k, i) => {
            box.min[i] = Math.min(box.min[i], b.min[k]);
            box.max[i] = Math.max(box.max[i], b.max[k]);
          });
        });
        return box.min.map((v, i) => Math.round((v + box.max[i]) / 2));
      };
      const p = found[0] && found[0].getWorldPosition(found[0].position.clone());
      return {
        count: found.length,
        at: p ? [p.x, p.y, p.z].map(Math.round) : null,
        intensity: found[0] && found[0].intensity,
        lamp1: center('lamp_1'),
        lamp5: center('lamp_5'),
        lamp30: center('lamp_30'),
      };
    });
  let { page, errors } = await open(group({}));
  assert.equal((await lights(page)).count, 30, 'one light per object');
  assert.deepEqual(errors, []);
  await page.close();

  ({ page, errors } = await open(group({ single: 'yes' })));
  let l = await lights(page);
  assert.equal(l.count, 1);
  assert.deepEqual(
    l.at,
    l.lamp1.map((v, i) => Math.round((v + l.lamp30[i]) / 2)),
    'in the middle of the lamps',
  );
  assert.ok(l.intensity > 0, 'on with the entity');
  assert.deepEqual(errors, []);
  await page.close();

  ({ page, errors } = await open(group({ light_object: 'lamp_5' })));
  l = await lights(page);
  assert.equal(l.count, 1);
  assert.deepEqual(l.at, l.lamp5, 'on lamp_5');
  assert.deepEqual(errors, []);
  await page.close();
});

test('a lamp follows its state, brightness, colour and colour temperature', { timeout: TIMEOUT }, async () => {
  const { page, errors } = await open(
    house({ entities: lamps(1) }),
    states({ 'light.lamp_1': { state: 'on', attributes: { brightness: 255, rgb_color: [255, 0, 0] } } }),
  );
  const light = () =>
    page.evaluate(() => {
      const l = window.__card._scene.getObjectByName('lamp_1_light');
      return { intensity: l.intensity, color: [l.color.r, l.color.g, l.color.b] };
    });
  let l = await light();
  assert.ok(l.intensity > 0);
  assert.ok(l.color[0] > 0.9 && l.color[1] < 0.05 && l.color[2] < 0.05, 'red: ' + l.color);
  const full = l.intensity;
  await page.evaluate(() =>
    window.__setState('light.lamp_1', 'on', { brightness: 128, rgb_color: null, color_temp_kelvin: 2700 }),
  );
  l = await light();
  assert.ok(Math.abs(l.intensity - (full * 128) / 255) < 1e-6 * full, 'half brightness');
  assert.ok(l.color[0] > l.color[2] * 1.5, 'warm white at 2700 K: ' + l.color);
  await page.evaluate(() => window.__setState('light.lamp_1', 'off'));
  assert.equal((await light()).intensity, 0);
  assert.deepEqual(errors, []);
  await page.close();
});

test(
  'languages: the profile of the user, a regional variant, and the language option',
  { timeout: TIMEOUT },
  async () => {
    const rooms = { rooms: [{ name: 'Living', object_id: 'floor_living', temperature: 'sensor.t_living' }] };
    let { page, errors } = await open(house(rooms));
    const menu = () =>
      page.evaluate(() => {
        window.__card._renderMenus();
        return [...window.__card._zoommenu.querySelectorAll('select option')].map((o) => o.textContent.trim());
      });
    const profile = (language) =>
      page.evaluate((language) => {
        const h = window.__hass();
        window.__card.hass = { ...h, language, locale: { ...h.locale, language } };
      }, language);
    assert.deepEqual(await menu(), ['No map', 'Temperatures', 'Presence', 'Illuminance']);
    await profile('it');
    assert.deepEqual(await menu(), ['Nessuna mappa', 'Temperature', 'Presenze', 'Illuminamento']);
    await profile('de-CH');
    assert.equal((await menu())[0], 'Keine Karte');
    await profile('fr');
    assert.equal((await menu())[0], 'No map', 'a language without texts is English');
    assert.deepEqual(errors, []);
    await page.close();

    ({ page, errors } = await open(house({ ...rooms, language: 'it' })));
    await profile('de');
    assert.equal((await menu())[0], 'Nessuna mappa', 'the option wins over the profile');
    assert.deepEqual(errors, []);
    await page.close();
  },
);

test(
  'card editor: objects and shadows from the preview, texts in the language of the card',
  { timeout: TIMEOUT },
  async () => {
    const config = house({ language: 'de', entities: [tv, ...lamps(30)] });
    const { page, errors } = await open(config);
    const editor = await page.evaluate(async () => {
      const card = window.__card;
      card.preview = true; // the card in the preview of the editor answers it
      const ed = await card.constructor.getConfigElement();
      ed.hass = window.__hass();
      ed.setConfig(JSON.parse(JSON.stringify(card._config)));
      document.body.append(ed);
      await new Promise((r) => setTimeout(r, 300));
      ed._mode = 'ready'; // the test page has no Home Assistant forms: the parts of the editor are checked
      ed._expanded = ['entities'];
      await ed.updateComplete;
      const lines = [...ed.shadowRoot.querySelectorAll('.row .secondary')].map((r) => r.textContent.trim());
      return {
        objects: ed._modelObjects.slice().sort(),
        shadows: ed._shadows,
        panels: [...ed.shadowRoot.querySelectorAll('ha-expansion-panel')].map((p) => p.header),
        noShadow: lines.filter((t) => t.includes('Kein Schatten')).length,
      };
    });
    assert.deepEqual(editor.objects, objectNames.slice().sort());
    assert.equal(editor.shadows.lights, 32);
    assert.equal(editor.panels[0], '3D-Modell');
    assert.ok(editor.panels.includes('Anzeigen in den Ecken'), 'the section of the boxes: ' + editor.panels.join(', '));
    assert.ok(editor.panels.includes('Entitäten (31)'), editor.panels.join(', '));
    assert.equal(editor.noShadow, editor.shadows.dropped.length, 'the lines of the lights left without shadow say so');
    assert.deepEqual(errors, []);
    await page.close();
  },
);

test('reload (refresh button of the editor): the model comes back, without errors', { timeout: TIMEOUT }, async () => {
  const { page, errors } = await open(house({ entities: [tv, ...lamps(10)] }));
  await page.evaluate(() => window.__card.rerender());
  await page.waitForFunction(() => window.__card._modelready, null, { timeout: 120000 });
  await page.waitForTimeout(500);
  const s = await shadowState(page);
  assert.equal(s.status.lights, 12);
  assert.ok((await brightness(page)) > 0.03);
  assert.deepEqual(errors, []);
  await page.close();
});

// --- Room maps from sensors, alarms, climate ------------------------------------------------------

const roomState = (page) =>
  page.evaluate(() =>
    Object.fromEntries(
      window.__card._roomMaps.views.map((r) => [
        r.name,
        {
          visible: r.overlays[0].visible,
          color: r.material.color.getHexString(),
          opacity: r.material.opacity,
          label: r.labelText || '',
          background: r.labelBackground || '',
          alarm: !!r.alarm,
        },
      ]),
    ),
  );
const near = (hex, expected) =>
  [0, 2, 4].every(
    (i) => Math.abs(parseInt(hex.slice(i, i + 2), 16) - parseInt(expected.replace('#', '').slice(i, i + 2), 16)) <= 2,
  );

test(
  'sensor maps: in the menu once a room has the sensor, coloured, labelled, with a legend',
  { timeout: TIMEOUT },
  async () => {
    const sensor = (state, unit) => ({ state: String(state), attributes: unit ? { unit_of_measurement: unit } : {} });
    const config = house({
      sun: 'no',
      rooms: [
        {
          name: 'Living',
          object_id: 'floor_living',
          humidity: 'sensor.h_living',
          co2: 'sensor.co2_living',
          power: ['sensor.plug_tv', 'sensor.plug_pc', 'sensor.plug_off'],
          hcho: 'sensor.hcho_living',
          voc: 'sensor.voc_living',
        },
        { name: 'Bed', object_id: 'floor_bed', co2: 'sensor.co2_bed' },
      ],
    });
    const { page, errors } = await open(
      config,
      states({
        'sensor.h_living': sensor(45, '%'),
        'sensor.co2_living': sensor(1200, 'ppm'),
        'sensor.co2_bed': sensor(700, 'ppm'),
        'sensor.plug_tv': sensor(120, 'W'),
        'sensor.plug_pc': sensor(1.5, 'kW'),
        'sensor.plug_off': sensor('unavailable', 'W'),
        'sensor.hcho_living': sensor(0.05, 'mg/m³'),
        'sensor.voc_living': sensor(180),
      }),
    );
    const options = await page.evaluate(() =>
      [...window.__card._zoommenu.querySelectorAll('select option')].map((o) => o.value),
    );
    assert.deepEqual(options, [
      'none',
      'temperature',
      'presence',
      'illuminance',
      'humidity',
      'co2',
      'voc',
      'hcho',
      'power',
    ]);
    const show = async (mode) => {
      await page.evaluate((mode) => window.__card._setMapMode(mode), mode);
      const legend = await page.evaluate(() => {
        const l = window.__card._zoommenu.querySelector('.f3d-legend');
        return l ? [...l.querySelectorAll('span')].map((span) => span.textContent.trim()).join(' ') : null;
      });
      return { rooms: await roomState(page), legend };
    };
    let m = await show('co2');
    assert.equal(m.rooms.Living.label, '1,200 ppm');
    // 1200 ppm: 40 % of the way from yellow (#facc15, 1000 ppm) to orange (#f97316, 1500 ppm)
    assert.ok(near(m.rooms.Living.color, '#faa815'), 'between yellow and orange: ' + m.rooms.Living.color);
    assert.equal(m.rooms.Bed.label, '700 ppm');
    assert.equal(m.legend, '600 2,000 ppm');
    m = await show('power');
    assert.equal(m.rooms.Living.label, '1,620 W', 'the plugs added up, kW converted');
    assert.equal(m.rooms.Bed.visible, false, 'no sensor: not coloured');
    m = await show('hcho');
    assert.equal(m.rooms.Living.label, '50 µg/m³', 'mg/m³ converted');
    m = await show('voc');
    assert.equal(m.rooms.Living.label, '180', 'an index has no unit');
    assert.equal(m.legend, '100 400', 'and its own scale');
    m = await show('humidity');
    assert.equal(m.rooms.Living.label, '45 %');
    assert.ok(near(m.rooms.Living.color, '#22c55e'), 'good humidity is green');
    m = await show('none');
    assert.equal(m.rooms.Living.visible, false);
    assert.equal(m.legend, null);
    assert.deepEqual(errors, []);
    await page.close();
  },
);

test(
  'alarms: a room blinks over any map with the kind written on it, an object too; the camera goes there',
  { timeout: TIMEOUT },
  async () => {
    const off = (deviceClass) => ({ state: 'off', attributes: { device_class: deviceClass } });
    const config = house({
      sun: 'no',
      alarm_view: 'yes',
      rooms: [
        { name: 'Living', object_id: 'floor_living', alarms: ['binary_sensor.smoke_living'] },
        { name: 'Bed', object_id: 'floor_bed', alarms: 'binary_sensor.leak_bed' },
      ],
      entities: [{ entity: 'binary_sensor.leak_bed', type3d: 'alarm', object_id: 'wardrobe' }],
    });
    const { page, errors } = await open(
      config,
      states({ 'binary_sensor.smoke_living': off('smoke'), 'binary_sensor.leak_bed': off('moisture') }),
    );
    let rooms = await roomState(page);
    assert.equal(rooms.Living.visible, false);
    assert.equal(await page.evaluate(() => window.__card._roomAlarms), false);

    await page.evaluate(() => window.__setState('binary_sensor.smoke_living', 'on'));
    rooms = await roomState(page);
    assert.equal(rooms.Living.visible, true, 'shown with no map');
    assert.equal(rooms.Living.label, 'Smoke');
    assert.ok(near(rooms.Living.color, '#ff3b30'));
    assert.ok(await page.evaluate(() => window.__card._roomAlarms && window.__card._to_animate), 'blinking');
    // It blinks: its opacity changes from frame to frame (sampled until it has, a few seconds at most).
    const opacities = [];
    for (let k = 0; k < 50 && !(opacities.length >= 4 && Math.max(...opacities) - Math.min(...opacities) > 0.1); k++) {
      opacities.push((await roomState(page)).Living.opacity);
      await page.waitForTimeout(100);
    }
    assert.ok(Math.max(...opacities) - Math.min(...opacities) > 0.1, 'the opacity changes: ' + opacities);
    await flown(page, 'the camera flies to the room');
    const target = await page.evaluate(() => {
      const t = window.__card._controls.target;
      const c = window.__card._roomMaps.views[0].box.getCenter(t.clone());
      return t.distanceTo(c);
    });
    assert.ok(target < 1, 'the camera looks at the room: ' + target);

    await page.evaluate(() => window.__setState('binary_sensor.leak_bed', 'on'));
    rooms = await roomState(page);
    assert.equal(rooms.Bed.label, 'Water leak');
    assert.ok(near(rooms.Bed.color, '#2f80ff'));
    const wardrobe = () =>
      page.evaluate(() => {
        const o = window.__card._scene.getObjectByName('wardrobe');
        return { tinted: o.material === o.userData.tintMaterial, emissive: o.material.emissive.getHexString() };
      });
    let w = await wardrobe();
    assert.ok(
      w.tinted && near(w.emissive, '#2f80ff'),
      'the object of the leak sensor glows blue: ' + JSON.stringify(w),
    );

    await page.evaluate(() => {
      window.__setState('binary_sensor.smoke_living', 'off');
      window.__setState('binary_sensor.leak_bed', 'off');
    });
    rooms = await roomState(page);
    assert.equal(rooms.Living.visible || rooms.Bed.visible, false);
    assert.equal(await page.evaluate(() => window.__card._roomAlarms), false);
    w = await wardrobe();
    assert.equal(w.tinted, false);
    assert.deepEqual(errors, []);
    await page.close();
  },
);

test(
  'climate: a heater glows while it heats; a room shows the target and the temperature of its thermostat',
  { timeout: TIMEOUT },
  async () => {
    const thermostat = (action) => ({
      state: 'heat',
      attributes: { hvac_action: action, current_temperature: 20.5, temperature: 22 },
    });
    const config = house({
      sun: 'no',
      room_colors: 'temperature',
      rooms: [{ name: 'Living', object_id: 'floor_living', climate: 'climate.living' }],
      entities: [
        { entity: 'climate.living', type3d: 'climate', object_id: 'sofa' },
        { entity: 'switch.boiler', type3d: 'climate', object_id: 'table' },
      ],
    });
    const { page, errors } = await open(
      config,
      states({ 'climate.living': thermostat('heating'), 'switch.boiler': { state: 'off', attributes: {} } }),
    );
    const glow = (name) =>
      page.evaluate((name) => {
        const o = window.__card._scene.getObjectByName(name);
        return { tinted: o.material === o.userData.tintMaterial, emissive: o.material.emissive.getHexString() };
      }, name);
    let g = await glow('sofa');
    assert.ok(g.tinted && near(g.emissive, '#ff6a00'), 'heating: orange ' + JSON.stringify(g));
    assert.equal((await glow('table')).tinted, false, 'the boiler is off');
    let rooms = await roomState(page);
    assert.equal(rooms.Living.label, '20.5 °C → 22 °C', 'the temperature of the thermostat and its target');
    assert.ok(rooms.Living.background.includes('255, 106, 0'), 'heating: orange label');

    await page.evaluate(() => window.__setState('climate.living', 'heat', { hvac_action: 'idle' }));
    assert.equal((await glow('sofa')).tinted, false, 'idle: no glow');
    rooms = await roomState(page);
    assert.ok(rooms.Living.background.includes('0, 0, 0'), 'idle: plain label');
    await page.evaluate(() => window.__setState('switch.boiler', 'on'));
    g = await glow('table');
    assert.ok(g.tinted && near(g.emissive, '#ff6a00'), 'a switch on heats');
    assert.deepEqual(errors, []);
    await page.close();
  },
);

test(
  'a card with only rooms, without the entities list: the rooms follow their sensors, the canvas its card',
  { timeout: TIMEOUT },
  async () => {
    const config = house({
      room_colors: 'co2',
      rooms: [{ name: 'Living', object_id: 'floor_living', co2: 'sensor.co2' }],
    });
    delete config.entities;
    const { page, errors } = await open(
      config,
      states({ 'sensor.co2': { state: '900', attributes: { unit_of_measurement: 'ppm' } } }),
    );
    assert.equal((await roomState(page)).Living.label, '900 ppm');
    await page.evaluate(() => window.__setState('sensor.co2', '1600'));
    assert.equal((await roomState(page)).Living.label, '1,600 ppm', 'updated');
    const size = await page.evaluate(() => [
      window.__card._renderer.domElement.width,
      document.getElementById('wrap').clientWidth,
    ]);
    assert.equal(size[0], size[1], 'the canvas fills the card');
    assert.deepEqual(errors, []);
    await page.close();
  },
);

test(
  'card editor: a room with the sensors of the maps, its alarms and thermostat; the sensor maps',
  { timeout: TIMEOUT },
  async () => {
    const config = house({
      language: 'it',
      rooms: [
        {
          name: 'Living',
          object_id: 'floor_living',
          co2: 'sensor.co2',
          power: 'sensor.plug',
          alarms: ['binary_sensor.smoke'],
        },
      ],
      maps: [
        { key: 'co2', min: 400, max: 1400 },
        { key: 'fridge', name: 'Frigo', unit: '°C', min: 2, max: 8 },
      ],
    });
    const { page, errors } = await open(config);
    const result = await page.evaluate(async () => {
      const card = window.__card;
      card.preview = true;
      const ed = await card.constructor.getConfigElement();
      ed.hass = window.__hass();
      ed.setConfig(JSON.parse(JSON.stringify(card._config)));
      document.body.append(ed);
      await new Promise((r) => setTimeout(r, 200));
      ed._mode = 'ready';
      ed._expanded = ['colours'];
      await ed.updateComplete;
      const lines = [...ed.shadowRoot.querySelectorAll('.row')].map((r) => r.textContent.replace(/\s+/g, ' ').trim());
      ed._view = { list: 'rooms', index: 0 };
      await ed.updateComplete;
      const headings = [...ed.shadowRoot.querySelectorAll('.heading')].map((h) => h.textContent.trim());
      const forms = [...ed.shadowRoot.querySelectorAll('ha-form')];
      const fields = forms.flatMap((f) => {
        const out = [];
        const walk = (s) => s.forEach((x) => (x.schema ? walk(x.schema) : out.push([x.name, f.computeLabel(x)])));
        walk(f.schema);
        return out;
      });
      const data = forms.map((f) => f.data);
      // A change in the sensors form: the alarms list of one goes back to one id.
      const sensorsForm = forms.find((f) => JSON.stringify(f.schema).includes('"co2"'));
      sensorsForm.dispatchEvent(
        new CustomEvent('value-changed', {
          detail: { value: { ...sensorsForm.data, humidity: 'sensor.hum', power: ['sensor.plug', 'sensor.plug2'] } },
        }),
      );
      const room = ed._config.rooms[0];
      return { lines, headings, fields, alarmsInForm: data[0].alarms, room };
    });
    assert.ok(
      result.lines.some(
        (l) => l.startsWith('CO₂') && l.includes('Mappa pronta, altri colori') && l.includes('400–1400'),
      ),
      result.lines.join(' | '),
    );
    assert.ok(result.lines.some((l) => l.startsWith('Frigo') && l.includes('Mappa nuova')));
    assert.ok(
      result.headings.includes('Sensori per le mappe') && result.headings.includes('Allarmi e clima'),
      result.headings.join(' | '),
    );
    const labels = Object.fromEntries(result.fields);
    assert.equal(labels.power, 'Consumi (prese smart)');
    assert.equal(labels.fridge, 'Frigo', 'a new map adds a sensor field to the rooms');
    assert.equal(labels.alarms, 'Sensori di allarme');
    assert.deepEqual(result.alarmsInForm, ['binary_sensor.smoke'], 'one alarm id shown as a list in the picker');
    assert.equal(result.room.humidity, 'sensor.hum');
    assert.deepEqual(result.room.power, ['sensor.plug', 'sensor.plug2']);
    assert.equal(result.room.alarms, 'binary_sensor.smoke', 'written back as one id');
    assert.deepEqual(errors, []);
    await page.close();
  },
);

test(
  'card editor: only its preview answers (not the cards of the dashboard in edit mode); picking and the current view keep the pause; the camera stays',
  { timeout: TIMEOUT },
  async () => {
    const config = house({ sun: 'no', shadow: 'no', entities: lamps(2) });
    const { page, errors } = await open(config);
    const ready = (name) =>
      page.waitForFunction((name) => window[name] && window[name]._modelready, name, { timeout: 120000 });
    // A card of the dashboard in edit mode (Home Assistant sets preview on it too) and the preview.
    const add = (name, inView) =>
      page.evaluate(
        ({ name, inView }) => {
          const card = document.createElement('floor3d-card');
          card.setConfig(JSON.parse(JSON.stringify(window.__card._config)));
          card.hass = window.__hass();
          card.preview = true;
          const box = document.createElement('div');
          box.style.cssText = 'width: 500px; height: 380px';
          box.appendChild(card);
          if (inView) {
            const view = document.createElement('hui-view');
            view.appendChild(box);
            document.body.appendChild(view);
          } else {
            document.body.appendChild(box);
          }
          window[name] = card;
        },
        { name, inView },
      );
    await page.evaluate(() => window.__card.remove()); // not part of this test
    await add('__dashboard', true);
    await ready('__dashboard');
    await add('__preview', false);
    await ready('__preview');
    const camera = (name) =>
      page.evaluate((name) => window[name]._camera.position.toArray().map((v) => Math.round(v)), name);
    // The user moves the camera of the preview.
    await page.evaluate(() => {
      window.__preview._camera.position.set(300, 700, 500);
      window.__preview._controls.update();
    });
    const moved = await camera('__preview');
    const editorCamera = () =>
      page.evaluate(
        () =>
          window.__ed._config.camera_position &&
          [
            window.__ed._config.camera_position.x,
            window.__ed._config.camera_position.y,
            window.__ed._config.camera_position.z,
          ].map(Math.round),
      );
    await page.evaluate(async () => {
      const ed = await window.__preview.constructor.getConfigElement();
      ed.hass = window.__hass();
      ed.setConfig(JSON.parse(JSON.stringify(window.__preview._config)));
      document.body.append(ed);
      window.__ed = ed;
      await new Promise((r) => setTimeout(r, 100));
      ed._useCurrentView();
    });
    assert.deepEqual(await editorCamera(), moved, 'the camera of the preview, not the one of the card behind');

    // Pause, then Home Assistant replaces the preview (a change of the configuration).
    await page.evaluate(() => {
      window.__ed._setPaused(true);
      window.__preview.remove();
    });
    await add('__preview2', false);
    await add('__dashboard2', true);
    await ready('__dashboard2');
    let state = await page.evaluate(() => ({
      placeholder: !!window.__preview2._pausedEl,
      image: !!(window.__preview2._pausedEl && window.__preview2._pausedEl.querySelector('img')),
      dashboardLive: !!window.__dashboard2._renderer && !window.__dashboard2._pausedEl,
    }));
    assert.deepEqual(
      state,
      { placeholder: true, image: true, dashboardLive: true },
      'only the preview shows the picture of the pause',
    );

    // "Use the current view" while paused: the camera of the last live preview, and the pause stays.
    await page.evaluate(() => {
      window.__ed._config = { ...window.__ed._config, camera_position: undefined };
      window.__ed._useCurrentView();
    });
    assert.deepEqual(await editorCamera(), moved);
    assert.equal(await page.evaluate(() => window.__ed._paused), true);

    // "Pick in the preview" while paused: the preview loads the model, where the camera was; the
    // pause stays, also after the object is picked.
    await page.evaluate(() => window.__ed._startPick({ path: ['entities', 0, 'object_id'] }));
    await ready('__preview2');
    assert.deepEqual(await camera('__preview2'), moved, 'the camera where it was, not the initial view');
    state = await page.evaluate(() => ({ paused: window.__ed._paused, pick: window.__preview2._pickMode }));
    assert.deepEqual(state, { paused: true, pick: true });
    await page.evaluate(() => window.__preview2._toEditor({ picked: 'lamp_7' }));
    state = await page.evaluate(() => ({
      paused: window.__ed._paused,
      object: window.__ed._config.entities[0].object_id,
    }));
    assert.deepEqual(state, { paused: true, object: 'lamp_7' });

    // Closing the editor (Save or X) ends the pause: a preview still showing the picture loads.
    await page.evaluate(() => window.__preview2.remove());
    await add('__preview3', false);
    assert.equal(await page.evaluate(() => !!window.__preview3._pausedEl), true);
    await page.evaluate(() => window.__ed.remove());
    await ready('__preview3');
    assert.equal(await page.evaluate(() => !!window.__preview3._pausedEl), false);
    // A new preview with the same initial view goes back to the camera; with another, to the new one.
    await add('__preview4', false);
    await ready('__preview4');
    assert.deepEqual(await camera('__preview4'), moved);
    await page.evaluate(() => {
      const config = JSON.parse(JSON.stringify(window.__card._config));
      config.camera_position = { x: 0, y: 1500, z: 10 };
      const card = document.createElement('floor3d-card');
      card.setConfig(config);
      card.hass = window.__hass();
      card.preview = true;
      document.body.appendChild(card);
      window.__preview5 = card;
    });
    await ready('__preview5');
    assert.notDeepEqual(await camera('__preview5'), moved, 'another initial view: shown');
    assert.deepEqual(errors, []);
    await page.close();
  },
);

test(
  'views: one with a level shows only that level, one without shows them all, the initial view shows initialLevel again',
  { timeout: TIMEOUT },
  async () => {
    const view = (zoom, x, level) => ({
      zoom,
      camera_position: { x, y: 500, z: 300 },
      camera_target: { x, y: 0, z: 0 },
      ...(level === undefined ? {} : { level }),
    });
    const zoom_areas = [view('Bedroom', 200, 1), view('Living', -200), view('Ground floor', 0, 0)];
    const levels = (page) => page.evaluate(() => window.__card._levels.map((l) => l.visible));
    const camera = (page) => page.evaluate(() => window.__card._camera.position.toArray().map((v) => Math.round(v)));

    // The Views menu.
    let { page, errors } = await open(house({ objfile: 'levels.obj', zoom_areas }));
    const choose = (index) =>
      page.evaluate((index) => {
        const select = window.__card._zoommenu.querySelector('select[aria-label="Views"]');
        select.value = String(index);
        select.dispatchEvent(new Event('change'));
      }, index);
    assert.deepEqual(await levels(page), [true, true], 'the bedroom on level 1, the rest on level 0');
    await choose(0);
    assert.deepEqual(await levels(page), [false, true], 'Bedroom: level 1');
    await choose(1);
    assert.deepEqual(await levels(page), [true, true], 'Living, without a level: all the levels');
    await choose(2);
    assert.deepEqual(await levels(page), [true, false], 'Ground floor: level 0');
    await choose(-1);
    assert.deepEqual(await levels(page), [true, true], 'the initial view: all the levels');
    assert.deepEqual(errors, []);
    await page.close();

    // The buttons of hideZoomMenu: yes jump to the view; the initial view shows initialLevel again.
    ({ page, errors } = await open(house({ objfile: 'levels.obj', zoom_areas, hideZoomMenu: 'yes', initialLevel: 1 })));
    const press = (index) =>
      page.evaluate(
        (index) => [...window.__card._zoombar.querySelectorAll('button')].find((b) => b.index === index).click(),
        index,
      );
    const start = await camera(page);
    assert.deepEqual(await levels(page), [false, true], 'initialLevel: 1');
    await press(2);
    assert.deepEqual(await levels(page), [true, false]);
    await press(1);
    assert.deepEqual(await levels(page), [true, true]);
    assert.deepEqual(await camera(page), [-200, 500, 300]);
    await press(-1);
    assert.deepEqual(await levels(page), [false, true], 'initialLevel again');
    assert.deepEqual(await camera(page), start);
    assert.deepEqual(errors, []);
    await page.close();
  },
);

// --- Covers ------------------------------------------------------------------------------------

// The box of an object in the scene: [min, max] in centimetres, rounded.
const worldBox = (page, name) =>
  page.evaluate((name) => {
    const o = window.__card._scene.getObjectByName(name);
    const min = [Infinity, Infinity, Infinity];
    const max = [-Infinity, -Infinity, -Infinity];
    o.updateWorldMatrix(true, true);
    o.traverse((m) => {
      if (!m.geometry) return;
      m.geometry.computeBoundingBox();
      const b = m.geometry.boundingBox.clone().applyMatrix4(m.matrixWorld);
      ['x', 'y', 'z'].forEach((k, i) => {
        min[i] = Math.min(min[i], b.min[k]);
        max[i] = Math.max(max[i], b.max[k]);
      });
    });
    return [min.map((v) => Math.round(v * 10) / 10), max.map((v) => Math.round(v * 10) / 10)];
  }, name);

// For a sliding cover: is the middle of the object (where it is now) on the side its plane keeps?
const keeps = (page, name) =>
  page.evaluate((name) => {
    const o = window.__card._scene.getObjectByName(name);
    const material = [].concat(o.material)[0];
    o.updateWorldMatrix(true, true);
    o.geometry.computeBoundingBox();
    const center = o.geometry.boundingBox.getCenter(o.position.clone()).applyMatrix4(o.matrixWorld);
    return material.clippingPlanes[0].distanceToPoint(center) > 0;
  }, name);

test(
  'covers: the slats of a blind turn with its tilt, a roller shade shortens, a shutter that opens downward is cut on the right side',
  { timeout: TIMEOUT },
  async () => {
    const entities = [
      {
        entity: 'cover.blind',
        type3d: 'cover',
        object_id: 'blind',
        cover: { side: 'up', motion: 'none', slats: 'blind' },
      },
      {
        entity: 'cover.shade',
        type3d: 'cover',
        object_id: 'shade*',
        cover: { pane: 'shade', side: 'up', motion: 'shrink' },
      },
      { entity: 'cover.shutter', type3d: 'cover', object_id: 'shutter', cover: { side: 'down' } },
    ];
    const coverStates = states({
      'cover.blind': { state: 'open', attributes: { current_tilt_position: 100 } },
      'cover.shade': { state: 'open', attributes: { current_position: 50 } },
      'cover.shutter': { state: 'closed', attributes: { current_position: 0 } },
    });
    const { page, errors } = await open(house({ objfile: 'covers.obj', entities }), coverStates);
    const slats = () =>
      page.evaluate(() => {
        const card = window.__card;
        const i = card._config.entities.findIndex((e) => e.entity === 'cover.blind');
        const set = card._openings._slatSets.get(i)[0];
        const lowest = set.slats.reduce((a, b) => (a.center[1] < b.center[1] ? a : b));
        const position = set.geometry.getAttribute('position');
        const ys = lowest.vertices.map((v) => position.getY(v));
        return { count: set.slats.length, height: Math.round((Math.max(...ys) - Math.min(...ys)) * 100) / 100 };
      });
    const blindBefore = await worldBox(page, 'blind');
    assert.deepEqual(await slats(), { count: 12, height: 0.4 }, 'open: as in the model');
    await page.evaluate(() => window.__setState('cover.blind', 'closed', { current_tilt_position: 0 }));
    await still(page);
    assert.equal((await slats()).height, 9.92, 'closed: turned by 80°');
    await page.evaluate(() => window.__setState('cover.blind', 'open', { current_tilt_position: 50 }));
    await still(page);
    assert.equal((await slats()).height, 6.73, 'half: 40°');
    assert.deepEqual((await worldBox(page, 'blind'))[1][1], blindBefore[1][1], 'motion none: the head rail stays');

    // Roller shade at 50 %: half as long, from its top; the bar follows the bottom edge.
    const shade = await worldBox(page, 'shade');
    const bar = await worldBox(page, 'shade_bar');
    const height = 218 - 93;
    assert.ok(Math.abs(shade[1][1] - shade[0][1] - height / 2) < 0.2, 'half the fabric: ' + shade);
    assert.ok(Math.abs(bar[1][1] - bar[0][1] - 3) < 0.2, 'the bar keeps its size');
    assert.ok(Math.abs(bar[1][1] - shade[0][1]) < 0.2, 'the bar at the bottom edge of the fabric');
    const material = await page.evaluate(
      () => [].concat(window.__card._scene.getObjectByName('shade').material)[0].clippingPlanes,
    );
    assert.ok(!material || material.length === 0, 'no plane cuts a shade that shortens');
    await page.evaluate(() => window.__setState('cover.shade', 'closed', { current_position: 0 }));
    await still(page);
    const closed = await worldBox(page, 'shade');
    assert.ok(Math.abs(closed[1][1] - closed[0][1] - height) < 0.2, 'closed: full length');
    assert.ok(Math.abs(closed[1][1] - shade[1][1]) < 0.2, 'the top stays');

    // Shutter opening downward: shown while closed, hidden once open.
    assert.equal(await keeps(page, 'shutter'), true, 'closed: shown');
    await page.evaluate(() => window.__setState('cover.shutter', 'open', { current_position: 100 }));
    await still(page);
    assert.equal(await keeps(page, 'shutter'), false, 'open: under the edge, cut');
    assert.deepEqual(errors, []);
    await page.close();
  },
);

test(
  'covers: sliding up and to the left are cut past their edge; tilt_open and tilt_closed',
  { timeout: TIMEOUT },
  async () => {
    const entities = [
      { entity: 'cover.shade', type3d: 'cover', object_id: 'shade', cover: { side: 'up' } },
      {
        entity: 'cover.blind',
        type3d: 'cover',
        object_id: 'blind',
        cover: { side: 'left', slats: 'blind', tilt_closed: -60, tilt_open: 30 },
      },
    ];
    const coverStates = states({
      'cover.shade': { state: 'closed', attributes: { current_position: 0 } },
      'cover.blind': { state: 'closed', attributes: { current_position: 0, current_tilt_position: 0 } },
    });
    const { page, errors } = await open(house({ objfile: 'covers.obj', entities }), coverStates);
    assert.equal(await keeps(page, 'shade'), true);
    assert.equal(await keeps(page, 'blind'), true);
    const angle = () => page.evaluate(() => Math.round(window.__card._openings._slatAngles.get(1)));
    assert.equal(await angle(), -60, 'tilt 0: tilt_closed');
    await page.evaluate(() => {
      window.__setState('cover.shade', 'open', { current_position: 100 });
      window.__setState('cover.blind', 'open', { current_position: 100, current_tilt_position: 100 });
    });
    await still(page);
    assert.equal(await keeps(page, 'shade'), false, 'up: past the top, cut');
    assert.equal(await keeps(page, 'blind'), false, 'left: past the left edge, cut');
    assert.equal(await angle(), 30, 'tilt 100: tilt_open');
    assert.deepEqual(errors, []);
    await page.close();
  },
);

// --- Sky and weather ---------------------------------------------------------------------------

// The two colours of a CSS gradient, as [r, g, b] lists.
const gradientColors = (css) => [...css.matchAll(/rgb\((\d+), (\d+), (\d+)\)/g)].map((m) => m.slice(1, 4).map(Number));
const lightness = ([r, g, b]) => (r + g + b) / 3;
const colorfulness = ([r, g, b]) => Math.max(r, g, b) - Math.min(r, g, b);

test(
  'sky background: follows the elevation of the sun, greyer with the clouds of the weather entity',
  { timeout: TIMEOUT },
  async () => {
    const skyStates = states({
      'weather.home': { state: 'sunny', attributes: { temperature: 21.4, supported_features: 1 } },
    });
    const { page, errors } = await open(
      house({ backgroundColor: 'sky', weather: 'weather.home', weather_count: 0 }),
      skyStates,
    );
    const background = () =>
      page.evaluate(() => ({
        css: window.__card._renderer.domElement.style.background,
        alpha: window.__card._renderer.getClearAlpha(),
      }));
    let b = await background();
    assert.equal(b.alpha, 0, 'the canvas lets the sky through');
    const [dayTop, dayHorizon] = gradientColors(b.css);
    assert.ok(
      dayTop[2] > dayTop[0] && lightness(dayHorizon) > lightness(dayTop),
      'day, at 35°: blue, lighter at the horizon: ' + b.css,
    );
    await page.evaluate(() => window.__setState('sun.sun', 'below_horizon', { azimuth: 300, elevation: 0 }));
    const [, sunsetHorizon] = gradientColors((await background()).css);
    assert.ok(
      sunsetHorizon[0] > sunsetHorizon[1] && sunsetHorizon[1] > sunsetHorizon[2],
      'sunset: orange at the horizon',
    );
    await page.evaluate(() => window.__setState('sun.sun', 'below_horizon', { azimuth: 340, elevation: -25 }));
    const [nightTop] = gradientColors((await background()).css);
    assert.ok(lightness(nightTop) < 50, 'night: dark');
    await page.evaluate(() => {
      window.__setState('sun.sun', 'above_horizon', { azimuth: 200, elevation: 35 });
      window.__setState('weather.home', 'cloudy', { cloud_coverage: 100 });
    });
    const [cloudyTop] = gradientColors((await background()).css);
    assert.ok(colorfulness(cloudyTop) < colorfulness(dayTop) / 2, 'clouds: grey');
    assert.deepEqual(errors, []);
    await page.close();
  },
);

test(
  'weather box: the weather now and the next forecasts in the language of the card; a tap opens the entity',
  { timeout: TIMEOUT },
  async () => {
    const weatherStates = states({
      'weather.home': {
        state: 'rainy',
        attributes: { temperature: 12.6, supported_features: 3, friendly_name: 'Home' },
      },
    });
    const { page, errors } = await open(
      house({ weather: 'weather.home', weather_count: 3, language: 'it' }),
      weatherStates,
    );
    const subscriptions = () =>
      page.evaluate(() => window.__subscriptions.map((s) => ({ ...s.message, active: s.active })));
    assert.deepEqual(await subscriptions(), [
      { type: 'weather/subscribe_forecast', forecast_type: 'daily', entity_id: 'weather.home', active: true },
    ]);
    const day = (d, condition, temperature, templow, rain) => ({
      datetime: `2026-10-${d}T12:00:00+00:00`,
      condition,
      temperature,
      templow,
      precipitation_probability: rain,
    });
    await page.evaluate(
      (forecast) => window.__forecast('weather.home', forecast),
      [
        day(12, 'sunny', 18.2, 9.6, 0),
        day(13, 'rainy', 15, 10, 60),
        day(14, 'cloudy', 16, 11, 5),
        day(15, 'snowy', 2, -3, 80),
      ],
    );
    const box = () =>
      page.evaluate(() => {
        const el = window.__card.shadowRoot.querySelector('.f3d-weather');
        return {
          shown: !!el && el.isConnected,
          corner: el.parentElement.className,
          label: el.getAttribute('aria-label'),
          now: [el.querySelector('.now ha-icon').getAttribute('icon'), el.querySelector('.now span').textContent],
          items: [...el.querySelectorAll('.item')].map((i) => [
            i.querySelector('.when').textContent,
            i.querySelector('ha-icon').getAttribute('icon'),
            i.querySelector('.temp').textContent.replace(/\s+/g, ' ').trim(),
            i.querySelector('.rain') ? i.querySelector('.rain').textContent : '',
          ]),
        };
      });
    assert.deepEqual(await box(), {
      shown: true,
      corner: 'f3d-corner f3d-corner-bottom-left',
      label: 'Previsioni meteo',
      now: ['mdi:weather-rainy', '13°'],
      items: [
        ['lun', 'mdi:weather-sunny', '18° 10°', ''],
        ['mar', 'mdi:weather-rainy', '15° 10°', '60%'],
        ['mer', 'mdi:weather-cloudy', '16° 11°', ''],
      ],
    });
    // The weather now changes; then the entity only has hourly forecasts: the box asks for those.
    await page.evaluate(() => window.__setState('weather.home', 'sunny', { temperature: 14 }));
    assert.deepEqual((await box()).now, ['mdi:weather-sunny', '14°']);
    await page.evaluate(() => window.__setState('weather.home', 'sunny', { supported_features: 2 }));
    assert.deepEqual(
      (await subscriptions()).map((s) => [s.forecast_type, s.active]),
      [
        ['daily', false],
        ['hourly', true],
      ],
    );
    // A tap opens the weather entity, not an object of the model.
    const opened = await page.evaluate(() => {
      const seen = [];
      window.__card.addEventListener('hass-more-info', (e) => seen.push(e.detail.entityId));
      window.__card.shadowRoot.querySelector('.f3d-weather').click();
      return seen;
    });
    assert.deepEqual(opened, ['weather.home']);
    // Removed from the page: no more forecasts.
    await page.evaluate(() => window.__card.remove());
    await page.waitForTimeout(50);
    assert.deepEqual(
      (await subscriptions()).map((s) => s.active),
      [false, false],
    );
    assert.deepEqual(errors, []);
    await page.close();
  },
);

// --- Boxes in the corners ----------------------------------------------------------------------

// A picture of a person (a pixel), without a file to serve.
const PICTURE = 'data:image/gif;base64,R0lGODlhAQABAIAAAP///wAAACwAAAAAAQABAAACAkQBADs=';

// What a box shows: its corner, the texts and icons of its parts.
const boxOf = (page, kind) =>
  page.evaluate((kind) => {
    const el = window.__card.shadowRoot.querySelector('.f3d-' + kind);
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return {
      corner: el.parentElement.className.replace('f3d-corner f3d-corner-', ''),
      rect: [r.left, r.top, r.right, r.bottom].map(Math.round),
      text: el.textContent.replace(/\s+/g, ' ').trim(),
      icons: [...el.querySelectorAll('ha-icon')].map((i) => i.getAttribute('icon')),
      classes: el.className,
    };
  }, kind);
const cameraTarget = (page) => page.evaluate(() => window.__card._controls.target.toArray().map(Math.round));
const helpers = (page) =>
  page.evaluate(() => window.__card._highlightHelpers.map((h) => '#' + h.material.color.getHexString()));
const moreInfo = (page) =>
  page.evaluate(() => {
    window.__moreInfo = [];
    window.__card.addEventListener('hass-more-info', (e) => window.__moreInfo.push(e.detail.entityId));
  });

test(
  'status box: what is on or open; a tap outlines those objects and frames them, the next ones each in turn, then it ends',
  { timeout: TIMEOUT },
  async () => {
    const entities = [
      ...lamps(3),
      {
        entity: 'binary_sensor.window',
        type3d: 'color',
        object_id: 'wardrobe',
        colorcondition: [{ state: 'on', color: '#ff0000' }],
      },
      {
        entity: 'lock.front',
        type3d: 'color',
        object_id: 'table',
        colorcondition: [{ state: 'unlocked', color: '#ff0000' }],
      },
    ];
    const boxStates = states({
      'light.lamp_1': { state: 'on', attributes: { brightness: 200 } },
      'light.lamp_2': { state: 'on', attributes: { brightness: 200 } },
      'light.lamp_3': { state: 'off', attributes: {} },
      'binary_sensor.window': { state: 'on', attributes: { device_class: 'window' } },
      'lock.front': { state: 'unlocked', attributes: {} },
    });
    const { page, errors } = await open(house({ status_show: 'yes', entities }), boxStates);
    let box = await boxOf(page, 'status');
    assert.equal(box.corner, 'top-left');
    assert.deepEqual(box.icons, ['mdi:lightbulb-on', 'mdi:door-open', 'mdi:lock-open-variant']);
    assert.equal(box.text, '2 1 1');
    const before = await cameraTarget(page);
    await page.evaluate(() => window.__card.shadowRoot.querySelector('.f3d-status .chip').click());
    await flown(page);
    assert.deepEqual(await helpers(page), ['#ffd54f', '#ffd54f'], 'the two lamps on, outlined in yellow');
    assert.notDeepEqual(await cameraTarget(page), before, 'the camera goes to them');
    assert.match((await boxOf(page, 'status')).classes, /f3d-status/);
    assert.equal(
      await page.evaluate(() => window.__card.shadowRoot.querySelectorAll('.f3d-status .chip.active').length),
      1,
    );
    // Two lamps: a tap for each of them (2.13.1, #28), then the end.
    const chip = async () => {
      await page.evaluate(() => window.__card.shadowRoot.querySelector('.f3d-status .chip').click());
      await flown(page);
    };
    await chip();
    assert.deepEqual(await helpers(page), ['#ffd54f'], 'the first lamp');
    await chip();
    assert.deepEqual(await helpers(page), ['#ffd54f'], 'the second lamp');
    await chip();
    assert.deepEqual(await helpers(page), [], 'the tap after the last one ends it');
    assert.deepEqual(await cameraTarget(page), before, 'the camera back where it was');
    // Everything off and closed.
    await page.evaluate(() => {
      ['light.lamp_1', 'light.lamp_2'].forEach((id) => window.__setState(id, 'off'));
      window.__setState('binary_sensor.window', 'off');
      window.__setState('lock.front', 'locked');
    });
    box = await boxOf(page, 'status');
    assert.deepEqual(box.icons, ['mdi:check-circle-outline']);
    assert.equal(box.text, 'All off');
    assert.deepEqual(errors, []);
    await page.close();
  },
);

test(
  'boxes: energy, people, alarm panel and chips, each in its corner, stacked without covering each other or the menus',
  { timeout: TIMEOUT },
  async () => {
    const rooms = [
      { name: 'Living room', object_id: 'floor_living', power: ['sensor.washer', 'sensor.tv'] },
      { name: 'Bedroom', object_id: 'floor_bed', power: 'sensor.heater' },
    ];
    const config = house({
      rooms,
      zoom_areas: [
        { zoom: 'Living', camera_position: { x: -200, y: 500, z: 300 }, camera_target: { x: -200, y: 0, z: 0 } },
      ],
      status_show: 'yes',
      weather: 'weather.home',
      energy_power: 'sensor.house_power',
      energy_solar: 'sensor.solar_power',
      energy_grid: 'sensor.grid_power',
      energy_battery: 'sensor.battery',
      energy_top: 2,
      people: [{ entity: 'person.anna', room: 'sensor.anna_area' }, 'person.marco', 'person.lucia'],
      alarm_panel: 'alarm_control_panel.home',
      chips: ['sensor.outdoor', { entity: 'binary_sensor.front_door', name: 'Door' }],
    });
    const boxStates = states({
      'weather.home': { state: 'sunny', attributes: { temperature: 20, supported_features: 1 } },
      'sensor.house_power': { state: '1234', attributes: { unit_of_measurement: 'W' } },
      'sensor.solar_power': { state: '3.4', attributes: { unit_of_measurement: 'kW' } },
      'sensor.grid_power': { state: '-500', attributes: { unit_of_measurement: 'W' } },
      'sensor.battery': { state: '80', attributes: { unit_of_measurement: '%' } },
      'sensor.washer': { state: '1900', attributes: { unit_of_measurement: 'W', friendly_name: 'Washer' } },
      'sensor.tv': { state: '120', attributes: { unit_of_measurement: 'W', friendly_name: 'TV' } },
      'sensor.heater': { state: '800', attributes: { unit_of_measurement: 'W', friendly_name: 'Heater' } },
      'person.anna': { state: 'home', attributes: { friendly_name: 'Anna Rossi', entity_picture: PICTURE } },
      'sensor.anna_area': { state: 'Bedroom', attributes: {} },
      'person.marco': { state: 'not_home', attributes: { friendly_name: 'Marco' } },
      'person.lucia': { state: 'Work', attributes: { friendly_name: 'Lucia' } },
      'alarm_control_panel.home': { state: 'armed_away', attributes: {} },
      'sensor.outdoor': { state: '12.5', attributes: { unit_of_measurement: '°C', friendly_name: 'Outdoor' } },
      'binary_sensor.front_door': { state: 'off', attributes: { device_class: 'door' } },
    });
    const { page, errors } = await open(config, boxStates);
    await moreInfo(page);

    // Corners: the defaults, stacked from the corner, under the menus at the top right.
    const kinds = ['status', 'people', 'alarm_panel', 'energy', 'weather', 'chips'];
    const boxes = Object.fromEntries(await Promise.all(kinds.map(async (k) => [k, await boxOf(page, k)])));
    assert.deepEqual(
      kinds.map((k) => boxes[k].corner),
      ['top-left', 'top-left', 'top-right', 'bottom-left', 'bottom-left', 'bottom-right'],
    );
    const overlap = (a, b) => a[0] < b[2] && b[0] < a[2] && a[1] < b[3] && b[1] < a[3];
    kinds.forEach((a, i) =>
      kinds.slice(i + 1).forEach((b) => assert.ok(!overlap(boxes[a].rect, boxes[b].rect), a + ' covers ' + b)),
    );
    const menus = await page.evaluate(() => window.__card._zoommenu.getBoundingClientRect().bottom);
    assert.ok(boxes.alarm_panel.rect[1] > menus, 'the alarm panel under the menus');
    assert.ok(boxes.people.rect[1] > boxes.status.rect[3], 'people under the status, from the top');
    assert.ok(boxes.weather.rect[3] < boxes.energy.rect[1], 'energy at the bottom, the weather above it');

    // Energy: values, the export to the grid, the two plugs that use the most.
    assert.deepEqual(boxes.energy.icons, [
      'mdi:home-lightning-bolt',
      'mdi:solar-power',
      'mdi:transmission-tower-export',
      'mdi:battery-80',
    ]);
    assert.equal(boxes.energy.text, '1.2 kW 3.4 kW 500 W 80% Washer1.9 kW Heater800 W');
    const living = await page.evaluate(() =>
      window.__card._roomMaps.views
        .find((r) => r.name === 'Living room')
        .box.getCenter(window.__card._controls.target.clone())
        .toArray()
        .map(Math.round),
    );
    await page.evaluate(() => window.__card.shadowRoot.querySelector('.f3d-energy .consumer').click());
    await flown(page);
    assert.deepEqual(await cameraTarget(page), living, 'the washer: to its room');
    await page.evaluate(() => window.__card.shadowRoot.querySelector('.f3d-energy .value').click());

    // People: the room of Anna from her area sensor, Marco away, Lucia in a zone.
    assert.equal(boxes.people.text, 'Anna Bedroom M Marco Away L Lucia Work');
    assert.equal(
      await page.evaluate(() => window.__card.shadowRoot.querySelector('.f3d-people img').getAttribute('src')),
      PICTURE,
    );
    assert.equal(await page.evaluate(() => window.__card.shadowRoot.querySelectorAll('.f3d-people .away').length), 2);
    const bedroom = await page.evaluate(() =>
      window.__card._roomMaps.views
        .find((r) => r.name === 'Bedroom')
        .box.getCenter(window.__card._controls.target.clone())
        .toArray()
        .map(Math.round),
    );
    await page.evaluate(() => window.__card.shadowRoot.querySelector('.f3d-people .place.link').click());
    await flown(page);
    assert.deepEqual(await cameraTarget(page), bedroom, 'her room');
    assert.deepEqual(await helpers(page), ['#ffffff'], 'its floor outlined');

    // Alarm panel: its state; red and blinking when triggered; a tap opens it.
    assert.deepEqual([boxes.alarm_panel.icons, boxes.alarm_panel.text], [['mdi:shield-lock'], 'Armed away']);
    await page.evaluate(() => window.__setState('alarm_control_panel.home', 'triggered'));
    const triggered = await boxOf(page, 'alarm_panel');
    assert.deepEqual([triggered.icons, triggered.text], [['mdi:bell-ring'], 'Triggered']);
    assert.match(triggered.classes, /pulse/);
    await page.evaluate(() => window.__card.shadowRoot.querySelector('.f3d-alarm_panel').click());

    // Chips: the state with its unit; a name when given; a tap opens the entity.
    assert.equal(boxes.chips.text, '12.5 °C Door off');
    await page.evaluate(() => window.__card.shadowRoot.querySelector('.f3d-chips .chip').click());

    assert.deepEqual(await page.evaluate(() => window.__moreInfo), [
      'sensor.house_power',
      'alarm_control_panel.home',
      'sensor.outdoor',
    ]);
    // On a narrow card (a phone) the corners of a side don't cover each other or the menus.
    await page.addStyleTag({ content: '#wrap { width: 380px !important; }' });
    await resized(page);
    const narrow = Object.fromEntries(await Promise.all(kinds.map(async (k) => [k, (await boxOf(page, k)).rect])));
    narrow.menus = await page.evaluate(() => {
      const r = window.__card._zoommenu.getBoundingClientRect();
      return [r.left, r.top, r.right, r.bottom].map(Math.round);
    });
    Object.keys(narrow).forEach((a, i) =>
      Object.keys(narrow)
        .slice(i + 1)
        .forEach((b) =>
          assert.ok(
            !overlap(narrow[a], narrow[b]),
            'narrow: ' + a + ' covers ' + b + ' ' + narrow[a] + ' / ' + narrow[b],
          ),
        ),
    );

    // A box left out of the configuration goes away; so does a box switched off, with its settings
    // kept (the weather stops asking for the forecast); hideMapMenu hides the Map menu.
    await page.evaluate(() => {
      const card = window.__card;
      card._config = { ...card._config, chips: undefined, energy_show: 'no', weather_show: false, hideMapMenu: 'yes' };
      card._renderBoxes(true);
      card._boxes.subscribeWeather();
      card._renderMenus();
    });
    assert.equal(await boxOf(page, 'chips'), null);
    assert.equal(await boxOf(page, 'energy'), null);
    assert.equal(await boxOf(page, 'weather'), null);
    assert.deepEqual(await page.evaluate(() => window.__subscriptions.map((s) => s.active)), [false]);
    assert.deepEqual(
      await page.evaluate(() =>
        [...window.__card._zoommenu.querySelectorAll('select')].map((s) => s.getAttribute('aria-label')),
      ),
      ['Views'],
      'only the Views menu',
    );
    assert.ok(await boxOf(page, 'people'), 'the other boxes stay');
    assert.deepEqual(errors, []);
    await page.close();
  },
);

// --- Cameras and the night sky -------------------------------------------------------------------

const DOOR_PICTURE = '/api/camera_proxy/camera.door?token=abc';
const cameraStates = (extra = {}) =>
  states({
    'camera.door': { state: 'idle', attributes: { friendly_name: 'Front door', entity_picture: DOOR_PICTURE } },
    'camera.garden': { state: 'unavailable', attributes: { friendly_name: 'Garden' } },
    'binary_sensor.doorbell': { state: 'off', attributes: { friendly_name: 'Doorbell' } },
    'event.ring': { state: '2026-10-09T10:00:00.000+00:00', attributes: { friendly_name: 'Ring' } },
    ...extra,
  });

// The icons of the cameras: what they show, whether they are visible, and their centre on the page.
const pinsOf = (page) =>
  page.evaluate(() =>
    [...window.__card.shadowRoot.querySelectorAll('.f3d-pin')].map((el) => {
      const r = el.getBoundingClientRect();
      return {
        title: el.title,
        icon: el.querySelector('ha-icon').getAttribute('icon'),
        visible: getComputedStyle(el).visibility === 'visible',
        x: Math.round((r.left + r.right) / 2),
        y: Math.round((r.top + r.bottom) / 2),
        classes: el.className,
      };
    }),
  );

// Where a point of the model is on the page, as three.js projects it.
const projected = (page, p) =>
  page.evaluate((p) => {
    const card = window.__card;
    const v = new card._camera.position.constructor(...p)
      .applyMatrix4(card._bboxmodel.matrixWorld)
      .project(card._camera);
    const r = card._renderer.domElement.getBoundingClientRect();
    return [Math.round(r.left + ((v.x + 1) / 2) * r.width), Math.round(r.top + ((1 - v.y) / 2) * r.height)];
  }, p);

test(
  'levels: a model that skips a level number (lvl000 and lvl002) shows, hides and taps its levels',
  { timeout: TIMEOUT },
  async () => {
    const view = (zoom, level) => ({
      zoom,
      camera_position: { x: 0, y: 1000, z: 850 },
      camera_target: { x: 0, y: 0, z: 0 },
      level,
    });
    const zoom_areas = [view('Bedroom', 2), view('Ground floor', 0)];
    const { page, errors } = await open(house({ objfile: 'gap.obj', zoom_areas, click: 'yes' }));
    const levels = () =>
      page.evaluate(() => window.__card._levels.flatMap((level, i) => (level ? [[i, level.visible]] : [])));
    const choose = (index) =>
      page.evaluate((index) => {
        const select = window.__card._zoommenu.querySelector('select[aria-label="Views"]');
        select.value = String(index);
        select.dispatchEvent(new Event('change'));
      }, index);
    // A tap on the floor of the living room, and whether the card can still find what is under it.
    const [x, y] = await projected(page, [500, 6, 700]);
    const tap = async () => {
      await page.mouse.click(x, y);
      return page.evaluate(() => window.__card._raycasting.every((o) => o));
    };
    assert.deepEqual(await levels(), [
      [0, true],
      [2, true],
    ]);
    assert.equal(await tap(), true);
    await choose(1);
    assert.deepEqual(
      await levels(),
      [
        [0, true],
        [2, false],
      ],
      'Ground floor: level 0',
    );
    assert.equal(await tap(), true, 'only the objects of the levels on show are tapped');
    await choose(0);
    assert.deepEqual(
      await levels(),
      [
        [0, false],
        [2, true],
      ],
      'Bedroom: level 2',
    );
    assert.equal(await tap(), true);
    // The card shows the objects of level 2 with level 2 (an info box, a camera icon).
    assert.equal(await page.evaluate(() => window.__card._levelShown(2)), true);
    assert.equal(await page.evaluate(() => window.__card._levelShown(0)), false);
    assert.deepEqual(errors, []);
    await page.close();
  },
);

test(
  'cameras: an icon over its point of the model that follows the view, hidden with its level; a tap opens the camera',
  { timeout: TIMEOUT },
  async () => {
    const config = house({
      objfile: 'levels.obj',
      cameras: [
        { entity: 'camera.door', position: [510, 240, 990] },
        { entity: 'camera.garden', position: [900, 100, 550], level: 1, icon: 'mdi:cctv-off', name: 'Garden cam' },
        'camera.door', // without a position: no icon
      ],
    });
    const { page, errors } = await open(config, cameraStates());
    let pins = await pinsOf(page);
    assert.deepEqual(
      pins.map((p) => [p.title, p.icon]),
      [
        ['Front door', 'mdi:cctv'],
        ['Garden cam', 'mdi:cctv-off'],
      ],
    );
    assert.deepEqual(
      pins.map((p) => p.visible),
      [true, true],
      'both levels shown',
    );
    assert.match(pins[1].classes, /\boff\b/, 'unavailable: faded');
    const near = (pin, at) => Math.abs(pin.x - at[0]) <= 1 && Math.abs(pin.y - at[1]) <= 1;
    const at = await projected(page, [510, 240, 990]);
    assert.ok(near(pins[0], at), 'over its point: ' + [pins[0].x, pins[0].y] + ' / ' + at);
    // The view turns: the icon goes with its point.
    await page.evaluate(() => {
      const card = window.__card;
      card._camera.position.set(-900, 700, 300);
      card._controls.update();
      card._render();
    });
    pins = await pinsOf(page);
    const moved = await projected(page, [510, 240, 990]);
    assert.notDeepEqual(moved, at);
    assert.ok(near(pins[0], moved), 'follows the view: ' + [pins[0].x, pins[0].y] + ' / ' + moved);
    // Only level 0 shown: the camera of level 1 hides.
    await page.evaluate(() => {
      window.__card._setVisibleLevel(0);
      window.__card._render();
    });
    assert.deepEqual(
      (await pinsOf(page)).map((p) => p.visible),
      [true, false],
    );
    // A tap opens the camera; the model under it gets nothing.
    await moreInfo(page);
    await page.mouse.click(pins[0].x, pins[0].y);
    assert.deepEqual(await page.evaluate(() => window.__moreInfo), ['camera.door']);
    assert.deepEqual(await page.evaluate(() => window.__calls), []);
    // cameras_show: no.
    await page.evaluate(() => {
      const card = window.__card;
      card._config = { ...card._config, cameras_show: 'no' };
      card._renderBoxes(true);
    });
    assert.deepEqual(await pinsOf(page), []);
    assert.deepEqual(errors, []);
    await page.close();
  },
);

test(
  'markers: a chip with the icon and the state of an entity, over a point or over an object, that follows the view and its level; a tap opens the entity',
  { timeout: TIMEOUT },
  async () => {
    const config = house({
      objfile: 'levels.obj',
      markers: [
        { entity: 'sensor.t_living', position: [500, 150, 700] },
        { entity: 'light.lamp_1', object_id: 'bed', name: 'Bed lamp', icon: 'mdi:lamp' },
        { entity: 'sensor.t_living', position: [400, 150, 600], state: 'no', icon: 'mdi:thermometer' },
        { entity: 'sensor.t_living' }, // without a place: no marker
      ],
    });
    const { page, errors } = await open(config);
    const markersOf = () =>
      page.evaluate(() =>
        [...window.__card.shadowRoot.querySelectorAll('.f3d-marker')].map((el) => {
          const r = el.getBoundingClientRect();
          const icon = el.querySelector('ha-icon');
          return {
            title: el.title,
            text: el.textContent.trim(),
            icon: icon ? icon.getAttribute('icon') : el.firstElementChild.tagName.toLowerCase(),
            visible: getComputedStyle(el).visibility === 'visible',
            x: Math.round((r.left + r.right) / 2),
            y: Math.round((r.top + r.bottom) / 2),
            classes: el.className,
          };
        }),
      );
    let markers = await markersOf();
    assert.deepEqual(
      markers.map((m) => [m.title, m.text, m.icon]),
      [
        ['sensor.t_living: 21.5 °C', '21.5 °C', 'ha-state-icon'],
        ['Bed lamp: on', 'on', 'mdi:lamp'],
        ['sensor.t_living: 21.5 °C', '', 'mdi:thermometer'],
      ],
      'the state as Home Assistant writes it (here without it: the state and its unit); state: no, only the icon',
    );
    assert.deepEqual(
      markers.map((m) => m.visible),
      [true, true, true],
    );
    assert.match(markers[1].classes, /\bon\b/, 'a lamp on: in the colour of the theme');
    assert.doesNotMatch(markers[0].classes, /\bon\b/);
    const near = (m, at) => Math.abs(m.x - at[0]) <= 1 && Math.abs(m.y - at[1]) <= 1;
    const point = await projected(page, [500, 150, 700]);
    assert.ok(near(markers[0], point), 'over its point: ' + [markers[0].x, markers[0].y] + ' / ' + point);
    const bed = await projected(page, [950, 55, 550]); // the middle of the top of the bed
    assert.ok(near(markers[1], bed), 'over the bed: ' + [markers[1].x, markers[1].y] + ' / ' + bed);
    // The view turns: the markers go with their points.
    await page.evaluate(() => {
      const card = window.__card;
      card._camera.position.set(-900, 700, 300);
      card._controls.update();
      card._render();
    });
    markers = await markersOf();
    const moved = await projected(page, [500, 150, 700]);
    assert.notDeepEqual(moved, point);
    assert.ok(near(markers[0], moved), 'follows the view');
    // A new state: the chip says it.
    await page.evaluate(() => window.__setState('sensor.t_living', '23.0'));
    assert.equal((await markersOf())[0].text, '23.0 °C');
    // Only level 0 shown: the marker over the bed, on level 1, hides with it.
    await page.evaluate(() => {
      window.__card._setVisibleLevel(0);
      window.__card._render();
    });
    assert.deepEqual(
      (await markersOf()).map((m) => m.visible),
      [true, false, true],
    );
    // A tap opens the entity; the model under it gets nothing.
    await moreInfo(page);
    markers = await markersOf();
    await page.mouse.click(markers[0].x, markers[0].y);
    assert.deepEqual(await page.evaluate(() => window.__moreInfo), ['sensor.t_living']);
    assert.deepEqual(await page.evaluate(() => window.__calls), []);
    // markers_show: no.
    await page.evaluate(() => {
      const card = window.__card;
      card._config = { ...card._config, markers_show: 'no' };
      card._renderBoxes(true);
    });
    assert.deepEqual(await markersOf(), []);
    assert.deepEqual(errors, []);
    await page.close();
  },
);

test(
  'camera pop-up: the picture comes in its corner when a sensor goes off, a new one every second; the cross closes it; it goes after the duration',
  { timeout: TIMEOUT },
  async () => {
    const config = house({
      cameras: [
        { entity: 'camera.door', position: [510, 240, 990], popup_on: ['binary_sensor.doorbell', 'event.ring'] },
      ],
      camera_popup_duration: 2,
    });
    const { page, errors } = await open(config, cameraStates());
    const picture = () =>
      page.evaluate(() => {
        const box = window.__card.shadowRoot.querySelector('.f3d-camera_popup');
        return (
          box && {
            src: box.querySelector('img').getAttribute('src'),
            loaded: box.classList.contains('loaded'),
            width: box.offsetWidth,
          }
        );
      });
    assert.equal(await boxOf(page, 'camera_popup'), null, 'nothing yet');
    const proxy = () => server.hits('/api/camera_proxy/camera.door');
    const before = proxy();
    await page.evaluate(() => window.__setState('binary_sensor.doorbell', 'on'));
    let box = await boxOf(page, 'camera_popup');
    assert.equal(box.corner, 'bottom-right');
    assert.equal(box.text, 'Front door Doorbell');
    assert.match((await pinsOf(page))[0].classes, /\balert\b/, 'the icon blinks');
    const first = await picture();
    assert.ok(first.src.startsWith(DOOR_PICTURE + '&t='), first.src);
    assert.equal(first.width, Math.round(Math.min(320, 860 * 0.45)), '45% of the card');
    // A new picture every second, asked again of the camera proxy.
    const later = await eventually(async () => {
      const p = await picture();
      return p.loaded && p.src !== first.src && proxy() - before >= 2 && p;
    }, 'a new picture');
    assert.ok(later.loaded, 'the picture arrived');
    assert.notEqual(later.src, first.src, 'a new picture');
    assert.ok(proxy() - before >= 2, 'asked again: ' + (proxy() - before));
    // A tap on the picture opens the camera (its live).
    await moreInfo(page);
    await page.evaluate(() => window.__card.shadowRoot.querySelector('.f3d-camera_popup .picture').click());
    assert.deepEqual(await page.evaluate(() => window.__moreInfo), ['camera.door']);
    // The cross: closed, though the doorbell is still on; the pictures stop.
    await page.evaluate(() => window.__card.shadowRoot.querySelector('.f3d-camera_popup .close').click());
    assert.equal(await boxOf(page, 'camera_popup'), null);
    assert.doesNotMatch((await pinsOf(page))[0].classes, /\balert\b/);
    const closed = proxy();
    await page.waitForTimeout(1500);
    assert.ok(proxy() - closed <= 1, 'no more pictures');
    // The doorbell event of another ring: back, then gone after the duration.
    await page.evaluate(() => {
      window.__setState('binary_sensor.doorbell', 'off');
      window.__setState('event.ring', '2026-10-09T17:00:00.000+00:00');
    });
    box = await boxOf(page, 'camera_popup');
    assert.equal(box.text, 'Front door Ring');
    await eventually(async () => (await boxOf(page, 'camera_popup')) === null, 'gone after 2 s');
    // camera_popup_show: no: no picture, the icon still blinks.
    await page.evaluate(() => {
      const card = window.__card;
      card._config = { ...card._config, camera_popup_show: 'no' };
      window.__setState('binary_sensor.doorbell', 'on');
    });
    assert.equal(await boxOf(page, 'camera_popup'), null);
    assert.match((await pinsOf(page))[0].classes, /\balert\b/);
    assert.deepEqual(errors, []);
    await page.close();
  },
);

test(
  'card editor: the place of a camera picked with a tap on the model, with its level',
  { timeout: TIMEOUT },
  async () => {
    const config = house({ objfile: 'levels.obj', cameras: [{ entity: 'camera.door' }] });
    const { page, errors } = await open(config, cameraStates());
    await page.evaluate(async () => {
      const card = window.__card;
      card.preview = true;
      const ed = await card.constructor.getConfigElement();
      ed.hass = window.__hass();
      ed.setConfig(JSON.parse(JSON.stringify(card._config)));
      document.body.append(ed);
      await new Promise((r) => setTimeout(r, 300));
      ed._mode = 'ready';
      ed._edit('cameras', 0);
      await ed.updateComplete;
      ed._startPick({ path: ['cameras', 0, 'position'], point: true });
      window.__ed = ed;
    });
    assert.equal(await page.evaluate(() => window.__card._pickMode), true);
    // The top of the bed, on level 1, and what the card finds under that point of the page.
    const [x, y] = await projected(page, [900, 55, 480]);
    const expected = await page.evaluate(
      ({ x, y }) => {
        const card = window.__card;
        const hit = card._getintersect(x, y).find((i) => i.object.name);
        const p = card._bboxmodel.worldToLocal(hit.point.clone());
        return { name: hit.object.name, position: [p.x, p.y, p.z].map(Math.round), level: hit.object.userData.level };
      },
      { x, y },
    );
    assert.deepEqual([expected.name, expected.level], ['bed', 1]);
    await page.mouse.click(x, y);
    const result = await page.evaluate(() => ({
      camera: window.__ed._config.cameras[0],
      picking: !!window.__ed._picking,
      pickMode: window.__card._pickMode,
      line: window.__ed._describe('cameras', window.__ed._config.cameras[0], 0).secondary,
    }));
    assert.deepEqual(result, {
      camera: { entity: 'camera.door', position: expected.position, level: 1 },
      picking: false,
      pickMode: false,
      line: 'On the map',
    });
    assert.deepEqual(errors, []);
    await page.close();
  },
);

test(
  'card editor: markers, placed at a point picked on the model (with its level) or over an object picked on it',
  { timeout: TIMEOUT },
  async () => {
    const config = house({ objfile: 'levels.obj', markers: [{ entity: 'sensor.t_living' }] });
    const { page, errors } = await open(config);
    await page.evaluate(async () => {
      const card = window.__card;
      card.preview = true;
      const ed = await card.constructor.getConfigElement();
      ed.hass = window.__hass();
      ed.setConfig(JSON.parse(JSON.stringify(card._config)));
      document.body.append(ed);
      await new Promise((r) => setTimeout(r, 300));
      ed._mode = 'ready';
      window.__ed = ed;
    });
    const line = () =>
      page.evaluate(() => {
        const d = window.__ed._describe('markers', window.__ed._config.markers[0], 0);
        return [d.secondary, d.warning];
      });
    assert.deepEqual(await line(), ['Not placed', true]);
    // A point: the top of the bed, on level 1.
    await page.evaluate(async () => {
      const ed = window.__ed;
      ed._edit('markers', 0);
      await ed.updateComplete;
      ed._startPick({ path: ['markers', 0, 'position'], point: true });
    });
    const [x, y] = await projected(page, [900, 55, 480]);
    await page.mouse.click(x, y);
    let marker = await page.evaluate(() => window.__ed._config.markers[0]);
    assert.equal(marker.level, 1);
    assert.equal(marker.position.length, 3);
    assert.deepEqual(await line(), ['At a point of the model', false]);
    // An object: the table, picked.
    await page.evaluate(() => window.__ed._startPick({ path: ['markers', 0, 'object_id'] }));
    const [tx, ty] = await projected(page, [510, 80, 650]);
    await page.mouse.click(tx, ty);
    marker = await page.evaluate(() => window.__ed._config.markers[0]);
    assert.equal(marker.object_id, 'table');
    const objectOnly = await page.evaluate(
      () => window.__ed._describe('markers', { entity: 'sensor.t_living', object_id: 'table' }, 0).secondary,
    );
    assert.equal(objectOnly, 'Around table');
    // While a marker is edited, its object is outlined in the preview.
    assert.deepEqual(await page.evaluate(() => window.__ed._itemObjects('markers', { object_id: 'table' })), ['table']);
    assert.deepEqual(errors, []);
    await page.close();
  },
);

test(
  'night sky: stars and the moon come out after the sunset over the gradient, fewer with clouds; stars_show and moon_show',
  { timeout: TIMEOUT },
  async () => {
    const skyStates = states({
      'weather.home': { state: 'sunny', attributes: { temperature: 12, supported_features: 1 } },
    });
    const { page, errors } = await open(
      house({ backgroundColor: 'sky', weather: 'weather.home', weather_count: 0 }),
      skyStates,
    );
    const layers = () =>
      page.evaluate(() => {
        const css = window.__card._renderer.domElement.style.background;
        return (css.match(/url\("data:image\/svg\+xml,[^"]*"\)[^,]*/g) || []).map((l) =>
          l.includes('repeat-x') ? 'stars' : 'moon',
        );
      });
    assert.deepEqual(await layers(), [], 'day: only the gradient');
    await page.evaluate(() => window.__setState('sun.sun', 'below_horizon', { azimuth: 340, elevation: -20 }));
    assert.deepEqual(await layers(), ['moon', 'stars'], 'night: the moon over the stars');
    assert.ok(
      (await page.evaluate(() => window.__card._renderer.domElement.style.background)).includes('linear-gradient'),
      'over the gradient',
    );
    await page.evaluate(() => window.__setState('weather.home', 'cloudy', { cloud_coverage: 100 }));
    assert.deepEqual(await layers(), ['moon'], 'overcast: no stars, a glow of the moon');
    // sky_clouds: no: the sky ignores the clouds; moon_size: the width of the moon.
    await page.evaluate(() => {
      const card = window.__card;
      card._config = { ...card._config, sky_clouds: 'no', moon_size: 60 };
      window.__setState('sun.sun', 'below_horizon', { azimuth: 340, elevation: -20.5 });
    });
    assert.deepEqual(await layers(), ['moon', 'stars'], 'stars and moon through the clouds');
    assert.ok(
      (await page.evaluate(() => window.__card._renderer.domElement.style.background)).includes('167px 167px'),
      'a moon of 60 px',
    );
    await page.evaluate(() => {
      const card = window.__card;
      card._config = { ...card._config, sky_clouds: 'yes', moon_size: undefined };
    });
    await page.evaluate(() => {
      const card = window.__card;
      window.__setState('weather.home', 'sunny', { cloud_coverage: 0 });
      card._config = { ...card._config, moon_show: 'no' };
      window.__setState('sun.sun', 'below_horizon', { azimuth: 340, elevation: -21 });
    });
    assert.deepEqual(await layers(), ['stars']);
    await page.evaluate(() => {
      const card = window.__card;
      card._config = { ...card._config, stars_show: false };
      window.__setState('sun.sun', 'below_horizon', { azimuth: 340, elevation: -22 });
    });
    assert.deepEqual(await layers(), []);
    assert.deepEqual(errors, []);
    await page.close();
  },
);

// The colour of the picture at a point of the canvas (fractions of its width and height).
const pixelAt = (page, fx, fy) =>
  page.evaluate(
    ({ fx, fy }) => {
      const card = window.__card;
      card._render(); // the drawing buffer can be read only in the task that draws it
      const source = card._renderer.domElement;
      const canvas = document.createElement('canvas');
      canvas.width = source.width;
      canvas.height = source.height;
      const g = canvas.getContext('2d');
      g.drawImage(source, 0, 0);
      return Array.from(
        g.getImageData(Math.round(fx * source.width), Math.round(fy * source.height), 1, 1).data.slice(0, 3),
      );
    },
    { fx, fy },
  );

test(
  'ground: a lawn under the house that takes the shadows of the sun, outside the model; or a colour',
  { timeout: TIMEOUT },
  async () => {
    const ground = (page) =>
      page.evaluate(() => {
        const card = window.__card;
        const g = card._scene.getObjectByName('f3d_ground');
        return {
          sunBox: Math.round((card._env.sun.shadow.camera.right / card._modelRadius) * 10) / 10,
          units: card._textureUnits.units,
          ...(g && {
            receiveShadow: g.receiveShadow,
            castShadow: g.castShadow,
            lawn: !!g.material.map,
            color: '#' + g.material.color.getHexString(),
            inModel: !!card._bboxmodel.getObjectById(g.id),
            pickable: card._raycasting.includes(g),
            listed: card._modelObjectNames().includes('f3d_ground'),
            y: g.position.y, // the house stands on 0
            wide: g.geometry.boundingSphere ? g.geometry.boundingSphere.radius >= 2.5 * card._modelRadius * 0.99 : true,
          }),
        };
      });
    // Without ground: the background where the model ends.
    let { page, errors } = await open(house());
    const before = await pixelAt(page, 0.5, 0.04);
    const without = await ground(page);
    assert.deepEqual(without.sunBox, 1, 'the shadow of the sun fits the model');
    await page.close();
    assert.deepEqual(errors, []);

    ({ page, errors } = await open(house({ ground: 'grass' })));
    const lawn = await ground(page);
    assert.deepEqual(lawn, {
      sunBox: 1.5,
      units: without.units,
      receiveShadow: true,
      castShadow: false,
      lawn: true,
      color: '#ffffff',
      inModel: false,
      pickable: false,
      listed: false,
      y: -0.5,
      wide: true,
    });
    const [r, g, b] = await pixelAt(page, 0.5, 0.04);
    assert.ok(
      g > r && g > b && g > before[1] + 10,
      'far from the house, the lawn instead of the background: ' + [r, g, b] + ' / ' + before,
    );
    await page.close();
    assert.deepEqual(errors, []);

    ({ page, errors } = await open(house({ ground: '#806040', shadow: 'no' })));
    const colour = await ground(page);
    assert.deepEqual([colour.color, colour.lawn, colour.receiveShadow], ['#806040', false, false]);
    assert.deepEqual(errors, []);
    await page.close();
  },
);

test(
  'boxes: weather and people fold to what matters and open with a tap, remembered on the device; on a phone a narrow box stays beside the menus',
  { timeout: TIMEOUT },
  async () => {
    const config = house({
      rooms: [{ name: 'Living room', object_id: 'floor_living', temperature: 'sensor.t_living' }],
      zoom_areas: [
        { zoom: 'Living', camera_position: { x: -200, y: 500, z: 300 }, camera_target: { x: -200, y: 0, z: 0 } },
      ],
      status_show: 'yes',
      weather: 'weather.home',
      people: ['person.anna', 'person.marco', 'person.lucia'],
      entities: lamps(2),
    });
    const boxStates = states({
      'weather.home': { state: 'rainy', attributes: { temperature: 11, supported_features: 1 } },
      'person.anna': { state: 'home', attributes: { friendly_name: 'Anna Rossi', entity_picture: PICTURE } },
      'person.marco': { state: 'not_home', attributes: { friendly_name: 'Marco' } },
      'person.lucia': { state: 'Work', attributes: { friendly_name: 'Lucia' } },
    });
    const { page, errors } = await open(config, boxStates);
    await page.evaluate(() =>
      window.__forecast('weather.home', [
        { datetime: '2026-10-12T12:00:00+00:00', condition: 'sunny', temperature: 19, templow: 9 },
        { datetime: '2026-10-13T12:00:00+00:00', condition: 'cloudy', temperature: 16, templow: 10 },
      ]),
    );
    await moreInfo(page);
    const tap = (selector) =>
      page.evaluate((selector) => window.__card.shadowRoot.querySelector(selector).click(), selector);
    const parts = () =>
      page.evaluate(() => {
        const root = window.__card.shadowRoot;
        return {
          avatars: root.querySelectorAll('.f3d-people .avatar').length,
          names: root.querySelectorAll('.f3d-people .name').length,
          forecasts: root.querySelectorAll('.f3d-weather .item').length,
        };
      });
    assert.deepEqual(await parts(), { avatars: 3, names: 3, forecasts: 2 });
    // The chevrons fold them: the weather now, the faces; nothing opens.
    await tap('.f3d-weather .fold');
    await tap('.f3d-people .fold');
    let weather = await boxOf(page, 'weather');
    let people = await boxOf(page, 'people');
    assert.match(weather.classes, /\bcollapsed\b/);
    assert.match(people.classes, /\bcollapsed\b/);
    assert.equal(weather.text, '11°');
    assert.deepEqual(await parts(), { avatars: 3, names: 0, forecasts: 0 });
    assert.deepEqual(await page.evaluate(() => window.__moreInfo), []);
    // Remembered on this device: a card that reads it again starts folded.
    assert.deepEqual(
      await page.evaluate(() => JSON.parse(localStorage.getItem('floor3d-card-collapsed:/local/floor3d/home.obj'))),
      ['weather', 'people'],
    );
    await page.evaluate(() => {
      window.__card._boxes._collapsed = undefined; // read again from the storage
      window.__card._renderBoxes(true);
    });
    assert.match((await boxOf(page, 'weather')).classes, /\bcollapsed\b/);
    // A tap on a folded box opens it, and only that; open, a tap on the weather opens the entity.
    await tap('.f3d-weather');
    weather = await boxOf(page, 'weather');
    assert.doesNotMatch(weather.classes, /\bcollapsed\b/);
    assert.equal((await parts()).forecasts, 2);
    assert.deepEqual(await page.evaluate(() => window.__moreInfo), []);
    await tap('.f3d-weather');
    assert.deepEqual(await page.evaluate(() => window.__moreInfo), ['weather.home']);
    await tap('.f3d-people');
    assert.equal((await parts()).names, 3);

    // On a phone: the status box stays at the top beside the menus, the people (wider) under it.
    const rects = () =>
      page.evaluate(() => {
        const c = window.__card;
        const r = (el) => {
          const b = el.getBoundingClientRect();
          return [b.left, b.top, b.right, b.bottom].map(Math.round);
        };
        return {
          menus: r(c._zoommenu),
          status: r(c.shadowRoot.querySelector('.f3d-status')),
          people: r(c.shadowRoot.querySelector('.f3d-people')),
        };
      });
    const overlap = (a, b) => a[0] < b[2] && b[0] < a[2] && a[1] < b[3] && b[1] < a[3];
    await page.addStyleTag({ content: '#wrap { width: 420px !important; }' });
    await resized(page);
    let r = await rects();
    assert.equal(r.status[1], r.menus[1], 'the status box at the height of the menus: ' + JSON.stringify(r));
    assert.ok(
      !overlap(r.status, r.menus) && !overlap(r.people, r.menus) && r.people[1] > r.status[3],
      JSON.stringify(r),
    );
    // Narrower, the status box meets the menus too: it goes under them.
    await page.addStyleTag({ content: '#wrap { width: 300px !important; }' });
    await resized(page);
    r = await rects();
    assert.ok(r.status[1] >= r.menus[3], 'under the menus: ' + JSON.stringify(r));
    assert.ok(!overlap(r.status, r.menus) && !overlap(r.people, r.menus), JSON.stringify(r));
    assert.deepEqual(errors, []);
    await page.close();
  },
);

// --- 2.11.3: issue #25 ---------------------------------------------------------------------------

test(
  'ground_floor_level: the ground at the floor of the ground floor, open over the levels under it when only those are shown',
  { timeout: TIMEOUT },
  async () => {
    // Where it is, whether it shows, and whether it has a hole (over the basement, since 2.12.2).
    const ground = (page) =>
      page.evaluate(() => {
        const g = window.__card._scene.getObjectByName('f3d_ground');
        return { y: Math.round(g.position.y * 10) / 10, visible: g.visible, hole: !!g.material.clippingPlanes };
      });
    // basement.obj: the basement on level 0, 270 deep, its stairs up through the ground floor (290);
    // the house on level 1.
    let { page, errors } = await open(house({ objfile: 'basement.obj', ground: 'grass', ground_floor_level: '270' }));
    assert.deepEqual(
      await ground(page),
      { y: 269.5, visible: true, hole: false },
      'the value of the option, not its name',
    );
    await page.evaluate(() => window.__card._setVisibleLevel(0));
    assert.deepEqual(
      await ground(page),
      { y: 269.5, visible: true, hole: true },
      'only the basement: no ground over it, though its stairs reach above it',
    );
    await page.evaluate(() => window.__card._setVisibleLevel(1));
    assert.equal((await ground(page)).hole, false);
    await page.evaluate(() => window.__card._toggleVisibleLevel(1));
    assert.deepEqual(await ground(page), { y: 269.5, visible: false, hole: false }, 'no level shown: no ground');
    await page.evaluate(() => window.__card._toggleVisibleLevel(0));
    assert.deepEqual(await ground(page), { y: 269.5, visible: true, hole: true }, 'the buttons of the levels too');
    await page.evaluate(() => window.__card._setVisibleLevel(-1));
    assert.deepEqual(await ground(page), { y: 269.5, visible: true, hole: false });
    assert.deepEqual(errors, []);
    await page.close();

    ({ page, errors } = await open(house({ ground: 'grass' })));
    assert.deepEqual(await ground(page), { y: -0.5, visible: true, hole: false }, 'without it: just under the model');
    assert.deepEqual(errors, []);
    await page.close();
  },
);

test(
  'cameras: the icons over the model also with overlay: yes, under the menus; a tap on an icon is not a tap on the model',
  { timeout: TIMEOUT },
  async () => {
    const config = house({
      overlay: 'yes',
      click: 'yes',
      zoom_areas: [
        { zoom: 'Living', camera_position: { x: -200, y: 500, z: 300 }, camera_target: { x: -200, y: 0, z: 0 } },
      ],
      entities: [{ entity: 'light.lamp_1', type3d: 'light', object_id: 'table', light: { lumens: 300 } }],
      cameras: [{ entity: 'camera.door', position: [510, 80, 650] }],
    });
    const { page, errors } = await open(config, cameraStates());
    const [pin] = await pinsOf(page);
    assert.ok(pin && pin.visible, 'shown');
    // What is on top at the middle of the icon: the icon (with overlay: yes the model covered it).
    const onTop = await page.evaluate(({ x, y }) => {
      const el = window.__card.shadowRoot.elementFromPoint(x, y);
      return el && (el.closest('.f3d-pin') ? 'pin' : el.localName);
    }, pin);
    assert.equal(onTop, 'pin');
    // The layer of the icons comes before the menus in the box of the model, after a reload too.
    const order = () =>
      page.evaluate(() => {
        const card = window.__card;
        const kids = [...card._content.children];
        return {
          pins: kids.indexOf(card._cameras._pinsEl),
          canvas: kids.indexOf(card._renderer.domElement),
          levelbar: kids.indexOf(card._levelbar),
        };
      });
    let o = await order();
    assert.ok(o.pins === 0 && o.levelbar > 0 && o.canvas > 0, JSON.stringify(o));
    // A tap on the icon opens the camera; the light of the table under it is not switched.
    await moreInfo(page);
    await page.mouse.click(pin.x, pin.y);
    assert.deepEqual(await page.evaluate(() => window.__moreInfo), ['camera.door']);
    assert.deepEqual(await page.evaluate(() => window.__calls), []);
    await page.evaluate(() => {
      window.__before = window.__card._renderer;
      window.__card.rerender(); // the refresh button of the editor: the box of the model is emptied
    });
    const back = () => {
      const card = window.__card;
      return (
        card._renderer &&
        card._renderer !== window.__before &&
        card._modelready &&
        card._cameras._pinsEl &&
        card._cameras._pinsEl.isConnected
      );
    };
    await until(page, back, null, 'the icons come back after a reload', 120000);
    o = await order();
    assert.equal(o.pins, 0, JSON.stringify(o));
    assert.deepEqual(errors, []);
    await page.close();
  },
);

test(
  'info boxes: over their object once the model is centred, hidden with its level, with the font and colours of the info block',
  { timeout: TIMEOUT },
  async () => {
    const config = house({
      objfile: 'levels.obj',
      entities: [
        {
          entity: 'sensor.t_living',
          type3d: 'info',
          object_id: 'table',
          info: { size: 40, textfgcolor: 'yellow', textbgcolor: 'rgb(0, 0, 255)' },
        },
        // A position of its own (a point of the scene): it still hides with the level of its object.
        { entity: 'sensor.t_living', type3d: 'info', object_id: 'bed', info: { position: [100, 300, 100] } },
      ],
    });
    const { page, errors } = await open(config);
    const sprites = () =>
      page.evaluate(() => {
        const card = window.__card;
        return card._texts._sprites.map((name) => {
          const s = card._scene.getObjectByName(name);
          const canvas = s.material.map.image;
          const corner = Array.from(canvas.getContext('2d').getImageData(0, 0, 1, 1).data);
          return {
            position: s.position.toArray().map(Math.round),
            visible: s.visible,
            level: s.userData.level,
            corner,
          };
        });
      });
    const table = await worldBox(page, 'table');
    let [onTable, onBed] = await sprites();
    const middle = (i) => Math.round((table[0][i] + table[1][i]) / 2);
    assert.deepEqual(
      onTable.position,
      [middle(0), Math.round(table[1][1] + 40 / 2 + 10), middle(2)],
      'over the table, where it is now',
    );
    assert.deepEqual(onTable.corner, [0, 0, 255, 255], 'the background of the info block');
    assert.deepEqual(onBed.position, [100, 300, 100]);
    assert.deepEqual([onTable.level, onBed.level], [0, 1]);
    await page.evaluate(() => window.__card._setVisibleLevel(0));
    [onTable, onBed] = await sprites();
    assert.deepEqual([onTable.visible, onBed.visible], [true, false], 'the bedroom hidden: its box too');
    await page.evaluate(() => window.__card._toggleVisibleLevel(0));
    [onTable, onBed] = await sprites();
    assert.deepEqual([onTable.visible, onBed.visible], [false, false]);
    // A new state: drawn again with the same colours, and still hidden.
    await page.evaluate(() => window.__setState('sensor.t_living', '22.5'));
    [onTable] = await sprites();
    assert.deepEqual([onTable.visible, onTable.corner], [false, [0, 0, 255, 255]]);
    // The initial view centres the model as the loading did: the boxes stay over their objects.
    await page.evaluate(() => window.__card._goToView(-1, false));
    assert.deepEqual(await worldBox(page, 'table'), table);
    assert.deepEqual(errors, []);
    await page.close();
  },
);

test(
  'text: font and colours from the text block (also those the editor wrote on the entity), flat on the screen, readable, the right way up',
  { timeout: TIMEOUT },
  async () => {
    // The texture of the text on tv_screen, and the u, v at the corners of its front (facing the room, +z).
    const screen = (page) =>
      page.evaluate(() => {
        const card = window.__card;
        const mesh = card._scene.getObjectByName('tv_screen');
        mesh.updateWorldMatrix(true, false);
        const picture = mesh.material.map.image;
        const ctx = picture.getContext('2d');
        const px = (x, y) => Array.from(ctx.getImageData(x, y, 1, 1).data);
        const position = mesh.geometry.getAttribute('position');
        const uv = mesh.geometry.getAttribute('uv');
        const v = new card._camera.position.constructor();
        const corners = {};
        for (let k = 0; k < position.count; k++) {
          v.fromBufferAttribute(position, k).applyMatrix4(mesh.matrixWorld);
          if (Math.round(v.z + 700) !== 429) continue; // the front
          const key =
            (Math.round(v.x + 700) === 420 ? 'left' : 'right') + '-' + (Math.round(v.y) === 205 ? 'top' : 'bottom');
          corners[key] = [uv.getX(k), uv.getY(k)].map((n) => Math.round(n * 100) / 100);
        }
        return {
          aspect: Math.round((picture.width / picture.height) * 100) / 100,
          corner: px(0, 0),
          corners,
          flipY: mesh.material.map.flipY,
        };
      });
    const text = { entity: 'sensor.t_living', type3d: 'text', object_id: 'tv_screen' };
    let { page, errors } = await open(
      house({ entities: [{ ...text, text: { textbgcolor: 'rgb(0, 0, 255)', textfgcolor: 'yellow', span: 50 } }] }),
    );
    let s = await screen(page);
    assert.equal(s.aspect, Math.round((200 / 110) * 100) / 100, 'the shape of the screen: the text not stretched');
    assert.deepEqual(s.corner, [0, 0, 255, 255], 'the background colour');
    assert.deepEqual(
      s.corners,
      { 'left-top': [0, 1], 'right-top': [1, 1], 'left-bottom': [0, 0], 'right-bottom': [1, 0] },
      'readable from the room',
    );
    assert.equal(s.flipY, true);
    assert.deepEqual(errors, []);
    await page.close();

    // Font and colours at the level of the entity, as the editor of 2.4 to 2.11.2 wrote them.
    ({ page, errors } = await open(
      house({ entities: [{ ...text, textbgcolor: 'rgb(0, 0, 255)', textfgcolor: 'yellow', text: {} }] }),
    ));
    s = await screen(page);
    assert.deepEqual(s.corner, [0, 0, 255, 255], 'read from the text block they went into');
    // A new state keeps them (_updatetext drew it with the defaults).
    await page.evaluate(() => window.__setState('sensor.t_living', '23.5'));
    assert.deepEqual((await screen(page)).corner, [0, 0, 255, 255]);
    assert.deepEqual(errors, []);
    await page.close();

    // The same in a GLB, and mapping: model on the mapping of the model.
    ({ page, errors } = await open(
      house({
        objfile: 'home.glb',
        mtlfile: undefined,
        entities: [{ ...text, text: { textbgcolor: 'rgb(0, 0, 255)' } }],
      }),
    ));
    s = await screen(page);
    assert.deepEqual(s.corners, {
      'left-top': [0, 1],
      'right-top': [1, 1],
      'left-bottom': [0, 0],
      'right-bottom': [1, 0],
    });
    assert.deepEqual(errors, []);
    await page.close();
    ({ page, errors } = await open(
      house({ objfile: 'home.glb', mtlfile: undefined, entities: [{ ...text, text: { mapping: 'model' } }] }),
    ));
    s = await screen(page);
    assert.deepEqual(
      s.corners,
      { 'left-top': [0, 0], 'right-top': [1, 0], 'left-bottom': [0, 1], 'right-bottom': [1, 1] },
      'the UV of the GLB',
    );
    assert.equal(s.flipY, false);
    assert.deepEqual(errors, []);
    await page.close();
  },
);

test(
  'rotate: angle_entity turns the object to the angle of the sensor, the shorter way, and stops there',
  { timeout: TIMEOUT },
  async () => {
    const vane = {
      entity: 'sensor.wind',
      type3d: 'rotate',
      object_id: 'table',
      rotate: { axis: 'y', round_per_second: 1, angle_entity: 'sensor.direction' },
    };
    const { page, errors } = await open(
      house({ entities: [vane] }),
      states({
        'sensor.wind': { state: '12', attributes: {} },
        'sensor.direction': { state: '90', attributes: { unit_of_measurement: '°' } },
      }),
    );
    const angle = (degrees) => ({ degrees });
    const at = (degrees) =>
      until(
        page,
        ({ degrees }) => {
          const card = window.__card;
          const r = card._scene.getObjectByName('table').rotation.y;
          // Clockwise seen from above: minus; a whole turn looks the same.
          const d = (((((-r * 180) / Math.PI - degrees) % 360) + 540) % 360) - 180;
          return Math.abs(d) < 0.5 && !card._to_animate;
        },
        angle(degrees),
        'turned to ' + degrees + ' and stopped',
      );
    await at(90);
    // A new angle: it turns there in a moment (a quarter turn at 1 turn a second), then stops.
    await page.evaluate(() => window.__setState('sensor.direction', '180'));
    await at(180);
    await page.evaluate(() => window.__setState('sensor.direction', '350'));
    await at(350);
    // From 350 to 10: through 0, never through 180.
    await page.evaluate(() => {
      window.__seen = [];
      const card = window.__card;
      const loop = () => {
        window.__seen.push((-card._scene.getObjectByName('table').rotation.y * 180) / Math.PI);
        if (window.__seen.length < 200) requestAnimationFrame(loop);
      };
      loop();
      window.__setState('sensor.direction', '10');
    });
    await at(10);
    const far = await page.evaluate(() =>
      window.__seen.some((d) => {
        const n = ((d % 360) + 360) % 360;
        return n > 20 && n < 340;
      }),
    );
    assert.equal(far, false, 'the shorter way');
    // Unavailable: it stays where it is.
    await page.evaluate(() => window.__setState('sensor.direction', 'unavailable'));
    await at(10);
    assert.deepEqual(errors, []);
    await page.close();
  },
);

test(
  'card editor: while an object group is open nothing goes to Home Assistant (picked, chosen in the menu, a tap on the editor); it goes when it is closed, or with a tap on a button elsewhere',
  { timeout: TIMEOUT },
  async () => {
    const config = house({ object_groups: [{ object_group: 'furniture', objects: [] }] });
    const { page, errors } = await open(config);
    await page.evaluate(async () => {
      const card = window.__card;
      card.preview = true;
      const ed = await card.constructor.getConfigElement();
      ed.hass = window.__hass();
      ed.setConfig(JSON.parse(JSON.stringify(card._config)));
      window.__sent = [];
      ed.addEventListener('config-changed', (ev) => window.__sent.push(ev.detail.config));
      document.body.append(ed);
      await new Promise((r) => setTimeout(r, 300));
      ed._mode = 'ready';
      ed._edit('object_groups', 0);
      await ed.updateComplete;
      ed._startPick({ path: ['object_groups', 0, 'objects'], add: true });
      window.__ed = ed;
    });
    const objects = () =>
      page.evaluate(() => (window.__ed._config.object_groups[0].objects || []).map((o) => o.object_id || o));
    for (const [name, point] of [
      ['table', [510, 80, 650]],
      ['bed', [950, 55, 550]],
    ]) {
      const [x, y] = await projected(page, point);
      await page.mouse.click(x, y);
      await until(
        page,
        (name) => (window.__ed._config.object_groups[0].objects || []).some((o) => (o.object_id || o) === name),
        name,
        name + ' added',
      );
    }
    // The end of the picking, one more from the menu, a tap on the editor, leaving a field.
    await page.evaluate(async () => {
      const ed = window.__ed;
      ed._startPick({ path: ['object_groups', 0, 'objects'], add: true });
      const group = ed._config.object_groups[0];
      ed._setItem('object_groups', 0, { ...group, objects: [...group.objects, { object_id: 'sofa' }] });
      ed.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, composed: true }));
      ed.dispatchEvent(new FocusEvent('focusout', { bubbles: true, composed: true }));
      await ed.updateComplete;
    });
    assert.deepEqual(await objects(), ['table', 'bed', 'sofa']);
    // Longer than the delay of the editor (1 s): nothing sent, the preview as it was.
    await page.waitForTimeout(1300);
    assert.deepEqual(await page.evaluate(() => window.__sent), []);
    assert.deepEqual(
      await page.evaluate(() => window.__card._highlightHelpers.length),
      3,
      'the objects of the group outlined',
    );
    // Closed: it goes, once.
    await page.evaluate(async () => {
      window.__ed._back();
      await window.__ed.updateComplete;
    });
    let sent = await page.evaluate(() => window.__sent);
    assert.equal(sent.length, 1);
    assert.deepEqual(sent[0].object_groups, [{ object_group: 'furniture', objects: ['table', 'bed', 'sofa'] }]);
    // Open again: a tap on a button outside the editor and the preview (the Save button of the
    // dialog) sends it.
    await page.evaluate(async () => {
      const ed = window.__ed;
      ed._edit('object_groups', 0);
      await ed.updateComplete;
      const group = ed._config.object_groups[0];
      ed._setItem('object_groups', 0, { ...group, objects: group.objects.slice(0, 1) });
      const save = document.body.appendChild(document.createElement('ha-button'));
      save.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, composed: true }));
    });
    sent = await page.evaluate(() => window.__sent);
    assert.equal(sent.length, 2);
    assert.deepEqual(sent[1].object_groups, [{ object_group: 'furniture', objects: ['table'] }]);
    assert.deepEqual(errors, []);
    await page.close();
  },
);

// --- 2.11.4: issue #25 again ---------------------------------------------------------------------

test(
  'info boxes: their text follows the state (it kept the first one); info.text with $entity or a template',
  { timeout: TIMEOUT },
  async () => {
    const config = house({
      entities: [
        { entity: 'sensor.t_living', type3d: 'info', object_id: 'table' },
        { entity: 'sensor.t_living', type3d: 'info', object_id: 'sofa', info: { text: 'Living $entity' } },
        {
          entity: 'sensor.t_living',
          type3d: 'info',
          object_id: 'bed',
          info: { text: '[[[ $entity > 22 ? "warm" : "cool" ]]]' },
        },
      ],
    });
    const { page, errors } = await open(config);
    const boxes = () =>
      page.evaluate(() => {
        const card = window.__card;
        return card._texts._sprites.map((name, i) => ({
          text: card._texts._info[i] + card._texts._unit_of_measurement[i],
          picture: card._scene.getObjectByName(name).material.map.image.toDataURL(),
        }));
      });
    const before = await boxes();
    assert.deepEqual(
      before.map((b) => b.text),
      ['21.5°C', 'Living 21.5', 'cool'],
    );
    await page.evaluate(() => window.__setState('sensor.t_living', '23.5'));
    const after = await boxes();
    assert.deepEqual(
      after.map((b) => b.text),
      ['23.5°C', 'Living 23.5', 'warm'],
    );
    after.forEach((b, i) => assert.notEqual(b.picture, before[i].picture, 'drawn again: ' + b.text));
    assert.deepEqual(errors, []);
    await page.close();
  },
);

test(
  'card editor: an option at its default shows its value in its field, though the YAML leaves it out',
  { timeout: TIMEOUT },
  async () => {
    const config = house({
      cameras: [{ entity: 'camera.door', position: [510, 240, 990] }],
      camera_popup_duration: 20,
      moon_size: 45,
    });
    const { page, errors } = await open(config, cameraStates());
    const data = await page.evaluate(async () => {
      const card = window.__card;
      const ed = await card.constructor.getConfigElement();
      ed.hass = window.__hass();
      ed.setConfig(JSON.parse(JSON.stringify(card._config)));
      document.body.append(ed);
      await new Promise((r) => setTimeout(r, 200));
      ed._mode = 'ready';
      ed._expanded = ['cameras'];
      await ed.updateComplete;
      // The data of the forms of the section (the test page has no ha-form: its data is still set).
      return Object.assign({}, ...[...ed.shadowRoot.querySelectorAll('ha-form')].map((f) => f.data || {}));
    });
    assert.equal(data.camera_popup_position, 'bottom-right', 'the corner it is in');
    assert.equal(data.camera_popup_duration, 20);
    assert.equal(data.moon_size, 45, 'a value set stays');
    assert.equal(data.cameras_button, true);
    assert.deepEqual(errors, []);
    await page.close();
  },
);

test(
  'rotate: round_per_second empty, the entity a number (its speed), a speed with a comma, an angle with its unit',
  { timeout: TIMEOUT },
  async () => {
    const fan = (object_id, rotate, entity = 'sensor.wind') => ({
      entity,
      type3d: 'rotate',
      object_id,
      rotate: { axis: 'y', ramp: 0, ...rotate },
    });
    const config = house({
      entities: [
        fan('table', {}), // the entity is a number: its speed, at round_per_second 1 (empty)
        fan('sofa', { speed_entity: 'sensor.gust' }), // '12,5'
        fan('bed', { angle_entity: 'sensor.direction' }), // '90 °'
        fan('wardrobe', { round_per_second: 1 }, 'light.lamp_3'), // on: full speed
      ],
    });
    const { page, errors } = await open(
      config,
      states({
        'sensor.wind': { state: '50', attributes: { unit_of_measurement: '%' } },
        'sensor.gust': { state: '12,5', attributes: {} },
        'sensor.direction': { state: '90 °', attributes: {} },
      }),
    );
    const turns = () =>
      page.evaluate(() =>
        ['table', 'sofa', 'bed', 'wardrobe'].map((name) => window.__card._scene.getObjectByName(name).rotation.y),
      );
    await until(
      page,
      () => Math.abs(window.__card._scene.getObjectByName('bed').rotation.y + Math.PI / 2) < 0.01,
      null,
      'the bed turned to 90',
    );
    const first = await turns();
    first.forEach((r, i) => assert.ok(isFinite(r), 'a number, not NaN (the object vanished): ' + i));
    await page.waitForTimeout(400);
    const later = await turns();
    assert.ok(later[0] !== first[0], 'the sensor itself sets the speed');
    assert.ok(later[1] !== first[1], '12,5 is a speed');
    assert.ok(Math.abs(later[1] - first[1]) < Math.abs(later[0] - first[0]), 'slower than 50');
    assert.ok(later[3] !== first[3], 'on: turning');
    const speed = await page.evaluate(() => window.__card._rotating._rotation_state.slice());
    assert.deepEqual(speed, [0.5, 0.125, 0, 1]);
    await page.evaluate(() => window.__setState('sensor.wind', '0'));
    assert.equal(await page.evaluate(() => window.__card._rotating._rotation_state[0]), 0, '0: stopped');
    assert.deepEqual(errors, []);
    await page.close();
  },
);

test(
  'rotate: an object of a GLB with a position of its own and a mesh shared with another turns around its middle, the other stays',
  { timeout: TIMEOUT },
  async () => {
    const blade = {
      entity: 'light.lamp_1',
      type3d: 'rotate',
      object_id: 'fan_a',
      rotate: { axis: 'y', round_per_second: 1, ramp: 0 },
    };
    const { page, errors } = await open(
      house({
        objfile: 'home.glb',
        mtlfile: undefined,
        entities: [
          blade,
          { ...blade, entity: 'sensor.direction', rotate: { axis: 'y', angle_entity: 'sensor.direction' } },
        ],
      }),
      states({ 'sensor.direction': { state: '10', attributes: {} } }),
    );
    const middle = async (name) => {
      const [min, max] = await worldBox(page, name);
      return min.map((v, i) => Math.round((v + max[i]) / 2));
    };
    // Centred by the card: 1400 / 2 off; the blades at 500 and 900, 240 to 242 high.
    const a = await middle('fan_a');
    const b = await middle('fan_b');
    assert.deepEqual(a, [500 - 700, 241, 700 - 700], 'fan_a where it is in the model (it jumped away)');
    assert.deepEqual(b, [900 - 700, 241, 700 - 700], 'fan_b stays where it is (it moved with the shared mesh)');
    await page.waitForTimeout(500);
    assert.deepEqual(await middle('fan_a'), a, 'turning around its middle');
    assert.deepEqual(await middle('fan_b'), b);
    assert.ok(
      Math.abs(await page.evaluate(() => window.__card._scene.getObjectByName('fan_b').rotation.y)) < 1e-9,
      'fan_b does not turn',
    );
    assert.deepEqual(errors, []);
    await page.close();
  },
);

test(
  'cameras: a button by the menus hides their icons and shows them again, remembered on the device; cameras_button: no',
  { timeout: TIMEOUT },
  async () => {
    const config = house({ cameras: [{ entity: 'camera.door', position: [510, 240, 990] }] });
    let { page, errors } = await open(config, cameraStates());
    const button = () =>
      page.evaluate(() => {
        const b = window.__card._zoommenu.querySelector('.f3d-menu-button');
        return (
          b && {
            pressed: b.getAttribute('aria-pressed'),
            icon: b.querySelector('ha-icon').getAttribute('icon'),
            label: b.getAttribute('aria-label'),
          }
        );
      });
    assert.deepEqual(await button(), { pressed: 'true', icon: 'mdi:cctv', label: 'Camera icons' });
    assert.equal((await pinsOf(page)).length, 1);
    await page.evaluate(() => window.__card._zoommenu.querySelector('.f3d-menu-button').click());
    assert.deepEqual(await pinsOf(page), [], 'hidden');
    assert.deepEqual(await button(), { pressed: 'false', icon: 'mdi:cctv-off', label: 'Camera icons' });
    // Remembered: read again, as a new card on this device does.
    await page.evaluate(() => {
      window.__card._boxes._collapsed = undefined; // read again from the storage
      window.__card._renderBoxes(true);
    });
    assert.deepEqual(await pinsOf(page), []);
    await page.evaluate(() => window.__card._zoommenu.querySelector('.f3d-menu-button').click());
    assert.equal((await pinsOf(page)).length, 1, 'shown again');
    assert.deepEqual(errors, []);
    await page.close();

    ({ page, errors } = await open({ ...config, cameras_button: 'no' }, cameraStates()));
    assert.equal(await button(), null);
    assert.equal((await pinsOf(page)).length, 1);
    assert.deepEqual(errors, []);
    await page.close();
  },
);

test(
  'text: two text entities on one object, one under the other; each updates its line',
  { timeout: TIMEOUT },
  async () => {
    const text = (entity) => ({
      entity,
      type3d: 'text',
      object_id: 'tv_screen',
      text: { textbgcolor: 'rgb(0, 0, 255)', textfgcolor: 'rgb(255, 255, 0)' },
    });
    const { page, errors } = await open(
      house({ entities: [text('sensor.t_living'), text('sensor.t_bed')] }),
      states({ 'sensor.t_bed': { state: '18.0', attributes: { unit_of_measurement: '°C' } } }),
    );
    // How many yellow pixels each row of the picture on the screen has, at a quarter, half and three
    // quarters of its height: the two lines, and the gap between them.
    const rows = () =>
      page.evaluate(() => {
        const picture = window.__card._scene.getObjectByName('tv_screen').material.map.image;
        const ctx = picture.getContext('2d');
        const yellow = (y) => {
          const d = ctx.getImageData(0, Math.round(y), picture.width, 1).data;
          let n = 0;
          for (let i = 0; i < d.length; i += 4) if (d[i] > 150 && d[i + 1] > 150 && d[i + 2] < 100) n++;
          return n;
        };
        return {
          top: yellow(picture.height * 0.25),
          middle: yellow(picture.height * 0.5),
          bottom: yellow(picture.height * 0.75),
          picture: picture.toDataURL(),
        };
      });
    let r = await rows();
    assert.ok(r.top > 0 && r.bottom > 0, 'two lines: ' + JSON.stringify({ top: r.top, bottom: r.bottom }));
    assert.equal(r.middle, 0, 'the gap between them');
    const before = r.picture;
    await page.evaluate(() => window.__setState('sensor.t_bed', '19.5'));
    r = await rows();
    assert.notEqual(r.picture, before, 'the second line updated');
    assert.ok(r.top > 0 && r.bottom > 0 && r.middle === 0, 'still both');
    assert.deepEqual(errors, []);
    await page.close();
  },
);

test(
  'image: the picture of the attribute of image.attribute (a photo frame), else entity_picture, on the screen',
  { timeout: TIMEOUT },
  async () => {
    const frame = {
      entity: 'sensor.photo_frame',
      type3d: 'image',
      object_id: 'tv_screen',
      image: { attribute: 'picture', lumens: 2 },
    };
    const player = { entity: 'media_player.tv', type3d: 'image', object_id: 'wardrobe' };
    const { page, errors } = await open(
      house({ entities: [frame, player] }),
      states({ 'sensor.photo_frame': { state: 'on', attributes: {} } }),
    );
    // A picture of one colour, as an address the card can load; and the colour of the middle of the
    // picture on an object, once it is there.
    const picture = (color) =>
      page.evaluate((color) => {
        const c = document.createElement('canvas');
        c.width = c.height = 4;
        const ctx = c.getContext('2d');
        ctx.fillStyle = color;
        ctx.fillRect(0, 0, 4, 4);
        return c.toDataURL();
      }, color);
    const shown = (name) =>
      page.waitForFunction((name) => {
        const map = window.__card._scene.getObjectByName(name).material.map;
        if (!map || !map.image || !map.image.width) return null;
        const c = document.createElement('canvas');
        c.width = c.height = 1;
        c.getContext('2d').drawImage(map.image, map.image.width / 2, map.image.height / 2, 1, 1, 0, 0, 1, 1);
        const d = c.getContext('2d').getImageData(0, 0, 1, 1).data;
        return d[0] > 200 && d[1] < 60 ? 'red' : d[1] > 200 && d[0] < 60 ? 'green' : d[2] > 200 ? 'blue' : null;
      }, name);
    const red = await picture('#ff0000');
    await page.evaluate((red) => window.__setState('sensor.photo_frame', 'on', { picture: red }), red);
    assert.equal(await (await shown('tv_screen')).jsonValue(), 'red', 'the picture of the attribute');
    const green = await picture('#00ff00');
    await page.evaluate(
      (green) => window.__setState('sensor.photo_frame', 'on', { picture: green, entity_picture: 'nothing.png' }),
      green,
    );
    assert.equal(await (await shown('tv_screen')).jsonValue(), 'green', 'a new picture, and not entity_picture');
    // Without image.attribute: entity_picture, as before.
    const blue = await picture('#0000ff');
    await page.evaluate((blue) => window.__setState('media_player.tv', 'playing', { entity_picture: blue }), blue);
    assert.equal(await (await shown('wardrobe')).jsonValue(), 'blue', 'entity_picture of a media player');
    assert.deepEqual(errors, []);
    await page.close();
  },
);

test(
  'model cache: a card being edited keeps its model; the next preview takes a copy, unless the file changed or the editor reloads',
  { timeout: TIMEOUT },
  async () => {
    const OBJ = '/local/floor3d/home.obj';
    const original = objFile();
    const config = house({
      entities: [
        { entity: 'fan.table', type3d: 'rotate', object_id: 'table', rotate: { axis: 'y', round_per_second: 1 } },
      ],
    });
    const { page, errors } = await open(config, states({ 'fan.table': { state: 'off', attributes: {} } }));
    // Home Assistant builds the preview again at every change of the configuration: a new card in
    // the place of the old one. Then where the table is (its geometry moves to its middle, the pivot
    // of the rotation: a copy that shared the geometry would move it again), and whether the bed is.
    const rebuild = () =>
      page.evaluate(async () => {
        const old = window.__card;
        const card = document.createElement('floor3d-card');
        card.preview = true;
        card.setConfig(JSON.parse(JSON.stringify(old._config)));
        card.hass = window.__hass();
        old.replaceWith(card);
        window.__card = card;
        const start = Date.now();
        while (!card._modelready && Date.now() - start < 20000) await new Promise((r) => setTimeout(r, 50));
        const table = card._scene.getObjectByName('table');
        table.geometry.computeBoundingBox();
        const world = table.geometry.boundingBox.clone().applyMatrix4(table.matrixWorld);
        return {
          ready: card._modelready,
          table: [world.min.x, world.min.z, world.max.x, world.max.z].map(Math.round),
          bed: !!card._scene.getObjectByName('bed'),
        };
      });
    const gets = () => server.hits(OBJ);
    const heads = () => server.hits('HEAD ' + OBJ);
    // The card of the dashboard, not being edited: nothing kept, the first preview reads the file.
    let before = gets();
    const first = await rebuild();
    assert.equal(first.ready, true);
    assert.equal(gets(), before + 1, 'the first preview reads the file');
    // The next previews take the model kept by the first one: a question to the file, no download.
    before = gets();
    const headsBefore = heads();
    const second = await rebuild();
    const third = await rebuild();
    assert.equal(gets(), before, 'the next previews do not read the file again');
    assert.ok(heads() >= headsBefore + 2, 'they ask whether it changed');
    assert.deepEqual(second.table, first.table, 'the table where it was: the copy has its own geometry');
    assert.deepEqual(third.table, first.table);
    assert.equal(third.bed, true);
    // The model exported again with the same name: the preview reads it.
    server.serve(OBJ, objFile().replace('\no bed\n', '\no bunk\n'));
    before = gets();
    const changed = await rebuild();
    assert.equal(gets(), before + 1, 'a changed file is read again');
    assert.equal(changed.bed, false, 'the new model, where the bed is a bunk');
    server.serve(OBJ, original);
    // The reload button of the editor: the model is read again.
    await rebuild(); // reads the original again, and keeps it
    before = gets();
    await page.evaluate(() =>
      window.dispatchEvent(new CustomEvent('floor3d-card-editor', { detail: { request: 'reload' } })),
    );
    await page.waitForFunction(() => window.__card._modelready);
    await rebuild();
    assert.ok(gets() > before, 'after the reload button the file is read again');
    assert.deepEqual(errors, []);
    await page.close();
  },
);

// --- 2.12.0: cleanup ------------------------------------------------------------------------------

test(
  'doors of a GLB with a position of their own and a shared mesh: they stay where they are when closed, open around their hinge, and the other object stays',
  { timeout: TIMEOUT },
  async () => {
    const swing = {
      entity: 'binary_sensor.door',
      type3d: 'door',
      object_id: 'fan_a',
      door: { doortype: 'swing', side: 'left', direction: 'inner', degrees: 90 },
    };
    const slide = {
      entity: 'binary_sensor.door',
      type3d: 'door',
      object_id: 'fan_a',
      door: { doortype: 'slide', side: 'left', percentage: 100 },
    };
    const box = async (page, name) => {
      const [min, max] = await worldBox(page, name);
      return [...min, ...max].map(Math.round);
    };
    // Centred by the card: 1400 / 2 off. fan_a: 80 x 2 x 10 around (500, 241, 700); fan_b at 900.
    const closedA = [460 - 700, 240, 695 - 700, 540 - 700, 242, 705 - 700];
    const closedB = [860 - 700, 240, 695 - 700, 940 - 700, 242, 705 - 700];
    for (const door of [swing, slide]) {
      const doorStates = states({ 'binary_sensor.door': { state: 'off', attributes: {} } });
      const { page, errors } = await open(
        house({ objfile: 'home.glb', mtlfile: undefined, entities: [door] }),
        doorStates,
      );
      assert.deepEqual(
        await box(page, 'fan_a'),
        closedA,
        door.door.doortype + ': where it is in the model (it jumped away)',
      );
      assert.deepEqual(
        await box(page, 'fan_b'),
        closedB,
        door.door.doortype + ': the other blade stays (it moved with the shared mesh)',
      );
      await page.evaluate(() => window.__setState('binary_sensor.door', 'on'));
      await still(page);
      const opened = await box(page, 'fan_a');
      if (door.door.doortype == 'swing') {
        // Turned by 90 degrees around its left end (x 460): now along z, from 700 for 80.
        assert.deepEqual([opened[0], opened[3]], [460 - 700 - 5, 460 - 700 + 5], 'around the hinge: ' + opened);
        assert.equal(opened[5] - opened[2], 80, 'turned a quarter: ' + opened);
      } else {
        assert.deepEqual(
          opened,
          [closedA[0] - 80, 240, closedA[2], closedA[3] - 80, 242, closedA[5]],
          'slid by its width to the left',
        );
      }
      assert.deepEqual(await box(page, 'fan_b'), closedB, 'the other blade still there');
      assert.deepEqual(errors, []);
      await page.close();
    }
  },
);

test(
  'the old buttons of the views (hideZoomMenu: yes) and of selectionMode are plain buttons: no Lit 2 or Material in the card',
  { timeout: TIMEOUT },
  async () => {
    const zoom_areas = [
      { zoom: 'Living', camera_position: { x: -200, y: 500, z: 300 }, camera_target: { x: -200, y: 0, z: 0 } },
    ];
    const { page, errors } = await open(house({ zoom_areas, hideZoomMenu: 'yes', selectionMode: 'yes' }));
    const bars = await page.evaluate(() => {
      const card = window.__card;
      const texts = (el) => [...el.querySelectorAll('button')].map((b) => b.textContent.trim());
      return {
        zoom: texts(card._zoombar),
        selection: texts(card._selectionbar),
        material: !!customElements.get('floor3d-button'),
      };
    });
    assert.deepEqual(bars.zoom, ['reset', 'Living'], 'shown in capitals by the style, as before');
    assert.equal(bars.selection.length, 2);
    assert.equal(bars.material, false, 'floor3d-button is no longer defined');
    // The view button flies there (at once, as before).
    await page.evaluate(() => [...window.__card._zoombar.querySelectorAll('button')][1].click());
    assert.deepEqual(
      await page.evaluate(() => window.__card._camera.position.toArray().map(Math.round)),
      [-200, 500, 300],
    );
    assert.deepEqual(errors, []);
    await page.close();
  },
);

test(
  'card editor: on a Home Assistant without its forms (older than 2024.1) a message points to the code editor, and the editor comes if they arrive',
  { timeout: TIMEOUT },
  async () => {
    const { page, errors } = await open(house());
    const loading = await page.evaluate(async () => {
      const card = window.__card;
      const ed = await card.constructor.getConfigElement();
      ed.hass = window.__hass();
      ed.setConfig(JSON.parse(JSON.stringify(card._config)));
      document.body.append(ed);
      await ed.updateComplete;
      window.__ed = ed;
      return { mode: ed._mode, text: ed.shadowRoot.textContent.trim(), expected: ed._t('ui.loading') };
    });
    assert.equal(loading.mode, 'loading');
    assert.equal(loading.text, loading.expected);
    // The test page has no ha-form: after 5 seconds, the message.
    await until(page, () => window.__ed._mode === 'unsupported', null, 'the message after 5 s');
    const message = await page.evaluate(async () => {
      const ed = window.__ed;
      await ed.updateComplete;
      return {
        text: ed.shadowRoot.textContent.trim(),
        expected: ed._t('ui.unsupported'),
        panels: ed.shadowRoot.querySelectorAll('ha-expansion-panel').length,
        classic: !!customElements.get('floor3d-card-editor-classic'),
      };
    });
    assert.equal(message.text, message.expected);
    assert.match(message.text, /2024\.1/);
    assert.equal(message.panels, 0);
    assert.equal(message.classic, false, 'no classic editor any more');
    // Home Assistant defines its components late after all: the editor shows up.
    await page.evaluate(() => {
      for (const name of ['ha-form', 'ha-expansion-panel']) customElements.define(name, class extends HTMLElement {});
    });
    await until(
      page,
      () => window.__ed._mode === 'ready' && window.__ed.shadowRoot.querySelectorAll('ha-expansion-panel').length > 0,
      null,
      'the editor once the components are there',
    );
    assert.deepEqual(errors, []);
    await page.close();
  },
);

test(
  'the events for Home Assistant (hass-more-info, haptic, config-changed) bubble up to its root out of the shadow roots, with their detail',
  { timeout: TIMEOUT },
  async () => {
    const entities = [
      {
        entity: 'binary_sensor.window',
        type3d: 'color',
        object_id: 'wardrobe',
        long_press_action: 'more-info',
        colorcondition: [],
      },
    ];
    const { page, errors } = await open(house({ entities }));
    const seen = await page.evaluate(async () => {
      const seen = [];
      for (const type of ['hass-more-info', 'haptic', 'config-changed']) {
        window.addEventListener(type, (e) =>
          seen.push({ type, detail: e.detail, bubbles: e.bubbles, composed: e.composed }),
        );
      }
      // A long press on the object of the entity: a vibration and its details.
      window.__card._longPressEvent([{ object: { name: 'wardrobe' } }]);
      // A change in the editor, sent at once.
      const ed = await window.__card.constructor.getConfigElement();
      ed.hass = window.__hass();
      ed.setConfig(JSON.parse(JSON.stringify(window.__card._config)));
      document.body.append(ed);
      ed._update({ ...ed._config, name: 'Home' });
      ed._flush();
      return seen.map((s) => ({ ...s, detail: s.type === 'config-changed' ? s.detail.config.name : s.detail }));
    });
    assert.deepEqual(seen, [
      { type: 'haptic', detail: 'medium', bubbles: true, composed: true },
      { type: 'hass-more-info', detail: { entityId: 'binary_sensor.window' }, bubbles: true, composed: true },
      { type: 'config-changed', detail: 'Home', bubbles: true, composed: true },
    ]);
    assert.deepEqual(errors, []);
    await page.close();
  },
);

test(
  'the alarm panel box: one thin border in the colour of the state, the same on the four sides, and no stripe inside it',
  { timeout: TIMEOUT },
  async () => {
    const { page, errors } = await open(
      house({ alarm_panel: 'alarm_control_panel.home' }),
      states({ 'alarm_control_panel.home': { state: 'armed_away', attributes: {} } }),
    );
    const look = await page.evaluate(() => {
      const el = window.__card.shadowRoot.querySelector('.f3d-alarm_panel');
      const style = getComputedStyle(el);
      const sides = ['Top', 'Right', 'Bottom', 'Left'];
      return {
        widths: sides.map((side) => style['border' + side + 'Width']),
        colors: sides.map((side) => style['border' + side + 'Color']),
        stripe: style.boxShadow,
        colour: getComputedStyle(el.querySelector('ha-icon')).color, // the colour of the state
      };
    });
    assert.deepEqual(look.widths, ['1px', '1px', '1px', '1px'], 'the same thin border on every side');
    assert.deepEqual(
      look.colors,
      [0, 1, 2, 3].map(() => look.colour),
      'the border in the colour of the state',
    );
    assert.equal(look.stripe, 'none', 'no stripe inside the border: with it the box looked like two walls (#25)');
    assert.deepEqual(errors, []);
    await page.close();
  },
);

test(
  'a card added from the card picker: no model of the original card; the card says where to set the model, and the editor opens there',
  { timeout: TIMEOUT },
  async () => {
    const { page, errors } = await open(house());
    const result = await page.evaluate(async () => {
      const Card = customElements.get('floor3d-card');
      const hass = window.__hass();
      const stub = Card.getStubConfig(hass, Object.keys(hass.states), []);
      // The new card, as Home Assistant creates it, and one without even a path.
      const cards = [stub, {}].map((config) => {
        const card = document.createElement('floor3d-card');
        card.setConfig({ type: 'custom:floor3d-card', ...config });
        card.hass = hass;
        document.body.append(card);
        return card;
      });
      await Promise.all(cards.map((card) => card.updateComplete));
      await new Promise((r) => setTimeout(r, 300));
      const screens = cards.map((card) => {
        const el = card.shadowRoot.querySelector('.f3d-loading');
        return {
          setup: !!el && el.classList.contains('setup'),
          title: el && el.querySelector('.f3d-title').textContent,
          detail: el && el.querySelector('.f3d-detail').textContent,
          canvas: !!card.shadowRoot.querySelector('canvas'),
        };
      });
      const ed = await Card.getConfigElement();
      ed.hass = hass;
      ed.setConfig({ type: 'custom:floor3d-card', ...stub });
      document.body.append(ed);
      ed._mode = 'ready';
      await ed.updateComplete;
      return {
        stub,
        screens,
        expanded: ed._expanded,
        texts: [cards[0]._t('no_model'), cards[0]._t('no_model_detail')],
      };
    });
    assert.deepEqual(result.stub, { path: '/local/floor3d/', objfile: '' }, 'no home.glb, objects or entities');
    for (const screen of result.screens) {
      assert.deepEqual(screen, { setup: true, title: result.texts[0], detail: result.texts[1], canvas: false });
    }
    assert.match(result.texts[1], /\/local\/floor3d\//);
    assert.deepEqual(result.expanded, ['model'], 'the editor opens on the 3D model');
    assert.deepEqual(errors, [], 'no error, no file asked for');
    await page.close();
  },
);

test(
  'card editor: with an object group open, a tap on the background of the dialog, its scroll bar or a swipe sends nothing; a button outside the editor sends it, tapped or focused',
  { timeout: TIMEOUT },
  async () => {
    const { page, errors } = await open(house({ object_groups: [{ object_group: 'furniture', objects: [] }] }));
    await page.evaluate(async () => {
      const card = window.__card;
      card.preview = true;
      const ed = await card.constructor.getConfigElement();
      ed.hass = window.__hass();
      ed.setConfig(JSON.parse(JSON.stringify(card._config)));
      window.__sent = [];
      ed.addEventListener('config-changed', (ev) => window.__sent.push(ev.detail.config));
      // The dialog of Home Assistant around the editor, as far as the taps are concerned.
      const dialog = document.body.appendChild(document.createElement('div'));
      dialog.innerHTML =
        '<div class="content" style="overflow: auto; height: 60px"><div style="height: 300px"></div></div>' +
        '<ha-button>Save</ha-button><ha-icon-button></ha-icon-button><button>Show code editor</button>';
      dialog.querySelector('.content').append(ed);
      window.__dialog = dialog;
      await new Promise((r) => setTimeout(r, 300));
      ed._mode = 'ready';
      ed._edit('object_groups', 0);
      await ed.updateComplete;
      window.__ed = ed;
    });
    // A change in the group, then a tap or the focus on target.
    const change = (objects, target, event) =>
      page.evaluate(
        ({ objects, target, event }) => {
          const ed = window.__ed;
          ed._setItem('object_groups', 0, { ...ed._config.object_groups[0], objects });
          const el = target ? window.__dialog.querySelector(target) : window.__dialog;
          el.dispatchEvent(
            event === 'focusin'
              ? new FocusEvent('focusin', { bubbles: true, composed: true })
              : new PointerEvent('pointerdown', { bubbles: true, composed: true, pointerType: event }),
          );
        },
        { objects, target, event },
      );
    const sent = () =>
      page.evaluate(() => window.__sent.map((c) => c.object_groups[0].objects.map((o) => o.object_id || o)));
    await change([{ object_id: 'table' }], null, 'mouse'); // the background of the dialog
    await change([{ object_id: 'table' }, { object_id: 'bed' }], '.content', 'mouse'); // its scroll bar
    await change([{ object_id: 'bed' }], '.content', 'touch'); // a swipe on a phone
    await page.waitForTimeout(1300); // longer than the delay of the editor
    assert.deepEqual(await sent(), [], 'nothing sent while the group is open');
    await change([{ object_id: 'sofa' }], 'ha-button', 'mouse'); // Save
    await change([{ object_id: 'table' }], 'ha-icon-button', 'touch'); // the X, on a phone
    await change([{ object_id: 'wardrobe' }], 'button', 'focusin'); // a button from the keyboard
    assert.deepEqual(await sent(), [['sofa'], ['table'], ['wardrobe']]);
    // Without a group open, the focus alone sends nothing (leaving a field and taps do, as before).
    await page.evaluate(async () => {
      window.__ed._back();
      await window.__ed.updateComplete;
      window.__sent = [];
      window.__ed._update({ ...window.__ed._config, name: 'Home' });
      window.__dialog
        .querySelector('button')
        .dispatchEvent(new FocusEvent('focusin', { bubbles: true, composed: true }));
    });
    assert.deepEqual(await page.evaluate(() => window.__sent.length), 0);
    assert.deepEqual(errors, []);
    await page.close();
  },
);

test(
  'the card picker lists the card as floor3d-card mod, and not when another card defined floor3d-card first',
  { timeout: TIMEOUT },
  async () => {
    const { page, errors } = await open(house());
    const entries = await page.evaluate(() => (window.customCards || []).filter((c) => c.type === 'floor3d-card'));
    assert.deepEqual(
      entries.map((c) => [c.name, c.preview]),
      [['floor3d-card mod', true]],
    );
    assert.deepEqual(errors, []);
    await page.close();
    // The original card, loaded first by another resource, with its own entry.
    const other = await browser.newPage();
    await other.addInitScript(() => {
      customElements.define(
        'floor3d-card',
        class extends HTMLElement {
          setConfig() {}
        },
      );
      window.customCards = [{ type: 'floor3d-card', name: 'Floor3d Card' }];
    });
    server.put('picker.json', house());
    server.put('picker-states.json', states());
    await other.goto(`${server.url}/test/index.html?cfg=picker.json&st=picker-states.json`);
    await until(other, () => window.__card, null, 'the test page creates the card');
    assert.deepEqual(await other.evaluate(() => window.customCards.map((c) => c.name)), ['Floor3d Card']);
    await other.close();
  },
);

test(
  '#28: a tap on the status box hides the levels above its objects, the camera comes from 65° above, and the levels come back at its end',
  { timeout: TIMEOUT },
  async () => {
    // basement.obj: the basement on level 0 (its stairs reach the ground floor), the house on level 1.
    const entities = [
      ...lamps(1), // lamp_1, under the ceiling of the ground floor: level 1
      {
        entity: 'binary_sensor.cellar',
        type3d: 'color',
        object_id: 'basement_stairs', // level 0
        colorcondition: [{ state: 'on', color: '#ff0000' }],
      },
    ];
    const { page, errors } = await open(
      house({ objfile: 'basement.obj', status_show: 'yes', entities }),
      states({ 'binary_sensor.cellar': { state: 'on', attributes: { device_class: 'door' } } }),
    );
    const levels = () => page.evaluate(() => window.__card._displaylevels.slice());
    const tap = (kind) =>
      page.evaluate((icon) => {
        const chips = [...window.__card.shadowRoot.querySelectorAll('.f3d-status .chip')];
        chips.find((c) => c.querySelector('ha-icon').getAttribute('icon') === icon).click();
      }, kind);
    // How many degrees above its target the camera is.
    const elevation = () =>
      page.evaluate(() => {
        const card = window.__card;
        const d = card._camera.position.clone().sub(card._controls.target);
        return Math.round((Math.asin(d.y / d.length()) * 180) / Math.PI);
      });
    assert.deepEqual(await levels(), [true, true]);
    // The open door of the basement: the house above it hides, the camera looks from high up.
    await tap('mdi:door-open');
    await flown(page);
    assert.deepEqual(await levels(), [true, false], 'only the basement');
    assert.ok((await elevation()) >= 64, 'from 65° above at least: ' + (await elevation()));
    // A second tap ends it: the levels as before.
    await tap('mdi:door-open');
    assert.deepEqual(await levels(), [true, true], 'the house again');
    // The basement, then the lamp of the ground floor: its level shows again, with the one under it.
    await tap('mdi:door-open');
    await flown(page);
    assert.deepEqual(await levels(), [true, false]);
    await tap('mdi:lightbulb-on');
    await flown(page);
    assert.deepEqual(await levels(), [true, true], 'a lamp of a level above: that level again');
    await tap('mdi:lightbulb-on');
    assert.deepEqual(await levels(), [true, true]);
    // Levels changed by hand meanwhile stay as they were set.
    await tap('mdi:door-open');
    await flown(page);
    await page.evaluate(() => window.__card._toggleVisibleLevel(0));
    await tap('mdi:door-open');
    assert.deepEqual(await levels(), [false, false], 'the choice made by hand stays');
    assert.deepEqual(errors, []);
    await page.close();
  },
);

test(
  'a hole in the ground over the basement when only the levels under it are shown, the ground around the house stays; it closes with the ground floor',
  { timeout: TIMEOUT },
  async () => {
    // A magenta ground, easy to tell from the model. basement.obj: the basement on level 0, under the
    // walls of the house (300-1100 x 400-1000), the house on level 1.
    const { page, errors } = await open(
      house({ objfile: 'basement.obj', ground: '#ff00ff', ground_floor_level: '270' }),
    );
    const magenta = ([r, g, b]) => r > 2 * g + 30 && b > 2 * g + 30;
    // The colour at a point of the model (x, y, z in cm), and where it is on the canvas.
    const colourAt = async (p) => {
      const [x, y] = await projected(page, p);
      const box = await page.evaluate(() => window.__card._renderer.domElement.getBoundingClientRect().toJSON());
      const fx = (x - box.left) / box.width;
      const fy = (y - box.top) / box.height;
      assert.ok(fx > 0 && fx < 1 && fy > 0 && fy < 1, 'on the canvas: ' + p.join(', '));
      return pixelAt(page, fx, fy);
    };
    const inside = [700, 270, 700]; // over the middle of the basement
    const outside = [150, 270, 700]; // the garden, west of the house
    await page.evaluate(() => window.__card._setVisibleLevel(0));
    assert.ok(!magenta(await colourAt(inside)), 'the basement through the hole: ' + (await colourAt(inside)));
    assert.ok(magenta(await colourAt(outside)), 'the ground around the house: ' + (await colourAt(outside)));
    // The rectangle: as wide and deep as the walls of the basement (800 x 600).
    const [x0, x1, z0, z1] = await page.evaluate(() =>
      window.__card._scene.getObjectByName('f3d_ground').userData.hole.map((v) => Math.round(v)),
    );
    assert.deepEqual([x1 - x0, z1 - z0], [800, 600]);
    // Its sides are earth, down to the floor of the basement: not the background between the top
    // of the walls of the basement and the ground.
    const earth = await page.evaluate(() => {
      const e = window.__card._scene.getObjectByName('f3d_ground_earth');
      return { visible: e.visible, size: e.scale.toArray().map(Math.round) };
    });
    assert.deepEqual(earth, { visible: true, size: [800, 271, 600] });
    // The ground floor again (its own lawn covers the ground of the card there): no hole.
    await page.evaluate(() => window.__card._setVisibleLevel(-1));
    assert.deepEqual(
      await page.evaluate(() => {
        const g = window.__card._scene.getObjectByName('f3d_ground');
        return [g.visible, g.userData.hole, g.material.clippingPlanes, g.getObjectByName('f3d_ground_earth').visible];
      }),
      [true, null, null, false],
    );
    assert.deepEqual(errors, []);
    await page.close();
  },
);

test(
  'an entity without object_id or with a group that does not exist: a warning, and the entities after it keep their objects',
  { timeout: TIMEOUT },
  async () => {
    const warnings = [];
    const red = [{ state: 'on', color: '#ff0000' }];
    const green = [{ state: 'on', color: '#00ff00' }];
    const { page, errors } = await open(
      house({
        // No object_groups: a <group> stopped the card ("object_groups is not iterable").
        entities: [
          { entity: 'light.lamp_1', type3d: 'light', light: { lumens: 300 } }, // no object_id
          { entity: 'light.lamp_2', type3d: 'color', object_id: 'table', colorcondition: red },
          { entity: 'light.lamp_3', type3d: 'hide', object_id: '<missing>', hide: { state: 'off' } },
          { entity: 'light.lamp_4', type3d: 'color', object_id: 'sofa', colorcondition: green },
        ],
      }),
      states(),
      (p) => p.on('console', (m) => ['warning', 'log'].includes(m.type()) && warnings.push(m.type() + ': ' + m.text())),
    );
    const result = await page.evaluate(() => ({
      objects: window.__card._object_ids.map((o) => o.objects.map((x) => x.object_id)),
      colours: ['table', 'sofa'].map(
        (n) => '#' + window.__card._scene.getObjectByName(n).material.color.getHexString(),
      ),
    }));
    assert.deepEqual(result.objects, [[], ['table'], [], ['sofa']], 'one entry per entity, in their order');
    assert.deepEqual(result.colours, ['#ff0000', '#00ff00'], 'each entity colours its own object');
    for (const w of ['entity light.lamp_1 has no object_id', 'entity light.lamp_3: no object group missing']) {
      assert.ok(warnings.includes('warning: floor3d-card: ' + w), warnings.join('\n'));
    }
    assert.ok(!warnings.some((w) => /ERROR|TypeError/.test(w)), 'no "ERROR" in the log, no error of the card');
    assert.deepEqual(errors, []);
    await page.close();
  },
);

test('show, shower and tracker entities follow their states', { timeout: TIMEOUT }, async () => {
  const { page, errors } = await open(
    house({
      entities: [
        { entity: 'light.lamp_1', type3d: 'show', object_id: 'sofa', show: { state: 'on' } },
        { entity: 'light.lamp_2', type3d: 'shower', object_id: 'table', shower: { count: 50 } },
        {
          entity: 'sensor.radar_x',
          type3d: 'tracker',
          object_id: 'floor_living',
          tracker: { sensor_y: 'sensor.radar_y', scale: 0.1 },
        },
      ],
    }),
    states({ 'sensor.radar_x': { state: '0', attributes: {} }, 'sensor.radar_y': { state: '0', attributes: {} } }),
  );
  const look = () =>
    page.evaluate(() => {
      const card = window.__card;
      return {
        sofa: card._scene.getObjectByName('sofa').visible,
        shower: card._showers._groups[1].visible,
        tracker: card._trackers._views[2].present,
      };
    });
  // A radar reports 0, 0 when nobody is there.
  assert.deepEqual(await look(), { sofa: true, shower: true, tracker: false });
  await page.evaluate(() => {
    window.__setState('light.lamp_1', 'off');
    window.__setState('light.lamp_2', 'off');
    window.__setState('sensor.radar_x', '1200');
    window.__setState('sensor.radar_y', '800');
  });
  assert.deepEqual(await look(), { sofa: false, shower: false, tracker: true });
  await page.evaluate(() => {
    window.__setState('light.lamp_1', 'on');
    window.__setState('light.lamp_2', 'on');
    window.__setState('sensor.radar_x', 'unavailable');
  });
  assert.deepEqual(await look(), { sofa: true, shower: true, tracker: false });
  assert.deepEqual(errors, []);
  await page.close();
});

test(
  'at a state change the objects already found are not searched in the whole model again',
  { timeout: TIMEOUT },
  async () => {
    const { page, errors } = await open(
      house({
        entities: [
          ...lamps(1),
          {
            entity: 'binary_sensor.door',
            type3d: 'door',
            object_id: 'wardrobe',
            door: { doortype: 'slide', side: 'left', percentage: 100 },
          },
          {
            entity: 'switch.a',
            type3d: 'color',
            object_id: 'table',
            colorcondition: [{ state: 'on', color: '#ff0000' }],
          },
          { entity: 'switch.b', type3d: 'hide', object_id: 'sofa', hide: { state: 'off' } },
        ],
      }),
      states({
        'binary_sensor.door': { state: 'off', attributes: {} },
        'switch.a': { state: 'off', attributes: {} },
        'switch.b': { state: 'on', attributes: {} },
      }),
    );
    // Every search of the scene by name from now on.
    await page.evaluate(() => {
      const scene = window.__card._scene;
      const search = scene.getObjectByName.bind(scene);
      window.__searches = [];
      scene.getObjectByName = (name) => {
        window.__searches.push(name);
        return search(name);
      };
    });
    const look = () =>
      page.evaluate(() => {
        const card = window.__card;
        return {
          lamp: card._scene.getObjectByName('lamp_1_light').intensity > 0,
          table: '#' + card._scene.getObjectByName('table').material.color.getHexString(),
          sofa: card._scene.getObjectByName('sofa').visible,
        };
      });
    await page.evaluate(() => {
      window.__setState('light.lamp_1', 'off');
      window.__setState('binary_sensor.door', 'on');
      window.__setState('switch.a', 'on');
      window.__setState('switch.b', 'off');
    });
    await still(page);
    const searches = await page.evaluate(() => window.__searches.splice(0));
    assert.deepEqual(searches, [], 'no search of the scene at the state changes');
    assert.deepEqual(await look(), { lamp: false, table: '#ff0000', sofa: false });
    await page.evaluate(() => {
      window.__setState('light.lamp_1', 'on');
      window.__setState('switch.a', 'off');
      window.__setState('switch.b', 'on');
    });
    const back = await look();
    assert.equal(back.lamp, true);
    assert.equal(back.sofa, true);
    assert.notEqual(back.table, '#ff0000');
    assert.deepEqual(errors, []);
    await page.close();
  },
);

// The camera and the point it looks at, in whole centimetres.
const cameraView = (page) =>
  page.evaluate(() => {
    const card = window.__card;
    return [...card._camera.position.toArray(), ...card._controls.target.toArray()].map(Math.round);
  });
const middleOf = async (page, name) => {
  const [min, max] = await worldBox(page, name);
  return min.map((v, i) => (v + max[i]) / 2);
};
const within = (a, b, cm) => a.every((v, i) => Math.abs(v - b[i]) <= cm);

test(
  '#28: the camera goes to an object from a side where nothing of the levels on show hides it',
  { timeout: TIMEOUT },
  async () => {
    const { page, errors } = await open(house({ entities: [tv] }));
    // The TV hangs on the inside of the north wall: looking from the north, the wall hides it.
    const screen = await middleOf(page, 'tv_screen');
    await page.evaluate((p) => {
      const card = window.__card;
      card._controls.target.set(p[0], p[1], p[2]);
      card._camera.position.set(p[0], p[1] + 100, p[2] - 800);
      card._controls.update();
      card._flyToObjects(['tv_screen']);
    }, screen);
    await flown(page);
    // What a tap on the middle of the screen finds first: the screen, not a wall.
    const first = await page.evaluate((p) => {
      const card = window.__card;
      const v = new card._camera.position.constructor(...p).project(card._camera);
      const r = card._renderer.domElement.getBoundingClientRect();
      const hits = card._getintersect(r.left + ((v.x + 1) / 2) * r.width, r.top + ((1 - v.y) / 2) * r.height);
      return hits.length ? hits[0].object.name : '';
    }, screen);
    assert.equal(first, 'tv_screen', 'the screen is seen: ' + first);
    assert.deepEqual(errors, []);
    await page.close();
  },
);

test(
  '#28: the status box shows its entities one at a time, then the view before comes back, unless the camera was moved',
  { timeout: TIMEOUT },
  async () => {
    // basement.obj: the basement on level 0, the house on level 1.
    const entities = [
      { entity: 'light.lamp_2', type3d: 'light', object_id: 'basement_stairs', light: { lumens: 300 } }, // level 0
      ...lamps(1), // lamp_1: level 1
    ];
    const { page, errors } = await open(house({ objfile: 'basement.obj', status_show: 'yes', entities }));
    const levels = () => page.evaluate(() => window.__card._displaylevels.slice());
    const tap = async () => {
      await page.evaluate(() =>
        [...window.__card.shadowRoot.querySelectorAll('.f3d-status .chip')]
          .find((c) => c.querySelector('ha-icon').getAttribute('icon') === 'mdi:lightbulb-on')
          .click(),
      );
      await flown(page);
    };
    const target = async () => (await cameraView(page)).slice(3);
    const before = await cameraView(page);
    assert.deepEqual(await levels(), [true, true]);
    await tap(); // both lamps
    assert.deepEqual(await levels(), [true, true]);
    await tap(); // the lamp of the basement: the house above it hides
    assert.deepEqual(await levels(), [true, false]);
    assert.ok(within(await target(), await middleOf(page, 'basement_stairs'), 2), 'on the lamp of the basement');
    await tap(); // the lamp of the ground floor: its level again
    assert.deepEqual(await levels(), [true, true]);
    assert.ok(within(await target(), await middleOf(page, 'lamp_1'), 2), 'on the lamp of the ground floor');
    await tap(); // the end: the view before, with its zoom
    assert.ok(within(await cameraView(page), before, 1), 'the view before: ' + (await cameraView(page)));
    assert.deepEqual(await levels(), [true, true]);
    assert.equal(await page.evaluate(() => window.__card._shownStatus), undefined);
    // Moved by hand during the tour, the camera stays where it was put.
    await tap();
    await tap();
    await tap();
    await page.evaluate(() => {
      const card = window.__card;
      card._camera.position.x += 150;
      card._controls.update();
    });
    const moved = await cameraView(page);
    await tap(); // the end
    assert.ok(within(await cameraView(page), moved, 1), 'the camera stays: ' + (await cameraView(page)));
    assert.deepEqual(errors, []);
    await page.close();
  },
);

// The opacity of the material of an object, and whether it is drawn see-through.
const wallLook = (page, name) =>
  page.evaluate((n) => {
    const m = window.__card._scene.getObjectByName(n).material;
    return [Math.round(m.opacity * 100) / 100, m.transparent];
  }, name);
const unfaded = (page) => until(page, () => !window.__card._walls.fading, null, 'the walls end fading');

test(
  'walls: fade: the walls between the camera and the rooms fade as the view turns, the others stay, and a tap goes through them',
  { timeout: TIMEOUT },
  async () => {
    // The test house: its walls are wall_north, wall_south_*, wall_west_*, wall_east_*, wall_inner_*,
    // all with one material; the camera looks from the south.
    const { page, errors } = await open(house({ walls: 'fade' }));
    await unfaded(page);
    assert.deepEqual(await wallLook(page, 'wall_south_end'), [0.15, true], 'the south wall, in the way, fades');
    assert.deepEqual(await wallLook(page, 'wall_north'), [1, false], 'the north wall stays');
    assert.deepEqual(await wallLook(page, 'wall_west_end'), [1, false], 'the side walls stay');
    assert.deepEqual(await wallLook(page, 'wardrobe'), [1, false], 'not a wall');
    // A tap on the faded wall reaches what is behind it.
    const first = await page.evaluate(async () => {
      const card = window.__card;
      const o = card._scene.getObjectByName('wall_south_end');
      const p = new card._camera.position.constructor();
      o.geometry.computeBoundingBox();
      o.geometry.boundingBox.getCenter(p).applyMatrix4(o.matrixWorld);
      const v = p.project(card._camera);
      const r = card._renderer.domElement.getBoundingClientRect();
      const hits = card._getintersect(r.left + ((v.x + 1) / 2) * r.width, r.top + ((1 - v.y) / 2) * r.height);
      return hits.length ? hits[0].object.name : '';
    });
    assert.ok(!first.startsWith('wall_south'), 'the tap goes through the faded wall: ' + first);
    // From the north: the north wall fades and the south one comes back.
    await page.evaluate(() => {
      const card = window.__card;
      card._camera.position.set(0, 1000, -850);
      card._controls.update();
    });
    await unfaded(page);
    assert.deepEqual(await wallLook(page, 'wall_north'), [0.15, true]);
    assert.deepEqual(await wallLook(page, 'wall_south_end'), [1, false]);
    assert.deepEqual(errors, []);
    await page.close();
  },
);

test(
  'walls: low: every wall is cut at walls_height above the floor of its level, the rest stays whole',
  { timeout: TIMEOUT },
  async () => {
    const { page, errors } = await open(house({ walls: 'low', walls_height: 120 }));
    const cut = (name) =>
      page.evaluate((n) => {
        const o = window.__card._scene.getObjectByName(n);
        const m = o.material;
        const planes = m.clippingPlanes || [];
        const floor = new o.position.constructor();
        o.geometry.computeBoundingBox();
        floor.copy(o.geometry.boundingBox.min).applyMatrix4(o.matrixWorld);
        return [planes.length, planes.length ? Math.round(planes[0].constant - floor.y) : null, m.side];
      }, name);
    assert.deepEqual(await cut('wall_north'), [1, 120, 2], 'cut 120 cm above the floor, its inside drawn');
    assert.deepEqual(await cut('wall_south_end'), [1, 120, 2]);
    assert.deepEqual(await cut('wardrobe'), [0, null, 0], 'not a wall: whole');
    assert.deepEqual(errors, []);
    await page.close();
  },
);

test('the menus of views and maps have a name, as browsers ask of every form field', { timeout: TIMEOUT }, async () => {
  const { page, errors } = await open(
    house({
      rooms: [{ name: 'Living', object_id: 'floor_living', temperature: 'sensor.t_living' }],
      zoom_areas: [
        { zoom: 'Living', camera_position: { x: -200, y: 500, z: 300 }, camera_target: { x: -200, y: 0, z: 0 } },
      ],
    }),
  );
  const fields = await page.evaluate(() =>
    [...window.__card.shadowRoot.querySelectorAll('select, input, textarea')].map((f) => [
      f.getAttribute('name'),
      !!f.getAttribute('aria-label'),
    ]),
  );
  assert.deepEqual(fields, [
    ['f3d-views', true],
    ['f3d-map', true],
  ]);
  assert.deepEqual(errors, []);
  await page.close();
});

// --- Wall tablets ------------------------------------------------------------------------------

test(
  'kiosk: no header, menus or buttons; the tour goes through the views, stops at a touch and goes on kiosk_idle seconds later',
  { timeout: TIMEOUT },
  async () => {
    const view = (zoom, x) => ({ zoom, camera_position: { x, y: 500, z: 300 }, camera_target: { x, y: 0, z: 0 } });
    const { page, errors } = await open(
      house({
        objfile: 'levels.obj',
        name: 'Home',
        header: 'yes',
        hideLevelsMenu: 'no',
        rooms: [{ name: 'Living', object_id: 'floor_living', temperature: 'sensor.t_living' }],
        zoom_areas: [view('Living', -200), view('Bedroom', 200)],
        kiosk: 'yes',
        kiosk_tour: 1,
        kiosk_idle: 2,
      }),
    );
    const shown = await page.evaluate(() => {
      const card = window.__card;
      return {
        header: card._card.header,
        menus: card._zoommenu.querySelectorAll('select, button').length,
        bars: card._levelbar.querySelectorAll('*').length + card._zoombar.querySelectorAll('*').length,
      };
    });
    assert.deepEqual(shown, { header: '', menus: 0, bars: 0 }, 'no header, views and map menus, levels bar');
    // The views the tour flies to, from a new start.
    await page.evaluate(() => {
      const card = window.__card;
      window.__views = [];
      const go = card._goToView.bind(card);
      card._goToView = (index, animate) => {
        window.__views.push(index);
        go(index, animate);
      };
      card._kiosk.start();
    });
    const views = () => page.evaluate(() => window.__views.slice());
    await until(page, () => window.__views.length >= 4, null, 'the tour goes on', 20000);
    assert.deepEqual((await views()).slice(0, 4), [0, 1, -1, 0], 'initial view, the zoom areas, again');
    // A touch on the model (OrbitControls start): no tour until 2 seconds later, then the initial view.
    const touched = await page.evaluate(() => {
      window.__card._controls.dispatchEvent({ type: 'start' });
      return window.__views.length;
    });
    await page.waitForTimeout(1500);
    assert.equal((await views()).length, touched, 'stopped after the touch');
    await until(page, (n) => window.__views.length > n + 1, touched, 'the tour goes on after kiosk_idle', 20000);
    assert.deepEqual((await views()).slice(touched, touched + 2), [-1, 0], 'back to the initial view, then on');
    // A tap on a box or a marker counts too, though they keep it from the model.
    const tapped = await page.evaluate(() => {
      const card = window.__card;
      card._zoommenu.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, composed: true }));
      return window.__views.length;
    });
    await page.waitForTimeout(1500);
    assert.equal((await views()).length, tapped, 'stopped after a tap on the card');
    assert.deepEqual(errors, []);
    await page.close();
  },
);

test(
  'quality: low draws at pixel ratio 1 with 4 lamp shadows and a smaller sun map; auto on a weak device; max_shadows',
  { timeout: TIMEOUT },
  async () => {
    // A screen of pixel ratio 2, and the memory a browser tells (Chromium: deviceMemory).
    const screen =
      (memory = 8) =>
      async (page) => {
        const cdp = await page.context().newCDPSession(page);
        await cdp.send('Emulation.setDeviceMetricsOverride', {
          width: 900,
          height: 700,
          deviceScaleFactor: 2,
          mobile: false,
        });
        await page.addInitScript((m) => Object.defineProperty(navigator, 'deviceMemory', { get: () => m }), memory);
      };
    const look = (page) =>
      page.evaluate(() => {
        const card = window.__card;
        return {
          ratio: card._renderer.getPixelRatio(),
          sunMap: card._env.sun.shadow.mapSize.x,
          budget: card._shadowStatus.budget,
          casting: card._shadowLights.filter((l) => l.castShadow).length,
        };
      });
    const config = (extra) => house({ entities: lamps(8), ...extra });

    let { page, errors } = await open(config({}), states(), screen());
    const s = await shadowState(page);
    let q = await look(page);
    assert.deepEqual(q, { ratio: 2, sunMap: 2048, budget: s.status.budget, casting: Math.min(9, s.status.budget) });
    assert.equal(s.status.budget, expectedLimit(s), 'high: as many as the GPU takes');
    assert.deepEqual(errors, []);
    await page.close();

    ({ page, errors } = await open(config({ quality: 'low' }), states(), screen()));
    assert.deepEqual(await look(page), { ratio: 1, sunMap: 1024, budget: 5, casting: 5 }, 'the sun and 4 lamps');
    assert.ok((await brightness(page)) > 0.03, 'the model is drawn');
    assert.deepEqual(errors, []);
    await page.close();

    ({ page, errors } = await open(config({ quality: 'auto' }), states(), screen(2)));
    q = await look(page);
    assert.equal(q.ratio, 1, 'auto with 2 GB: low');
    assert.equal(q.budget, 5);
    await page.close();
    ({ page, errors } = await open(config({ quality: 'auto' }), states(), screen(8)));
    assert.equal((await look(page)).ratio, 2, 'auto with 8 GB: high');
    await page.close();

    ({ page, errors } = await open(
      config({ quality: 'low', max_shadows: 2, max_pixel_ratio: 1.5 }),
      states(),
      screen(),
    ));
    q = await look(page);
    assert.equal(q.ratio, 1.5, 'max_pixel_ratio wins');
    assert.equal(q.budget, 3, 'the sun and max_shadows lamps');
    assert.equal(q.casting, 3);
    assert.deepEqual(errors, []);
    await page.close();
  },
);

test(
  'color with color.light: the objects take the colour of the light while it is on, glowing with its brightness',
  { timeout: TIMEOUT },
  async () => {
    const { page, errors } = await open(
      house({
        entities: [
          {
            entity: 'light.led',
            type3d: 'color',
            object_id: 'sofa',
            color: { light: 'yes', glow: 2 },
            colorcondition: [{ state: 'unavailable', color: '0,0,255' }],
          },
        ],
      }),
      states({ 'light.led': { state: 'on', attributes: { brightness: 255, rgb_color: [255, 0, 0] } } }),
    );
    const sofa = () =>
      page.evaluate(() => {
        const card = window.__card;
        const m = card._scene.getObjectByName('sofa').material;
        const hex = (c) => '#' + c.getHexString();
        return {
          initial: m === card._initialmaterial[0][0],
          color: hex(m.color),
          emissive: hex(m.emissive),
          glow: Math.round(m.emissiveIntensity * 100) / 100,
        };
      });
    assert.deepEqual(await sofa(), { initial: false, color: '#ff0000', emissive: '#ff0000', glow: 2 });
    // A new colour and half the brightness, the state still on.
    await page.evaluate(() => window.__setState('light.led', 'on', { brightness: 128, rgb_color: [0, 255, 0] }));
    assert.deepEqual(await sofa(), { initial: false, color: '#00ff00', emissive: '#00ff00', glow: 1 });
    // A colour of a state comes first, without the glow.
    await page.evaluate(() => window.__setState('light.led', 'unavailable', {}, true));
    const blue = await sofa();
    assert.equal(blue.color, '#0000ff');
    assert.equal(blue.emissive, '#000000', 'the glow of the material of the model');
    // Off: the material of the model.
    await page.evaluate(() => window.__setState('light.led', 'off', {}, true));
    assert.equal((await sofa()).initial, true);
    assert.deepEqual(errors, []);
    await page.close();
  },
);

test(
  '#48: a tap goes through a hidden object and one you see through; the picker of the editor picks the second',
  { timeout: TIMEOUT },
  async () => {
    const { page, errors } = await open(
      house({
        entities: [tv, { entity: 'light.lamp_1', type3d: 'hide', object_id: 'wall_north', hide: { state: 'off' } }],
      }),
    );
    // The TV hangs on the inside of the north wall: from the north, the wall is in front of it (and the
    // back of the TV behind it).
    const screen = await middleOf(page, 'tv_screen');
    const first = (glass = false) =>
      page.evaluate(
        ([p, glass]) => {
          const card = window.__card;
          card._controls.target.set(p[0], p[1], p[2]);
          card._camera.position.set(p[0], p[1] + 100, p[2] - 800);
          card._controls.update();
          card._camera.updateMatrixWorld();
          const v = new card._camera.position.constructor(...p).project(card._camera);
          const r = card._renderer.domElement.getBoundingClientRect();
          const x = r.left + ((v.x + 1) / 2) * r.width;
          const y = r.top + ((1 - v.y) / 2) * r.height;
          const hits = card._getintersect(x, y, glass);
          return hits.length ? hits[0].object.name : '';
        },
        [screen, glass],
      );
    assert.equal(await first(), 'wall_north', 'the wall shown is in the way');
    await page.evaluate(() => window.__setState('light.lamp_1', 'off'));
    assert.equal(await page.evaluate(() => window.__card._scene.getObjectByName('wall_north').visible), false);
    assert.match(await first(), /^tv_/, 'the hidden wall lets the tap through to the TV');
    // Shown again, but almost transparent (glass): a tap goes through, the picker stops on it.
    await page.evaluate(() => {
      window.__setState('light.lamp_1', 'on');
      const wall = window.__card._scene.getObjectByName('wall_north');
      wall.material = wall.material.clone();
      wall.material.transparent = true;
      wall.material.opacity = 0.3;
    });
    assert.equal(await page.evaluate(() => window.__card._scene.getObjectByName('wall_north').visible), true);
    assert.match(await first(), /^tv_/, 'a tap goes through the glass to the TV');
    assert.equal(await first(true), 'wall_north', 'the picker picks the glass');
    assert.deepEqual(errors, []);
    await page.close();
  },
);

test(
  'color: a colorcondition with glow makes the objects glow in its colour, and without glow they do not',
  { timeout: TIMEOUT },
  async () => {
    const { page, errors } = await open(
      house({
        entities: [
          {
            entity: 'media_player.tv',
            type3d: 'color',
            object_id: 'sofa',
            colorcondition: [
              { state: 'on', color: '#4FC3F7', glow: 2.5 },
              { state: 'idle', color: '255,0,0' },
            ],
          },
        ],
      }),
      states({ 'media_player.tv': { state: 'on', attributes: {} } }),
    );
    const sofa = () =>
      page.evaluate(() => {
        const card = window.__card;
        const m = card._scene.getObjectByName('sofa').material;
        const hex = (c) => '#' + c.getHexString();
        return {
          initial: m === card._initialmaterial[0][0],
          color: hex(m.color),
          emissive: hex(m.emissive),
          glow: Math.round(m.emissiveIntensity * 100) / 100,
        };
      });
    assert.deepEqual(await sofa(), { initial: false, color: '#4fc3f7', emissive: '#4fc3f7', glow: 2.5 });
    // A condition without glow: only the colour, with the glow of the material of the model.
    await page.evaluate(() => window.__setState('media_player.tv', 'idle'));
    const red = await sofa();
    assert.equal(red.color, '#ff0000');
    assert.equal(red.emissive, '#000000');
    await page.evaluate(() => window.__setState('media_player.tv', 'off'));
    assert.equal((await sofa()).initial, true);
    assert.deepEqual(errors, []);
    await page.close();
  },
);

test(
  'a tracker with a model: it takes the place of the pin, fades, turns to sensor_heading the shorter way; a model that does not load gives the pin back',
  { timeout: TIMEOUT },
  async () => {
    const tracker = (extra) => ({
      entity: 'sensor.robot_x',
      type3d: 'tracker',
      object_id: 'floor_living',
      tracker: { sensor_y: 'sensor.robot_y', sensor_heading: 'sensor.robot_heading', scale: 0.1, ...extra },
    });
    const warnings = [];
    const { page, errors } = await open(
      house({
        entities: [
          // A model of its own (the GLB house, small), relative to path; another one compressed with
          // Draco, from an address of its own; one that doesn't exist.
          tracker({ model: 'home.glb', model_scale: 0.02, flip_y: true, sensor_rotation: 10 }),
          tracker({ model: '/local/floor3d/draco.glb', model_scale: 0.02, model_rotation: 90 }),
          tracker({ model: 'missing.glb' }),
        ],
      }),
      states({
        'sensor.robot_x': { state: '0', attributes: {} },
        'sensor.robot_y': { state: '0', attributes: {} },
        'sensor.robot_heading': { state: '30', attributes: {} },
      }),
      (page) => page.on('console', (m) => m.type() === 'warning' && warnings.push(m.text())),
    );
    const views = () =>
      page.evaluate(() =>
        window.__card._trackers._views.map((tv) => {
          const meshes = [];
          tv.pivot.traverse((o) => o.isMesh && meshes.push(o));
          return {
            pin: meshes.some((m) => m.geometry.type === 'SphereGeometry' && m.visible),
            model: meshes.some((m) => m.geometry.type !== 'SphereGeometry' && m.geometry.type !== 'CylinderGeometry'),
            yaw: Math.round((tv.yaw * 180) / Math.PI),
            target: Math.round((tv.yawTarget * 180) / Math.PI),
            turn: tv.pivot.children[tv.pivot.children.length - 1].rotation.y,
            opacity: tv.opacity,
            materials: tv.materials.map(([m, full]) => [m.transparent, m.opacity, full]),
            visible: tv.group.visible,
          };
        }),
      );
    await eventually(async () => {
      const v = await views();
      return v[0].model && v[1].model && v[2].pin;
    }, 'the models load, the missing one gives the pin back');
    assert.ok(
      warnings.some((w) => w.includes('cannot load the tracker model') && w.includes('missing.glb')),
      warnings.join('\n'),
    );
    let v = await views();
    assert.equal(v[0].pin, false, 'the pin is gone');
    assert.ok(Math.abs(v[1].turn - Math.PI / 2) < 1e-6 || Math.abs(v[1].turn + Math.PI / 2) < 1e-6, 'model_rotation');
    // Nobody there yet (0, 0): invisible, every material at 0.
    assert.ok(
      v.every((t) => !t.visible && t.materials.every(([transparent, opacity]) => transparent && opacity === 0)),
    );
    // The robot shows up: it faces its heading at once, flip_y and sensor_rotation as the position.
    await page.evaluate(() => {
      window.__setState('sensor.robot_x', '1200');
      window.__setState('sensor.robot_y', '800');
    });
    await until(page, () => window.__card._trackers._views.every((tv) => tv.opacity === 1), null, 'they fade in');
    v = await views();
    assert.equal(v[0].target, 20, 'flip_y: -30, then +10: three.js -(-20)');
    assert.equal(v[0].yaw, 20);
    assert.equal(v[1].target, -30);
    assert.ok(
      v[0].materials.every(([t, opacity, full]) => t && Math.abs(opacity - full) < 1e-6),
      'full opacity',
    );
    // From 30 to 170 and then to -170: the shorter way, through 180 and not back through 0.
    await page.evaluate(() => window.__setState('sensor.robot_heading', '170'));
    await until(
      page,
      () => window.__card._trackers._views[1].yaw === window.__card._trackers._views[1].yawTarget,
      null,
      'turned',
    );
    const path = await page.evaluate(async () => {
      const tv = window.__card._trackers._views[1];
      window.__setState('sensor.robot_heading', '-170');
      const seen = [];
      while (tv.yaw !== tv.yawTarget) {
        seen.push(tv.yaw);
        await new Promise((r) => setTimeout(r, 20));
      }
      return seen.map((y) => Math.round((y * 180) / Math.PI));
    });
    assert.ok(path.length > 1, 'it turns smoothly: ' + path);
    assert.ok(
      path.every((d) => Math.abs(d) >= 165),
      'the shorter way, through 180: ' + path,
    );
    // The missing model: the 404 of its file, and nothing else.
    assert.deepEqual(
      errors.filter((e) => !/404/.test(e)),
      [],
    );
    await page.close();
  },
);

// A PNG of 4 x 4 pixels of one colour, as a data address (the pictures of image.overrides are in the
// configuration, written before the page opens).
const solidPng = (r, g, b) => {
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(zlib.crc32(body), 8 + data.length);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(4, 0);
  header.writeUInt32BE(4, 4);
  header[8] = 8; // bits
  header[9] = 2; // RGB
  const rows = Buffer.concat(
    Array.from({ length: 4 }, () => Buffer.from([0, ...[].concat(...Array(4).fill([r, g, b]))])),
  );
  return (
    'data:image/png;base64,' +
    Buffer.concat([
      Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
      chunk('IHDR', header),
      chunk('IDAT', zlib.deflateSync(rows)),
      chunk('IEND', Buffer.alloc(0)),
    ]).toString('base64')
  );
};

test(
  'image.overrides: the picture of the first row whose entity is in its state, also with the screen entity off',
  { timeout: TIMEOUT },
  async () => {
    const screen = {
      entity: 'media_player.tv',
      type3d: 'image',
      object_id: 'tv_screen',
      image: {
        lumens: 2,
        overrides: [
          { entity: 'light.lamp_1', state: 'on', picture: solidPng(255, 0, 0) },
          { entity: 'light.lamp_2', state: 'on', picture: solidPng(0, 255, 0) },
        ],
      },
    };
    const { page, errors } = await open(
      house({ entities: [screen] }),
      states({
        'media_player.tv': { state: 'off', attributes: {} },
        'light.lamp_1': { state: 'off', attributes: {} },
        'light.lamp_2': { state: 'off', attributes: {} },
      }),
    );
    const colour = (name) => {
      const map = window.__card._scene.getObjectByName(name).material.map;
      if (!map || !map.image || !map.image.width) return 'dark';
      const c = document.createElement('canvas');
      c.width = c.height = 1;
      c.getContext('2d').drawImage(map.image, map.image.width / 2, map.image.height / 2, 1, 1, 0, 0, 1, 1);
      const d = c.getContext('2d').getImageData(0, 0, 1, 1).data;
      return d[0] > 200 && d[1] < 60 ? 'red' : d[1] > 200 && d[0] < 60 ? 'green' : d[2] > 200 ? 'blue' : '?';
    };
    const shows = (expected, message) =>
      until(
        page,
        ([fn, expected]) => new Function('return ' + fn)()('tv_screen') === expected,
        [colour.toString(), expected],
        message,
      );
    assert.equal(await page.evaluate(colour, 'tv_screen'), 'dark', 'nothing matches, the TV is off');
    await page.evaluate(() => window.__setState('light.lamp_2', 'on'));
    await shows('green', 'the second row, with the TV off');
    await page.evaluate(() => window.__setState('light.lamp_1', 'on'));
    await shows('red', 'the first row comes first');
    // The TV plays something: the picture of the row still comes first.
    const blue = solidPng(0, 0, 255);
    await page.evaluate((blue) => window.__setState('media_player.tv', 'playing', { entity_picture: blue }), blue);
    await page.waitForTimeout(300);
    assert.equal(await page.evaluate(colour, 'tv_screen'), 'red');
    // No row matches: the picture of the TV, then dark when it is off.
    await page.evaluate(() => {
      window.__setState('light.lamp_1', 'off');
      window.__setState('light.lamp_2', 'off');
    });
    await shows('blue', 'the picture of the TV again');
    await page.evaluate(() => window.__setState('media_player.tv', 'off'));
    await shows('dark', 'the TV off, no row');
    assert.deepEqual(errors, []);
    await page.close();
  },
);

test(
  'a lost WebGL context: the card draws again when it comes back, and is built again when it does not',
  { timeout: TIMEOUT },
  async () => {
    const lose = (page, restore) =>
      page.evaluate((restore) => {
        const ext = window.__card._renderer.getContext().getExtension('WEBGL_lose_context');
        ext.loseContext();
        if (restore) setTimeout(() => ext.restoreContext(), 50);
      }, restore);
    const rebuilt = (page, message) =>
      until(
        page,
        () => window.__card._modelready && window.__card._renderer !== window.__old && window.__card._renderer,
        null,
        message,
        60000,
      );

    // The context comes back by itself: the same renderer draws again, nothing is built again.
    let { page, errors } = await open(house({ entities: lamps(4) }));
    await page.evaluate(() => (window.__old = window.__card._renderer));
    await lose(page, true);
    await until(page, () => !window.__card._renderer.getContext().isContextLost(), null, 'the context comes back');
    assert.ok((await brightness(page)) > 0.03, 'the model is drawn again');
    assert.equal(await page.evaluate(() => window.__card._renderer === window.__old), true, 'the same renderer');
    assert.equal(await page.evaluate(() => window.__card._contextLost), false);
    assert.deepEqual(errors, []);

    // It doesn't come back: after a few seconds the card is built again, with the camera and the
    // levels where they were, and the model is drawn.
    await page.evaluate(() => {
      const card = window.__card;
      card._contextWaitMs = 500;
      card._camera.position.set(300, 700, 500);
      card._controls.target.set(10, 20, 30);
      card._controls.update();
      window.__before = [...card._camera.position.toArray(), ...card._controls.target.toArray()];
    });
    await lose(page, false);
    await rebuilt(page, 'the card is built again');
    assert.ok((await brightness(page)) > 0.03, 'the model is drawn after the rebuild');
    const after = await page.evaluate(() => [
      ...window.__card._camera.position.toArray(),
      ...window.__card._controls.target.toArray(),
    ]);
    const before = await page.evaluate(() => window.__before);
    after.forEach((n, k) => assert.ok(Math.abs(n - before[k]) < 1, 'the camera stays: ' + after + ' / ' + before));
    assert.equal(await page.evaluate(() => window.__card._renderer.getContext().isContextLost()), false);
    assert.deepEqual(errors, []);

    // The card shown again (the page in the foreground, a card back in view) with the context lost: no
    // waiting for the end of the time.
    await page.evaluate(() => {
      window.__card._contextWaitMs = 600000;
      window.__old = window.__card._renderer;
    });
    await lose(page, false);
    await until(page, () => window.__card._contextLost, null, 'the loss is seen');
    await page.waitForTimeout(300);
    assert.equal(await page.evaluate(() => window.__card._renderer === window.__old), true, 'still waiting');
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await rebuilt(page, 'the card is built again when the page is shown');
    assert.ok((await brightness(page)) > 0.03, 'the model is drawn');

    // A device that loses it all the time: at most 3 rebuilds in a minute, then it stops.
    await page.evaluate(() => {
      window.__card._contextWaitMs = 0;
      window.__card._contextWindowMs = 600000; // a slow computer can't make the first one go out of the window
    });
    await page.evaluate(() => (window.__old = window.__card._renderer));
    await lose(page, false);
    await rebuilt(page, 'the third rebuild');
    assert.equal(await page.evaluate(() => window.__card._contextRebuilds.length), 3);
    await page.evaluate(() => (window.__old = window.__card._renderer));
    await lose(page, false);
    await page.waitForTimeout(1500);
    assert.equal(await page.evaluate(() => window.__card._renderer === window.__old), true, 'no fourth rebuild');
    assert.equal(await page.evaluate(() => window.__card._contextRebuilds.length), 3);
    assert.deepEqual(errors, []);
    await page.close();
  },
);

test(
  'a WebGL context given back keeps the roof of the sun (sun_roof): no sun from above',
  { timeout: TIMEOUT },
  async () => {
    for (const hide_small_objects of ['no', 'yes']) {
      const { page, errors } = await open(house({ entities: lamps(1), show_performance: 'yes', hide_small_objects }));
      const before = await brightness(page);
      await page.waitForFunction(() => window.__card.shadowRoot.querySelector('.f3d-performance [data-key=shadows]'));
      const shadows = () =>
        page.evaluate(() => window.__card.shadowRoot.querySelector('.f3d-performance [data-key=shadows]').textContent);
      assert.equal(await shadows(), '1 lamp + sun');
      for (let k = 0; k < 2; k++) {
        await page.evaluate(async () => {
          const canvas = window.__card._renderer.domElement;
          const back = new Promise((r) => canvas.addEventListener('webglcontextrestored', r, { once: true }));
          const lose = window.__card._renderer.getContext().getExtension('WEBGL_lose_context');
          lose.loseContext();
          await new Promise((r) => setTimeout(r, 100));
          lose.restoreContext();
          await back;
        });
        const after = await brightness(page);
        assert.ok(Math.abs(after - before) < 0.005, `the same light: ${before}, then ${after}`);
      }
      // The roof is what keeps the sun out here: without it the house is brighter.
      await page.evaluate(() => {
        const card = window.__card;
        card._env._sunRoof.forEach((roof) => roof.geometry.scale(0.001, 1, 0.001));
        card._invalidateShadows();
      });
      assert.ok((await brightness(page)) > before + 0.01, 'without the roof');
      assert.deepEqual(errors, []);
      await page.close();
    }
  },
);

test(
  'max_fps: the loop draws at most that many frames per second and what moves keeps its speed; quality: low is 30',
  { timeout: TIMEOUT },
  async () => {
    const fan = {
      entity: 'light.lamp_1',
      type3d: 'rotate',
      object_id: 'table',
      rotate: { axis: 'y', round_per_second: 0.25, ramp: 0 },
    };
    // Frames drawn per second and the turn of the fan per second (up to the last frame of the loop), over
    // a second. A page is slow in its first seconds (a frame of more than 0.1 s counts for 0.1 s, see
    // _animationLoop, and the fan turns slower than it should): it measures again until the fan turns at
    // its speed, or the time is up.
    const measure = (page, speed) =>
      page.evaluate(async (speed) => {
        const card = window.__card;
        const table = card._scene.getObjectByName('table');
        const frames = () => card._renderer.info.render.frame;
        let result;
        for (const start = performance.now(); performance.now() - start < 30000;) {
          const t0 = performance.now();
          const f0 = frames();
          const a0 = table.rotation.y;
          const l0 = card._lastFrameTime; // the angle is the one of the last frame the loop took
          await new Promise((r) => setTimeout(r, 1000));
          const seconds = (performance.now() - t0) / 1000;
          result = {
            fps: (frames() - f0) / seconds,
            turn: (table.rotation.y - a0) / ((card._lastFrameTime - l0) / 1000),
            ms: card._frameMs,
          };
          if (Math.abs(result.turn - speed) < speed * 0.05) break;
        }
        return result;
      }, speed);
    const speed = 2 * Math.PI * 0.25; // radians per second
    const run = async (extra) => {
      const { page, errors } = await open(house({ shadow: 'no', sun: 'no', entities: [fan], ...extra }));
      await until(page, () => window.__card._to_animate, null, 'the fan turns');
      const result = await measure(page, speed);
      assert.deepEqual(errors, []);
      await page.close();
      return result;
    };

    const free = await run({});
    assert.equal(free.ms, 0, 'no limit as before');
    assert.ok(Math.abs(free.turn - speed) < speed * 0.08, 'the fan turns at its speed: ' + free.turn);

    const limited = await run({ max_fps: 30 });
    assert.ok(Math.abs(limited.ms - 1000 / 30) < 1e-6);
    assert.ok(
      limited.fps > Math.min(24, free.fps * 0.7) && limited.fps < 33,
      'about 30 frames a second: ' + limited.fps,
    );
    assert.ok(Math.abs(limited.turn - speed) < speed * 0.08, 'the same speed with the limit: ' + limited.turn);
    assert.ok(Math.abs(limited.turn - free.turn) < speed * 0.1, 'as without it');

    const slow = await run({ max_fps: 10 });
    assert.ok(slow.fps > 7 && slow.fps < 11, 'a lower limit: ' + slow.fps);
    assert.ok(Math.abs(slow.turn - speed) < speed * 0.1, 'and the same speed: ' + slow.turn);

    // quality: low is 30 when max_fps is not set, and max_fps wins over it.
    const low = await run({ quality: 'low' });
    assert.ok(Math.abs(low.ms - 1000 / 30) < 1e-6, 'quality low: 30');
    assert.ok(low.fps > 24 && low.fps < 33, 'quality low draws about 30 frames a second: ' + low.fps);
    assert.ok(Math.abs((await run({ quality: 'low', max_fps: 15 })).ms - 1000 / 15) < 1e-6, 'max_fps wins');
    assert.equal((await run({ quality: 'low', max_fps: 120 })).ms, 1000 / 120, 'also above the profile');
  },
);

test(
  'tap_action, hold_action and double_tap_action go to Home Assistant as hass-action; action, long_press_action and gesture do what they did',
  { timeout: TIMEOUT },
  async () => {
    const tapAction = { action: 'toggle' };
    const holdAction = { action: 'navigate', navigation_path: '/lovelace/kitchen' };
    const doubleAction = {
      action: 'perform-action',
      perform_action: 'light.turn_on',
      data: { brightness: 100 },
      target: { entity_id: 'light.lamp_1' },
    };
    const entities = [
      // The three of Home Assistant on the table.
      {
        entity: 'sensor.t_living',
        type3d: 'color',
        object_id: 'table',
        tap_action: tapAction,
        hold_action: holdAction,
        double_tap_action: doubleAction,
      },
      // Only a tap_action: it answers at once.
      { entity: 'light.lamp_2', type3d: 'color', object_id: 'bed', tap_action: { action: 'url', url_path: '/x' } },
      // Only a hold_action: a tap is still the action of the card.
      {
        entity: 'light.lamp_3',
        type3d: 'color',
        object_id: 'wardrobe',
        action: 'more-info',
        hold_action: { action: 'more-info' },
      },
      // What there was: action and long_press_action.
      {
        entity: 'sensor.t_living',
        type3d: 'color',
        object_id: 'sofa',
        action: 'more-info',
        long_press_action: 'more-info',
      },
      // A gesture as before, and one with data and target.
      {
        entity: 'script.night',
        type3d: 'gesture',
        object_id: 'floor_living',
        gesture: { domain: 'script', service: 'turn_on' },
      },
      {
        entity: 'script.day',
        type3d: 'gesture',
        object_id: 'floor_bed',
        gesture: {
          domain: 'script',
          service: 'turn_on',
          data: { variables: { mode: 'day' } },
          target: { area_id: 'kitchen' },
        },
      },
      // none: nothing happens, not even the action of the card.
      {
        entity: 'light.lamp_5',
        type3d: 'color',
        object_id: 'ground',
        action: 'more-info',
        tap_action: { action: 'none' },
      },
    ];
    const spots = {
      table: [510, 80, 650],
      bed: [950, 55, 550],
      wardrobe: [1050, 220, 880],
      sofa: [370, 50, 800],
      floor_living: [640, 6, 520],
      floor_bed: [760, 6, 500],
      ground: [100, 2, 100],
    };
    // A page with the events Home Assistant would get, and what each pointerup found already done.
    const watch = async (extra) => {
      const { page, errors } = await open(house({ entities, ...extra }));
      await page.evaluate(() => {
        const card = window.__card;
        window.__acts = [];
        window.__info = [];
        window.__up = [];
        card.addEventListener('hass-action', (e) => window.__acts.push(JSON.parse(JSON.stringify(e.detail))));
        card.addEventListener('hass-more-info', (e) => window.__info.push(e.detail.entityId));
        // After the card has handled it: the actions it had run by then.
        card._content.addEventListener('pointerup', () => window.__up.push(window.__acts.length));
      });
      return { page, errors };
    };
    const at = async (page, name) => {
      const [x, y] = await projected(page, spots[name]);
      const hit = await page.evaluate(([x, y]) => window.__card._getintersect(x, y)[0]?.object.name, [x, y]);
      assert.equal(hit, name, 'the tap lands on ' + name);
      return [x, y];
    };
    const seen = (page) => page.evaluate(() => ({ acts: window.__acts, info: window.__info, calls: window.__calls }));
    const reset = (page) =>
      page.evaluate(() => {
        window.__acts.length = window.__info.length = window.__up.length = window.__calls.length = 0;
      });
    const hold = async (page, [x, y]) => {
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.waitForTimeout(700);
      await page.mouse.up();
    };

    let { page, errors } = await watch({ click: 'yes' });
    const config = (...kinds) => ({
      entity: 'sensor.t_living',
      ...Object.fromEntries(kinds.map(([k, v]) => [k, v])),
    });
    const full = config(['tap_action', tapAction], ['hold_action', holdAction], ['double_tap_action', doubleAction]);

    // The table has a double_tap_action: a tap waits for a second one, then goes.
    let spot = await at(page, 'table');
    await page.mouse.click(...spot);
    assert.deepEqual(await page.evaluate(() => window.__up), [0], 'the tap waits');
    await until(page, () => window.__acts.length > 0, null, 'the tap goes');
    assert.deepEqual((await seen(page)).acts, [{ config: full, action: 'tap' }]);
    await reset(page);
    // Two taps: the double tap, and not the tap.
    await page.mouse.click(...spot);
    await page.mouse.click(...spot);
    await until(page, () => window.__acts.length > 0, null, 'the double tap goes');
    await page.waitForTimeout(400);
    assert.deepEqual((await seen(page)).acts, [{ config: full, action: 'double_tap' }], 'only the double tap');
    await reset(page);
    // A long press: the hold, and no tap after it.
    await hold(page, spot);
    await page.waitForTimeout(400);
    assert.deepEqual((await seen(page)).acts, [{ config: full, action: 'hold' }]);
    assert.deepEqual((await seen(page)).info, []);
    await reset(page);

    // The bed has only a tap_action: at once, and its config alone.
    spot = await at(page, 'bed');
    await page.mouse.click(...spot);
    assert.deepEqual(await page.evaluate(() => window.__up), [1], 'a tap without a double tap goes at once');
    assert.deepEqual((await seen(page)).acts, [
      { config: { entity: 'light.lamp_2', tap_action: { action: 'url', url_path: '/x' } }, action: 'tap' },
    ]);
    await reset(page);

    // The wardrobe: the tap is the action of the card, the long press is the hold_action.
    spot = await at(page, 'wardrobe');
    await page.mouse.click(...spot);
    assert.deepEqual(await seen(page), { acts: [], info: ['light.lamp_3'], calls: [] });
    await reset(page);
    await hold(page, spot);
    assert.deepEqual(await seen(page), {
      acts: [{ config: { entity: 'light.lamp_3', hold_action: { action: 'more-info' } }, action: 'hold' }],
      info: [],
      calls: [],
    });
    await reset(page);

    // The sofa, as in 2.14.0: more-info for a tap and for a long press, nothing for Home Assistant.
    spot = await at(page, 'sofa');
    await page.mouse.click(...spot);
    await hold(page, spot);
    assert.deepEqual(await seen(page), { acts: [], info: ['sensor.t_living', 'sensor.t_living'], calls: [] });
    await reset(page);

    // Gestures: the service with the entity alone, as before; with data and target.
    await page.mouse.click(...(await at(page, 'floor_living')));
    assert.deepEqual((await seen(page)).calls, [['script', 'turn_on', { entity_id: 'script.night' }]]);
    await reset(page);
    await page.mouse.click(...(await at(page, 'floor_bed')));
    assert.deepEqual((await seen(page)).calls, [
      ['script', 'turn_on', { entity_id: 'script.day', variables: { mode: 'day' } }, { area_id: 'kitchen' }],
    ]);
    await reset(page);

    // none: nothing, not even the action of the card.
    await page.mouse.click(...(await at(page, 'ground')));
    await page.waitForTimeout(400);
    assert.deepEqual(await seen(page), { acts: [], info: [], calls: [] });
    assert.deepEqual(errors, []);
    await page.close();

    // Without click: the new taps wait for click: yes. An object with a tap_action does nothing on a tap,
    // and a double click runs the action of its type, as in 2.14.0; the same for one without.
    ({ page, errors } = await watch({
      entities: [
        { entity: 'light.lamp_6', type3d: 'light', object_id: 'floor_bed', tap_action: { action: 'toggle' } },
        {
          entity: 'script.night',
          type3d: 'gesture',
          object_id: 'floor_living',
          gesture: { domain: 'script', service: 'turn_on' },
        },
      ],
    }));
    await page.mouse.click(...(await at(page, 'floor_bed')));
    await page.waitForTimeout(400);
    assert.deepEqual(await seen(page), { acts: [], info: [], calls: [] }, 'no tap_action without click');
    await page.mouse.dblclick(...(await at(page, 'floor_bed')));
    assert.deepEqual((await seen(page)).acts, [], 'no hass-action without click');
    assert.deepEqual((await seen(page)).calls, [['light', 'toggle', { entity_id: 'light.lamp_6' }]]);
    await reset(page);
    spot = await at(page, 'floor_living');
    await page.mouse.click(...spot);
    assert.deepEqual((await seen(page)).calls, [], 'a tap does nothing without click');
    await page.mouse.dblclick(...spot);
    assert.deepEqual((await seen(page)).calls, [['script', 'turn_on', { entity_id: 'script.night' }]]);
    assert.deepEqual(errors, []);
    await page.close();
  },
);

test(
  'card editor: the actions of an entity have the three selectors of Home Assistant, and a gesture its data and target',
  { timeout: TIMEOUT },
  async () => {
    const config = house({
      entities: [
        { entity: 'light.lamp_1', type3d: 'light', object_id: 'lamp_1', light: {}, action: 'more-info' },
        {
          entity: 'script.night',
          type3d: 'gesture',
          object_id: 'bed',
          gesture: { domain: 'script', service: 'turn_on' },
        },
      ],
    });
    const { page, errors } = await open(config);
    const seen = await page.evaluate(async () => {
      const card = window.__card;
      const ed = await card.constructor.getConfigElement();
      ed.hass = window.__hass();
      ed.setConfig(JSON.parse(JSON.stringify(card._config)));
      document.body.append(ed);
      await new Promise((r) => setTimeout(r, 200));
      ed._mode = 'ready';
      const fields = async (index) => {
        ed._view = { list: 'entities', index };
        await ed.updateComplete;
        const out = {};
        const walk = (form, s) =>
          s.forEach((x) =>
            x.schema ? walk(form, x.schema) : (out[x.name] = [Object.keys(x.selector || {})[0], form.computeLabel(x)]),
          );
        [...ed.shadowRoot.querySelectorAll('ha-form')].forEach((form) => walk(form, form.schema));
        return out;
      };
      const light = await fields(0);
      const gesture = await fields(1);
      // A tap_action chosen in the selector goes into the entity, as the YAML has it.
      ed._view = { list: 'entities', index: 0 };
      await ed.updateComplete;
      const form = [...ed.shadowRoot.querySelectorAll('ha-form')].find((f) =>
        JSON.stringify(f.schema).includes('tap_action'),
      );
      form.dispatchEvent(
        new CustomEvent('value-changed', {
          detail: {
            value: { ...form.data, tap_action: { action: 'navigate', navigation_path: '/x' }, hold_action: '' },
          },
        }),
      );
      return { light, gesture, entity: ed._config.entities[0] };
    });
    for (const name of ['tap_action', 'hold_action', 'double_tap_action'])
      assert.equal(seen.light[name][0], 'ui_action', name + ' is the selector of Home Assistant');
    assert.equal(seen.light.tap_action[1], 'Tap action');
    assert.equal(seen.light.action[1], 'Card action on tap', 'the card action keeps its field, with another name');
    assert.equal(seen.gesture.data[0], 'object');
    assert.equal(seen.gesture.target[0], 'target');
    assert.deepEqual(seen.entity.tap_action, { action: 'navigate', navigation_path: '/x' });
    assert.equal('hold_action' in seen.entity, false, 'an empty one is left out');
    assert.equal(seen.entity.action, 'more-info', 'the others stay');
    assert.deepEqual(errors, []);
    await page.close();
  },
);

test(
  'rerender while the model is still loading: the old load is dropped, one model and one set of lights',
  { timeout: TIMEOUT },
  async () => {
    for (const [files, reading] of [
      [{ objfile: 'home.obj', mtlfile: 'home.mtl' }, '_loadOBJ'],
      [{ objfile: 'home.glb', mtlfile: undefined }, '_loadGLB'],
    ]) {
      const { page, errors } = await open(house({ ...files, entities: lamps(3) }));
      await page.evaluate((reading) => {
        const card = window.__card;
        window.__loads = 0;
        const loaded = card._onLoaded3DModel.bind(card);
        card._onLoaded3DModel = (...args) => {
          window.__loads++;
          return loaded(...args);
        };
        // The reload button of the editor twice: the second comes when the first model is being read.
        const read = card[reading].bind(card);
        let again = true;
        card[reading] = (...args) => {
          if (again) {
            again = false;
            card.rerender();
          }
          return read(...args);
        };
        card.rerender();
      }, reading);
      await until(page, () => window.__card._modelready, null, 'the model is back', 60000);
      // What the old load would do comes at about the same time as the new one.
      await page.waitForTimeout(1500);
      const found = await page.evaluate(() => {
        const card = window.__card;
        let lights = 0;
        card._scene.traverse((o) => o.isPointLight && lights++);
        return {
          loads: window.__loads,
          tables: card._scene.getObjectsByProperty('name', 'table').length,
          lights,
          canvases: card._content.querySelectorAll('canvas').length,
        };
      });
      assert.deepEqual(found, { loads: 1, tables: 1, lights: 3, canvases: 1 }, files.objfile);
      assert.ok((await brightness(page)) > 0.03, 'the model is drawn');
      assert.deepEqual(errors, []);
      await page.close();
    }
  },
);

test(
  'card editor: the card actions of before are hidden while the action of Home Assistant that takes their place is set',
  { timeout: TIMEOUT },
  async () => {
    const config = house({
      entities: [
        { entity: 'light.lamp_1', type3d: 'light', object_id: 'lamp_1', light: {}, action: 'more-info' },
        {
          entity: 'light.lamp_2',
          type3d: 'light',
          object_id: 'lamp_2',
          light: {},
          action: 'more-info',
          tap_action: { action: 'toggle' },
        },
        {
          entity: 'light.lamp_3',
          type3d: 'light',
          object_id: 'lamp_3',
          light: {},
          long_press_action: 'more-info',
          hold_action: { action: 'none' },
        },
        {
          entity: 'light.lamp_4',
          type3d: 'light',
          object_id: 'lamp_4',
          light: {},
          tap_action: { action: 'more-info' },
          hold_action: { action: 'more-info' },
        },
      ],
    });
    const { page, errors } = await open(config);
    const seen = await page.evaluate(async () => {
      const card = window.__card;
      const ed = await card.constructor.getConfigElement();
      ed.hass = window.__hass();
      ed.setConfig(JSON.parse(JSON.stringify(card._config)));
      document.body.append(ed);
      await new Promise((r) => setTimeout(r, 200));
      ed._mode = 'ready';
      const names = async (index) => {
        ed._view = { list: 'entities', index };
        await ed.updateComplete;
        const out = [];
        const walk = (s) => s.forEach((x) => (x.schema ? walk(x.schema) : out.push(x.name)));
        [...ed.shadowRoot.querySelectorAll('ha-form')].forEach((form) => walk(form.schema));
        return out.filter((n) => /action/.test(n));
      };
      const all = [];
      for (let i = 0; i < 4; i++) all.push(await names(i));
      // Choosing a tap action in the editor makes the old field go away, clearing it brings it back.
      ed._view = { list: 'entities', index: 0 };
      await ed.updateComplete;
      const form = [...ed.shadowRoot.querySelectorAll('ha-form')].find((f) =>
        JSON.stringify(f.schema).includes('tap_action'),
      );
      form.dispatchEvent(
        new CustomEvent('value-changed', { detail: { value: { ...form.data, tap_action: { action: 'toggle' } } } }),
      );
      await ed.updateComplete;
      const chosen = await names(0);
      const kept = ed._config.entities[0].action;
      return { all, chosen, kept };
    });
    assert.deepEqual(seen.all[0], ['action', 'long_press_action', 'tap_action', 'hold_action', 'double_tap_action']);
    assert.deepEqual(seen.all[1], ['long_press_action', 'tap_action', 'hold_action', 'double_tap_action']);
    assert.deepEqual(seen.all[2], ['action', 'tap_action', 'hold_action', 'double_tap_action']);
    assert.deepEqual(seen.all[3], ['tap_action', 'hold_action', 'double_tap_action'], 'both gone');
    assert.deepEqual(seen.chosen, ['long_press_action', 'tap_action', 'hold_action', 'double_tap_action']);
    assert.equal(seen.kept, 'more-info', 'the value of the old field stays in the configuration');
    assert.deepEqual(errors, []);
    await page.close();
  },
);

test(
  'markers: tap_action, hold_action and double_tap_action go to Home Assistant as hass-action with click: yes; without them a tap opens the entity',
  { timeout: TIMEOUT },
  async () => {
    const tapAction = { action: 'toggle' };
    const holdAction = { action: 'navigate', navigation_path: '/lovelace/kitchen' };
    const doubleAction = { action: 'perform-action', perform_action: 'light.turn_on', data: { brightness: 100 } };
    const markers = [
      // The three of Home Assistant.
      {
        entity: 'light.lamp_1',
        position: [500, 150, 700],
        state: 'no',
        tap_action: tapAction,
        hold_action: holdAction,
        double_tap_action: doubleAction,
      },
      // Only a tap_action: at once.
      { entity: 'light.lamp_2', position: [900, 150, 500], state: 'no', tap_action: { action: 'url', url_path: '/x' } },
      // Only a hold_action: a tap still opens the entity.
      { entity: 'light.lamp_3', position: [300, 150, 300], state: 'no', hold_action: { action: 'more-info' } },
      // No action at all.
      { entity: 'light.lamp_4', position: [700, 150, 900], state: 'no' },
      // none: nothing happens.
      { entity: 'light.lamp_5', position: [100, 150, 800], state: 'no', tap_action: { action: 'none' } },
    ];
    const watch = async (extra) => {
      const { page, errors } = await open(house({ markers, ...extra }));
      await page.evaluate(() => {
        const card = window.__card;
        window.__acts = [];
        window.__info = [];
        card.addEventListener('hass-action', (e) => window.__acts.push(JSON.parse(JSON.stringify(e.detail))));
        card.addEventListener('hass-more-info', (e) => window.__info.push(e.detail.entityId));
      });
      return { page, errors };
    };
    const spots = (page) =>
      page.evaluate(() =>
        [...window.__card.shadowRoot.querySelectorAll('.f3d-marker')].map((el) => {
          const r = el.getBoundingClientRect();
          return [Math.round((r.left + r.right) / 2), Math.round((r.top + r.bottom) / 2)];
        }),
      );
    const seen = (page) => page.evaluate(() => ({ acts: window.__acts, info: window.__info }));
    const reset = (page) =>
      page.evaluate(() => {
        window.__acts.length = window.__info.length = 0;
      });
    const hold = async (page, [x, y]) => {
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.waitForTimeout(700);
      await page.mouse.up();
    };

    let { page, errors } = await watch({ click: 'yes' });
    const at = await spots(page);
    assert.equal(at.length, 5);
    const full = {
      entity: 'light.lamp_1',
      tap_action: tapAction,
      hold_action: holdAction,
      double_tap_action: doubleAction,
    };

    // A tap on the first waits for a second one, then goes as a tap.
    await page.mouse.click(...at[0]);
    assert.deepEqual(await seen(page), { acts: [], info: [] }, 'the tap waits');
    await until(page, () => window.__acts.length > 0, null, 'the tap goes');
    assert.deepEqual(await seen(page), { acts: [{ config: full, action: 'tap' }], info: [] });
    await reset(page);
    // Two taps: the double tap, and not the tap.
    await page.mouse.click(...at[0]);
    await page.mouse.click(...at[0]);
    await until(page, () => window.__acts.length > 0, null, 'the double tap goes');
    await page.waitForTimeout(400);
    assert.deepEqual(await seen(page), { acts: [{ config: full, action: 'double_tap' }], info: [] });
    await reset(page);
    // A long press: the hold, and no tap after it, not even opening the entity.
    await hold(page, at[0]);
    await page.waitForTimeout(400);
    assert.deepEqual(await seen(page), { acts: [{ config: full, action: 'hold' }], info: [] });
    await reset(page);

    // Only a tap_action: at once, with its own configuration alone.
    await page.mouse.click(...at[1]);
    assert.deepEqual(await seen(page), {
      acts: [{ config: { entity: 'light.lamp_2', tap_action: { action: 'url', url_path: '/x' } }, action: 'tap' }],
      info: [],
    });
    await reset(page);

    // Only a hold_action: the tap opens the entity, the long press runs the action.
    await page.mouse.click(...at[2]);
    assert.deepEqual(await seen(page), { acts: [], info: ['light.lamp_3'] });
    await reset(page);
    await hold(page, at[2]);
    assert.deepEqual(await seen(page), {
      acts: [{ config: { entity: 'light.lamp_3', hold_action: { action: 'more-info' } }, action: 'hold' }],
      info: [],
    });
    await reset(page);

    // No action: as it always was.
    await page.mouse.click(...at[3]);
    assert.deepEqual(await seen(page), { acts: [], info: ['light.lamp_4'] });
    await reset(page);

    // none: nothing, not even opening the entity.
    await page.mouse.click(...at[4]);
    await page.waitForTimeout(400);
    assert.deepEqual(await seen(page), { acts: [], info: [] });
    assert.deepEqual(errors, []);
    await page.close();

    // Without click: a tap and two taps open the entity as before; the long press still runs its action.
    ({ page, errors } = await watch({}));
    await page.mouse.click(...at[0]);
    assert.deepEqual(await seen(page), { acts: [], info: ['light.lamp_1'] }, 'the tap opens the entity at once');
    await reset(page);
    await page.mouse.click(...at[0]);
    await page.mouse.click(...at[0]);
    assert.deepEqual(await seen(page), { acts: [], info: ['light.lamp_1', 'light.lamp_1'] });
    await reset(page);
    await page.mouse.click(...at[4]);
    assert.deepEqual(await seen(page), { acts: [], info: ['light.lamp_5'] }, 'none is ignored too');
    await reset(page);
    await hold(page, at[0]);
    assert.deepEqual(await seen(page), { acts: [{ config: full, action: 'hold' }], info: [] });
    assert.deepEqual(errors, []);
    await page.close();
  },
);

test(
  'card editor: a marker has the three selectors of Home Assistant for its actions',
  { timeout: TIMEOUT },
  async () => {
    const config = house({ markers: [{ entity: 'light.lamp_1', object_id: 'lamp_1' }] });
    const { page, errors } = await open(config);
    const seen = await page.evaluate(async () => {
      const card = window.__card;
      const ed = await card.constructor.getConfigElement();
      ed.hass = window.__hass();
      ed.setConfig(JSON.parse(JSON.stringify(card._config)));
      document.body.append(ed);
      await new Promise((r) => setTimeout(r, 200));
      ed._mode = 'ready';
      ed._view = { list: 'markers', index: 0 };
      await ed.updateComplete;
      const out = {};
      const walk = (form, s) =>
        s.forEach((x) =>
          x.schema ? walk(form, x.schema) : (out[x.name] = [Object.keys(x.selector || {})[0], form.computeLabel(x)]),
        );
      [...ed.shadowRoot.querySelectorAll('ha-form')].forEach((form) => walk(form, form.schema));
      const form = [...ed.shadowRoot.querySelectorAll('ha-form')].find((f) =>
        JSON.stringify(f.schema).includes('tap_action'),
      );
      form.dispatchEvent(
        new CustomEvent('value-changed', {
          detail: {
            value: { ...form.data, hold_action: { action: 'navigate', navigation_path: '/x' }, tap_action: '' },
          },
        }),
      );
      return { out, marker: ed._config.markers[0] };
    });
    for (const name of ['tap_action', 'hold_action', 'double_tap_action'])
      assert.equal(seen.out[name][0], 'ui_action', name + ' is the selector of Home Assistant');
    assert.equal(seen.out.hold_action[1], 'Hold action');
    assert.deepEqual(seen.marker.hold_action, { action: 'navigate', navigation_path: '/x' });
    assert.equal('tap_action' in seen.marker, false, 'an empty one is left out');
    assert.equal(seen.marker.object_id, 'lamp_1');
    assert.deepEqual(errors, []);
    await page.close();
  },
);

test(
  'a lost WebGL context: a light line says the card is restoring the 3D view, in the language of the card, until the model is back',
  { timeout: TIMEOUT },
  async () => {
    const line = (page) =>
      page.evaluate(() => {
        const el = window.__card.shadowRoot.querySelector('.f3d-restoring');
        return el ? el.textContent : null;
      });
    const lose = (page, restore) =>
      page.evaluate((restore) => {
        const ext = window.__card._renderer.getContext().getExtension('WEBGL_lose_context');
        ext.loseContext();
        if (restore) setTimeout(() => ext.restoreContext(), 300);
      }, restore);

    let { page, errors } = await open(house({ entities: lamps(2), language: 'it' }));
    assert.equal(await line(page), null, 'no line while all is well');
    // The context comes back by itself: the line is there meanwhile and goes when it is back.
    await lose(page, true);
    await until(page, () => !!window.__card.shadowRoot.querySelector('.f3d-restoring'), null, 'the line shows');
    assert.equal(await line(page), 'Ripristino della vista 3D…');
    await until(page, () => !window.__card._renderer.getContext().isContextLost(), null, 'the context comes back');
    await until(page, () => !window.__card.shadowRoot.querySelector('.f3d-restoring'), null, 'the line goes');
    assert.equal(await page.evaluate(() => window.__card._contextLost), false);
    assert.deepEqual(errors, []);
    await page.close();

    // It doesn't come back: the line stays through the wait and the rebuild, and goes when the model is back.
    ({ page, errors } = await open(house({ entities: lamps(2), language: 'de' })));
    await page.evaluate(() => {
      window.__old = window.__card._renderer;
      window.__card._contextWaitMs = 1500;
    });
    await lose(page, false);
    await until(page, () => !!window.__card.shadowRoot.querySelector('.f3d-restoring'), null, 'the line shows');
    assert.equal(await line(page), '3D-Ansicht wird wiederhergestellt…');
    assert.equal(
      await page.evaluate(() => window.__card._renderer === window.__old),
      true,
      'still waiting for the context',
    );
    await until(
      page,
      () => window.__card._modelready && window.__card._renderer !== window.__old,
      null,
      'the card is built again',
      60000,
    );
    await until(page, () => !window.__card.shadowRoot.querySelector('.f3d-restoring'), null, 'the line goes');
    assert.ok((await brightness(page)) > 0.03, 'the model is drawn again');
    assert.deepEqual(errors, []);
    await page.close();
  },
);

test(
  'show_object_names: the name of the object under the mouse in a small box, Alt + click or its button copies it; off by default, mouse only, always on in the editor preview',
  { timeout: TIMEOUT },
  async () => {
    const spots = { table: [510, 80, 650], bed: [950, 55, 550] };
    const entities = [{ entity: 'light.lamp_1', type3d: 'color', object_id: 'bed', action: 'more-info' }];
    const watch = async (extra, setup) => {
      const { page, errors } = await open(house({ entities, click: 'yes', ...extra }));
      await page.evaluate(() => {
        window.__copied = [];
        Object.defineProperty(navigator, 'clipboard', {
          configurable: true,
          value: { writeText: async (text) => void window.__copied.push(text) },
        });
        window.__moreInfo = [];
        window.__card.addEventListener('hass-more-info', (e) => window.__moreInfo.push(e.detail.entityId));
      });
      await setup?.(page);
      return { page, errors };
    };
    const at = async (page, name) => {
      const [x, y] = await projected(page, spots[name]);
      const hit = await page.evaluate(([x, y]) => window.__card._getintersect(x, y)[0]?.object.name, [x, y]);
      assert.equal(hit, name, 'the point is on ' + name);
      return [x, y];
    };
    const box = (page) =>
      page.evaluate(() => {
        const el = window.__card.shadowRoot.querySelector('.f3d-name-box');
        if (!el || el.hidden) return null;
        const r = el.getBoundingClientRect();
        return {
          text: el.querySelector('.f3d-name').textContent,
          x: r.left,
          y: r.top,
          copied: el.classList.contains('copied'),
        };
      });
    const shown = (page, text) =>
      eventually(async () => {
        const b = await box(page);
        return b && b.text === text && b;
      }, 'the box says ' + text);

    // On: the name of each object under the pointer, next to it.
    let { page, errors } = await watch({ show_object_names: 'yes' });
    const table = await at(page, 'table');
    const bed = await at(page, 'bed');
    assert.equal(await box(page), null, 'nothing before the mouse moves');
    await page.mouse.move(...table);
    let b = await shown(page, 'table');
    assert.ok(b.x >= table[0] - 2 && b.x <= table[0] + 40, 'next to the pointer: ' + b.x + ' / ' + table[0]);
    await page.mouse.move(...bed);
    b = await shown(page, 'bed');
    assert.ok(b.x >= bed[0] - 2 && b.x <= bed[0] + 40, 'it follows: ' + b.x + ' / ' + bed[0]);
    // Over nothing (the dark background): no box.
    await page.mouse.move(5, 5);
    await eventually(async () => (await box(page)) === null, 'the box goes over the background');

    // Alt + click on an object copies its name; it is not a tap (the bed would open its entity).
    await page.mouse.move(...table);
    await shown(page, 'table');
    await page.keyboard.down('Alt');
    await page.mouse.click(...bed);
    await page.keyboard.up('Alt');
    await eventually(() => page.evaluate(() => window.__copied.length), 'the name is copied');
    assert.deepEqual(await page.evaluate(() => window.__copied), ['bed']);
    assert.equal((await box(page)).copied, true, 'the box says it was copied');
    assert.deepEqual(await page.evaluate(() => window.__moreInfo), [], 'Alt + click is not a tap');
    // The same click without Alt is a tap, as always.
    await page.mouse.click(...bed);
    assert.deepEqual(await page.evaluate(() => window.__moreInfo), ['light.lamp_1']);
    assert.deepEqual(await page.evaluate(() => window.__copied), ['bed'], 'and copies nothing');

    // The button of the box: the pointer rests, goes to the button, and the name is copied.
    await page.mouse.move(...table);
    await shown(page, 'table');
    await page.waitForTimeout(600);
    const button = await page.evaluate(() => {
      const r = window.__card.shadowRoot.querySelector('.f3d-name-copy').getBoundingClientRect();
      return [r.left + r.width / 2, r.top + r.height / 2];
    });
    await page.mouse.move(...button, { steps: 6 });
    assert.equal((await box(page)).text, 'table', 'the box stays under the pointer going to the button');
    await page.mouse.click(...button);
    await eventually(() => page.evaluate(() => window.__copied.length > 1), 'the button copies');
    assert.deepEqual(await page.evaluate(() => window.__copied), ['bed', 'table']);
    assert.deepEqual(await page.evaluate(() => window.__moreInfo), ['light.lamp_1'], 'the button is not a tap');

    // A drag of the camera hides it; a finger and a pen never show it.
    await page.mouse.move(...table);
    await shown(page, 'table');
    await page.mouse.down();
    await page.mouse.move(table[0] + 20, table[1] + 5);
    await eventually(async () => (await box(page)) === null, 'the box goes while the camera is dragged');
    await page.mouse.up();
    await page.evaluate(([x, y]) => {
      const content = window.__card._content;
      for (const pointerType of ['touch', 'pen'])
        content.dispatchEvent(
          new PointerEvent('pointermove', { pointerType, isPrimary: true, clientX: x, clientY: y, bubbles: true }),
        );
    }, bed);
    await page.waitForTimeout(300);
    assert.equal(await box(page), null, 'not with a finger or a pen');
    assert.deepEqual(errors, []);
    await page.close();

    // Off by default: no box, and Alt + click is a tap as always.
    ({ page, errors } = await watch({}));
    await page.mouse.move(...(await at(page, 'table')));
    await page.waitForTimeout(400);
    assert.equal(await page.evaluate(() => !!window.__card.shadowRoot.querySelector('.f3d-name-box')), false);
    await page.keyboard.down('Alt');
    await page.mouse.click(...(await at(page, 'bed')));
    await page.keyboard.up('Alt');
    assert.deepEqual(await page.evaluate(() => window.__moreInfo), ['light.lamp_1']);
    assert.deepEqual(await page.evaluate(() => window.__copied), []);
    assert.deepEqual(errors, []);
    await page.close();

    // The preview of the editor shows the names without the option.
    ({ page, errors } = await watch({}, (page) => page.evaluate(() => (window.__card.preview = true))));
    await page.mouse.move(...(await at(page, 'table')));
    await shown(page, 'table');
    assert.deepEqual(errors, []);
    await page.close();
  },
);

test(
  'color: a colorcondition with above, below and gradient colours the object by the number of its state, after the exact states',
  { timeout: TIMEOUT },
  async () => {
    const colorcondition = [
      { state: 'unavailable', color: '#888888' },
      { state: '21', color: '#ffffff' },
      { above: 30, color: '#ff0000', glow: 2 },
      { below: 10, color: '0,0,255' },
      {
        gradient: [
          { value: 30, color: '#ffff00' },
          { value: 10, color: '#00ff00' },
        ],
      },
    ];
    const { page, errors } = await open(
      house({ entities: [{ entity: 'sensor.t_living', type3d: 'color', object_id: 'sofa', colorcondition }] }),
      states({ 'sensor.t_living': { state: '35', attributes: {} } }),
    );
    const sofa = () =>
      page.evaluate(() => {
        const card = window.__card;
        const m = card._scene.getObjectByName('sofa').material;
        return {
          initial: m === card._initialmaterial[0][0],
          color: '#' + m.color.getHexString(),
          glow: m.emissive.getHex() === 0 ? 0 : Math.round(m.emissiveIntensity * 100) / 100,
        };
      });
    const at = async (state) => {
      await page.evaluate((state) => window.__setState('sensor.t_living', state), state);
      return sofa();
    };
    assert.deepEqual(await sofa(), { initial: false, color: '#ff0000', glow: 2 }, 'above 30, with its glow');
    assert.deepEqual(await at('5'), { initial: false, color: '#0000ff', glow: 0 }, 'below 10, written as r,g,b');
    assert.equal((await at('21')).color, '#ffffff', 'an exact state before the gradient');
    // A gradient, whose points are in any order, from green at 10 to yellow at 30: half way, 20, is both.
    assert.equal((await at('20')).color, '#80ff00');
    assert.equal((await at('12')).color, '#1aff00', 'near the green end');
    assert.equal((await at('10')).color, '#00ff00', 'neither above 30 nor below 10: the first point');
    assert.equal((await at('30')).color, '#ffff00', 'the last point');
    assert.equal((await at('unavailable')).color, '#888888', 'a state that is not a number: only the exact ones');
    // A state with no row for it: the colours of the model.
    assert.equal((await at('unknown')).initial, true, 'unknown has no colour');
    assert.equal((await at('31')).color, '#ff0000');
    assert.deepEqual(errors, []);
    await page.close();
  },
);

test(
  'room: a colorcondition with limits and a gradient colours the room by the number of its state',
  { timeout: TIMEOUT },
  async () => {
    server.serve('/local/floor3d/rooms.obj', objFile().replace('\no floor_living\n', '\no floor_living_room\n'));
    const { page, errors } = await open(
      house({
        objfile: 'rooms.obj',
        entities: [
          {
            entity: 'sensor.t_living',
            type3d: 'room',
            object_id: 'floor_living_room',
            room: { color: '#cccccc' },
            colorcondition: [
              { state: 'unavailable', color: '#888888' },
              { above: 25, color: '#ff0000' },
              {
                gradient: [
                  { value: 15, color: '#0000ff' },
                  { value: 25, color: '#00ff00' },
                ],
              },
            ],
          },
        ],
      }),
      states({ 'sensor.t_living': { state: '30', attributes: {} } }),
    );
    const room = () =>
      page.evaluate(() => {
        const m = window.__card._scene.getObjectByName('floor_living_room_room').material;
        return ['#' + m.color.getHexString(), '#' + m.emissive.getHexString()];
      });
    const at = async (state) => {
      await page.evaluate((state) => window.__setState('sensor.t_living', state), state);
      return room();
    };
    assert.deepEqual(await room(), ['#ff0000', '#ff0000'], 'above 25');
    assert.deepEqual(await at('20'), ['#008080', '#008080'], 'half way between blue and green');
    assert.deepEqual(await at('5'), ['#0000ff', '#0000ff'], 'under the first point');
    assert.deepEqual(await at('unavailable'), ['#888888', '#888888']);
    assert.deepEqual(await at('unknown'), ['#cccccc', '#cccccc'], 'no row: the colour of the room');
    assert.deepEqual(errors, []);
    await page.close();
  },
);

test(
  'card editor: a colour by state has its limits, and a gradient row has its points',
  { timeout: TIMEOUT },
  async () => {
    const config = house({
      entities: [
        {
          entity: 'sensor.t_living',
          type3d: 'color',
          object_id: 'sofa',
          colorcondition: [
            { state: 'on', color: '#ff0000' },
            { above: 25, color: '#ff0000' },
            {
              gradient: [
                { value: 10, color: '#0000ff' },
                { value: 30, color: '#ff0000' },
              ],
            },
          ],
        },
      ],
    });
    const { page, errors } = await open(config);
    const seen = await page.evaluate(async () => {
      const card = window.__card;
      const ed = await card.constructor.getConfigElement();
      ed.hass = window.__hass();
      ed.setConfig(JSON.parse(JSON.stringify(card._config)));
      document.body.append(ed);
      await new Promise((r) => setTimeout(r, 200));
      ed._mode = 'ready';
      ed._view = { list: 'entities', index: 0 };
      await ed.updateComplete;
      const rows = [...ed.shadowRoot.querySelectorAll('.row.condition')].map((row) => {
        const out = {};
        const form = row.querySelector('ha-form');
        const walk = (s) =>
          s.forEach((x) =>
            x.schema
              ? walk(x.schema)
              : (out[x.name] = [Object.keys(x.selector || {})[0], form.computeLabel(x), x.selector]),
          );
        walk(form.schema);
        return out;
      });
      const adds = [...ed.shadowRoot.querySelectorAll('ha-button.add')].map((b) => b.textContent.trim());
      // The gradient row: its points are written in the YAML as the card reads them.
      const form = ed.shadowRoot.querySelectorAll('.row.condition ha-form')[2];
      const points = [
        { value: 5, color: '#00ff00' },
        { value: 15, color: '#ffff00' },
      ];
      form.dispatchEvent(new CustomEvent('value-changed', { detail: { value: { ...form.data, gradient: points } } }));
      await ed.updateComplete;
      // Add a gradient row.
      [...ed.shadowRoot.querySelectorAll('ha-button.add')].at(-1).click();
      return { rows, adds, conditions: JSON.parse(JSON.stringify(ed._config.entities[0].colorcondition)) };
    });
    assert.deepEqual(Object.keys(seen.rows[0]), ['state', 'above', 'below', 'color', 'glow']);
    assert.equal(seen.rows[0].above[0], 'number');
    assert.equal(seen.rows[0].above[1], 'Above');
    assert.deepEqual(Object.keys(seen.rows[2]), ['gradient', 'glow']);
    assert.equal(seen.rows[2].gradient[0], 'object');
    assert.equal(seen.rows[2].gradient[1], 'Gradient');
    assert.deepEqual(Object.keys(seen.rows[2].gradient[2].object.fields), ['value', 'color']);
    assert.equal(seen.rows[2].gradient[2].object.fields.value.label, 'Value');
    assert.deepEqual(seen.adds, ['Add colour', 'Add gradient']);
    assert.deepEqual(seen.conditions[2].gradient, [
      { value: 5, color: '#00ff00' },
      { value: 15, color: '#ffff00' },
    ]);
    assert.deepEqual(seen.conditions[3], { gradient: [] }, 'a new gradient row, with no points yet');
    assert.deepEqual(errors, []);
    await page.close();
  },
);

// --- The weather in 3D (weather_effects, 2.16.0) --------------------------------------------------

// A card with the weather entity and the effects on, and states for a condition.
const weatherHouse = (extra = {}) =>
  house({ shadow: 'no', weather: 'weather.home', weather_count: 0, weather_effects: 'yes', ...extra });
const weatherStates = (state = 'rainy', attributes = {}) =>
  states({ 'weather.home': { state, attributes: { temperature: 12, supported_features: 1, ...attributes } } });
const setWeather = (page, state, attributes) =>
  page.evaluate(([state, attributes]) => window.__setState('weather.home', state, attributes), [state, attributes]);
const frames = (page) => page.evaluate(() => window.__card._renderer.info.render.frame);

// The box of the house on the floor plane, from the geometry of the model (not from what the card
// computes), and the same page function for every test.
const HOUSE_BOX = () => {
  const card = window.__card;
  const v = card._camera.position.clone();
  const box = { minX: Infinity, maxX: -Infinity, minZ: Infinity, maxZ: -Infinity, maxY: -Infinity };
  card._bboxmodel.updateMatrixWorld(true);
  card._bboxmodel.traverse((o) => {
    if (!o.isMesh) return;
    o.geometry.computeBoundingBox();
    const b = o.geometry.boundingBox;
    for (const x of [b.min.x, b.max.x])
      for (const y of [b.min.y, b.max.y])
        for (const z of [b.min.z, b.max.z]) {
          v.set(x, y, z).applyMatrix4(o.matrixWorld);
          box.minX = Math.min(box.minX, v.x);
          box.maxX = Math.max(box.maxX, v.x);
          box.minZ = Math.min(box.minZ, v.z);
          box.maxZ = Math.max(box.maxZ, v.z);
          box.maxY = Math.max(box.maxY, v.y);
        }
  });
  return box;
};

test(
  'weather_effects: rain falls around the house and never in it or over its roof; sunny has none; the loop runs only with an effect',
  { timeout: TIMEOUT },
  async () => {
    const { page, errors } = await open(weatherHouse(), weatherStates('rainy'));
    await until(
      page,
      () => window.__card._weatherFx.running && window.__card._to_animate,
      null,
      'the rain runs the loop',
    );
    const rain = await page.evaluate((boxFn) => {
      const card = window.__card;
      const fx = card._weatherFx;
      const box = eval('(' + boxFn + ')')();
      const inHouse = (x, z) => x > box.minX && x < box.maxX && z > box.minZ && z < box.maxZ;
      const pos = fx._rainPos;
      const sides = { north: 0, south: 0, west: 0, east: 0 };
      let drops = 0;
      let inside = 0;
      let highest = -Infinity;
      const t0 = performance.now();
      for (let f = 0; f < 400; f++) {
        fx.step(1 / 60, t0 + f * 16.7);
        for (let i = 0; i < fx._rainActive; i++) {
          for (const k of [i * 6, i * 6 + 3]) {
            drops++;
            if (inHouse(pos[k], pos[k + 2])) inside++;
            highest = Math.max(highest, pos[k + 1]);
          }
          const x = pos[i * 6];
          const z = pos[i * 6 + 2];
          if (z < box.minZ) sides.north++;
          else if (z > box.maxZ) sides.south++;
          else if (x < box.minX) sides.west++;
          else if (x > box.maxX) sides.east++;
        }
      }
      card._render();
      const info = card._renderer.info.render;
      return {
        active: fx._rainActive,
        total: fx._rainState.length / 4,
        drops,
        inside,
        sides,
        overRoof: highest > box.maxY,
        lines: info.lines,
        points: info.points,
        named: !!card._scene.getObjectByName('f3d_weather'),
        visible: fx._rain.visible,
      };
    }, HOUSE_BOX.toString());
    assert.equal(rain.named, true);
    assert.equal(rain.visible, true);
    assert.ok(rain.active > 0 && rain.active < rain.total, 'rainy is a part of the drops: ' + rain.active);
    assert.ok(rain.drops > 100000, 'drops were checked: ' + rain.drops);
    assert.equal(rain.inside, 0, 'no drop, head or tail, inside the box of the house');
    for (const [side, count] of Object.entries(rain.sides)) assert.ok(count > 1000, 'drops on the ' + side + ' side');
    assert.equal(rain.overRoof, true, 'the rain starts above the roof, beside the house');
    assert.ok(rain.lines > 0, 'the drops are drawn: ' + rain.lines);

    // The drops are cut inside the house by the planes too (a fragment inside it isn't drawn).
    const clip = await page.evaluate(() => {
      const m = window.__card._weatherFx._rain.material;
      return { planes: m.clippingPlanes.length, intersection: m.clipIntersection };
    });
    assert.deepEqual(clip, { planes: 4, intersection: true });

    // Sunny: nothing is drawn, nothing is made to run.
    await setWeather(page, 'sunny');
    await still(page, 'the loop stops with the sun');
    const sunny = await page.evaluate(() => {
      const card = window.__card;
      card._render();
      const info = card._renderer.info.render;
      const group = card._scene.getObjectByName('f3d_weather');
      return {
        running: card._weatherFx.running,
        visible: group.children.map((c) => c.visible),
        lines: info.lines,
        points: info.points,
        animating: card._to_animate,
      };
    });
    assert.deepEqual(sunny.visible, [false, false, false, false], 'no particles with sunny');
    assert.equal(sunny.lines + sunny.points, 0, 'nothing drawn with sunny');
    assert.equal(sunny.running, false);
    assert.equal(sunny.animating, false);
    await page.waitForTimeout(300); // the one frame that clears the drops is drawn
    const before = await frames(page);
    await page.waitForTimeout(600);
    assert.equal(await frames(page), before, 'sunny: no frame is drawn, the loop is still');
    // The rain again.
    await setWeather(page, 'rainy');
    await until(page, () => window.__card._to_animate, null, 'the rain runs the loop again');
    const f1 = await frames(page);
    await until(page, (f) => window.__card._renderer.info.render.frame > f + 3, f1, 'frames are drawn');
    // A card out of sight draws nothing: the loop stops, and goes on when it is seen.
    await page.evaluate(() => {
      window.__card._isVisible = false;
      window.__card._startOrStopAnimationLoop();
    });
    assert.equal(await page.evaluate(() => window.__card._to_animate), false, 'out of sight: the loop stops');
    const f2 = await frames(page);
    await page.waitForTimeout(500);
    assert.equal(await frames(page), f2, 'out of sight: no frame');
    await page.evaluate(() => {
      window.__card._isVisible = true;
      window.__card._startOrStopAnimationLoop();
    });
    assert.equal(await page.evaluate(() => window.__card._to_animate), true, 'in sight: the loop goes on');
    assert.deepEqual(errors, []);
    await page.close();
  },
);

test(
  'weather_effects: with the option off nothing is added to the scene and nothing is drawn; the same states with it on add one object',
  { timeout: TIMEOUT },
  async () => {
    const count = async (config, state = 'rainy') => {
      const { page, errors } = await open(config, weatherStates(state));
      await page.waitForTimeout(300);
      const seen = await page.evaluate(() => {
        const card = window.__card;
        let objects = 0;
        card._scene.traverse(() => objects++);
        const info = card._renderer.info;
        return {
          objects,
          named: card._scene.children.map((c) => c.name).filter((n) => /weather/.test(n)),
          running: card._weatherFx.running,
          animating: !!card._to_animate,
          geometries: info.memory.geometries,
          textures: info.memory.textures,
          button: !!card._zoommenu.querySelector('.f3d-weather-button'),
          frame: info.render.frame,
        };
      });
      await page.waitForTimeout(500);
      seen.later = await frames(page);
      assert.deepEqual(errors, []);
      await page.close();
      return seen;
    };
    const missing = await count(house({ shadow: 'no', weather: 'weather.home', weather_count: 0 }));
    const off = await count(weatherHouse({ weather_effects: 'no' }));
    const on = await count(weatherHouse());
    for (const [name, seen] of [
      ['option missing', missing],
      ['option no', off],
    ]) {
      assert.deepEqual(seen.named, [], name + ': no object of the weather');
      assert.equal(seen.running, false, name);
      assert.equal(seen.animating, false, name + ': no loop for rain that is not wanted');
      assert.equal(seen.button, false, name + ': no button');
      assert.equal(seen.later, seen.frame, name + ': no frame drawn');
    }
    assert.equal(off.objects, missing.objects, 'the same scene as without the option');
    assert.equal(off.geometries, missing.geometries);
    assert.equal(off.textures, missing.textures);
    assert.deepEqual(on.named, ['f3d_weather']);
    assert.equal(on.objects, missing.objects + 5, 'the group and its four objects');
    assert.equal(on.running, true);
    assert.equal(on.button, true, 'a button to turn them off');
  },
);

test(
  'weather_effects: sunny draws none, snow falls slower than rain, and a storm has clouds and lightning',
  { timeout: TIMEOUT },
  async () => {
    const { page, errors } = await open(weatherHouse(), weatherStates('rainy'));
    // How fast the drops or the flakes fall, in radii of the house per second, over one step.
    const fall = (kind) =>
      page.evaluate((kind) => {
        const card = window.__card;
        const fx = card._weatherFx;
        const rain = kind === 'rain';
        const array = rain ? fx._rainState : fx._snowPos;
        const stride = rain ? 4 : 3;
        const n = rain ? fx._rainActive : fx._snowActive;
        const before = array.slice(0, n * stride);
        fx.step(0.05, performance.now());
        let sum = 0;
        let count = 0;
        for (let i = 0; i < n; i++) {
          const dy = before[i * stride + 1] - array[i * stride + 1];
          if (dy > 0 && dy < fx._radius * 0.5) {
            sum += dy;
            count++;
          }
        }
        return { speed: sum / count / 0.05 / fx._radius, count, active: n };
      }, kind);
    const rain = await fall('rain');
    await setWeather(page, 'snowy');
    await until(page, () => window.__card._weatherFx._snowActive > 0, null, 'snow');
    const snow = await fall('snow');
    assert.ok(rain.count > 100 && snow.count > 100, 'drops and flakes were measured');
    assert.ok(snow.speed > 0.05, 'the snow falls: ' + snow.speed);
    assert.ok(snow.speed < rain.speed / 4, `the snow is slower than the rain: ${snow.speed} and ${rain.speed}`);
    const snowy = await page.evaluate(() => {
      const fx = window.__card._weatherFx;
      return [fx._snow.visible, fx._rain.visible, fx._clouds.visible, fx._bolt.visible];
    });
    assert.deepEqual(snowy, [true, false, true, false], 'snow and clouds, no rain');
    // Mixed: both.
    await setWeather(page, 'snowy-rainy');
    const mixed = await page.evaluate(() => [
      window.__card._weatherFx._snow.visible,
      window.__card._weatherFx._rain.visible,
    ]);
    assert.deepEqual(mixed, [true, true]);
    // Pouring: more drops than rainy.
    await setWeather(page, 'pouring');
    const pouring = await page.evaluate(() => window.__card._weatherFx._rainActive);
    await setWeather(page, 'rainy');
    assert.ok(pouring > (await page.evaluate(() => window.__card._weatherFx._rainActive)), 'pouring rains harder');
    // Clouds without rain: cloudy has more than partlycloudy.
    await setWeather(page, 'partlycloudy');
    const partly = await page.evaluate(() => {
      const fx = window.__card._weatherFx;
      return { clouds: fx._cloudsActive, rain: fx._rain.visible, snow: fx._snow.visible, running: fx.running };
    });
    await setWeather(page, 'cloudy');
    const cloudy = await page.evaluate(() => window.__card._weatherFx._cloudsActive);
    assert.ok(
      partly.clouds > 0 && partly.clouds < cloudy,
      `${partly.clouds} clouds when partly cloudy, ${cloudy} when cloudy`,
    );
    assert.deepEqual([partly.rain, partly.snow, partly.running], [false, false, true]);
    // Lightning: a strike is made now and then, in the ring, from the clouds to the ground.
    await setWeather(page, 'lightning-rainy');
    const strike = await page.evaluate((boxFn) => {
      const card = window.__card;
      const fx = card._weatherFx;
      const box = eval('(' + boxFn + ')')();
      const out = { strikes: 0, levels: [], inside: 0, boltOn: false, flash: 0 };
      let now = 1000;
      for (let f = 0; f < 3000; f++) {
        const before = fx._strikeStart;
        fx.step(1 / 60, now);
        now += 1000 / 60;
        if (fx._strikeStart !== before) {
          out.strikes++;
          const p = fx._boltPos;
          for (let k = 0; k < p.length; k += 3)
            if (p[k] > box.minX && p[k] < box.maxX && p[k + 2] > box.minZ && p[k + 2] < box.maxZ) out.inside++;
          out.top = p[1];
          out.bottom = p[p.length - 2];
        }
        if (fx._bolt.visible) {
          out.boltOn = true;
          out.levels.push(fx._bolt.material.opacity);
          out.flash = Math.max(out.flash, fx._flash);
        }
      }
      return out;
    }, HOUSE_BOX.toString());
    assert.ok(strike.strikes >= 5 && strike.strikes <= 40, '50 seconds of storm: ' + strike.strikes + ' strikes');
    assert.equal(strike.inside, 0, 'no point of a bolt over the house');
    assert.ok(strike.top > strike.bottom + 100 && strike.bottom < 1, 'the bolt goes down to the ground');
    assert.equal(strike.boltOn, true);
    assert.ok(strike.flash > 0.9, 'a bright flash');
    // Rain, clouds and lightning together; rainy alone has none of the lightning.
    await setWeather(page, 'rainy');
    assert.equal(await page.evaluate(() => window.__card._weatherFx._look.lightning), false);
    // Sunny, clear night and the rest: nothing.
    for (const nothing of ['sunny', 'clear-night', 'fog', 'windy', 'unavailable']) {
      await setWeather(page, nothing);
      const seen = await page.evaluate(() => {
        const fx = window.__card._weatherFx;
        return [fx._rain.visible, fx._snow.visible, fx._clouds.visible, fx._bolt.visible, fx.running];
      });
      assert.deepEqual(seen, [false, false, false, false, false], nothing + ' draws nothing');
    }
    assert.deepEqual(errors, []);
    await page.close();
  },
);

test(
  'weather_effects: the wind turns the rain and the snow, and the clouds drift with it; no cloud shows over the house',
  { timeout: TIMEOUT },
  async () => {
    const { page, errors } = await open(weatherHouse(), weatherStates('rainy', { wind_bearing: 0, wind_speed: 30 }));
    // The mean sideways move of what falls over one step, and of the streak (tail to head), in radii.
    const drift = (kind) =>
      page.evaluate((kind) => {
        const fx = window.__card._weatherFx;
        const rain = kind === 'rain';
        const array = rain ? fx._rainState : fx._snowPos;
        const stride = rain ? 4 : 3;
        const n = rain ? fx._rainActive : fx._snowActive;
        const before = array.slice(0, n * stride);
        fx.step(0.05, performance.now());
        const R = fx._radius;
        let dx = 0;
        let dz = 0;
        let fall = 0;
        let count = 0;
        for (let i = 0; i < n; i++) {
          const x = array[i * stride] - before[i * stride];
          const z = array[i * stride + 2] - before[i * stride + 2];
          const y = before[i * stride + 1] - array[i * stride + 1];
          if (y > 0 && Math.abs(x) < 0.1 * R && Math.abs(z) < 0.1 * R) {
            dx += x;
            dz += z;
            fall += y;
            count++;
          }
        }
        let leanX = 0;
        let leanZ = 0;
        if (rain) {
          const pos = fx._rainPos;
          for (let i = 0; i < n; i++) {
            leanX += pos[i * 6] - pos[i * 6 + 3];
            leanZ += pos[i * 6 + 2] - pos[i * 6 + 5];
          }
        }
        return {
          dx: dx / count / R,
          dz: dz / count / R,
          slope: Math.hypot(dx, dz) / fall,
          leanX: leanX / n / R,
          leanZ: leanZ / n / R,
        };
      }, kind);
    // The wind comes from where its bearing says, clockwise from the north (-z): from the north it
    // pushes south (+z), from the east west (-x), from the south north (-z), from the west east (+x).
    let d = await drift('rain');
    assert.ok(d.dz > 0.003 && Math.abs(d.dx) < 0.0005, 'wind from the north: the rain goes south ' + JSON.stringify(d));
    assert.ok(d.leanZ > 0 && Math.abs(d.leanX) < 0.001, 'the streaks lean as the rain goes');
    const north = d.slope;
    await setWeather(page, 'rainy', { wind_bearing: 90 });
    d = await drift('rain');
    assert.ok(d.dx < -0.003 && Math.abs(d.dz) < 0.0005, 'from the east: west ' + JSON.stringify(d));
    await setWeather(page, 'rainy', { wind_bearing: 180 });
    d = await drift('rain');
    assert.ok(d.dz < -0.003 && Math.abs(d.dx) < 0.0005, 'from the south: north ' + JSON.stringify(d));
    await setWeather(page, 'rainy', { wind_bearing: 270 });
    d = await drift('rain');
    assert.ok(d.dx > 0.003 && Math.abs(d.dz) < 0.0005, 'from the west: east ' + JSON.stringify(d));
    // The compass points work too, and the units of the speed.
    await setWeather(page, 'rainy', { wind_bearing: 'E', wind_speed: 30 });
    d = await drift('rain');
    assert.ok(d.dx < -0.003, 'from E: west');
    // A stronger wind leans the rain more; a calm one doesn't.
    await setWeather(page, 'rainy', { wind_bearing: 0, wind_speed: 50 });
    assert.ok((await drift('rain')).slope > north * 1.3, 'a stronger wind leans it more');
    await setWeather(page, 'rainy', { wind_bearing: 0, wind_speed: 0 });
    d = await drift('rain');
    assert.ok(d.slope < 0.0005 && Math.abs(d.leanX) + Math.abs(d.leanZ) < 0.0005, 'no wind: it falls straight');
    await setWeather(page, 'rainy', { wind_bearing: 0, wind_speed: 8, wind_speed_unit: 'm/s' });
    const metres = (await drift('rain')).slope;
    assert.ok(Math.abs(metres / north - 1) < 0.15, `8 m/s is 28.8 km/h, as 30: ${metres} and ${north}`);
    await setWeather(page, 'rainy', { wind_bearing: 0, wind_speed: 8, wind_speed_unit: 'km/h' });
    assert.ok((await drift('rain')).slope < north * 0.5, '8 km/h is a breeze');
    // The snow drifts with it, on top of its sway.
    await setWeather(page, 'snowy', { wind_bearing: 270, wind_speed: 50 });
    d = await drift('snow');
    assert.ok(d.dx > 0.003, 'the snow goes east with the west wind: ' + JSON.stringify(d));

    // The clouds: drift with the wind, and no puff shows inside the box of the house, ever.
    await setWeather(page, 'cloudy', { wind_bearing: 0, wind_speed: 30 });
    const clouds = await page.evaluate((boxFn) => {
      const fx = window.__card._weatherFx;
      const box = eval('(' + boxFn + ')')();
      const centre = fx._cloudCentre;
      const n = fx._cloudsActive;
      const before = centre.slice(0, n * 3);
      let shown = 0;
      let shownInside = 0;
      let seenInRing = 0;
      const t0 = performance.now();
      for (let f = 0; f < 300; f++) {
        fx.step(1 / 60, t0 + f * 16.7);
        if (f === 59) {
          // After a second: the mean move of the clouds that didn't wrap around.
          fx._moved = { x: 0, z: 0, n: 0 };
          for (let c = 0; c < n; c++) {
            const dx = centre[c * 3] - before[c * 3];
            const dz = centre[c * 3 + 2] - before[c * 3 + 2];
            if (Math.abs(dx) < fx._radius && Math.abs(dz) < fx._radius) {
              fx._moved.x += dx;
              fx._moved.z += dz;
              fx._moved.n++;
            }
          }
        }
        const pos = fx._cloudPos;
        const colour = fx._cloudColor;
        for (let p = 0; p < n * 9; p++) {
          const x = pos[p * 3];
          const z = pos[p * 3 + 2];
          const alpha = colour[p * 4 + 3];
          if (alpha > 0.001) {
            shown++;
            if (x > box.minX && x < box.maxX && z > box.minZ && z < box.maxZ) shownInside++;
            else seenInRing++;
          }
        }
      }
      return { moved: fx._moved, shown, shownInside, seenInRing };
    }, HOUSE_BOX.toString());
    assert.ok(
      clouds.moved.n > 5 && clouds.moved.z > 0 && Math.abs(clouds.moved.x) < 1e-6,
      'the clouds go south with the north wind: ' + JSON.stringify(clouds.moved),
    );
    assert.ok(clouds.seenInRing > 1000, 'clouds show in the ring: ' + clouds.seenInRing);
    assert.equal(clouds.shownInside, 0, 'no puff shows inside the box of the house');
    assert.deepEqual(errors, []);
    await page.close();
  },
);

test(
  'weather_effects: the button turns them off, remembered on the device, and on again; weather_density and quality: low; max_fps',
  { timeout: TIMEOUT },
  async () => {
    let { page, errors } = await open(weatherHouse(), weatherStates('pouring'));
    const button = () =>
      page.evaluate(() => {
        const b = window.__card._zoommenu.querySelector('.f3d-weather-button');
        return (
          b && {
            pressed: b.getAttribute('aria-pressed'),
            label: b.getAttribute('aria-label'),
            off: b.classList.contains('off'),
          }
        );
      });
    assert.deepEqual(await button(), { pressed: 'true', label: 'Weather effects', off: false });
    await until(page, () => window.__card._to_animate, null, 'the rain runs the loop');
    await page.evaluate(() => window.__card._zoommenu.querySelector('.f3d-weather-button').click());
    await still(page, 'the loop stops with the button off');
    const off = await page.evaluate(() => {
      const card = window.__card;
      card._render();
      return {
        visible: card._weatherFx._group.children.map((c) => c.visible),
        lines: card._renderer.info.render.lines,
        running: card._weatherFx.running,
      };
    });
    assert.deepEqual(off.visible, [false, false, false, false]);
    assert.equal(off.lines, 0);
    assert.equal(off.running, false);
    assert.deepEqual(await button(), { pressed: 'false', label: 'Weather effects', off: true });
    // Remembered on this device, as the boxes folded are: a card that reads the storage again.
    assert.equal(
      await page.evaluate(() => window.localStorage.getItem(window.__card._boxes._collapseKey())),
      '["weather_fx"]',
    );
    await page.evaluate(() => {
      window.__card._boxes._collapsed = undefined;
      window.__card._weatherFx.update(true);
    });
    assert.equal(await page.evaluate(() => window.__card._weatherFx.running), false, 'still off');
    // A change of the weather doesn't turn them on.
    await setWeather(page, 'snowy');
    assert.equal(await page.evaluate(() => window.__card._weatherFx.running), false);
    await page.evaluate(() => window.__card._zoommenu.querySelector('.f3d-weather-button').click());
    await until(page, () => window.__card._to_animate && window.__card._weatherFx.running, null, 'on again');
    assert.deepEqual(
      await page.evaluate(() => [window.__card._weatherFx._snow.visible, window.__card._weatherFx._rain.visible]),
      [true, false],
    );
    assert.deepEqual(errors, []);
    await page.close();

    // weather_density scales the drops, quality: low halves them.
    const drops = async (extra) => {
      const opened = await open(weatherHouse(extra), weatherStates('pouring'));
      const n = await opened.page.evaluate(() => [
        window.__card._weatherFx._rainState.length / 4,
        window.__card._weatherFx._snowPos.length / 3,
        window.__card._weatherFx._cloudCentre.length / 3,
      ]);
      assert.deepEqual(opened.errors, []);
      await opened.page.close();
      return n;
    };
    const normal = await drops({});
    const dense = await drops({ weather_density: 2 });
    const light = await drops({ weather_density: 0.5 });
    const low = await drops({ quality: 'low' });
    for (let k = 0; k < 3; k++) {
      assert.ok(Math.abs(dense[k] / normal[k] - 2) < 0.1, 'density 2 doubles: ' + dense + ' / ' + normal);
      assert.ok(Math.abs(light[k] / normal[k] - 0.5) < 0.1, 'density 0.5 halves it');
      assert.ok(
        Math.abs(low[k] / normal[k] - 0.5) < 0.1,
        'quality low: half of the particles: ' + low + ' / ' + normal,
      );
    }

    // max_fps: the loop of the weather draws at most that many frames a second; quality: low is 30. A page
    // is slow in its first seconds: the count starts after a wait.
    const fps = async (extra) => {
      const opened = await open(weatherHouse(extra), weatherStates('pouring'));
      await until(opened.page, () => window.__card._to_animate, null, 'the rain runs the loop');
      await opened.page.waitForTimeout(1500);
      const result = await opened.page.evaluate(async () => {
        const f0 = window.__card._renderer.info.render.frame;
        const t0 = performance.now();
        await new Promise((r) => setTimeout(r, 2000));
        return {
          fps: (window.__card._renderer.info.render.frame - f0) / ((performance.now() - t0) / 1000),
          ms: window.__card._frameMs,
        };
      });
      assert.deepEqual(opened.errors, []);
      await opened.page.close();
      return result;
    };
    const ten = await fps({ max_fps: 10 });
    assert.ok(ten.fps > 5 && ten.fps < 11, 'max_fps 10: ' + ten.fps);
    const lowFps = await fps({ quality: 'low' });
    assert.ok(Math.abs(lowFps.ms - 1000 / 30) < 1e-6, 'quality low: 30');
    assert.ok(lowFps.fps < 33, 'quality low: at most 30 frames a second: ' + lowFps.fps);
    assert.ok((await fps({ quality: 'low', max_fps: 15 })).fps < 16.5, 'max_fps wins over quality low');
  },
);

test(
  'weather_effects: 20 changes of the weather leave the memory of the GPU and the scene as they were',
  { timeout: TIMEOUT },
  async () => {
    const { page, errors } = await open(weatherHouse(), weatherStates('sunny'));
    const cycle = [
      'rainy',
      'snowy',
      'pouring',
      'lightning-rainy',
      'cloudy',
      'snowy-rainy',
      'partlycloudy',
      'lightning',
      'sunny',
    ];
    const memory = () =>
      page.evaluate(() => {
        const card = window.__card;
        card._render();
        const info = card._renderer.info;
        let objects = 0;
        card._scene.traverse(() => objects++);
        return {
          geometries: info.memory.geometries,
          textures: info.memory.textures,
          programs: info.programs.length,
          objects,
        };
      });
    // A few frames, and with lightning a strike, drawn: the GPU gets the geometry of the bolt at the
    // first one, which by itself comes after a second or more, on a slow computer after the first
    // measure. True if the bolt was drawn.
    const play = () =>
      page.evaluate(() => {
        const fx = window.__card._weatherFx;
        for (let f = 0; f < 5; f++) fx.step(1 / 60, 1000 + f * 17);
        fx._strikeAt = 0; // the next strike is due
        fx.step(1 / 60, performance.now());
        window.__card._render();
        return fx._bolt.visible;
      });
    // The first round makes every program and geometry the effects need.
    for (const state of cycle) {
      await setWeather(page, state, { wind_bearing: 45, wind_speed: 20 });
      assert.equal(await play(), state.startsWith('lightning'), state + ': a strike only with lightning');
    }
    const first = await memory();
    for (let k = 0; k < 20; k++) {
      await setWeather(page, cycle[k % cycle.length], { wind_bearing: (k * 40) % 360, wind_speed: 5 + k });
      await play();
    }
    assert.deepEqual(await memory(), first, 'geometries, textures, programs and objects as before 20 changes');
    assert.deepEqual(errors, []);
    await page.close();
  },
);

test(
  'card editor: weather_effects and weather_density are in the weather box section; Above and Below have a short help each',
  { timeout: TIMEOUT },
  async () => {
    const config = weatherHouse({
      entities: [
        {
          entity: 'sensor.t_living',
          type3d: 'color',
          object_id: 'sofa',
          colorcondition: [{ above: 25, color: '#ff0000' }],
        },
      ],
    });
    const { page, errors } = await open(config);
    const seen = await page.evaluate(async () => {
      const card = window.__card;
      const ed = await card.constructor.getConfigElement();
      ed.hass = window.__hass();
      ed.setConfig(JSON.parse(JSON.stringify(card._config)));
      document.body.append(ed);
      await new Promise((r) => setTimeout(r, 200));
      ed._mode = 'ready';
      ed._expanded = ['boxes'];
      await ed.updateComplete;
      const fields = {};
      const read = (form) => {
        const walk = (s) =>
          s.forEach((x) =>
            x.schema
              ? walk(x.schema)
              : (fields[x.name] = [form.computeLabel(x), form.computeHelper(x), form.data && form.data[x.name]]),
          );
        walk(form.schema);
      };
      [...ed.shadowRoot.querySelectorAll('ha-form')].forEach(read);
      const weather = { effects: fields.weather_effects, density: fields.weather_density };
      ed._expanded = [];
      ed._view = { list: 'entities', index: 0 };
      await ed.updateComplete;
      const row = ed.shadowRoot.querySelector('.row.condition ha-form');
      const helps = {};
      const walk = (s) => s.forEach((x) => (x.schema ? walk(x.schema) : (helps[x.name] = row.computeHelper(x))));
      walk(row.schema);
      return { weather, helps };
    });
    assert.equal(seen.weather.effects[0], 'Weather in 3D');
    assert.equal(seen.weather.effects[2], true, 'on, as the configuration says');
    assert.match(seen.weather.effects[1], /Rain, snow, clouds/);
    assert.equal(seen.weather.density[0], 'Weather density');
    assert.equal(seen.weather.density[2], 1, 'the default shown');
    assert.ok(
      seen.helps.above && seen.helps.below && seen.helps.above !== seen.helps.below,
      'a text each: ' + JSON.stringify(seen.helps),
    );
    assert.ok(seen.helps.above.length < 50 && seen.helps.below.length < 50, 'short');
    assert.match(seen.helps.above, /over/);
    assert.match(seen.helps.below, /under/);
    assert.deepEqual(errors, []);
    await page.close();
  },
);

// --- The animations of the rooms (rooms[].music and air, entities[].effect, people[].sleep_entity, 2.16.0) ---

// A card with a room that has music and air each, and one that has air; states for them.
const fxHouse = (extra = {}) =>
  house({
    shadow: 'no',
    rooms: [
      { name: 'Living', object_id: 'floor_living', music: 'media_player.stereo', air: 'climate.living' },
      { name: 'Bedroom', object_id: 'floor_bed', air: 'climate.bed' },
    ],
    ...extra,
  });
const fxStates = (extra = {}) =>
  states({
    'media_player.stereo': { state: 'playing', attributes: {} },
    'climate.living': { state: 'off', attributes: { hvac_action: 'off' } },
    'climate.bed': { state: 'off', attributes: { hvac_action: 'off' } },
    ...extra,
  });
const setIn = (page, id, state, attributes, replace = false) =>
  page.evaluate(
    ([id, state, attributes, replace]) => window.__setState(id, state, attributes, replace),
    [id, state, attributes, replace],
  );
// A person who sleeps (a bed sensor) and the entity of the room where they are.
const sleeper = (extra = {}) => ({
  entity: 'person.mario',
  room: 'sensor.mario_room',
  sleep_entity: 'binary_sensor.bed_mario',
  ...extra,
});
const sleepStates = (extra = {}) =>
  states({
    'person.mario': { state: 'home', attributes: { friendly_name: 'Mario' } },
    'binary_sensor.bed_mario': { state: 'off', attributes: {} },
    'sensor.mario_room': { state: 'Bedroom', attributes: {} },
    ...extra,
  });

// What the animations show: for each emitter whether it is on and how much, for each layer whether it is
// drawn and the particles that can be seen (position, colour, size).
const fxLook = (page) =>
  page.evaluate(() => {
    const fx = window.__card._roomFx;
    const layers = {};
    for (const [name, layer] of Object.entries(fx._layers)) {
      const seen = [];
      for (let i = 0; i < layer.position.length / 3; i++) {
        if (layer.color[i * 4 + 3] > 0.02)
          seen.push({
            x: layer.position[i * 3],
            y: layer.position[i * 3 + 1],
            z: layer.position[i * 3 + 2],
            r: layer.color[i * 4],
            g: layer.color[i * 4 + 1],
            b: layer.color[i * 4 + 2],
            alpha: layer.color[i * 4 + 3],
            size: layer.size[i],
          });
      }
      layers[name] = { visible: layer.points.visible, particles: layer.position.length / 3, seen };
    }
    return {
      running: fx.running,
      animating: !!window.__card._to_animate,
      emitters: fx._emitters.map((e) => ({
        kind: e.spec.kind,
        target: e.target,
        level: e.level,
        drawn: e.drawn,
        air: e.air,
      })),
      layers,
    };
  });
const fxSeen = (look, ...names) => names.flatMap((name) => (look.layers[name] ? look.layers[name].seen : []));
// Until the animation is all the way in, or has gone and the loop has stopped.
const fxIn = (page, index = 0, message = 'the animation comes in') =>
  until(page, (k) => window.__card._roomFx._emitters[k].level === 1, index, message);
const fxOut = async (page, message = 'the animations go out and the loop stops') => {
  await until(page, () => window.__card._roomFx._emitters.every((e) => e.level === 0), null, message);
  await still(page, message);
};
// The box of a room, as the card has it.
const roomBox = (page, name) =>
  page.evaluate((name) => {
    const { min, max } = window.__card._roomMaps.find(name).box;
    return { minX: min.x, maxX: max.x, minY: min.y, maxY: max.y, minZ: min.z, maxZ: max.z };
  }, name);
const radiusOf = (page) => page.evaluate(() => window.__card._modelRadius);

test(
  'room animations: notes rise from the room of a media player that plays, and go with it when it pauses; only that room',
  { timeout: TIMEOUT },
  async () => {
    const { page, errors } = await open(fxHouse(), fxStates());
    await fxIn(page);
    const R = await radiusOf(page);
    const living = await roomBox(page, 'Living');
    const bedroom = await roomBox(page, 'Bedroom');
    // The notes are over the floor of the living room, never in the bedroom, and rise to a few radii/10.
    let high = -Infinity;
    let low = Infinity;
    const xs = new Set();
    for (let k = 0; k < 40; k++) {
      const look = await fxLook(page);
      assert.equal(look.running, true);
      assert.equal(look.animating, true, 'the loop runs while the notes do');
      assert.deepEqual(
        look.emitters.map((e) => [e.kind, e.target, e.drawn]),
        [
          ['music', true, true],
          ['air', false, false],
          ['air', false, false],
        ],
      );
      assert.equal(look.layers.note0.visible && look.layers.note1.visible, true, 'both kinds of note are drawn');
      assert.equal(look.layers.air.visible, false, 'no air');
      assert.equal(look.layers.note0.particles + look.layers.note1.particles, 6, 'six notes');
      for (const p of fxSeen(look, 'note0', 'note1')) {
        assert.ok(p.x > living.minX - 1 && p.x < living.maxX + 1, 'over the living room: ' + p.x);
        assert.ok(p.z > living.minZ - 1 && p.z < living.maxZ + 1, 'over the living room: ' + p.z);
        assert.ok(!(p.x > bedroom.minX && p.x < bedroom.maxX), 'never over the bedroom');
        assert.ok(p.y >= living.maxY && p.y <= living.maxY + 0.33 * R, 'above its floor, up to its height: ' + p.y);
        high = Math.max(high, p.y);
        low = Math.min(low, p.y);
        xs.add(Math.round(p.x));
      }
      await page.waitForTimeout(60);
    }
    assert.ok(high - low > 0.15 * R, 'the notes rise: from ' + low + ' to ' + high);
    assert.ok(xs.size > 20, 'they sway and move: ' + xs.size + ' places');
    // The notes have colours and a size of their own: yellow, pink, light blue, green.
    const colours = new Set(
      fxSeen(await fxLook(page), 'note0', 'note1').map((p) => [p.r, p.g, p.b].map((c) => c.toFixed(2)).join()),
    );
    assert.ok(colours.size >= 3, 'colours: ' + colours.size);

    // Paused: the notes fade out and the loop stops; nothing is drawn.
    await setIn(page, 'media_player.stereo', 'paused');
    await fxOut(page);
    const paused = await page.evaluate(() => {
      const card = window.__card;
      card._render();
      const l = card._roomFx._layers;
      return { drawn: Object.values(l).map((x) => x.points.visible), points: card._renderer.info.render.points };
    });
    assert.deepEqual(paused.drawn, [false, false, false]);
    assert.equal(paused.points, 0, 'nothing drawn');
    await page.waitForTimeout(300);
    const before = await frames(page);
    await page.waitForTimeout(600);
    assert.equal(await frames(page), before, 'paused: no frame is drawn, the loop is still');
    // Playing again; idle, off and the like are not playing.
    await setIn(page, 'media_player.stereo', 'playing');
    await fxIn(page);
    for (const state of ['idle', 'off', 'standby', 'unavailable', 'on']) {
      await setIn(page, 'media_player.stereo', state);
      await fxOut(page, state + ' is not playing');
      assert.equal((await fxLook(page)).emitters[0].target, false, state);
      await setIn(page, 'media_player.stereo', 'playing');
      await fxIn(page);
    }
    assert.deepEqual(errors, []);
    await page.close();
  },
);

test(
  'room animations: cold blue air sinks while a climate cools, warm orange air rises while it heats, none when idle, off or drying',
  { timeout: TIMEOUT },
  async () => {
    const { page, errors } = await open(
      fxHouse(),
      fxStates({ 'media_player.stereo': { state: 'paused', attributes: {} } }),
    );
    const R = await radiusOf(page);
    const living = await roomBox(page, 'Living');
    const bedroom = await roomBox(page, 'Bedroom');
    const hasAir = async () => (await fxLook(page)).layers.air.visible;
    assert.equal(await hasAir(), false, 'nothing while both are off');
    assert.equal((await fxLook(page)).running, false);

    await setIn(page, 'climate.living', 'cool', { hvac_action: 'cooling', current_temperature: 27, temperature: 22 });
    await fxIn(page, 1);
    // Blue: the blue channel of the colour is high and the red one low; it stays over the living room.
    let air = fxSeen(await fxLook(page), 'air');
    assert.ok(air.length >= 5, 'puffs: ' + air.length);
    for (const p of air) {
      assert.ok(p.b > 0.5 && p.r < 0.2, 'blue: ' + [p.r, p.g, p.b]);
      assert.ok(p.x > living.minX - 1 && p.x < living.maxX + 1 && p.z > living.minZ - 1 && p.z < living.maxZ + 1);
      assert.ok(p.y >= living.maxY && p.y <= living.maxY + 0.33 * R);
    }
    // It sinks: a puff, followed through its life, goes down.
    const track = async (emitter) => {
      const out = [];
      for (let k = 0; k < 30; k++) {
        out.push(
          await page.evaluate(
            (e) => ({
              t: window.__card._roomFx._time,
              ...window.__card._roomFx._layers.air.position.slice(e * 3, e * 3 + 3),
            }),
            emitter,
          ),
        );
        await page.waitForTimeout(40);
      }
      return out;
    };
    const first = await page.evaluate(() => window.__card._roomFx._emitters[1].parts[0].first);
    const trace = await track(first);
    let down = 0;
    let up = 0;
    for (let k = 1; k < trace.length; k++) {
      if (trace[k][1] < trace[k - 1][1] - 0.01) down++;
      else if (trace[k][1] > trace[k - 1][1] + 0.01) up++;
    }
    assert.ok(down > up, 'cold air goes down: ' + down + ' / ' + up);
    // Not drawn over the bedroom.
    assert.ok(!fxSeen(await fxLook(page), 'air').some((p) => p.x > bedroom.minX), 'only the living room');

    // Heating in the bedroom too: orange and rising, and the living room is still blue.
    await setIn(page, 'climate.bed', 'heat', { hvac_action: 'heating', current_temperature: 17, temperature: 21 });
    await fxIn(page, 2);
    air = fxSeen(await fxLook(page), 'air');
    const orange = air.filter((p) => p.r > 0.8 && p.b < 0.1);
    const blue = air.filter((p) => p.b > 0.5 && p.r < 0.2);
    assert.ok(orange.length >= 5 && blue.length >= 5, 'both: ' + orange.length + ' / ' + blue.length);
    assert.ok(
      orange.every((p) => p.x > bedroom.minX - 1),
      'the warm air in the bedroom',
    );
    const warm = await page.evaluate(() => window.__card._roomFx._emitters[2].parts[0].first);
    const trace2 = await track(warm);
    down = up = 0;
    for (let k = 1; k < trace2.length; k++) {
      if (trace2[k][1] < trace2[k - 1][1] - 0.01) down++;
      else if (trace2[k][1] > trace2[k - 1][1] + 0.01) up++;
    }
    assert.ok(up > down, 'warm air goes up: ' + up + ' / ' + down);

    // The living room changes from cooling to heating: the same puffs change colour, nothing new is made.
    await setIn(page, 'climate.living', 'heat', { hvac_action: 'heating', current_temperature: 17, temperature: 21 });
    await until(page, () => window.__card._roomFx._emitters[1].air === 'heat', null, 'the living room has warm air');
    await page.waitForTimeout(100);
    air = fxSeen(await fxLook(page), 'air');
    assert.ok(air.length >= 10 && air.every((p) => p.r > 0.8 && p.b < 0.1), 'all orange now');

    // idle, off, drying and a state without action give none.
    for (const [state, attributes] of [
      ['heat', { hvac_action: 'idle' }],
      ['off', { hvac_action: 'off' }],
      ['dry', { hvac_action: 'drying' }],
      ['cool', { hvac_action: 'fan' }],
      ['unavailable', {}],
    ]) {
      await setIn(page, 'climate.living', state, attributes);
      await setIn(page, 'climate.bed', state, attributes);
      await fxOut(page, state + ' gives no air');
      assert.equal(await hasAir(), false, state);
    }
    // Without hvac_action: the temperatures say it (climateAction).
    await setIn(page, 'climate.bed', 'cool', { current_temperature: 28, temperature: 24 }, true);
    await fxIn(page, 2, 'the temperatures say it cools');
    assert.equal((await fxLook(page)).emitters[2].air, 'cool');
    assert.deepEqual(errors, []);
    await page.close();
  },
);

test(
  'room animations: an entity with effect: music or air gives them from its objects; a switch heats with its mode',
  { timeout: TIMEOUT },
  async () => {
    const config = fxHouse({
      rooms: [{ name: 'Living', object_id: 'floor_living' }],
      entities: [
        { entity: 'media_player.tv', type3d: 'color', object_id: 'table', effect: 'music' },
        {
          entity: 'climate.split',
          type3d: 'climate',
          object_id: 'sofa',
          effect: 'air',
          climate: { mode: 'cool' },
        },
        { entity: 'switch.stove', type3d: 'gesture', object_id: 'wardrobe', effect: 'air' },
        { entity: 'light.lamp_1', type3d: 'light', object_id: 'lamp_1', effect: 'none' },
        { entity: 'switch.cooler', type3d: 'gesture', object_id: 'bed', effect: 'air', climate: { mode: 'cool' } },
      ],
    });
    const { page, errors } = await open(
      config,
      fxStates({
        'media_player.tv': { state: 'playing', attributes: {} },
        'climate.split': { state: 'cool', attributes: { hvac_action: 'cooling' } },
        'switch.stove': { state: 'off', attributes: {} },
        'switch.cooler': { state: 'off', attributes: {} },
      }),
    );
    // Four emitters: the notes of the tv, the air of the split, the stove and the cooler (none for the lamp).
    assert.deepEqual(
      (await fxLook(page)).emitters.map((e) => e.kind),
      ['music', 'air', 'air', 'air'],
    );
    await fxIn(page, 0);
    await fxIn(page, 1);
    const R = await radiusOf(page);
    const table = await worldBox(page, 'table'); // [min, max]
    const sofa = await worldBox(page, 'sofa');
    const look = await fxLook(page);
    // Notes above the table, not above the whole room (the extent is that of the object, plus a little).
    const notes = fxSeen(look, 'note0', 'note1');
    assert.ok(notes.length >= 3);
    for (const p of notes) {
      assert.ok(p.x > table[0][0] - 0.05 * R && p.x < table[1][0] + 0.05 * R, 'over the table: ' + p.x);
      assert.ok(p.z > table[0][2] - 0.05 * R && p.z < table[1][2] + 0.05 * R);
      assert.ok(p.y >= table[1][1] && p.y < table[1][1] + 0.3 * R, 'from its top, up: ' + p.y);
    }
    const air = fxSeen(look, 'air');
    assert.ok(air.length >= 3 && air.every((p) => p.b > 0.5 && p.r < 0.2), 'cold air from the split');
    for (const p of air) {
      assert.ok(p.x > sofa[0][0] - 0.05 * R && p.x < sofa[1][0] + 0.05 * R, 'over the sofa: ' + p.x);
      assert.ok(p.y >= sofa[1][1]);
    }
    // A switch heats while it is on (orange), unless its mode is cool (blue).
    await setIn(page, 'switch.stove', 'on');
    await setIn(page, 'switch.cooler', 'on');
    await fxIn(page, 2);
    await fxIn(page, 3);
    const both = await fxLook(page);
    assert.deepEqual(
      both.emitters.map((e) => e.air),
      [null, 'cool', 'heat', 'cool'],
    );
    // The objects' own states keep working as before (the lamp is on, the tv is the one of the model).
    assert.deepEqual(errors, []);
    await page.close();
  },
);

test(
  'room animations: Z letters over a person who sleeps: over their tracker, else their marker, else their room; their states',
  { timeout: TIMEOUT },
  async () => {
    const config = fxHouse({
      rooms: [
        { name: 'Living', object_id: 'floor_living' },
        { name: 'Bedroom', object_id: 'floor_bed' },
      ],
      people: [
        sleeper(),
        sleeper({
          entity: 'person.anna',
          room: 'sensor.anna_room',
          sleep_entity: 'input_boolean.night_anna',
          sleep_states: ['night'],
        }),
        sleeper({
          entity: 'person.luca',
          room: undefined,
          sleep_entity: 'sensor.luca_phone',
          sleep_states: 'dnd, sleep',
        }),
      ],
      markers: [{ entity: 'person.anna', position: [500, 150, 700] }],
      entities: [
        {
          entity: 'person.mario',
          type3d: 'tracker',
          object_id: 'mario',
          tracker: { sensor_x: 'sensor.mario_x', sensor_y: 'sensor.mario_y', scale: 1, unit: 'cm' },
        },
      ],
    });
    const { page, errors } = await open(
      config,
      sleepStates({
        'person.anna': { state: 'home', attributes: {} },
        'input_boolean.night_anna': { state: 'off', attributes: {} },
        'sensor.anna_room': { state: 'Living', attributes: {} },
        'person.luca': { state: 'home', attributes: {} },
        'sensor.luca_phone': { state: 'normal', attributes: {} },
        'sensor.mario_x': { state: '100', attributes: {} },
        'sensor.mario_y': { state: '50', attributes: {} },
      }),
    );
    const R = await radiusOf(page);
    const zs = async (k) => fxSeen(await fxLook(page), 'sleep');
    // Nobody sleeps: nothing is made to run, nothing is drawn.
    let look = await fxLook(page);
    assert.deepEqual(
      look.emitters.map((e) => [e.kind, e.target]),
      [
        ['sleep', false],
        ['sleep', false],
        ['sleep', false],
      ],
    );
    assert.equal(look.running, false);
    assert.equal(look.layers.sleep.visible, false);
    assert.equal(look.layers.sleep.particles, 9, 'three Z for each of three people');

    // Mario sleeps: their tracker is there (the entity of the person is the one of a tracker): the Z
    // letters are over it, to its right and up, and they follow it.
    await until(page, () => window.__card._trackers._views[0].present, null, 'the tracker shows');
    await setIn(page, 'binary_sensor.bed_mario', 'on');
    await fxIn(page, 0);
    const trackerAt = () =>
      page.evaluate(() => {
        const g = window.__card._trackers._views[0].group;
        return { x: g.position.x, y: g.position.y, z: g.position.z };
      });
    const near = async () => {
      const tr = await trackerAt();
      const seen = await zs();
      assert.equal(seen.length >= 2, true, 'Z letters are drawn: ' + seen.length);
      for (const p of seen) {
        assert.ok(
          Math.hypot(p.x - tr.x, p.z - tr.z) < 0.12 * R,
          'over the tracker: ' + Math.hypot(p.x - tr.x, p.z - tr.z),
        );
        assert.ok(p.y > tr.y + 150, 'above its head: ' + p.y);
        assert.ok(p.y < tr.y + 150 + 45 + 0.3 * R);
      }
      return seen;
    };
    const seenA = await near();
    assert.ok(seenA.length <= 3, 'three Z letters');
    const sizes = new Set(seenA.map((p) => p.size.toFixed(2)));
    assert.ok(sizes.size >= 2, 'bigger as they rise: ' + [...sizes]);
    // The tracker moves: the letters go with it.
    await setIn(page, 'sensor.mario_x', '-120');
    await setIn(page, 'sensor.mario_y', '-90');
    await until(
      page,
      () => {
        const g = window.__card._trackers._views[0];
        return g.group.position.distanceToSquared(g.target) < 0.5;
      },
      null,
      'the tracker arrives',
    );
    await near();
    // The tracker goes (nobody there): its letters hide with it.
    await setIn(page, 'sensor.mario_x', 'unavailable');
    await until(page, () => window.__card._trackers._views[0].opacity === 0, null, 'the tracker fades out');
    await page.waitForTimeout(150);
    assert.equal((await zs()).length, 0, 'no tracker, no letters');
    await setIn(page, 'sensor.mario_x', '100');
    await until(page, () => window.__card._trackers._views[0].opacity === 1, null, 'the tracker is back');
    await page.waitForTimeout(150);
    await near();
    // Off: they go out and the loop stops.
    await setIn(page, 'binary_sensor.bed_mario', 'off');
    await fxOut(page);

    // Anna has only a marker: the letters are over its point (the model's space). Her state is `night`, not on.
    await setIn(page, 'input_boolean.night_anna', 'on');
    await page.waitForTimeout(300);
    assert.equal((await fxLook(page)).emitters[1].target, false, 'on is not one of her states');
    await setIn(page, 'input_boolean.night_anna', 'night');
    await fxIn(page, 1);
    const marker = await page.evaluate(() => {
      const v = new window.__card._camera.position.constructor(500, 150, 700).applyMatrix4(
        window.__card._bboxmodel.matrixWorld,
      );
      return { x: v.x, y: v.y, z: v.z };
    });
    for (const p of await zs()) {
      assert.ok(Math.hypot(p.x - marker.x, p.z - marker.z) < 0.12 * R, 'over the marker');
      assert.ok(p.y > marker.y, 'above it');
    }
    // A marker with markers_show: no leaves her to her room, the living room.
    await page.evaluate(() => {
      window.__card._config = { ...window.__card._config, markers_show: 'no' };
      window.__card._roomFx.update(true);
    });
    await setIn(page, 'input_boolean.night_anna', 'off');
    await fxOut(page);
    await setIn(page, 'input_boolean.night_anna', 'night');
    await fxIn(page, 1);
    const living = await roomBox(page, 'Living');
    const inLiving = (await zs()).length;
    assert.ok(inLiving >= 2);
    for (const p of await zs()) {
      assert.ok(p.x > living.minX - 0.1 * R && p.x < living.maxX + 0.1 * R, 'in the living room');
      assert.ok(p.z > living.minZ - 0.1 * R && p.z < living.maxZ + 0.1 * R);
      assert.ok(p.y > living.maxY);
    }
    // Her room entity changes: the Bedroom.
    await setIn(page, 'sensor.anna_room', 'Bedroom');
    await page.waitForTimeout(300);
    const bedroom = await roomBox(page, 'Bedroom');
    for (const p of await zs())
      assert.ok(p.x > bedroom.minX - 0.1 * R, 'she is in the bedroom now: ' + p.x + ' / ' + bedroom.minX);
    await setIn(page, 'input_boolean.night_anna', 'off');
    await fxOut(page);

    // Luca has no tracker, no marker and no room: nowhere to draw. His states are a text with commas.
    await setIn(page, 'sensor.luca_phone', 'DND');
    await page.waitForTimeout(300);
    look = await fxLook(page);
    assert.equal(look.emitters[2].target, true, 'dnd (any case) is one of his states');
    assert.equal(look.layers.sleep.visible, false, 'no place for the letters');
    assert.equal(look.running, false, 'no loop for letters that have nowhere to be');
    await setIn(page, 'sensor.luca_phone', 'on'); // the usual states are replaced by his own
    await page.waitForTimeout(200);
    assert.equal((await fxLook(page)).emitters[2].target, false);
    assert.deepEqual(errors, []);
    await page.close();
  },
);

test(
  'room animations: without the options nothing is added to the scene, no button, no frame; with them and nothing to show, no loop and no frame',
  { timeout: TIMEOUT },
  async () => {
    const inside = {
      rooms: [{ name: 'Living', object_id: 'floor_living', climate: 'climate.living' }],
      people: [{ entity: 'person.mario', room: 'sensor.mario_room' }],
      entities: [{ entity: 'media_player.tv', type3d: 'image', object_id: 'tv_screen', image: { lumens: 2 } }],
    };
    const asks = {
      rooms: [{ name: 'Living', object_id: 'floor_living', climate: 'climate.living', music: 'media_player.stereo' }],
      people: [{ entity: 'person.mario', room: 'sensor.mario_room', sleep_entity: 'binary_sensor.bed_mario' }],
    };
    const count = async (config, extra = {}) => {
      const { page, errors } = await open(
        house({ shadow: 'no', ...config }),
        sleepStates({
          'media_player.stereo': { state: 'paused', attributes: {} },
          'climate.living': { state: 'cool', attributes: { hvac_action: 'cooling' } },
          ...extra,
        }),
      );
      await page.waitForTimeout(300);
      const seen = await page.evaluate(() => {
        const card = window.__card;
        let objects = 0;
        card._scene.traverse(() => objects++);
        const info = card._renderer.info;
        return {
          objects,
          named: card._scene.children.map((c) => c.name).filter((n) => /room_fx/.test(n)),
          running: card._roomFx.running,
          animating: !!card._to_animate,
          geometries: info.memory.geometries,
          textures: info.memory.textures,
          button: !!card._zoommenu.querySelector('.f3d-room-fx-button'),
          frame: info.render.frame,
        };
      });
      await page.waitForTimeout(500);
      seen.later = await frames(page);
      assert.deepEqual(errors, []);
      await page.close();
      return seen;
    };
    // The options that are already there (a thermostat in a room, a person with a room) ask for nothing: the
    // thermostat of a room is for its map, even while it cools.
    const without = await count(inside);
    const none = await count({ ...inside, people: [{ entity: 'person.mario' }] });
    assert.deepEqual(without.named, [], 'no object');
    assert.equal(without.running, false);
    assert.equal(without.animating, false);
    assert.equal(without.button, false, 'no button');
    assert.equal(without.later, without.frame, 'no frame drawn');
    assert.equal(none.button, false);
    assert.equal(none.objects, without.objects);
    // The options on, and nothing playing or sleeping: the objects are there, nothing runs.
    const waiting = await count({ ...inside, ...asks });
    assert.deepEqual(waiting.named, ['f3d_room_fx']);
    assert.equal(waiting.running, false, 'nothing to show: no loop');
    assert.equal(waiting.animating, false);
    assert.equal(waiting.later, waiting.frame, 'and no frame drawn');
    assert.equal(waiting.button, true, 'a button to turn them off');
    assert.equal(waiting.objects, without.objects + 1 + 2 + 1, 'the group, the two notes and the Z letters');
    // The ones asked for are the ones made: only the notes and the Z letters, not the air.
    const { page, errors } = await open(house({ shadow: 'no', ...inside, ...asks }), sleepStates());
    assert.deepEqual(
      await page.evaluate(() => window.__card._scene.getObjectByName('f3d_room_fx').children.map((c) => c.name)),
      ['f3d_room_fx_note0', 'f3d_room_fx_note1', 'f3d_room_fx_sleep'],
    );
    assert.deepEqual(errors, []);
    await page.close();
  },
);

test(
  'room animations: the button stops them all, remembered on the device, hidden in kiosk mode; the weather has its own',
  { timeout: TIMEOUT },
  async () => {
    const config = fxHouse({ people: [sleeper()] });
    const playing = fxStates({
      'climate.bed': { state: 'heat', attributes: { hvac_action: 'heating' } },
      ...sleepStates({ 'binary_sensor.bed_mario': { state: 'on', attributes: {} } }),
    });
    const { page, errors } = await open(config, playing);
    const button = () =>
      page.evaluate(() => {
        const b = window.__card._zoommenu.querySelector('.f3d-room-fx-button');
        return (
          b && {
            pressed: b.getAttribute('aria-pressed'),
            label: b.getAttribute('aria-label'),
            off: b.classList.contains('off'),
            icon: b.querySelector('ha-icon').getAttribute('icon'),
          }
        );
      });
    assert.deepEqual(await button(), {
      pressed: 'true',
      label: 'Room animations',
      off: false,
      icon: 'mdi:music-note',
    });
    // Music, warm air and a Z are all on at once.
    await until(
      page,
      () => window.__card._roomFx._emitters.filter((e) => e.level === 1).length === 3,
      null,
      'three of them are in',
    );
    const on = await fxLook(page);
    assert.deepEqual(
      Object.entries(on.layers).map(([name, l]) => [name, l.visible]),
      [
        ['note0', true],
        ['note1', true],
        ['air', true],
        ['sleep', true],
      ],
    );
    await page.evaluate(() => window.__card._zoommenu.querySelector('.f3d-room-fx-button').click());
    await fxOut(page, 'the button stops them all');
    const off = await page.evaluate(() => {
      const card = window.__card;
      card._render();
      return {
        visible: Object.values(card._roomFx._layers).map((l) => l.points.visible),
        points: card._renderer.info.render.points,
        running: card._roomFx.running,
        targets: card._roomFx._emitters.map((e) => e.target),
      };
    });
    assert.deepEqual(off.visible, [false, false, false, false]);
    assert.equal(off.points, 0);
    assert.equal(off.running, false);
    assert.deepEqual(off.targets, [true, false, true, true], 'the states still ask: only the button keeps them away');
    assert.deepEqual(await button(), {
      pressed: 'false',
      label: 'Room animations',
      off: true,
      icon: 'mdi:music-note-off',
    });
    // Remembered on the device, as the folded boxes are.
    assert.equal(
      await page.evaluate(() => window.localStorage.getItem(window.__card._boxes._collapseKey())),
      '["room_fx"]',
    );
    await page.evaluate(() => {
      window.__card._boxes._collapsed = undefined;
      window.__card._roomFx.update(true);
    });
    assert.equal(await page.evaluate(() => window.__card._roomFx.running), false, 'still off');
    // A new state doesn't turn them on.
    await setIn(page, 'media_player.stereo', 'paused');
    await setIn(page, 'media_player.stereo', 'playing');
    assert.equal(await page.evaluate(() => window.__card._roomFx.running), false);
    assert.equal(await page.evaluate(() => !!window.__card._zoommenu.querySelector('.f3d-weather-button')), false);
    // On again: they come back.
    await page.evaluate(() => window.__card._zoommenu.querySelector('.f3d-room-fx-button').click());
    await until(page, () => window.__card._roomFx._emitters.filter((e) => e.level === 1).length === 3, null, 'back in');
    assert.equal((await button()).off, false);
    assert.deepEqual(errors, []);
    await page.close();

    // The weather has its own button and its own memory: one off doesn't turn the other off.
    const both = await open(
      { ...config, weather: 'weather.home', weather_count: 0, weather_effects: 'yes' },
      { ...playing, ...weatherStates('rainy') },
    );
    assert.deepEqual(
      await both.page.evaluate(() => [
        !!window.__card._zoommenu.querySelector('.f3d-weather-button'),
        !!window.__card._zoommenu.querySelector('.f3d-room-fx-button'),
      ]),
      [true, true],
    );
    await fxIn(both.page);
    await both.page.evaluate(() => window.__card._zoommenu.querySelector('.f3d-weather-button').click());
    await both.page.waitForTimeout(300);
    assert.deepEqual(
      await both.page.evaluate(() => [window.__card._weatherFx.running, window.__card._roomFx.running]),
      [false, true],
      'the weather is off, the animations go on',
    );
    assert.deepEqual(both.errors, []);
    await both.page.close();

    // kiosk: yes has no buttons, and the animations run.
    const kiosk = await open({ ...config, kiosk: 'yes' }, playing);
    await fxIn(kiosk.page);
    assert.equal(
      await kiosk.page.evaluate(() => !!window.__card._zoommenu.querySelector('.f3d-room-fx-button')),
      false,
    );
    assert.equal(await kiosk.page.evaluate(() => window.__card._roomFx.running), true);
    assert.deepEqual(kiosk.errors, []);
    await kiosk.page.close();
  },
);

test(
  'room animations: quality: low has fewer; max_fps and the light limit of 33 ms keep the frames; a card out of sight stops',
  { timeout: TIMEOUT },
  async () => {
    const config = (extra) => fxHouse({ people: [sleeper()], ...extra });
    const playing = fxStates({
      'climate.living': { state: 'cool', attributes: { hvac_action: 'cooling' } },
      ...sleepStates({ 'binary_sensor.bed_mario': { state: 'on', attributes: {} } }),
    });
    const counts = async (extra) => {
      const opened = await open(config(extra), playing);
      const n = await opened.page.evaluate(() =>
        Object.fromEntries(Object.entries(window.__card._roomFx._layers).map(([k, l]) => [k, l.position.length / 3])),
      );
      assert.deepEqual(opened.errors, []);
      await opened.page.close();
      return n;
    };
    const high = await counts({ quality: 'high' });
    const low = await counts({ quality: 'low' });
    // Six notes in two kinds, ten puffs of air for each of the two rooms that have it... here one is cooling
    // but both have the particles; three Z.
    assert.deepEqual(high, { note0: 3, note1: 3, air: 20, sleep: 3 });
    assert.deepEqual(low, { note0: 2, note1: 1, air: 10, sleep: 2 });

    // The frames drawn in a second, with the animations on: at most 30 (the light limit of 33 ms), and
    // max_fps wins when it is lower.
    const fps = async (extra) => {
      const opened = await open(config(extra), playing);
      await until(opened.page, () => window.__card._to_animate, null, 'the animations run the loop');
      await opened.page.waitForTimeout(1500);
      const result = await opened.page.evaluate(async () => {
        const f0 = window.__card._renderer.info.render.frame;
        const t0 = performance.now();
        await new Promise((r) => setTimeout(r, 2000));
        return (window.__card._renderer.info.render.frame - f0) / ((performance.now() - t0) / 1000);
      });
      assert.deepEqual(opened.errors, []);
      await opened.page.close();
      return result;
    };
    const normal = await fps({});
    assert.ok(normal > 3, 'frames are drawn: ' + normal);
    assert.ok(normal < 33, 'at most 30 a second with only the animations: ' + normal);
    const ten = await fps({ max_fps: 10 });
    assert.ok(ten > 4 && ten < 11, 'max_fps 10: ' + ten);
    assert.ok((await fps({ quality: 'low' })) < 33, 'quality: low: at most 30');

    // Out of sight: the loop stops and no frame is drawn; in sight it goes on.
    const { page, errors } = await open(config(), playing);
    await until(page, () => window.__card._to_animate, null, 'the loop runs');
    await page.evaluate(() => {
      window.__card._isVisible = false;
      window.__card._startOrStopAnimationLoop();
    });
    assert.equal(await page.evaluate(() => window.__card._to_animate), false, 'out of sight: the loop stops');
    const f = await frames(page);
    await page.waitForTimeout(500);
    assert.equal(await frames(page), f, 'out of sight: no frame');
    await page.evaluate(() => {
      window.__card._isVisible = true;
      window.__card._startOrStopAnimationLoop();
    });
    assert.equal(await page.evaluate(() => window.__card._to_animate), true, 'in sight: the loop goes on');
    assert.deepEqual(errors, []);
    await page.close();
  },
);

test(
  'room animations: 20 changes of state leave the memory of the GPU and the scene as they were; a new card frees what the old one had',
  { timeout: TIMEOUT },
  async () => {
    const { page, errors } = await open(fxHouse({ people: [sleeper()] }), sleepStates(fxStates()));
    const memory = () =>
      page.evaluate(() => {
        const card = window.__card;
        card._render();
        const info = card._renderer.info;
        let objects = 0;
        card._scene.traverse(() => objects++);
        return {
          geometries: info.memory.geometries,
          textures: info.memory.textures,
          programs: info.programs.length,
          objects,
        };
      });
    const round = async (k) => {
      const playing = k % 2 === 0;
      await setIn(page, 'media_player.stereo', playing ? 'playing' : 'paused');
      await setIn(page, 'climate.living', playing ? 'cool' : 'off', { hvac_action: playing ? 'cooling' : 'off' });
      await setIn(page, 'climate.bed', playing ? 'heat' : 'off', { hvac_action: playing ? 'heating' : 'off' });
      await setIn(page, 'binary_sensor.bed_mario', playing ? 'on' : 'off');
      await page.evaluate(() => {
        const fx = window.__card._roomFx;
        for (let f = 0; f < 12; f++) fx.step(0.1);
        window.__card._render();
      });
    };
    // The first rounds make every program the animations need.
    for (let k = 0; k < 2; k++) await round(k);
    const first = await memory();
    for (let k = 0; k < 20; k++) await round(k);
    assert.deepEqual(await memory(), first, 'geometries, textures, programs and objects as before 20 changes');
    assert.equal(first.textures > 0 && first.geometries > 0, true);

    // A new card (the editor's reload, a new configuration): what the old scene had is freed, once, and
    // the new one has one group of its own.
    await page.evaluate(() => {
      const card = window.__card;
      window.__disposed = { geometries: 0, textures: 0, materials: 0 };
      const group = card._scene.getObjectByName('f3d_room_fx');
      group.children.forEach((points) => {
        points.geometry.addEventListener('dispose', () => window.__disposed.geometries++);
        points.material.addEventListener('dispose', () => window.__disposed.materials++);
        points.material.map.addEventListener('dispose', () => window.__disposed.textures++);
      });
      window.__layers = group.children.length;
    });
    await page.evaluate(() => window.__card.rerender());
    await page.waitForFunction(() => window.__card._modelready && window.__card._roomFx.enabled, null, {
      timeout: 120000,
    });
    const freed = await page.evaluate(() => ({ ...window.__disposed, layers: window.__layers }));
    assert.deepEqual(freed, { geometries: 4, textures: 4, materials: 4, layers: 4 }, 'all freed');
    const groups = await page.evaluate(() => {
      let n = 0;
      window.__card._scene.traverse((o) => o.name === 'f3d_room_fx' && n++);
      return n;
    });
    assert.equal(groups, 1, 'one group in the new scene');
    // The new card works: the states are read again.
    await setIn(page, 'media_player.stereo', 'playing');
    await fxIn(page, 0);
    assert.deepEqual(await fxLook(page).then((l) => l.emitters.map((e) => e.kind)), ['music', 'air', 'air', 'sleep']);
    assert.deepEqual(errors, []);
    await page.close();
  },
);

test(
  'room animations: the notes and the Z letters of a hidden level hide with it, and come back with it',
  { timeout: TIMEOUT },
  async () => {
    // The bedroom is on level 1: its music and its sleeper hide with it.
    const config = fxHouse({
      objfile: 'levels.obj',
      rooms: [
        { name: 'Living', object_id: 'floor_living', music: 'media_player.stereo' },
        { name: 'Bedroom', object_id: 'floor_bed', music: 'media_player.bed_radio' },
      ],
      people: [sleeper()],
      markers: [{ entity: 'person.mario', object_id: 'bed' }],
    });
    const { page, errors } = await open(
      config,
      sleepStates(
        fxStates({
          'media_player.bed_radio': { state: 'playing', attributes: {} },
          'binary_sensor.bed_mario': { state: 'on', attributes: {} },
        }),
      ),
    );
    await until(page, () => window.__card._roomFx._emitters.every((e) => e.level === 1), null, 'all three are in');
    const bedroom = await roomBox(page, 'Bedroom');
    const where = async () => {
      const look = await fxLook(page);
      const inBed = (p) => p.x > bedroom.minX;
      const seen = fxSeen(look, 'note0', 'note1', 'sleep');
      return { upstairs: seen.filter(inBed).length, downstairs: seen.filter((p) => !inBed(p)).length };
    };
    let seen = await where();
    assert.ok(seen.upstairs > 0 && seen.downstairs > 0, 'both floors: ' + JSON.stringify(seen));
    // Only level 0: nothing in the bedroom (notes and Z letters), and the living room goes on.
    await page.evaluate(() => window.__card._setVisibleLevel(0));
    await page.waitForTimeout(300);
    seen = await where();
    assert.equal(seen.upstairs, 0, 'the level is hidden: its notes and letters too');
    assert.ok(seen.downstairs > 0, 'the living room goes on');
    // Only level 1: the living room's notes hide.
    await page.evaluate(() => window.__card._setVisibleLevel(1));
    await page.waitForTimeout(300);
    seen = await where();
    assert.equal(seen.downstairs, 0, 'the living room is hidden');
    assert.ok(seen.upstairs > 0);
    // The levels hidden and shown while nothing is on screen: the loop stops, and starts again with the level.
    await page.evaluate(() => window.__card._setVisibleLevel(1));
    await setIn(page, 'media_player.stereo', 'paused');
    await setIn(page, 'media_player.bed_radio', 'paused');
    await setIn(page, 'binary_sensor.bed_mario', 'off');
    await fxOut(page);
    await setIn(page, 'media_player.stereo', 'playing');
    await page.evaluate(() => window.__card._setVisibleLevel(0));
    await fxIn(page, 0);
    assert.equal(await page.evaluate(() => window.__card._to_animate), true);
    // The living room is hidden, the radio plays: with only the living room hidden, no loop for nothing.
    await page.evaluate(() => window.__card._setVisibleLevel(1));
    await until(page, () => !window.__card._roomFx.running, null, 'a hidden room runs nothing');
    await still(page, 'and the loop stops');
    await page.evaluate(() => window.__card._setVisibleLevel(-1));
    await until(page, () => window.__card._roomFx.running, null, 'shown again: it runs again');
    assert.deepEqual(errors, []);
    await page.close();
  },
);

test(
  'card editor: the room has music and air, a person has sleep_entity and sleep_states, an entity has effect; they are written as the card reads them',
  { timeout: TIMEOUT },
  async () => {
    const config = fxHouse({
      people: [{ entity: 'person.mario', sleep_entity: 'binary_sensor.bed_mario' }],
      entities: [{ entity: 'media_player.tv', type3d: 'color', object_id: 'table' }],
    });
    const { page, errors } = await open(config, sleepStates(fxStates()));
    const seen = await page.evaluate(async () => {
      const card = window.__card;
      const ed = await card.constructor.getConfigElement();
      ed.hass = window.__hass();
      ed.setConfig(JSON.parse(JSON.stringify(card._config)));
      document.body.append(ed);
      await new Promise((r) => setTimeout(r, 200));
      ed._mode = 'ready';
      const open = async (list, index) => {
        ed._view = { list, index };
        await ed.updateComplete;
        const fields = {};
        const forms = [...ed.shadowRoot.querySelectorAll('ha-form')];
        forms.forEach((form) => {
          const walk = (s) =>
            s.forEach((x) =>
              x.schema
                ? walk(x.schema)
                : (fields[x.name] = {
                    label: form.computeLabel(x),
                    help: form.computeHelper(x),
                    selector: Object.keys(x.selector || {})[0],
                    options: x.selector && x.selector.select && x.selector.select.options,
                    multiple: !!(x.selector && x.selector.select && x.selector.select.multiple),
                    value: form.data && form.data[x.name],
                    form,
                  }),
            );
          walk(form.schema);
        });
        const headings = [...ed.shadowRoot.querySelectorAll('.heading')].map((h) => h.textContent.trim());
        return { fields, headings };
      };
      const change = async (field, value) => {
        field.form.dispatchEvent(
          new CustomEvent('value-changed', { detail: { value: { ...field.form.data, ...value } } }),
        );
        await ed.updateComplete;
      };
      const strip = (o) => Object.fromEntries(Object.entries(o).map(([k, { form, ...rest }]) => [k, rest]));
      const room = await open('rooms', 0);
      await change(room.fields.music, { music: 'media_player.kitchen', air: '' });
      const roomAfter = JSON.parse(JSON.stringify(ed._config.rooms[0]));
      const person = await open('people', 0);
      await change(person.fields.sleep_states, { sleep_states: ['night', 'dnd'] });
      const personAfter = JSON.parse(JSON.stringify(ed._config.people[0]));
      const person2 = await open('people', 0);
      await change(person2.fields.sleep_states, { sleep_states: [] });
      const personEmpty = JSON.parse(JSON.stringify(ed._config.people[0]));
      const entity = await open('entities', 0);
      const effectShown = entity.fields.effect.value;
      await change(entity.fields.effect, { effect: 'air' });
      const entityAir = ed._config.entities[0].effect;
      const entity2 = await open('entities', 0);
      await change(entity2.fields.effect, { effect: 'none' });
      const entityNone = 'effect' in ed._config.entities[0];
      return {
        room: { fields: strip(room.fields), headings: room.headings },
        person: strip(person.fields),
        entity: strip(entity.fields),
        roomAfter,
        personAfter,
        personEmpty,
        effectShown,
        entityAir,
        entityNone,
      };
    });
    assert.equal(seen.room.fields.music.label, 'Music (media player)');
    assert.equal(seen.room.fields.air.label, 'Air (climate)');
    assert.match(seen.room.fields.music.help, /Notes rise/);
    assert.match(seen.room.fields.air.help, /Cold \(blue\) or warm \(orange\)/);
    assert.ok(seen.room.headings.includes('Animations in the room'), seen.room.headings.join(' | '));
    assert.equal(seen.room.fields.music.selector, 'entity');
    assert.equal(seen.room.fields.air.selector, 'entity');
    assert.equal(seen.person.sleep_entity.label, 'Sleep entity');
    assert.match(seen.person.sleep_entity.help, /Z letters/);
    assert.equal(seen.person.sleep_states.label, 'Sleeping states');
    assert.equal(seen.person.sleep_states.help, 'Default on, sleeping, asleep');
    assert.equal(seen.person.sleep_states.multiple, true);
    assert.deepEqual(
      seen.person.sleep_states.options.map((o) => o.value),
      ['on', 'sleeping', 'asleep'],
    );
    assert.equal(seen.person.sleep_entity.value, 'binary_sensor.bed_mario');
    assert.equal(seen.entity.effect.label, 'Animation');
    assert.deepEqual(
      seen.entity.effect.options.map((o) => o.label),
      ['None', 'Notes (media player)', 'Air (climate)'],
    );
    assert.equal(seen.effectShown, 'none', 'no animation shown as none');
    assert.equal(seen.roomAfter.music, 'media_player.kitchen');
    assert.equal('air' in seen.roomAfter, false, 'a field emptied leaves the configuration');
    assert.deepEqual(seen.personAfter.sleep_states, ['night', 'dnd']);
    assert.equal(seen.personAfter.sleep_entity, 'binary_sensor.bed_mario');
    assert.equal('sleep_states' in seen.personEmpty, false, 'an empty list of states is the usual ones');
    assert.equal(seen.entityAir, 'air');
    assert.equal(seen.entityNone, false, 'none is the same as without the option');
    assert.deepEqual(errors, []);
    await page.close();
  },
);

test(
  'room labels: they hide with the level of their room, also when their value changes',
  { timeout: TIMEOUT },
  async () => {
    const temperature = (state) => ({ state: String(state), attributes: { unit_of_measurement: '°C' } });
    const { page, errors } = await open(
      house({
        objfile: 'levels.obj',
        sun: 'no',
        room_colors: 'temperature',
        rooms: [
          { name: 'Living', object_id: 'floor_living', temperature: 'sensor.t_living' },
          { name: 'Bedroom', object_id: 'floor_bed', temperature: 'sensor.t_bed' },
        ],
      }),
      states({ 'sensor.t_living': temperature(21), 'sensor.t_bed': temperature(18) }),
    );
    await page.evaluate(() => window.__card._setMapMode('temperature'));
    const shown = () =>
      page.evaluate(() => window.__card._roomMaps._views.filter((r) => r.label?.visible).map((r) => r.labelText));
    const level = (n) => page.evaluate((i) => window.__card._setVisibleLevel(i), n);
    assert.equal((await shown()).length, 2, 'both floors: both labels');
    await level(0);
    assert.equal((await shown()).length, 1, 'the bedroom is hidden: its label too');
    assert.match((await shown())[0], /21/);
    // A new value redraws the label, which stays hidden with its level.
    await setIn(page, 'sensor.t_bed', '19');
    await until(page, () => window.__card._roomMaps._views.some((r) => /19/.test(r.labelText)), null, 'the new value');
    assert.equal((await shown()).length, 1, 'still hidden');
    await level(1);
    assert.equal((await shown()).length, 1);
    assert.match((await shown())[0], /19/, 'the bedroom has its new value');
    // Another map, without labels: showing the levels again doesn't bring the old ones back.
    await page.evaluate(() => window.__card._setMapMode('none'));
    await level(-1);
    assert.deepEqual(await shown(), [], 'no map, no labels');
    assert.deepEqual(errors, []);
    await page.close();
  },
);

test(
  'doors: open while on, open or opening, closed with the other states, swinging and sliding',
  { timeout: TIMEOUT },
  async () => {
    const door = (entity, object_id, options) => ({
      entity,
      type3d: 'door',
      object_id,
      door: { side: 'left', ...options },
    });
    const { page, errors } = await open(
      house({
        entities: [
          door('cover.swing', 'tv_body', { doortype: 'swing', direction: 'inner', degrees: 90 }),
          door('cover.slide', 'wardrobe', { doortype: 'slide', percentage: 100 }),
        ],
      }),
      states({
        'cover.swing': { state: 'closed', attributes: {} },
        'cover.slide': { state: 'closed', attributes: {} },
      }),
    );
    const boxes = async () => [await worldBox(page, 'tv_body'), await worldBox(page, 'wardrobe')].flat(2);
    const closed = await boxes();
    const moved = async () => {
      const now = await boxes();
      return [0, 6].map((from) => now.slice(from, from + 6).some((v, i) => Math.abs(v - closed[from + i]) > 1));
    };
    for (const [state, open] of [
      ['opening', true],
      ['open', true],
      ['closing', false],
      ['closed', false],
      ['open', true],
      ['unavailable', false],
      ['on', true],
      ['off', false],
    ]) {
      await page.evaluate(
        (state) => ['cover.swing', 'cover.slide'].forEach((id) => window.__setState(id, state)),
        state,
      );
      await still(page);
      assert.deepEqual(await moved(), [open, open], state + ': [swing, slide] open');
    }
    assert.deepEqual(errors, []);
    await page.close();
  },
);

test(
  'doors and covers: opened and closed again with nothing drawn in between (out of sight, or a tab in the background), they are closed when seen; the last state wins',
  { timeout: TIMEOUT },
  async () => {
    const door = (entity, object_id, options) => ({
      entity,
      type3d: 'door',
      object_id,
      door: { side: 'left', ...options },
    });
    const ids = ['cover.swing', 'cover.slide', 'cover.shade'];
    const objects = ['tv_body', 'wardrobe', 'table'];
    const { page, errors } = await open(
      house({
        entities: [
          door(ids[0], objects[0], { doortype: 'swing', direction: 'inner', degrees: 90 }),
          door(ids[1], objects[1], { doortype: 'slide', percentage: 100 }),
          { entity: ids[2], type3d: 'cover', object_id: objects[2], cover: { pane: objects[2], side: 'up' } },
        ],
      }),
      states(Object.fromEntries(ids.map((id) => [id, { state: 'closed', attributes: {} }]))),
    );
    await still(page);
    const boxes = async () => {
      const found = [];
      for (const name of objects) found.push((await worldBox(page, name)).flat());
      return found;
    };
    const closed = await boxes();
    const moved = async () => (await boxes()).map((box, k) => box.some((v, i) => Math.abs(v - closed[k][i]) > 1));
    // The states one after the other, in one go: no frame between them.
    const go = (...list) =>
      page.evaluate(
        ([ids, list]) => list.forEach((state) => ids.forEach((id) => window.__setState(id, state))),
        [ids, list],
      );
    const sight = (seen) =>
      page.evaluate((seen) => {
        window.__card._isVisible = seen;
        window.__card._startOrStopAnimationLoop();
      }, seen);
    const ALL = [true, true, true];
    const NONE = [false, false, false];

    for (const [list, open, message] of [
      [['open', 'closed'], NONE, 'opened and closed'],
      [['open'], ALL, 'opened'],
      [['closed', 'open'], ALL, 'closed and opened'],
      [['closed'], NONE, 'closed'],
    ]) {
      await sight(false);
      await go(...list);
      await sight(true);
      await still(page);
      assert.deepEqual(await moved(), open, 'out of sight: ' + message);
    }
    await go('open', 'closed');
    await still(page);
    assert.deepEqual(await moved(), NONE, 'in sight, before a frame');
    // Closed while they are still opening: they come back.
    await go('open');
    await page.waitForTimeout(400);
    await go('closed');
    await still(page);
    assert.deepEqual(await moved(), NONE, 'closed half way');
    assert.deepEqual(errors, []);
    await page.close();
  },
);

// --- The camera and the taps on a phone (2.17.0) ---------------------------------------------------

// Where the camera is: how far from its target, its planes, and the depth of the nearest and the
// farthest corner of the model, from its geometry.
const cameraReach = (page) =>
  page.evaluate(() => {
    const card = window.__card;
    card._render();
    const camera = card._camera;
    const v = camera.position.clone();
    const depths = [];
    card._bboxmodel.updateMatrixWorld(true);
    card._bboxmodel.traverse((o) => {
      if (!o.isMesh) return;
      o.geometry.computeBoundingBox();
      const b = o.geometry.boundingBox;
      for (const x of [b.min.x, b.max.x])
        for (const y of [b.min.y, b.max.y])
          for (const z of [b.min.z, b.max.z])
            depths.push(-v.set(x, y, z).applyMatrix4(o.matrixWorld).applyMatrix4(camera.matrixWorldInverse).z);
    });
    return {
      distance: camera.position.distanceTo(card._controls.target),
      radius: card._modelRadius,
      near: camera.near,
      far: camera.far,
      nearest: Math.min(...depths),
      farthest: Math.max(...depths),
    };
  });
// Turns the wheel of the mouse over the model, away from it or towards it, until the camera stops.
const wheel = async (page, by) => {
  await page.mouse.move(430, 320);
  let last;
  for (let k = 0; k < 40; k++) {
    for (let n = 0; n < 10; n++) await page.mouse.wheel(0, by);
    await page.waitForTimeout(60);
    const { distance } = await cameraReach(page);
    if (last !== undefined && Math.abs(distance - last) < 0.01 * last) return;
    last = distance;
  }
};

test(
  'camera: the zoom stops near and far, also with a wide model, which is never cut off; the views and the options set the limits',
  { timeout: TIMEOUT },
  async () => {
    // The test house four times as big: 14 times its radius is over the 20000 the far plane was fixed at.
    server.serve(
      '/local/floor3d/wide.obj',
      objFile().replace(/^v (\S+) (\S+) (\S+)/gm, (_, ...p) => 'v ' + [p[0], p[1], p[2]].map((n) => n * 4).join(' ')),
    );
    const wide = { objfile: 'wide.obj', shadow: 'no', camera_position: { x: 0, y: 4000, z: 3400 } };
    let { page, errors } = await open(house(wide));
    await wheel(page, 1000);
    let at = await cameraReach(page);
    assert.ok(14 * at.radius > 20000, 'a wide model: ' + JSON.stringify(at));
    assert.ok(at.distance > 13 * at.radius && at.distance < 14.01 * at.radius, 'stops far: ' + JSON.stringify(at));
    assert.ok(at.farthest < at.far, 'the whole model is before the far plane: ' + JSON.stringify(at));
    assert.ok(at.nearest > at.near, 'and after the near one: ' + JSON.stringify(at));
    await wheel(page, -1000);
    at = await cameraReach(page);
    assert.ok(at.distance > 0.099 * at.radius && at.distance < 0.12 * at.radius, 'stops near: ' + JSON.stringify(at));
    assert.deepEqual(errors, []);
    await page.close();

    // A view nearer than the limit is still reached, and the camera goes as near as half of it.
    const views = [
      { zoom: 'Close', camera_position: { x: 0, y: 60, z: 40 }, camera_target: { x: 0, y: 30, z: 0 } }, // 50 cm
    ];
    ({ page, errors } = await open(house({ zoom_areas: views, shadow: 'no' })));
    let limits = await page.evaluate(() => [window.__card._controls.minDistance, window.__card._controls.maxDistance]);
    assert.ok(Math.abs(limits[0] - 25) < 0.01, 'half of the nearest view: ' + limits);
    // The same for a view of an object, which has a distance.
    limits = await page.evaluate(() => {
      const card = window.__card;
      card._config = { ...card._config, zoom_areas: [{ zoom: 'Table', object_id: 'table', distance: 60 }] };
      card._limitCamera();
      return [card._controls.minDistance, card._controls.maxDistance];
    });
    assert.ok(Math.abs(limits[0] - 30) < 0.01, 'half of the distance of the view: ' + limits);
    assert.deepEqual(errors, []);
    await page.close();

    // The options, also as text; the far one is never under the near one.
    ({ page, errors } = await open(house({ camera_min_distance: '300', camera_max_distance: 2000, shadow: 'no' })));
    await wheel(page, 1000);
    at = await cameraReach(page);
    assert.ok(Math.abs(at.distance - 2000) < 2, 'camera_max_distance: ' + at.distance);
    await wheel(page, -1000);
    at = await cameraReach(page);
    assert.ok(Math.abs(at.distance - 300) < 1, 'camera_min_distance: ' + at.distance);
    limits = await page.evaluate(() => {
      const card = window.__card;
      card._config = { ...card._config, camera_min_distance: 500, camera_max_distance: 100 };
      card._limitCamera();
      return [card._controls.minDistance, card._controls.maxDistance];
    });
    assert.deepEqual(limits, [500, 500]);
    assert.deepEqual(errors, []);
    await page.close();
  },
);

test(
  'camera_pan: ground moves the view along the ground, screen (the default) up and down the screen',
  { timeout: TIMEOUT },
  async () => {
    const pan = async (extra) => {
      const { page, errors } = await open(house({ shadow: 'no', ...extra }));
      const target = () => page.evaluate(() => window.__card._controls.target.toArray());
      const before = await target();
      await page.mouse.move(430, 320);
      await page.mouse.down({ button: 'right' });
      await page.mouse.move(430, 420, { steps: 5 });
      await page.mouse.up({ button: 'right' });
      await until(
        page,
        ([x, y, z]) => window.__card._controls.target.distanceTo({ x, y, z }) > 20,
        before,
        'the view moves',
      );
      const after = await target();
      assert.deepEqual(errors, []);
      await page.close();
      return after.map((n, i) => n - before[i]);
    };
    const ground = await pan({ camera_pan: 'ground' });
    assert.ok(Math.abs(ground[1]) < 0.001 && Math.abs(ground[2]) > 20, 'along the ground: ' + ground);
    const screen = await pan({});
    assert.ok(Math.abs(screen[1]) > 10, 'up the screen: ' + screen);
  },
);

// A tap of a finger or of the mouse, as the card gets it.
const tapWith = (page, pointerType, [x, y]) =>
  page.evaluate(
    ([pointerType, x, y]) => {
      const canvas = window.__card._renderer.domElement;
      const e = { pointerType, clientX: x, clientY: y, pointerId: 1, isPrimary: true, button: 0, bubbles: true };
      canvas.dispatchEvent(new PointerEvent('pointerdown', { ...e, buttons: 1, composed: true }));
      canvas.dispatchEvent(new PointerEvent('pointerup', { ...e, buttons: 0, composed: true }));
      return window.__calls.splice(0).map((c) => (c[0] === 'light' ? c[2].entity_id : c[0] + '.' + c[1]));
    },
    [pointerType, x, y],
  );
// The camera at a place, looking at another.
const lookFrom = (page, from, to) =>
  page.evaluate(
    ([from, to]) => {
      const card = window.__card;
      card._controls.minDistance = 0;
      card._camera.position.set(...from);
      card._controls.target.set(...to);
      card._controls.update();
      card._render();
    },
    [from, to],
  );

test(
  'taps: a tap near a lamp is for it, as wide as a finger; not through a wall, not on an object with its own tap, not for a lamp behind the camera',
  { timeout: TIMEOUT },
  async () => {
    const lamp = [lamps(1)[0]];
    const config = (extra) => house({ click: 'yes', shadow: 'no', entities: lamp, ...extra });
    let { page, errors } = await open(config());
    // The lamp from above: its middle, then beside it, over the floor.
    const [x, y] = await projected(page, [345, 255, 455]);
    assert.deepEqual(await tapWith(page, 'mouse', [x, y]), ['light.lamp_1'], 'on it');
    assert.deepEqual(await tapWith(page, 'touch', [x + 18, y]), ['light.lamp_1'], 'a finger beside it');
    assert.deepEqual(await tapWith(page, 'mouse', [x + 18, y]), [], 'the mouse is finer');
    assert.deepEqual(await tapWith(page, 'touch', [x + 45, y]), [], 'too far from it');

    // From outside, behind the north wall: the wall hides the lamp.
    await lookFrom(page, [-355, 200, -1200], [-355, 200, 0]);
    const behind = await projected(page, [345, 255, 455]);
    assert.deepEqual(await tapWith(page, 'touch', behind), [], 'through the wall');

    // The camera has the lamp at its back. The same point mirrored on the screen is not the lamp.
    await lookFrom(page, [-355, 150, 0], [-355, 150, 200]);
    const mirrored = await projected(page, [345, 255, 455]);
    assert.ok(mirrored[0] > 0 && mirrored[0] < 860 && mirrored[1] > 0 && mirrored[1] < 640, 'on the screen');
    assert.deepEqual(await tapWith(page, 'touch', mirrored), [], 'a lamp behind the camera');
    assert.deepEqual(errors, []);
    await page.close();

    // walls: low. The part of the wall that is cut away doesn't stop the tap.
    ({ page, errors } = await open(config({ walls: 'low' })));
    await lookFrom(page, [-355, 200, -1200], [-355, 200, 0]);
    const over = await projected(page, [345, 255, 455]);
    assert.deepEqual(await tapWith(page, 'touch', over), ['light.lamp_1'], 'over the low wall');
    assert.deepEqual(errors, []);
    await page.close();

    // The floor under the finger has a tap of its own.
    const gesture = {
      entity: 'sensor.t_living',
      type3d: 'gesture',
      object_id: 'floor_living',
      gesture: { domain: 'script', service: 'turn_on' },
    };
    const lamp26 = lamps(26)[25]; // from the camera it is over a free part of the floor
    ({ page, errors } = await open(config({ entities: [lamp26, gesture] })));
    const [x26, y26] = await projected(page, [465, 255, 855]);
    assert.deepEqual(await tapWith(page, 'touch', [x26, y26]), ['light.lamp_26'], 'on the lamp');
    assert.deepEqual(await tapWith(page, 'touch', [x26 + 18, y26]), ['script.turn_on'], 'the tap is of the floor');
    assert.deepEqual(errors, []);
    await page.close();
  },
);

test(
  'icons of the cameras and markers: a press that moves on turns the view and is not a tap on the icon; a tap still opens it',
  { timeout: TIMEOUT },
  async () => {
    const config = house({
      shadow: 'no',
      cameras: [{ entity: 'camera.door', position: [510, 80, 650] }],
      markers: [{ entity: 'sensor.t_living', object_id: 'bed' }],
    });
    const { page, errors } = await open(config, cameraStates());
    await moreInfo(page);
    for (const [selector, entity] of [
      ['.f3d-pin:not(.f3d-marker)', 'camera.door'],
      ['.f3d-marker', 'sensor.t_living'],
    ]) {
      const middle = () =>
        page.evaluate((selector) => {
          const r = window.__card.shadowRoot.querySelector(selector).getBoundingClientRect();
          return [(r.left + r.right) / 2, (r.top + r.bottom) / 2];
        }, selector);
      const angle = () => page.evaluate(() => window.__card._controls.getAzimuthalAngle());
      const before = await angle();
      let [x, y] = await middle();
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x + 90, y, { steps: 9 });
      await page.mouse.up();
      await until(
        page,
        (before) => Math.abs(window.__card._controls.getAzimuthalAngle() - before) > 0.2,
        before,
        selector + ': the view turns',
      );
      assert.deepEqual(await page.evaluate(() => window.__moreInfo), [], selector + ': not a tap');
      // The finger is up: the view doesn't follow it any more.
      const end = await angle();
      await page.mouse.move(x - 60, y, { steps: 4 });
      assert.ok(Math.abs((await angle()) - end) < 0.02, selector + ': let go');
      [x, y] = await middle();
      await page.mouse.click(x, y);
      assert.deepEqual(await page.evaluate(() => window.__moreInfo.splice(0)), [entity], selector + ': a tap opens it');
    }
    assert.deepEqual(errors, []);
    await page.close();
  },
);

test(
  'panel view: the card leaves out the safe areas of the phone, so that the page does not scroll under the fingers',
  { timeout: TIMEOUT },
  async () => {
    const { page, errors } = await open(house({ shadow: 'no' }));
    const height = (areas) =>
      page.evaluate(async (areas) => {
        const card = window.__card;
        card.isPanel = true;
        card.style.setProperty('--header-height', '56px');
        Object.entries(areas).forEach(([name, value]) => card.style.setProperty(name, value));
        card.requestUpdate();
        await card.updateComplete;
        const box = card.shadowRoot.querySelector('ha-card');
        box.style.display = 'block'; // the test page has no ha-card
        const style = getComputedStyle(box);
        return [parseFloat(style.height), style.touchAction, window.innerHeight];
      }, areas);
    let [px, touch, screen] = await height({});
    assert.equal(px, screen - 56, 'without safe areas: as before');
    [px, touch, screen] = await height({ '--safe-area-inset-top': '40px', '--safe-area-inset-bottom': '32px' });
    assert.equal(px, screen - 56 - 72);
    assert.equal(touch, 'none');
    assert.deepEqual(errors, []);
    await page.close();
  },
);

test(
  'card editor: camera_min_distance, camera_max_distance and camera_pan are in the camera section, with a text each',
  { timeout: TIMEOUT },
  async () => {
    const { page, errors } = await open(house({ shadow: 'no', camera_max_distance: 5000 }));
    const seen = await page.evaluate(async () => {
      const card = window.__card;
      const ed = await card.constructor.getConfigElement();
      ed.hass = window.__hass();
      ed.setConfig(JSON.parse(JSON.stringify(card._config)));
      document.body.append(ed);
      await new Promise((r) => setTimeout(r, 200));
      ed._mode = 'ready';
      ed._expanded = ['view'];
      await ed.updateComplete;
      const fields = {};
      for (const form of ed.shadowRoot.querySelectorAll('ha-form')) {
        const walk = (s) =>
          s.forEach((x) =>
            x.schema
              ? walk(x.schema)
              : (fields[x.name] = {
                  label: form.computeLabel(x),
                  help: form.computeHelper(x),
                  value: form.data?.[x.name],
                  options: x.selector?.select?.options?.map((o) => o.label),
                }),
          );
        walk(form.schema);
      }
      return ['camera_min_distance', 'camera_max_distance', 'camera_pan'].map((name) => fields[name]);
    });
    const [min, max, pan] = seen;
    assert.equal(min.label, 'Nearest zoom');
    assert.equal(max.label, 'Farthest zoom');
    assert.equal(max.value, 5000);
    assert.equal(pan.value, 'screen', 'the default shown');
    assert.deepEqual(pan.options, ['Up, down and sideways on the screen', 'Along the ground']);
    assert.ok(min.help && max.help && pan.help, 'a help each');
    assert.deepEqual(errors, []);
    await page.close();
  },
);

// --- The clouds as a layer (weather_clouds: layer, 2.17.0) -----------------------------------------

const layerHouse = (extra = {}) => weatherHouse({ weather_clouds: 'layer', ...extra });
const layerLook = (page) =>
  page.evaluate(() => {
    const fx = window.__card._weatherFx;
    const layer = fx._layer;
    return {
      layer: !!layer && layer.group.visible,
      cover: layer && layer._uniforms.uCover.value,
      puffs: fx._cloudsActive,
      running: fx.running,
      drift: layer && layer._drift.toArray(),
    };
  });

test(
  'weather_clouds: layer covers what cloud_coverage says, or the condition, in place of the puffs; without it nothing changes',
  { timeout: TIMEOUT },
  async () => {
    // The default: the puffs, and no layer in the scene.
    let { page, errors } = await open(weatherHouse(), weatherStates('cloudy', { cloud_coverage: 80 }));
    assert.equal(await page.evaluate(() => !!window.__card._scene.getObjectByName('f3d_weather_layer')), false);
    assert.ok((await layerLook(page)).puffs > 0, 'the puffs');
    assert.deepEqual(errors, []);
    await page.close();

    ({ page, errors } = await open(layerHouse(), weatherStates('cloudy', { cloud_coverage: 80 })));
    let look = await layerLook(page);
    assert.equal(look.layer, true);
    assert.equal(look.cover, 0.8);
    assert.equal(look.puffs, 0, 'no puffs with the layer');
    // It drifts with the wind.
    await setWeather(page, 'cloudy', { wind_bearing: 270, wind_speed: 40 });
    const { drift } = await layerLook(page);
    await until(page, (x) => Math.abs(window.__card._weatherFx._layer._drift.x - x) > 0.001, drift[0], 'it drifts');
    // The coverage counts also with a condition that draws nothing; without it the condition does.
    await setWeather(page, 'sunny', { cloud_coverage: 25 });
    look = await layerLook(page);
    assert.deepEqual([look.layer, look.cover, look.running], [true, 0.25, true]);
    await setWeather(page, 'partlycloudy', { cloud_coverage: null });
    assert.equal((await layerLook(page)).cover, 0.45);
    // A clear sky: no layer, and the loop stops.
    await setWeather(page, 'sunny', { cloud_coverage: 0 });
    look = await layerLook(page);
    assert.deepEqual([look.layer, look.running], [false, false]);
    await still(page, 'the loop stops with a clear sky');
    assert.deepEqual(errors, []);
    await page.close();
  },
);

test(
  'weather_clouds: layer shows from above beside the house and is thin over it; a tap goes through it; a new scene frees its texture',
  { timeout: TIMEOUT },
  async () => {
    const config = layerHouse({
      click: 'yes',
      backgroundColor: '#000000',
      camera_position: { x: 0, y: 5000, z: 10 },
      weather_clouds_house: 0,
      entities: lamps(1),
    });
    const { page, errors } = await open(config, weatherStates('cloudy', { cloud_coverage: 100 }));
    // How much the picture changes with the layer, in the middle of the house and beside it.
    const change = await page.evaluate(() => {
      const card = window.__card;
      const canvas = card._renderer.domElement;
      const layer = card._weatherFx._layer;
      const read = () => {
        card._render();
        const copy = document.createElement('canvas');
        [copy.width, copy.height] = [canvas.width, canvas.height];
        const ctx = copy.getContext('2d');
        ctx.drawImage(canvas, 0, 0);
        const mean = (x, y) => {
          const d = ctx.getImageData(x * copy.width - 10, y * copy.height - 10, 20, 20).data;
          return d.reduce((sum, n, i) => (i % 4 === 3 ? sum : sum + n), 0) / (d.length * 0.75);
        };
        return { house: mean(0.5, 0.5), beside: mean(0.1, 0.5) };
      };
      layer.group.visible = false;
      const without = read();
      layer.group.visible = true;
      const withIt = read();
      return { house: Math.abs(withIt.house - without.house), beside: withIt.beside - without.beside };
    });
    assert.ok(change.beside > 20, 'the clouds beside the house: ' + JSON.stringify(change));
    assert.ok(change.house < 3, 'none over it with weather_clouds_house: 0: ' + JSON.stringify(change));

    await page.mouse.click(...(await projected(page, [345, 255, 455])));
    assert.deepEqual(
      await page.evaluate(() => window.__calls.map((c) => c[2].entity_id)),
      ['light.lamp_1'],
      'the tap goes through the clouds',
    );

    await page.evaluate(() => {
      window.__freed = 0;
      window.__old = window.__card._weatherFx._layer;
      window.__old._uniforms.uNoise.value.addEventListener('dispose', () => window.__freed++);
      window.__card.rerender();
    });
    await until(
      page,
      () =>
        window.__card._modelready &&
        window.__card._weatherFx._layer &&
        window.__card._weatherFx._layer !== window.__old,
      null,
      'the card is built again',
      120000,
    );
    assert.equal(await page.evaluate(() => window.__freed), 1, 'the texture of the old layer is freed');
    assert.deepEqual(errors, []);
    await page.close();
  },
);

test(
  'card editor: weather_clouds shows with weather_effects, and the options of the layer with layer',
  { timeout: TIMEOUT },
  async () => {
    const { page, errors } = await open(weatherHouse(), weatherStates('sunny'));
    const fieldsWith = (extra) =>
      page.evaluate(async (extra) => {
        const card = window.__card;
        const ed = await card.constructor.getConfigElement();
        ed.hass = window.__hass();
        ed.setConfig({ ...JSON.parse(JSON.stringify(card._config)), ...extra });
        document.body.append(ed);
        await new Promise((r) => setTimeout(r, 200));
        ed._mode = 'ready';
        ed._expanded = ['boxes'];
        await ed.updateComplete;
        const fields = {};
        for (const form of ed.shadowRoot.querySelectorAll('ha-form')) {
          const walk = (s) =>
            s.forEach((x) => {
              if (x.schema) walk(x.schema);
              else if (/^weather_clouds/.test(x.name))
                fields[x.name] = [form.computeLabel(x), form.data?.[x.name], !!form.computeHelper(x)];
            });
          walk(form.schema);
        }
        ed.remove();
        return fields;
      }, extra);
    assert.deepEqual(await fieldsWith({ weather_effects: 'no' }), {});
    assert.deepEqual(await fieldsWith({}), { weather_clouds: ['Clouds', 'puffs', true] });
    assert.deepEqual(await fieldsWith({ weather_clouds: 'layer', weather_clouds_house: 0.5 }), {
      weather_clouds: ['Clouds', 'layer', true],
      weather_clouds_opacity: ['Opacity of the clouds', 0.85, true],
      weather_clouds_house: ['Clouds over the house', 0.5, true],
      weather_clouds_radius: ['How far the clouds go', undefined, true],
    });
    assert.deepEqual(errors, []);
    await page.close();
  },
);

test(
  'door.tilt: a window tilts around its bottom edge with its second contact, swings open with the first, and comes back where it was',
  { timeout: TIMEOUT },
  async () => {
    const contact = (state) => ({ state, attributes: {} });
    // tv_body as the window: x 410-630, y 85-215, z 420-428, centred by the card (700 off).
    const closed = [-290, 85, -280, -70, 215, -272];
    const box = async (page) => (await worldBox(page, 'tv_body')).flat();
    const near = (found, expected, message) =>
      assert.ok(
        found.every((v, i) => Math.abs(v - expected[i]) <= 0.6),
        `${message}: ${found} instead of ${expected}`,
      );
    const window_ = (door) => ({
      entity: 'binary_sensor.window',
      type3d: 'door',
      object_id: 'tv_body',
      door: { doortype: 'swing', side: 'left', direction: 'inner', degrees: 90, tilt: 'binary_sensor.tilt', ...door },
    });
    const contacts = (open, tilt) =>
      states({ 'binary_sensor.window': contact(open), 'binary_sensor.tilt': contact(tilt) });
    // The box of a window 130 high and 8 thick, turned by the angle around the middle of its bottom.
    const leaning = (degrees, sign) => {
      const a = (degrees * Math.PI) / 180;
      const [sin, cos] = [Math.sin(a), Math.cos(a)];
      const z = [-4 * cos, 4 * cos, -4 * cos + sign * 130 * sin, 4 * cos + sign * 130 * sin].map((v) => v - 276);
      return [-290, 85 - 4 * sin, Math.min(...z), -70, 85 + 130 * cos + 4 * sin, Math.max(...z)];
    };

    for (const file of [{}, { objfile: 'home.glb', mtlfile: undefined }]) {
      const { page, errors } = await open(house({ ...file, entities: [window_({})] }), contacts('off', 'off'));
      const set = async (id, state) => {
        await page.evaluate(([id, state]) => window.__setState(id, state), [id, state]);
        await still(page);
      };
      near(await box(page), closed, 'closed');
      await set('binary_sensor.tilt', 'on');
      near(await box(page), leaning(10, -1), 'tilted by 10 degrees');
      await set('binary_sensor.window', 'on');
      const swung = await box(page);
      near([swung[1], swung[4]], [85, 215], 'open: upright, it swings');
      assert.ok(Math.abs(swung[5] - swung[2] - 220) <= 1, 'open: a quarter turn: ' + swung);
      // Closed with the tilt contact still on: tilted again.
      await set('binary_sensor.window', 'off');
      near(await box(page), leaning(10, -1), 'tilted again');
      await set('binary_sensor.tilt', 'unavailable');
      near(await box(page), closed, 'closed where it was');
      // Both contacts one after the other, before the first movement ends.
      await page.evaluate(() => {
        window.__setState('binary_sensor.tilt', 'on');
        window.__setState('binary_sensor.window', 'on');
        window.__setState('binary_sensor.window', 'off');
        window.__setState('binary_sensor.tilt', 'off');
      });
      await still(page);
      near(await box(page), closed, 'closed after quick changes');
      assert.deepEqual(errors, []);
      await page.close();
    }

    // Tilted when the card opens, the other way and by another angle.
    const outer = await open(
      house({ entities: [window_({ tilt_degrees: 20, tilt_direction: 'outer' })] }),
      contacts('off', 'on'),
    );
    await still(outer.page);
    near(await box(outer.page), leaning(20, 1), 'tilted from the start');
    assert.deepEqual(outer.errors, []);
    await outer.page.close();

    // Nothing tilts on a sliding door: the contact doesn't redraw the card at every update.
    const slide = await open(house({ entities: [window_({ doortype: 'slide' })] }), contacts('off', 'on'));
    await still(slide.page);
    const redrawn = await slide.page.evaluate(() => {
      const card = window.__card;
      return card._entityTypes.door.refresh(card._config.entities[0], 0, 'off');
    });
    assert.equal(redrawn, false, 'a sliding door with a tilt contact is not drawn again');
    near(await box(slide.page), closed, 'the sliding door stays');
    await slide.page.close();
  },
);

// --- Configure and Live: the editor set up by touching the house ------------------------------------

// The card editor beside its preview, as in the dialog of Home Assistant: the preview (window.__card) is
// built again at every configuration the editor sends (window.__sent). Everything the card asks of Home
// Assistant is counted in __asked: services, the actions and details of an entity, vibrations.
async function openEditor(config, stateSet = states(), { width = 1300, height = 700, narrow = false } = {}) {
  const { page, errors } = await open(config, stateSet, (p) => p.setViewportSize({ width, height }));
  await page.evaluate(
    async ({ config, narrow }) => {
      window.__asked = [];
      ['hass-action', 'hass-more-info', 'haptic', 'hass-notification'].forEach((type) =>
        window.addEventListener(type, (ev) => window.__asked.push([type, ev.detail]), true),
      );
      window.__sent = [];
      const setState = window.__setState;
      window.__setState = (...args) => {
        setState(...args);
        window.__card.hass = window.__hass();
      };
      window.__build = (next) => {
        const old = window.__card;
        const card = document.createElement('floor3d-card');
        card.setConfig(JSON.parse(JSON.stringify(next)));
        card.preview = true;
        card.hass = window.__hass();
        old.replaceWith(card);
        window.__card = card;
      };
      const wrap = document.getElementById('wrap');
      const panel = document.createElement('div');
      panel.id = 'panel';
      if (narrow) {
        // A phone: the editor, and the preview under it, in a dialog that scrolls.
        document.body.style.overflow = 'hidden';
        const dialog = document.createElement('div');
        dialog.id = 'dialog';
        dialog.style.cssText = 'position: fixed; inset: 0; overflow-y: auto';
        document.body.append(dialog);
        panel.style.cssText = 'min-height: 900px; padding: 8px; box-sizing: border-box';
        wrap.style.cssText = 'width: 100%; height: 420px';
        dialog.append(panel, wrap);
      } else {
        panel.style.cssText = 'position: fixed; left: 870px; top: 0; width: 420px; height: 100vh; overflow-y: auto';
        document.body.append(panel);
      }
      window.__edit = async (next) => {
        window.__ed?.remove();
        const ed = await window.__card.constructor.getConfigElement();
        ed.hass = window.__hass();
        ed.setConfig(JSON.parse(JSON.stringify(next)));
        ed.addEventListener('config-changed', (ev) => {
          window.__sent.push(ev.detail.config);
          ed.setConfig(JSON.parse(JSON.stringify(ev.detail.config)));
          window.__build(ev.detail.config);
        });
        ed._mode = 'ready'; // the test page has no Home Assistant forms: their fields are read and filled in
        window.__ed = ed;
        panel.append(ed);
        await ed.updateComplete;
      };
      window.__build(config);
      await window.__edit(config);
    },
    { config, narrow },
  );
  await rebuilt(page);
  return { page, errors };
}
const rebuilt = (page) => page.waitForFunction(() => window.__card._modelready, null, { timeout: 120000 });
// A tap of the mouse on a point of the model (its coordinates in the file).
const tapOn = async (page, point) => {
  const [x, y] = await projected(page, point);
  await page.waitForTimeout(400); // not the second tap of two
  await page.mouse.click(x, y);
  await page.evaluate(() => window.__ed?.updateComplete);
};
// The services called and the events sent to Home Assistant until now.
const asked = (page) => page.evaluate(() => [...window.__calls, ...window.__asked]);
const sent = (page) => page.evaluate(() => window.__sent);
// What the editor shows: its title, the hints and the data of the first form.
const shown = (page) =>
  page.evaluate(async () => {
    await window.__ed.updateComplete;
    const root = window.__ed.shadowRoot;
    return {
      title: root.querySelector('.subheader .title')?.textContent.trim(),
      hints: [...root.querySelectorAll('.hint')].map((h) => h.textContent.trim()),
      entity: [...root.querySelectorAll('ha-form')].find((f) => 'entity' in f.data)?.data.entity,
      index: window.__ed._view.index,
      outlined: window.__card._highlightHelpers.length,
    };
  });
// A field filled in by the user: the form that has it sends its new value, as ha-form does.
const fill = (page, name, value) =>
  page.evaluate(
    async ({ name, value }) => {
      const has = (schema) => schema.some((s) => (s.schema ? has(s.schema) : s.name === name));
      const form = [...window.__ed.shadowRoot.querySelectorAll('ha-form')].find((f) => has(f.schema));
      if (!form) throw new Error('no field ' + name);
      form.dispatchEvent(new CustomEvent('value-changed', { detail: { value: { ...form.data, [name]: value } } }));
      await window.__ed.updateComplete;
    },
    { name, value },
  );
const press = (page, label) =>
  page.evaluate(async (label) => {
    const button = [...window.__ed.shadowRoot.querySelectorAll('button, ha-button, ha-icon-button')].find(
      (b) => (b.label || b.textContent).trim() === label,
    );
    if (!button) throw new Error('no button ' + label);
    button.click();
    await window.__ed.updateComplete;
  }, label);
// The places of some objects of the house: the top of the table, the bed and the sofa, and two lamps.
const AT = { table: [510, 80, 650], bed: [950, 55, 550], sofa: [370, 50, 800], lamp_1: [345, 260, 455] };

test(
  'Configure: a tap on an object opens its entity, alone, with *, in a group, or the next one when several use it; nothing is asked of Home Assistant',
  { timeout: TIMEOUT },
  async () => {
    const config = house({
      click: 'yes',
      sun: 'no',
      shadow: 'no',
      object_groups: [{ object_group: 'furniture', objects: ['sofa', { object_id: 'bed' }] }],
      markers: [{ entity: 'sensor.t_living', object_id: 'table' }],
      chips: ['sensor.t_living'],
      entities: [
        { entity: 'light.lamp_1', type3d: 'light', object_id: 'lamp_*', light: {}, tap_action: { action: 'toggle' } },
        { entity: 'light.group', type3d: 'color', object_id: '<furniture>', colorcondition: [] },
        {
          entity: 'light.lamp_2',
          type3d: 'gesture',
          object_id: 'table',
          gesture: { domain: 'light', service: 'toggle' },
          double_tap_action: { action: 'toggle' },
          hold_action: { action: 'more-info' },
        },
        { entity: 'light.lamp_3', type3d: 'color', object_id: 'table', colorcondition: [] },
      ],
    });
    const { page, errors } = await openEditor(config);
    assert.ok((await shown(page)).hints.some((h) => h.startsWith('Tap an object in the preview')));
    await tapOn(page, AT.lamp_1);
    let s = await shown(page);
    assert.deepEqual([s.title, s.index, s.entity], ['Entity', 0, 'light.lamp_1'], 'its object_id has a *');
    await tapOn(page, AT.bed);
    s = await shown(page);
    assert.deepEqual([s.index, s.entity, s.outlined], [1, 'light.group', 2], 'the entity of the group, outlined');
    // The marker over the table lets the tap through. Two entities use the table: one after the other.
    await tapOn(page, AT.table);
    s = await shown(page);
    assert.equal(s.index, 2);
    assert.ok(
      s.hints.some((h) => h.startsWith('2 entities use table')),
      s.hints.join(' | '),
    );
    await tapOn(page, AT.table);
    assert.equal((await shown(page)).index, 3);
    await tapOn(page, AT.table);
    assert.equal((await shown(page)).index, 2, 'and round again');
    const [x, y] = await projected(page, AT.table);
    await page.waitForTimeout(400);
    await page.mouse.dblclick(x, y);
    assert.equal((await shown(page)).index, 3, 'a double click is one tap');
    // Everything else a tap did: a long press, two taps, a marker, a chip.
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.waitForTimeout(700);
    await page.mouse.up();
    await page.mouse.dblclick(x, y);
    await page.evaluate(() => {
      window.__card.shadowRoot.querySelector('.f3d-marker').click();
      window.__card._boxes.element('chips').querySelector('button, .chip').click();
    });
    await page.waitForTimeout(400); // longer than the wait for a second tap
    assert.deepEqual(await asked(page), []);
    assert.deepEqual(await sent(page), [], 'the configuration is as it was');
    // The editor closed: the taps are those of the card again.
    await page.evaluate(() => window.__ed.remove());
    const beside = await projected(page, [510, 20, 700]); // the front of the table, under its marker
    await page.mouse.move(5, 5); // the name of the object goes from under the pointer
    await page.waitForTimeout(400);
    await page.mouse.click(...beside);
    await page.mouse.click(...beside);
    await page.evaluate(() => window.__card.shadowRoot.querySelector('.f3d-marker').click());
    assert.deepEqual(
      (await asked(page)).map(([type, detail]) => [type, detail.action || detail.entityId]),
      [
        ['hass-action', 'double_tap'],
        ['hass-more-info', 'sensor.t_living'],
      ],
    );
    assert.deepEqual(errors, []);
    await page.close();
  },
);

test(
  'Configure: a tap on an object no entity uses makes one with the object written in; Back leaves nothing; once its entity is chosen it is in the configuration, which reopens the same',
  { timeout: TIMEOUT },
  async () => {
    const config = house({ sun: 'no', shadow: 'no', entities: lamps(2) });
    const { page, errors } = await openEditor(config);
    const entities = () => page.evaluate(() => window.__ed._config.entities.length);
    await tapOn(page, AT.table);
    let s = await shown(page);
    assert.deepEqual([s.title, s.index, s.entity, s.outlined], ['New entity', 2, '', 1]);
    assert.ok(
      s.hints.some((h) => h.startsWith('No entity uses table yet')),
      s.hints.join(' | '),
    );
    // Its type alone doesn't put it in the configuration.
    await fill(page, 'type3d', 'light');
    await tapOn(page, AT.table);
    assert.equal(
      await page.evaluate(() => window.__ed._draft.type3d),
      'light',
      'the same object again: what was chosen stays',
    );
    assert.equal(await entities(), 2);
    await press(page, 'Back');
    await page.waitForTimeout(1300); // longer than the delay of the editor
    assert.equal(await entities(), 2);
    assert.deepEqual(await sent(page), [], 'nothing is left of it');
    // Another object, picked in place of the first one while it is being made.
    await tapOn(page, AT.table);
    await page.evaluate(() => window.__ed._startPick({ path: ['entities', 2, 'object_id'] }));
    await tapOn(page, AT.bed);
    await fill(page, 'type3d', 'light');
    await fill(page, 'entity', 'light.lamp_9');
    s = await shown(page);
    assert.deepEqual([s.title, s.index, s.entity], ['Entity', 2, 'light.lamp_9']);
    await until(page, () => window.__sent.length === 1, null, 'the configuration goes to Home Assistant');
    const [saved] = await sent(page);
    const made = { entity: 'light.lamp_9', type3d: 'light', object_id: 'bed' };
    assert.deepEqual(saved.entities, [...config.entities, made]);
    assert.deepEqual(Object.keys(saved.entities[2])[0], 'entity', 'the entity written first');
    assert.deepEqual(
      Object.keys(saved).filter((key) => !(key in config)),
      [],
      'no option of the editor in it',
    );
    // Saved and opened again: the same, and nothing to send.
    await rebuilt(page);
    await page.evaluate((saved) => window.__edit(saved), saved);
    await tapOn(page, AT.bed);
    assert.equal((await shown(page)).entity, 'light.lamp_9');
    const again = await page.evaluate(() => {
      window.__ed._update({ ...window.__ed._config });
      return { sends: window.__ed._flush(), held: window.__ed._held };
    });
    assert.deepEqual([again.sends, JSON.parse(again.held)], [false, saved]);
    assert.deepEqual(await asked(page), []);
    assert.deepEqual(errors, []);
    await page.close();
  },
);

test(
  'Configure: a change still waiting does not take the tap away; it goes after it, or at once with a press elsewhere',
  { timeout: TIMEOUT },
  async () => {
    const { page, errors } = await openEditor(house({ sun: 'no', shadow: 'no', entities: lamps(1) }));
    const change = (name) => page.evaluate((name) => window.__ed._update({ ...window.__ed._config, name }), name);
    const [x, y] = await projected(page, AT.lamp_1);
    await change('One');
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.evaluate(() => window.__ed.dispatchEvent(new FocusEvent('focusout', { bubbles: true, composed: true })));
    await page.waitForTimeout(450);
    assert.deepEqual(await sent(page), [], 'the preview stays under the finger');
    await page.mouse.up();
    assert.equal((await shown(page)).entity, 'light.lamp_1', 'the tap opens the entity');
    await until(page, () => window.__sent.length === 1, null, 'the change goes after the tap');
    await rebuilt(page);
    // A finger that never comes up (the preview went away): any other press sends the change.
    await change('Two');
    await page.evaluate(() => {
      const down = () => new PointerEvent('pointerdown', { bubbles: true, composed: true });
      window.__card.dispatchEvent(down());
      document.body.appendChild(document.createElement('ha-button')).dispatchEvent(down());
    });
    assert.deepEqual(
      (await sent(page)).map((c) => c.name),
      ['One', 'Two'],
    );
    await rebuilt(page);
    assert.deepEqual(errors, []);
    await page.close();
  },
);

test(
  'Configure: a configuration written by hand, with the short forms of before, goes through the editor as it was',
  { timeout: TIMEOUT },
  async () => {
    const config = house({
      shadow: false,
      sun: 'no',
      click: true,
      objectlist: '',
      object_groups: [{ object_group: 'furniture', objects: ['sofa', 'bed'] }],
      entities: [
        { entity: 'light.lamp_1', type3d: 'light', object_id: 'lamp_1' },
        { entity: 'light.group', type3d: 'color', object_id: '<furniture>', my_note: 'kept' },
        'sensor.t_living',
      ],
    });
    const { page, errors } = await openEditor(config);
    for (const point of [AT.lamp_1, AT.sofa, AT.table]) await tapOn(page, point);
    await press(page, 'Back');
    await page.evaluate(() => document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })));
    await page.waitForTimeout(1300);
    assert.deepEqual(await sent(page), []);
    assert.deepEqual(await page.evaluate(() => JSON.parse(window.__ed._held)), config);
    await page.evaluate(() => window.__ed.remove());
    assert.deepEqual(await sent(page), [], 'closing sends nothing either');
    assert.deepEqual(errors, []);
    await page.close();
  },
);

test(
  'Configure on a phone: a finger on the preview, under the editor, opens the entity and brings it into view; a drag turns the view',
  { timeout: TIMEOUT },
  async () => {
    const config = house({ sun: 'no', shadow: 'no', entities: lamps(1) });
    const { page, errors } = await openEditor(config, states(), { width: 390, height: 760, narrow: true });
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true });
    const touch = (type, x, y) =>
      cdp.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x, y }] });
    const top = () =>
      page.evaluate(() => window.__ed.shadowRoot.querySelector('.subheader')?.getBoundingClientRect().top);
    await page.evaluate(() => document.getElementById('dialog').scrollTo(0, 10000));
    let [x, y] = await projected(page, AT.table);
    assert.ok(y > 0 && y < 760, 'the table is on the screen: ' + y);
    await touch('touchStart', x, y);
    await touch('touchMove', x + 40, y);
    await touch('touchMove', x + 80, y);
    await touch('touchEnd');
    assert.equal((await shown(page)).title, undefined, 'a drag is not a tap');
    [x, y] = await projected(page, AT.table);
    await touch('touchStart', x, y);
    await touch('touchEnd');
    await until(page, () => window.__ed._view.index === 1, null, 'the new entity opens');
    assert.equal((await shown(page)).title, 'New entity');
    await eventually(async () => (await top()) >= 0, 'the editor scrolls into view');
    assert.ok(
      await page.evaluate(() => window.__ed.scrollWidth <= document.documentElement.clientWidth),
      'nothing wider than the phone',
    );
    assert.deepEqual(errors, []);
    await page.close();
  },
);

test(
  'Configure: with selectionMode on a tap lists the objects as before, and opens entities once its button turns it off',
  { timeout: TIMEOUT },
  async () => {
    const config = house({ sun: 'no', shadow: 'no', click: 'yes', selectionMode: 'yes', entities: lamps(1) });
    const { page, errors } = await openEditor(config);
    await tapOn(page, AT.table);
    assert.deepEqual(await page.evaluate(() => window.__card._selectedobjects), ['table']);
    assert.equal((await shown(page)).title, undefined);
    await page.evaluate(() => (window.__card._selectionModeEnabled = false));
    await tapOn(page, AT.table);
    assert.equal((await shown(page)).title, 'New entity');
    assert.deepEqual(await asked(page), []);
    assert.deepEqual(errors, []);
    await page.close();
  },
);

// The house with a light, a door (the wardrobe slides by its width) and a roller shade.
const simulatorHouse = (extra = {}) =>
  house({
    objfile: 'covers.obj',
    sun: 'no',
    shadow: 'no',
    click: 'yes',
    entities: [
      { entity: 'light.lamp_1', type3d: 'light', object_id: 'lamp_1', light: { lumens: 300 } },
      {
        entity: 'binary_sensor.door',
        type3d: 'door',
        object_id: 'wardrobe',
        door: { doortype: 'slide', side: 'left', percentage: 100 },
        tap_action: { action: 'toggle' },
      },
      { entity: 'cover.shade', type3d: 'cover', object_id: 'shade', cover: { side: 'up', motion: 'shrink' } },
    ],
    markers: [{ entity: 'binary_sensor.door', position: [900, 100, 700] }],
    chips: ['light.lamp_1'],
    ...extra,
  });
const simulatorStates = () =>
  states({
    'light.lamp_1': { state: 'on', attributes: { brightness: 255, rgb_color: [255, 255, 255] } },
    'binary_sensor.door': { state: 'off', attributes: {} },
    'cover.shade': { state: 'closed', attributes: { current_position: 0 } },
  });
// What the model shows once nothing moves: the lamp, how far the door slid, how much of the shade is down.
const scene = async (page) => {
  await still(page);
  return page.evaluate(() => {
    const find = (name) => window.__card._scene.getObjectByName(name);
    const lamp = find('lamp_1_light');
    const wardrobe = find('wardrobe');
    window.__closed ??= wardrobe.position.z;
    return {
      lamp: Math.round(lamp.intensity / (300 * 47) / 0.01) / 100,
      color: lamp.color.getHexString(),
      door: Math.round(wardrobe.position.z - window.__closed),
      shade: Math.round(find('shade').scale.y * 100) / 100,
    };
  });
};
const REAL = { lamp: 1, color: 'ffffff', door: 0, shade: 1 };
const notices = (page) =>
  page.evaluate(() => ({
    preview: window.__card.shadowRoot.querySelector('.f3d-simulation span')?.textContent || null,
    editor: window.__ed.shadowRoot.querySelector('.simulating span')?.textContent || null,
  }));
const NOTICE = 'Simulation on: nothing is sent to Home Assistant';
const simulate = async (page, index, name, value) => {
  await page.evaluate(async (index) => {
    window.__ed._edit('entities', index);
    await window.__ed.updateComplete;
  }, index);
  await fill(page, name, value);
};

test(
  'simulator: a light, a door and a shade move in the preview and no command leaves, whatever is tapped; it stays over new states and new previews; turned off, the real states of that moment',
  { timeout: TIMEOUT },
  async () => {
    const config = simulatorHouse();
    const { page, errors } = await openEditor(config, simulatorStates());
    assert.deepEqual(await scene(page), REAL);
    assert.deepEqual(await notices(page), { preview: null, editor: null });
    await simulate(page, 0, 'simulated_on', false);
    assert.equal((await scene(page)).lamp, 0);
    await fill(page, 'simulated_on', true);
    await fill(page, 'simulated_brightness', 40);
    await fill(page, 'simulated_color', [255, 0, 0]);
    let s = await scene(page);
    assert.deepEqual([s.lamp, s.color], [0.4, 'ff0000']);
    await simulate(page, 1, 'simulated_open', true);
    await simulate(page, 2, 'simulated_position', 75);
    const simulated = { lamp: 0.4, color: 'ff0000', door: -160, shade: 0.25 };
    assert.deepEqual(await scene(page), simulated);
    assert.deepEqual(await notices(page), { preview: NOTICE, editor: NOTICE });
    // The fields show what is simulated, entity by entity.
    await page.evaluate(() => window.__ed._edit('entities', 0));
    await page.evaluate(() => window.__ed.updateComplete);
    assert.deepEqual(
      await page.evaluate(
        () =>
          [...window.__ed.shadowRoot.querySelectorAll('ha-form')].find((f) => f.schema[0].name === 'simulated_on').data,
      ),
      { simulated_on: true, simulated_brightness: 40, simulated_color: [255, 0, 0] },
    );
    // Every gesture on the model, the markers and the boxes, and a service called straight from the hass of the card.
    const [x, y] = await projected(page, [1050, 220, 850]);
    await page.mouse.click(x, y);
    await page.mouse.dblclick(x, y);
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.waitForTimeout(700);
    await page.mouse.up();
    await tapOn(page, AT.lamp_1);
    await page.evaluate(() => {
      const card = window.__card;
      card.shadowRoot.querySelector('.f3d-marker').click();
      const chip = card._boxes.element('chips').querySelector('button, .chip');
      chip.click();
      chip.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      return card._hass.callService('light', 'toggle', { entity_id: 'light.lamp_1' });
    });
    await page.waitForTimeout(400);
    assert.deepEqual(await asked(page), [], 'no command');
    assert.deepEqual(await sent(page), [], 'nothing in the configuration');
    // Real states come: the simulation stays.
    await page.evaluate(() => {
      window.__setState('light.lamp_1', 'on', { brightness: 51, rgb_color: [0, 0, 255] });
      window.__setState('cover.shade', 'open', { current_position: 50 });
    });
    assert.deepEqual(await scene(page), simulated);
    // A change of the configuration: a new preview, still simulated.
    await page.evaluate(() => window.__ed._update({ ...window.__ed._config, name: 'Home' }));
    await until(page, () => window.__sent.length === 1, null, 'the change goes');
    await rebuilt(page);
    await page.evaluate(() => (window.__closed = undefined));
    s = await scene(page);
    assert.deepEqual([s.lamp, s.color, s.shade], [0.4, 'ff0000', 0.25], 'the new preview');
    assert.ok(!JSON.stringify(await sent(page)).includes('simulat'), 'nothing of it in the configuration');
    assert.equal((await notices(page)).preview, NOTICE);
    // Turned off from the preview: what Home Assistant says now.
    await page.evaluate(() => window.__card.shadowRoot.querySelector('.f3d-simulation button').click());
    await still(page);
    s = await scene(page);
    assert.deepEqual([s.lamp, s.color, s.door, s.shade], [0.2, '0000ff', 160, 0.5], 'the real states of this moment');
    assert.deepEqual(await notices(page), { preview: null, editor: null });
    // On again, and off from the editor; then ended by closing the editor.
    await simulate(page, 0, 'simulated_on', false);
    assert.equal((await scene(page)).lamp, 0);
    await press(page, 'Turn off');
    assert.equal((await scene(page)).lamp, 0.2);
    await simulate(page, 0, 'simulated_on', false);
    assert.equal((await scene(page)).lamp, 0);
    await page.evaluate(() => window.__ed.remove());
    assert.equal((await scene(page)).lamp, 0.2, 'closing the editor ends it');
    assert.equal(await page.evaluate(() => !!window.__card.shadowRoot.querySelector('.f3d-simulation')), false);
    assert.deepEqual(await asked(page), []);
    assert.deepEqual(errors, []);
    await page.close();
  },
);

test(
  'simulator: a switch only turns on; a light without brightness keeps nothing of the simulated one; an entity_template is left aside; a paused preview shows the model',
  { timeout: TIMEOUT },
  async () => {
    const light = (entity, object_id, extra = {}) => ({ entity, type3d: 'light', object_id, light: {}, ...extra });
    const config = house({
      sun: 'no',
      shadow: 'no',
      entities: [
        light('switch.plug', 'lamp_1'),
        light('light.plain', 'lamp_2'),
        light('sensor.watts', 'lamp_3', { entity_template: '[[[ if ($entity > 5) { "on" } else { "off" } ]]]' }),
        { entity: 'sensor.none', type3d: 'light', object_id: 'lamp_4', light: {} },
      ],
    });
    const { page, errors } = await openEditor(
      config,
      states({
        'switch.plug': { state: 'off', attributes: {} },
        'light.plain': { state: 'on', attributes: {} },
        'sensor.watts': { state: '2', attributes: {} },
      }),
    );
    const intensity = (k) => page.evaluate((k) => window.__card._scene.getObjectByName(`lamp_${k}_light`).intensity, k);
    const fields = (index) =>
      page.evaluate(async (index) => {
        window.__ed._edit('entities', index);
        await window.__ed.updateComplete;
        const form = window.__ed.shadowRoot.querySelector('.simulator ha-form');
        return form ? form.schema.map((s) => s.name) : null;
      }, index);
    assert.deepEqual(await fields(0), ['simulated_on']);
    assert.deepEqual(await fields(3), null, 'an entity Home Assistant does not have');
    await simulate(page, 0, 'simulated_on', true);
    assert.ok((await intensity(1)) > 0);
    const full = await intensity(2);
    await simulate(page, 1, 'simulated_brightness', 10);
    assert.ok((await intensity(2)) < full / 5);
    assert.equal(await intensity(3), 0, 'the template of the real state');
    await simulate(page, 2, 'simulated_on', true);
    assert.ok((await intensity(3)) > 0, 'on, though the template makes off of it');
    await press(page, 'Turn off');
    assert.equal(await intensity(1), 0);
    assert.equal(await intensity(2), full, 'as bright as before');
    assert.equal(await intensity(3), 0);
    // Paused, and built again: the picture, until something is simulated.
    await page.evaluate(() => {
      window.__ed._setPaused(true);
      window.__build(window.__ed._config);
    });
    await until(page, () => window.__card._pausedEl, null, 'the picture of the pause');
    await simulate(page, 0, 'simulated_on', true);
    await rebuilt(page);
    assert.ok((await intensity(1)) > 0, 'the model, simulated');
    assert.equal(await page.evaluate(() => window.__ed._paused), true, 'the pause stays');
    assert.deepEqual(await asked(page), []);
    assert.deepEqual(errors, []);
    await page.close();
  },
);

test(
  'a card of the dashboard, also in edit mode, follows neither Configure nor the simulation, and its taps work',
  { timeout: TIMEOUT },
  async () => {
    const { page, errors } = await openEditor(simulatorHouse(), simulatorStates());
    await page.evaluate(async () => {
      for (const [name, preview] of [
        ['__plain', false],
        ['__editing', true],
      ]) {
        const card = document.createElement('floor3d-card');
        card.setConfig(JSON.parse(JSON.stringify(window.__card._config)));
        card.preview = preview;
        card.editMode = false; // no prompt with the name of the object
        card.hass = window.__hass();
        const view = document.createElement('hui-view');
        view.style.cssText = 'display: block; position: fixed; left: 0; top: 0; width: 860px; height: 640px';
        view.append(card);
        document.body.append(view);
        window[name] = card;
      }
    });
    for (const name of ['__plain', '__editing'])
      await page.waitForFunction((name) => window[name]._modelready, name, { timeout: 120000 });
    await simulate(page, 0, 'simulated_on', false);
    await simulate(page, 1, 'simulated_open', true);
    assert.equal((await scene(page)).lamp, 0, 'the preview is simulated');
    for (const name of ['__plain', '__editing']) {
      const before = (await asked(page)).length;
      const result = await page.evaluate(async (name) => {
        const card = window[name];
        card.hass = window.__hass();
        const at = (p) => {
          const v = new card._camera.position.constructor(...p)
            .applyMatrix4(card._bboxmodel.matrixWorld)
            .project(card._camera);
          const r = card._renderer.domElement.getBoundingClientRect();
          return { clientX: r.left + ((v.x + 1) / 2) * r.width, clientY: r.top + ((1 - v.y) / 2) * r.height };
        };
        const event = { pointerId: 1, isPrimary: true, button: 0, bubbles: true, pointerType: 'mouse' };
        ['pointerdown', 'pointerup'].forEach((type) =>
          card._content.dispatchEvent(new PointerEvent(type, { ...event, ...at([345, 260, 455]) })),
        );
        card.shadowRoot.querySelector('.f3d-marker').click();
        return {
          same: card._hass === window.__hass(),
          lit: card._scene.getObjectByName('lamp_1_light').intensity > 0,
          notice: !!card.shadowRoot.querySelector('.f3d-simulation'),
          picking: card._picking,
          pointer: card._renderer.domElement.style.cursor === 'pointer',
          layer: card.shadowRoot.querySelector('.f3d-markers').classList.contains('picking'),
        };
      }, name);
      assert.deepEqual(
        result,
        { same: true, lit: true, notice: false, picking: false, pointer: false, layer: false },
        name,
      );
      const now = (await asked(page)).length;
      assert.ok(now >= before + 2, name + ': the lamp toggled and the marker opened');
    }
    assert.deepEqual(
      (await page.evaluate(() => window.__calls)).map((c) => c.slice(0, 2)),
      [
        ['light', 'toggle'],
        ['light', 'toggle'],
      ],
    );
    assert.deepEqual(errors, []);
    await page.close();
  },
);

test(
  'Configure and Live: in Live the preview has no tools and its gestures work, with the real states; back in Configure the camera is where it was and the taps are for the editor',
  { timeout: TIMEOUT },
  async () => {
    const config = simulatorHouse();
    const { page, errors } = await openEditor(config, simulatorStates());
    const camera = () =>
      page.evaluate(() => ({
        position: window.__card._camera.position.toArray().map((v) => Math.round(v * 10) / 10),
        target: window.__card._controls.target.toArray().map((v) => Math.round(v * 10) / 10),
      }));
    const pressed = () =>
      page.evaluate(() =>
        [...window.__ed.shadowRoot.querySelectorAll('.mode button')].map((b) => [
          b.textContent.trim(),
          b.getAttribute('aria-pressed'),
        ]),
      );
    // The name of the object under the mouse: a tool of the preview.
    const names = async (point) => {
      const [x, y] = await projected(page, point);
      await page.mouse.move(5, 5);
      await page.waitForTimeout(300);
      await page.mouse.move(x, y);
      await page.waitForTimeout(300);
      return page.evaluate(() => {
        const box = window.__card.shadowRoot.querySelector('.f3d-name-box');
        return !!box && !box.hidden;
      });
    };
    assert.deepEqual(await pressed(), [
      ['Configure', 'true'],
      ['Live', 'false'],
    ]);
    // The dashboard is in edit mode while a card is edited: a tap asked the name of the object with a prompt.
    const prompts = [];
    page.on('dialog', (dialog) => {
      prompts.push(dialog.message());
      void dialog.dismiss();
    });
    await page.evaluate(() => {
      window.__card.editMode = true;
      window.__same = window.__card;
      window.__card._camera.position.set(200, 900, 700);
      window.__card._controls.update();
    });
    const before = await camera();
    await tapOn(page, AT.table);
    await simulate(page, 0, 'simulated_on', false);
    assert.equal(await names(AT.bed), true);
    assert.equal((await shown(page)).outlined, 1);
    // Live.
    await press(page, 'Live');
    assert.deepEqual(await pressed(), [
      ['Configure', 'false'],
      ['Live', 'true'],
    ]);
    assert.deepEqual(await camera(), before, 'the camera stays');
    assert.deepEqual(await scene(page), REAL, 'the simulation is over');
    const tools = () =>
      page.evaluate(() => ({
        outlined: window.__card._highlightHelpers.length,
        notice: !!window.__card.shadowRoot.querySelector('.f3d-simulation'),
        forms: window.__ed.shadowRoot.querySelectorAll('ha-form').length,
        pointer: window.__card._renderer.domElement.style.cursor === 'pointer',
        markers: window.__card.shadowRoot.querySelector('.f3d-markers').classList.contains('picking'),
      }));
    const none = { outlined: 0, notice: false, forms: 0, pointer: false, markers: false };
    assert.deepEqual(await tools(), none);
    assert.equal(await names(AT.bed), false);
    await tapOn(page, AT.lamp_1);
    await tapOn(page, [1050, 220, 850]); // the wardrobe: its tap_action
    await page.evaluate(() => window.__card.shadowRoot.querySelector('.f3d-marker').click());
    const what = async () =>
      (await page.evaluate(() => [...window.__calls, ...window.__asked.filter(([type]) => type !== 'haptic')])).map(
        ([a, b]) => [a, b.action || b.entityId || b],
      );
    const done = [
      ['light', 'toggle'],
      ['hass-action', 'tap'],
      ['hass-more-info', 'binary_sensor.door'],
    ];
    assert.deepEqual(await what(), done, 'the gestures of the card');
    assert.deepEqual(prompts, []);
    // A new preview (Home Assistant builds it again) is in Live too.
    assert.equal(await page.evaluate(() => window.__card === window.__same), true, 'not built again until now');
    await page.evaluate(() => window.__build(window.__ed._config));
    await rebuilt(page);
    assert.deepEqual(await tools(), none);
    // The camera moved in Live: Configure finds it there, and where it was working.
    await page.evaluate(() => {
      window.__card._camera.position.set(-100, 950, 600);
      window.__card._controls.update();
    });
    const moved = await camera();
    await press(page, 'Configure');
    assert.deepEqual(await camera(), moved);
    assert.equal((await shown(page)).entity, 'light.lamp_1', 'the entity that was open');
    await tapOn(page, AT.table);
    assert.equal((await shown(page)).title, 'New entity');
    assert.deepEqual(await what(), done, 'nothing more is asked');
    assert.deepEqual(await sent(page), [], 'the mode is not in the configuration');
    assert.deepEqual(errors, []);
    await page.close();
  },
);

test(
  'Live: a change still waiting goes first, also of an open object group; a paused preview shows the model; the next editor starts in Configure',
  { timeout: TIMEOUT },
  async () => {
    const config = house({
      sun: 'no',
      shadow: 'no',
      click: 'yes',
      entities: lamps(1),
      object_groups: [{ object_group: 'furniture', objects: [] }],
    });
    const { page, errors } = await openEditor(config);
    await page.evaluate(async () => {
      const ed = window.__ed;
      ed._edit('object_groups', 0);
      await ed.updateComplete;
      ed._startPick({ path: ['object_groups', 0, 'objects'], add: true });
    });
    await tapOn(page, AT.table);
    assert.deepEqual(await sent(page), []);
    await press(page, 'Live');
    const groups = (await sent(page)).map((c) => c.object_groups[0].objects);
    assert.deepEqual(groups, [['table']]);
    await rebuilt(page);
    assert.deepEqual(
      await page.evaluate(() => [window.__card._pickMode, window.__card._picking, !!window.__ed._picking]),
      [false, false, false],
    );
    await press(page, 'Configure');
    assert.equal((await shown(page)).title, 'Object group', 'the group is still open');
    await page.evaluate(() => {
      window.__ed._setPaused(true);
      window.__build(window.__ed._config);
    });
    await until(page, () => window.__card._pausedEl, null, 'the picture of the pause');
    await press(page, 'Live');
    await rebuilt(page);
    await tapOn(page, AT.lamp_1);
    assert.deepEqual(await page.evaluate(() => window.__calls.length), 1);
    await page.evaluate(() => window.__edit(window.__ed._config));
    await rebuilt(page);
    await tapOn(page, AT.lamp_1);
    assert.equal((await shown(page)).entity, 'light.lamp_1', 'a new editor is in Configure');
    assert.deepEqual(await page.evaluate(() => window.__calls.length), 1);
    assert.deepEqual(errors, []);
    await page.close();
  },
);

test(
  'simulator: ended while the preview is out of sight, nothing of it is left when it is seen again; the label of a room; an entity that changes type or goes is no longer simulated',
  { timeout: TIMEOUT },
  async () => {
    const config = simulatorHouse();
    config.entities.push({
      entity: 'light.lamp_1',
      type3d: 'room',
      object_id: 'floor_bed',
      room: { attribute: 'brightness' },
    });
    const { page, errors } = await openEditor(config, simulatorStates());
    await scene(page);
    const sight = async (seen) => {
      await page.evaluate((seen) => (document.getElementById('wrap').style.marginLeft = seen ? '' : '-3000px'), seen);
      await until(page, (seen) => window.__card._isVisible === seen, seen, 'the card knows whether it is seen');
    };
    await sight(false);
    await simulate(page, 1, 'simulated_open', true);
    await simulate(page, 2, 'simulated_position', 75);
    await page.evaluate(() => {
      const card = window.__card;
      const invalidate = card._invalidateShadows.bind(card);
      window.__shadows = 0;
      card._invalidateShadows = () => {
        window.__shadows++;
        invalidate();
      };
    });
    await press(page, 'Turn off');
    assert.ok((await page.evaluate(() => window.__shadows)) > 0, 'the shadows follow what was put back');
    await sight(true);
    await page.waitForTimeout(300);
    assert.deepEqual(await scene(page), REAL, 'the door and the shade where the real states say');
    // Open, then closed, out of sight.
    await sight(false);
    await simulate(page, 1, 'simulated_open', true);
    await fill(page, 'simulated_open', false);
    await sight(true);
    await page.waitForTimeout(300);
    assert.equal((await scene(page)).door, 0);
    await press(page, 'Turn off');
    // The label of a room that shows an attribute of the light, in a preview made while it is simulated.
    const label = () => page.evaluate(() => String(window.__card._texts._spritetext[3]));
    await simulate(page, 0, 'simulated_brightness', 10);
    await page.evaluate(() => window.__build(window.__ed._config));
    await rebuilt(page);
    assert.equal(await label(), '26');
    await press(page, 'Turn off');
    assert.equal(await label(), '255');
    // Another type, then taken out: the notice goes with the last one simulated.
    await simulate(page, 0, 'simulated_on', false);
    await simulate(page, 1, 'simulated_open', true);
    await fill(page, 'type3d', 'gesture');
    await page.evaluate(() => window.__ed._flush());
    await rebuilt(page);
    assert.equal((await notices(page)).editor, NOTICE);
    assert.equal(await page.evaluate(() => window.__card._hass.states['binary_sensor.door'].state), 'off');
    await page.evaluate(() => window.__ed._removeItem('entities', 0));
    assert.deepEqual(await notices(page), { preview: null, editor: null });
    assert.deepEqual(await asked(page), []);
    assert.deepEqual(errors, []);
    await page.close();
  },
);

test(
  'door.tilt: simulated in the editor, a window swings and goes back to tilted; out of sight it ends where the real states say',
  { timeout: TIMEOUT },
  async () => {
    const contact = (state) => ({ state, attributes: {} });
    const config = house({
      sun: 'no',
      shadow: 'no',
      click: 'yes',
      entities: [
        {
          entity: 'binary_sensor.window',
          type3d: 'door',
          object_id: 'tv_body',
          door: { doortype: 'swing', side: 'left', direction: 'inner', degrees: 90, tilt: 'binary_sensor.tilt' },
        },
      ],
    });
    const { page, errors } = await openEditor(
      config,
      states({ 'binary_sensor.window': contact('off'), 'binary_sensor.tilt': contact('on') }),
    );
    const box = async () => {
      await still(page);
      return (await worldBox(page, 'tv_body')).flat();
    };
    const near = (found, expected, message) =>
      assert.ok(
        found.every((v, i) => Math.abs(v - expected[i]) <= 0.6),
        `${message}: ${found} instead of ${expected}`,
      );
    const sight = (seen) =>
      page.evaluate((seen) => {
        window.__card._isVisible = seen;
        window.__card._startOrStopAnimationLoop();
      }, seen);
    const tilted = await box();
    assert.ok(tilted[4] < 214, 'tilted at the start: ' + tilted);
    await simulate(page, 0, 'simulated_open', true);
    const swung = await box();
    assert.ok(swung[5] - swung[2] > 200, 'simulated open, it swings: ' + swung);
    await fill(page, 'simulated_open', false);
    near(await box(), tilted, 'simulated closed: tilted again');
    await sight(false);
    await fill(page, 'simulated_open', true);
    await press(page, 'Turn off');
    await sight(true);
    near(await box(), tilted, 'the simulation ended out of sight');
    assert.deepEqual(await asked(page), []);
    assert.deepEqual(errors, []);
    await page.close();
  },
);

// --- The weather tried in the editor ----------------------------------------------------------------

// The house with a lamp, the weather box with a forecast, the effects, and the sky behind it.
const weatherEditor = (extra = {}) =>
  simulatorHouse({ weather: 'weather.home', weather_effects: 'yes', backgroundColor: 'sky', ...extra });
const FORECAST = [{ datetime: '2026-06-02T10:00:00+00:00', condition: 'fog', temperature: 24, templow: 15 }];
const weatherEditorStates = () => ({
  ...simulatorStates(),
  ...states({
    'light.lamp_1': { state: 'on', attributes: { brightness: 255, rgb_color: [255, 255, 255] } },
    'weather.home': {
      state: 'cloudy',
      attributes: { temperature: 12, cloud_coverage: 88, wind_speed: 10, wind_bearing: 90, forecast: FORECAST },
    },
  }),
});
// The section of the weather open, and its fields.
const openWeather = (page) =>
  page.evaluate(async () => {
    window.__ed._back();
    window.__ed._expanded = ['boxes'];
    await window.__ed.updateComplete;
  });
const tryWeather = async (page, name, value) => {
  await openWeather(page);
  await fill(page, name, value);
};
// What a card shows of the weather: the effects, the box, the sky.
const weatherOn = (page, name = '__card') =>
  page.evaluate((name) => {
    const card = window[name];
    const fx = card._weatherFx;
    const box = card._boxes.element('weather');
    return {
      rain: !!fx._rain?.visible,
      snow: !!fx._snow?.visible,
      clouds: !!fx._clouds?.visible,
      lightning: fx._look.lightning,
      icon: box?.querySelector('.now ha-icon').getAttribute('icon'),
      temperature: box?.querySelector('.now span').textContent,
      forecast: box?.querySelector('.item ha-icon')?.getAttribute('icon'),
      sky: card._env.skyBackground(),
    };
  }, name);
const CLOUDY = { rain: false, snow: false, clouds: true, lightning: false, icon: 'mdi:weather-cloudy' };
const same = (found, expected, message) =>
  assert.deepEqual(Object.fromEntries(Object.keys(expected).map((key) => [key, found[key]])), expected, message);
const simulatedWeather = (page) =>
  page.evaluate(() => {
    const has = (schema) => schema.some((s) => (s.schema ? has(s.schema) : s.name === 'simulated_condition'));
    return [...window.__ed.shadowRoot.querySelectorAll('.simulator ha-form')].find((f) => has(f.schema))?.data;
  });

test(
  'simulator of the weather: rain, snow, a storm and a clear sky show in the preview, in the effects, the box and the sky; the clouds and the wind too; no command leaves',
  { timeout: TIMEOUT },
  async () => {
    const config = weatherEditor();
    const { page, errors } = await openEditor(config, weatherEditorStates());
    same(await weatherOn(page), CLOUDY, 'the real weather');
    await openWeather(page);
    assert.deepEqual(await simulatedWeather(page), {
      simulated_condition: 'cloudy',
      simulated_clouds: 88,
      simulated_wind: 10,
      simulated_wind_from: 90,
    });
    const skies = [(await weatherOn(page)).sky];
    const look = (rain, snow, clouds, lightning, icon) => ({ rain, snow, clouds, lightning, icon: 'mdi:' + icon });
    for (const [condition, expected] of [
      ['rainy', look(true, false, true, false, 'weather-rainy')],
      ['snowy', look(false, true, true, false, 'weather-snowy')],
      ['lightning-rainy', look(true, false, true, true, 'weather-lightning-rainy')],
      ['sunny', look(false, false, false, false, 'weather-sunny')],
    ]) {
      await fill(page, 'simulated_condition', condition);
      const now = await weatherOn(page);
      same(now, { ...expected, temperature: '12°', forecast: 'mdi:weather-fog' }, condition);
      skies.push(now.sky);
    }
    assert.notEqual(skies[0], skies[4], 'the sky clears');
    assert.equal((await simulatedWeather(page)).simulated_clouds, 0, 'a clear sky has no clouds');
    assert.deepEqual(await notices(page), { preview: NOTICE, editor: NOTICE });
    // The same condition with other clouds and another wind.
    await fill(page, 'simulated_clouds', 100);
    assert.notEqual((await weatherOn(page)).sky, skies[4], 'the clouds grey the sky');
    await fill(page, 'simulated_condition', 'pouring');
    await fill(page, 'simulated_wind', 50);
    await fill(page, 'simulated_wind_from', 270);
    const west = await page.evaluate(() => window.__card._weatherFx._wind);
    await fill(page, 'simulated_wind_from', 90);
    const east = await page.evaluate(() => window.__card._weatherFx._wind);
    assert.equal(west.strength, 1, 'a gale');
    assert.ok(west.x * east.x + west.z * east.z < -0.99, 'the other way: ' + JSON.stringify([west, east]));
    // Every gesture on the box and on the model, and a service called straight from the hass of the card.
    await page.evaluate(() => {
      const card = window.__card;
      const box = card._boxes.element('weather');
      box.click();
      box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      return card._hass.callService('weather', 'get_forecasts', { entity_id: 'weather.home' });
    });
    const [x, y] = await projected(page, AT.lamp_1);
    await page.mouse.dblclick(x, y);
    await page.mouse.down();
    await page.waitForTimeout(700);
    await page.mouse.up();
    await page.waitForTimeout(400);
    assert.deepEqual(await asked(page), [], 'no command');
    assert.deepEqual(await sent(page), [], 'nothing in the configuration');
    assert.deepEqual(await page.evaluate(() => JSON.parse(window.__ed._held)), config);
    assert.deepEqual(errors, []);
    await page.close();
  },
);

test(
  'simulator of the weather: it stays over a real weather, a new preview and the changes of the entities; Turn off shows the real one of that moment, with the lamp; Live and closing the editor end it',
  { timeout: TIMEOUT },
  async () => {
    const config = weatherEditor();
    const { page, errors } = await openEditor(config, weatherEditorStates());
    const lamp = () => page.evaluate(() => window.__card._scene.getObjectByName('lamp_1_light').intensity > 0);
    const RAIN = { rain: true, snow: false, icon: 'mdi:weather-rainy' };
    const SNOW = { rain: false, snow: true, icon: 'mdi:weather-snowy' };
    await tryWeather(page, 'simulated_condition', 'rainy');
    await simulate(page, 0, 'simulated_on', false);
    same(await weatherOn(page), RAIN);
    assert.equal(await lamp(), false, 'the lamp is simulated too');
    await setWeather(page, 'snowy', { cloud_coverage: 70, temperature: -2 });
    same(await weatherOn(page), { ...RAIN, temperature: '-2°' }, 'a real weather comes: the simulation stays');
    // Changes of the configuration: an entity goes, a new preview comes.
    await page.evaluate(() => window.__ed._removeItem('entities', 2));
    await until(page, () => window.__sent.length === 1, null, 'the change goes');
    await rebuilt(page);
    same(await weatherOn(page), RAIN, 'the new preview');
    assert.equal(await lamp(), false);
    const without = { ...config, entities: config.entities.slice(0, 2) };
    ['sun', 'shadow'].forEach((key) => delete without[key]); // the defaults are left out, as always
    assert.deepEqual(await sent(page), [without], 'the entity taken out, and nothing of the simulation');
    await press(page, 'Turn off');
    same(await weatherOn(page), { ...SNOW, temperature: '-2°' }, 'the real weather of this moment');
    assert.equal(await lamp(), true, 'and the real lamp');
    assert.deepEqual(await notices(page), { preview: null, editor: null });
    await page.evaluate(() => (window.__ed.hass = window.__hass())); // as Home Assistant does
    await openWeather(page);
    assert.equal((await simulatedWeather(page)).simulated_condition, 'snowy', 'the fields follow');
    // The weather alone, without its entity among the others; then another weather entity.
    await fill(page, 'simulated_condition', 'sunny');
    await page.evaluate(() => window.__ed._removeItem('entities', 0));
    same(await weatherOn(page), { snow: false, icon: 'mdi:weather-sunny' });
    await page.evaluate(() => window.__ed._update({ ...window.__ed._config, weather: 'weather.other' }));
    assert.deepEqual(await notices(page), { preview: null, editor: null }, 'not the weather of the card any more');
    await page.evaluate(() => window.__ed._update({ ...window.__ed._config, weather: 'weather.home' }));
    await until(page, () => window.__sent.length === 2, null, 'the change goes');
    await rebuilt(page);
    // Live, then closing the editor.
    await tryWeather(page, 'simulated_condition', 'rainy');
    same(await weatherOn(page), RAIN);
    await press(page, 'Live');
    same(await weatherOn(page), SNOW, 'Live: the real weather');
    await press(page, 'Configure');
    same(await weatherOn(page), SNOW);
    await tryWeather(page, 'simulated_condition', 'rainy');
    await page.evaluate(() => window.__ed.remove());
    same(await weatherOn(page), SNOW, 'closing the editor ends it');
    assert.equal(await page.evaluate(() => !!window.__card.shadowRoot.querySelector('.f3d-simulation')), false);
    assert.deepEqual(await asked(page), []);
    assert.deepEqual(errors, []);
    await page.close();
  },
);

test(
  'simulator of the weather: a card of the dashboard, also in edit mode, shows the real weather',
  { timeout: TIMEOUT },
  async () => {
    const { page, errors } = await openEditor(weatherEditor(), weatherEditorStates());
    await page.evaluate(() => {
      for (const [name, preview] of [
        ['__plain', false],
        ['__editing', true],
      ]) {
        const card = document.createElement('floor3d-card');
        card.setConfig(JSON.parse(JSON.stringify(window.__card._config)));
        card.preview = card.editMode = preview;
        card.hass = window.__hass();
        const view = document.createElement('hui-view');
        view.style.cssText = 'display: block; width: 860px; height: 640px';
        view.append(card);
        document.body.append(view);
        window[name] = card;
      }
    });
    for (const name of ['__plain', '__editing'])
      await page.waitForFunction((name) => window[name]._modelready, name, { timeout: 120000 });
    await tryWeather(page, 'simulated_condition', 'snowy');
    same(await weatherOn(page), { snow: true, icon: 'mdi:weather-snowy' }, 'the preview');
    for (const name of ['__plain', '__editing']) {
      await page.evaluate((name) => (window[name].hass = window.__hass()), name);
      same(await weatherOn(page, name), CLOUDY, name);
      assert.deepEqual(
        await page.evaluate((name) => {
          const card = window[name];
          return [card._hass === window.__hass(), !!card.shadowRoot.querySelector('.f3d-simulation')];
        }, name),
        [true, false],
        name,
      );
    }
    assert.deepEqual(errors, []);
    await page.close();
  },
);

test(
  'simulator of the weather: without weather_effects nothing falls and a line says why; the layer of clouds follows it; no simulator without a weather entity; on a phone it fits',
  { timeout: TIMEOUT },
  async () => {
    const hints = (page) =>
      page.evaluate(() =>
        [...window.__ed.shadowRoot.querySelectorAll('.simulator .hint')].map((h) => h.textContent.trim()),
      );
    const off = weatherEditor({ weather_effects: 'no' });
    const { page, errors } = await openEditor(off, weatherEditorStates(), { width: 390, height: 760, narrow: true });
    await tryWeather(page, 'simulated_condition', 'lightning-rainy');
    same(await weatherOn(page), { rain: false, clouds: false, icon: 'mdi:weather-lightning-rainy' });
    assert.equal(await page.evaluate(() => !!window.__card._scene.getObjectByName('f3d_weather')), false);
    assert.ok((await hints(page))[0].startsWith('Weather in 3D is off'), (await hints(page)).join(' | '));
    assert.ok(
      await page.evaluate(() => window.__ed.scrollWidth <= document.documentElement.clientWidth),
      'nothing wider than the phone',
    );
    // The effects on, as one layer: the line goes, the layer is as thick as the clouds tried.
    await page.evaluate(() =>
      window.__ed._update({ ...window.__ed._config, weather_effects: 'yes', weather_clouds: 'layer' }),
    );
    await until(page, () => window.__sent.length === 1, null, 'the change goes');
    await rebuilt(page);
    await tryWeather(page, 'simulated_clouds', 40);
    assert.equal((await hints(page)).length, 1);
    assert.equal(await page.evaluate(() => window.__card._weatherFx._layer._uniforms.uCover.value), 0.4);
    // Puffs without the sky behind them: how many clouds there are doesn't show, and a line says so.
    await page.evaluate(() =>
      window.__ed._update({ ...window.__ed._config, weather_clouds: 'puffs', backgroundColor: '#121212' }),
    );
    await openWeather(page);
    assert.ok((await hints(page))[0].startsWith('The puffs of cloud'), (await hints(page)).join(' | '));
    // No weather, one that is not there, and an entity that is no weather.
    for (const weather of [undefined, 'weather.gone', 'light.lamp_1']) {
      await page.evaluate(() => window.__ed._update({ ...window.__ed._config, weather: 'weather.home' }));
      await tryWeather(page, 'simulated_condition', 'snowy');
      assert.equal((await notices(page)).editor, NOTICE);
      await page.evaluate((weather) => window.__ed._update({ ...window.__ed._config, weather }), weather);
      await openWeather(page);
      assert.equal(await simulatedWeather(page), undefined, String(weather));
      assert.deepEqual(await notices(page), { preview: null, editor: null }, String(weather));
    }
    assert.deepEqual(errors, []);
    await page.close();
  },
);

// --- The problems of the configuration, in the editor -----------------------------------------------

// The panel: its count, its lines (where, what), and what else it says.
const problems = (page) =>
  page.evaluate(async () => {
    await window.__ed.updateComplete;
    const panel = window.__ed.shadowRoot.querySelector('.problems');
    if (!panel) return null;
    const text = (el) => el?.textContent.trim().replace(/\s+/g, ' ');
    return {
      count: text(panel.querySelector('.count')),
      lines: [...panel.querySelectorAll('.problem .what')].map((w) => [...w.children].map(text).join(': ')),
      all: text(panel.querySelector('.all')),
      hint: text(panel.querySelector('.hint')),
    };
  });
// A tap on the line with this text, and where it goes: the item or the sections open, and the fields of
// the form that is outlined.
const openProblem = async (page, text) => {
  await page.evaluate((text) => {
    const lines = [...window.__ed.shadowRoot.querySelectorAll('.problem')];
    const line = lines.find((l) => l.textContent.includes(text));
    if (!line) throw new Error('no problem ' + text);
    line.click();
  }, text);
  await until(
    page,
    () => [...window.__ed.shadowRoot.querySelectorAll('ha-form, .rows')].some((el) => el.getAnimations().length),
    null,
    'a field is outlined: ' + text,
  );
  return page.evaluate(() => {
    const root = window.__ed.shadowRoot;
    const names = (schema) => schema.flatMap((s) => (s.schema ? names(s.schema) : [s.name]));
    const form = [...root.querySelectorAll('ha-form, .rows')].find((el) => el.getAnimations().length);
    return {
      title: root.querySelector('.subheader .title')?.textContent.trim(),
      index: window.__ed._view.index,
      expanded: window.__ed._expanded,
      fields: form.schema ? names(form.schema) : 'rows',
    };
  });
};
const back = (page) => page.evaluate(() => window.__ed._back());

test(
  'problems: one line for each error of the configuration; a tap opens its item and its field; once corrected it goes and the others stay',
  { timeout: TIMEOUT },
  async () => {
    const lamp = { entity: 'light.lamp_1', type3d: 'light', object_id: 'lamp_1' };
    const config = house({
      sun: 'no',
      shadow: 'no',
      weather: 'weather.gone',
      rooms: [{ name: 'Living', object_id: 'floor_gone', temperature: 'sensor.t_living' }],
      entities: [
        lamp,
        { entity: 'light.gone', type3d: 'light', object_id: 'lamp_2' },
        { entity: 'light.lamp_3', type3d: 'light', object_id: 'lamp_99' },
        { entity: 'light.lamp_4', type3d: 'light', object_id: '<lamps>' },
        { entity: 'light.lamp_5', type3d: 'light' },
        { entity: 'light.lamp_6', object_id: 'lamp_6' },
      ],
    });
    const { page, errors } = await openEditor(config);
    const lines = [
      ['weather.gone is not in Home Assistant', 'Boxes'],
      ['light.gone is not in Home Assistant', 'Entity · light.gone'],
      ['lamp_99 is not in the model', 'Entity · light.lamp_3'],
      ['The object group lamps', 'Entity · light.lamp_4'],
      ['No object chosen', 'Entity · light.lamp_5'],
      ['No type chosen', 'Entity · light.lamp_6'],
      ['floor_gone is not in the model', 'Room · Living'],
    ];
    await page.evaluate(() => (window.__ed._allProblems = true));
    let panel = await problems(page);
    assert.equal(panel.count, '7 problems to fix');
    assert.equal(panel.lines.length, 7);
    lines.forEach(([what, where], k) => {
      assert.ok(panel.lines[k].includes(what), panel.lines[k] + ' instead of ' + what);
      if (k) assert.ok(panel.lines[k].startsWith(where + ': '), panel.lines[k] + ' instead of ' + where);
    });
    // Each one opens where it is, the field outlined. Then it is corrected, and the others stay.
    const steps = [
      ['light.gone', 'Entity', 1, 'entity', 'light.lamp_2'],
      ['lamp_99', 'Entity', 2, 'object_id', 'lamp_3'],
      ['group lamps', 'Entity', 3, 'object_id', 'lamp_4'],
      ['No object chosen', 'Entity', 4, 'object_id', 'lamp_5'],
      ['No type chosen', 'Entity', 5, 'type3d', 'light'],
      ['floor_gone', 'Room', 0, 'object_id', 'floor_living'],
      ['weather.gone', undefined, undefined, 'weather', undefined],
    ];
    let left = panel.lines;
    for (const [text, title, index, field, value] of steps) {
      const opened = await openProblem(page, text);
      assert.deepEqual([opened.title, opened.index], [title, index], text);
      assert.ok(opened.fields.includes(field), text + ': ' + opened.fields);
      if (title) assert.equal((await problems(page)).lines.length, 1, 'in the item, only its own');
      else assert.ok(opened.expanded.includes('boxes'), 'the section opens');
      await fill(page, field, value);
      if (title) assert.equal(await problems(page), null, text + ': corrected in the item');
      await back(page);
      left = left.filter((line) => !line.includes(text));
      assert.deepEqual((await problems(page))?.lines || [], left, text + ': the others stay');
    }
    assert.equal(await problems(page), null, 'no problems, no panel');
    // What the user corrected, and nothing else, is in the configuration.
    await until(page, () => window.__ed._pending === undefined, null, 'the changes go');
    const held = await page.evaluate(() => JSON.parse(window.__ed._held));
    const expected = JSON.parse(JSON.stringify(config));
    ['weather', 'sun', 'shadow'].forEach((key) => delete expected[key]); // the defaults are left out, as always
    expected.rooms[0].object_id = 'floor_living';
    expected.entities = [1, 2, 3, 4, 5, 6].map((k) => ({
      entity: `light.lamp_${k}`,
      type3d: 'light',
      object_id: `lamp_${k}`,
    }));
    assert.deepEqual(held, expected);
    assert.deepEqual(await asked(page), []);
    assert.deepEqual(errors, []);
    await page.close();
  },
);

test(
  'problems: none for a valid configuration, also with unavailable entities and before the model is there; the objects are checked once it is, and again for another model',
  { timeout: TIMEOUT },
  async () => {
    const valid = house({
      sun: 'yes',
      sun_roof: ['floor_living', 'floor_bed'],
      shadow: false,
      click: true,
      weather: 'weather.home',
      walls: 'fade',
      walls_objects: 'w*',
      object_groups: [{ object_group: 'furniture', objects: ['sofa', 'bed'] }],
      rooms: [{ name: 'Living', object_id: 'floor_living', temperature: 'sensor.t_living' }],
      markers: [{ entity: 'sensor.t_living', object_id: 'table' }],
      chips: 'light.lamp_1',
      entities: [
        { entity: 'light.lamp_1', type3d: 'light', object_id: 'lamp_*' },
        { entity: 'light.group', type3d: 'color', object_id: '<furniture>', my_note: 'kept' },
      ],
    });
    const gone = (state) => ({ state, attributes: {} });
    const set = states({
      'light.lamp_1': gone('unavailable'),
      'sensor.t_living': gone('unknown'),
      'weather.home': gone('unavailable'),
    });
    const { page, errors } = await openEditor(valid, set);
    assert.equal(await problems(page), null);
    // The weather tried and turned off, an item opened: the configuration is the one written by hand.
    await tryWeather(page, 'simulated_condition', 'rainy');
    await press(page, 'Turn off');
    await page.evaluate(() => window.__ed._edit('entities', 1));
    assert.equal(await problems(page), null);
    await back(page);
    await page.evaluate(() => document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })));
    await page.waitForTimeout(1300);
    assert.deepEqual(await sent(page), []);
    assert.deepEqual(await page.evaluate(() => JSON.parse(window.__ed._held)), valid);

    // Before the model: the objects are not checked, and the panel says so only if there is a panel.
    const open = async (config) => {
      await page.evaluate(async (config) => {
        window.__wrap ??= window.__card.parentNode;
        window.__card.remove();
        await window.__edit(config);
      }, config);
      return problems(page);
    };
    assert.equal(await open(valid), null, 'a valid one, without the model');
    const wrong = { ...valid, weather: 'weather.gone', markers: [{ entity: 'sensor.t_living', object_id: 'chair' }] };
    let panel = await open(wrong);
    assert.deepEqual(panel.lines.length, 1, panel.lines.join(' | '));
    assert.equal(panel.hint, 'The objects are checked once the model is loaded.');
    const chair = { ...valid, markers: wrong.markers };
    assert.equal(await open(chair), null, 'nothing is said to be right either: no panel');
    await page.evaluate((config) => {
      window.__wrap.append(window.__card);
      window.__build(config);
    }, chair);
    await rebuilt(page);
    await until(page, () => window.__ed._modelObjects.length, null, 'the names of the objects');
    panel = await problems(page);
    assert.deepEqual(panel.lines, ['Marker · sensor.t_living: chair is not in the model.']);
    assert.deepEqual([panel.count, panel.hint], ['1 problem to fix', undefined]);
    // Another model: its objects are not those of the one on show.
    await page.evaluate(() => window.__ed._update({ ...window.__ed._config, objfile: 'covers.obj' }));
    assert.equal(await problems(page), null, 'the objects of the other model are not known yet');
    await until(page, () => window.__sent.length === 1, null, 'the change goes');
    await rebuilt(page);
    await until(page, () => window.__ed._objectsKnown, null, 'the objects of the other model');
    assert.equal((await problems(page)).lines.length, 1);
    // An entity that comes back; Home Assistant while it starts.
    await page.evaluate(() => window.__ed._update({ ...window.__ed._config, markers: [], weather: 'weather.new' }));
    assert.equal((await problems(page)).lines.length, 1);
    await page.evaluate(() => {
      const hass = window.__hass();
      window.__ed.hass = { ...hass, config: { ...hass.config, state: 'STARTING' } };
    });
    assert.equal(await problems(page), null, 'the entities are still coming');
    await page.evaluate(() => {
      window.__ed.hass = window.__hass();
    });
    assert.equal((await problems(page)).lines.length, 1);
    await page.evaluate(() => {
      window.__setState('weather.new', 'sunny', {});
      window.__ed.hass = window.__hass();
    });
    assert.equal(await problems(page), null, 'the entity is there again');
    // A marker written as the id of its entity alone has the name of it.
    await page.evaluate(() => window.__ed._update({ ...window.__ed._config, markers: ['sensor.t_living'] }));
    panel = await problems(page);
    assert.equal(panel.lines.length, 1);
    assert.ok(panel.lines[0].startsWith('Marker · sensor.t_living: '), panel.lines[0]);
    assert.deepEqual(errors, []);
    await page.close();
  },
);

test(
  'problems: many of them on a phone stay in a short list that opens; not in Live; the lights over the GPU limit are one line; the field is found inside the forms of Home Assistant',
  { timeout: TIMEOUT },
  async () => {
    const config = house({
      sun: 'no',
      shadow: 'no',
      entities: [
        ...lamps(1),
        ...Array.from({ length: 40 }, (_, k) => ({
          entity: `light.a_very_long_name_that_does_not_fit_in_one_line_of_a_phone_${k}`,
          type3d: 'light',
          object_id: 'lamp_2',
        })),
      ],
    });
    const { page, errors } = await openEditor(config, states(), { width: 390, height: 760, narrow: true });
    let panel = await problems(page);
    assert.deepEqual([panel.count, panel.lines.length, panel.all], ['40 problems to fix', 4, 'Show all 40']);
    const size = () =>
      page.evaluate(() => {
        const root = window.__ed.shadowRoot;
        const rect = root.querySelector('.problems').getBoundingClientRect();
        return {
          height: rect.height,
          wide: window.__ed.scrollWidth > document.documentElement.clientWidth || rect.right > 390,
          buttons: Math.min(...[...root.querySelectorAll('.problems button')].map((b) => b.offsetHeight)),
        };
      });
    const short = await size();
    assert.equal(short.wide, false, 'nothing wider than the phone');
    assert.ok(short.buttons >= 44, 'for a finger: ' + short.buttons);
    await press(page, 'Show all 40');
    panel = await problems(page);
    assert.deepEqual([panel.lines.length, panel.all], [40, 'Show fewer']);
    const long = await size();
    assert.ok(long.height < 760 * 0.5 + 130, 'the list scrolls, the editor is still there: ' + long.height);
    await press(page, 'Live');
    assert.equal(await problems(page), null);
    await press(page, 'Configure');

    // A form as Home Assistant draws it: each field, and each grid, in a shadow root.
    await page.evaluate(() => {
      const draw = (root, schema) =>
        schema.forEach((s) => {
          const el = document.createElement(s.schema ? 'ha-form-grid' : 'ha-selector');
          if (s.schema) Object.assign(el, { schema: s });
          else Object.assign(el, { schema: s, name: s.name });
          el.style.display = 'block';
          el.style.height = s.schema ? 'auto' : '56px';
          root.append(el);
          if (s.schema) draw(el.attachShadow({ mode: 'open' }), s.schema);
        });
      customElements.define(
        'ha-form',
        class extends HTMLElement {
          set schema(schema) {
            this._schema = schema;
            const root = this.shadowRoot || this.attachShadow({ mode: 'open' });
            root.replaceChildren();
            draw(root, schema);
          }
          get schema() {
            return this._schema;
          }
        },
      );
    });
    const outlined = () => {
      const within = (root) =>
        [...root.querySelectorAll('*')].flatMap((el) => [el, ...(el.shadowRoot ? within(el.shadowRoot) : [])]);
      const el = within(window.__ed.shadowRoot).find((e) => e.getAnimations().length);
      if (!el) return null;
      const top = el.getBoundingClientRect().top;
      return [el.localName, el.name, top >= 0 && top < window.innerHeight];
    };
    await page.evaluate(() =>
      window.__ed._update({
        ...window.__ed._config,
        weather: 'weather.gone',
        entities: [{ entity: 'binary_sensor.x', type3d: 'door', object_id: 'wardrobe', door: { pane: 'glass' } }],
      }),
    );
    for (const [text, name] of [
      ['glass', 'pane'],
      ['weather.gone', 'weather'],
    ]) {
      await page.evaluate((text) => {
        window.__ed._back();
        return window.__ed.updateComplete.then(() =>
          [...window.__ed.shadowRoot.querySelectorAll('.problem')].find((l) => l.textContent.includes(text)).click(),
        );
      }, text);
      await until(page, outlined, null, 'outlined: ' + text);
      await eventually(async () => (await page.evaluate(outlined))?.[2], name + ' comes into view', 2000);
      assert.deepEqual(await page.evaluate(outlined), ['ha-selector', name, true]);
    }

    // The lights the GPU draws without shadow: one line, with the setting that says what to do.
    await page.evaluate(() => {
      window.__ed._back();
      window.__ed._update({ ...window.__ed._config, weather: undefined, shadow: 'yes', entities: [] });
      window.__ed._shadows = { budget: 3, lights: 5, dropped: [3, 4], extralightmode: false };
    });
    assert.deepEqual((await problems(page)).lines, [
      'Light and shadows: 5 lights with shadows, at most 3 on this device: the light of the others goes through the walls.',
    ]);
    await page.evaluate(() => window.__ed._update({ ...window.__ed._config, max_shadows: 3 }));
    assert.equal(await problems(page), null, 'a limit that was chosen is no problem');
    // A camera without a place: its point, three numbers in a grid. The empty lines of a YAML stop nothing.
    await page.evaluate(() =>
      window.__ed._update({ ...window.__ed._config, shadow: 'no', maps: [null], cameras: [null, 'light.lamp_1'] }),
    );
    assert.equal((await problems(page)).lines.length, 1);
    await page.evaluate(() => window.__ed.shadowRoot.querySelector('.problem').click());
    await until(page, outlined, null, 'the point is outlined');
    assert.deepEqual((await page.evaluate(outlined)).slice(0, 1), ['ha-form-grid']);
    assert.equal(await page.evaluate(() => window.__ed._view.index), 1);
    assert.deepEqual(errors, []);
    await page.close();
  },
);

// --- Performance --------------------------------------------------------------------------------

// A fan that turns as long as its entity is on: the animation loop runs for it.
const fan = {
  entity: 'light.lamp_1',
  type3d: 'rotate',
  object_id: 'table',
  rotate: { axis: 'y', round_per_second: 0.25, ramp: 0 },
};

// A small card: what is checked is not the picture, and every pixel is drawn by the processor.
const smallCard = (page) =>
  page.addInitScript(() =>
    document.addEventListener('DOMContentLoaded', () =>
      document.head.insertAdjacentHTML('beforeend', '<style>#wrap { width: 320px; height: 240px; }</style>'),
    ),
  );

// What the performance panel shows, by its keys; null without the panel.
const performancePanel = (page) =>
  page.evaluate(() => {
    const el = window.__card.shadowRoot.querySelector('.f3d-performance');
    return el && Object.fromEntries([...el.querySelectorAll('.value')].map((v) => [v.dataset.key, v.textContent]));
  });

// The frames of the loop are given by the test from now on, each at its time: loopFrames draws count
// frames, ms apart, whatever the speed of the computer.
const fakeFrames = (page) =>
  page.evaluate(() => {
    const card = window.__card;
    card._renderer.setAnimationLoop(null);
    card._renderer.setAnimationLoop = () => undefined;
    window.__time = performance.now();
  });
const loopFrames = (page, ms, count) =>
  page.evaluate(
    ([ms, count]) => {
      for (let i = 0; i < count; i++) window.__card._animationLoop((window.__time += ms));
    },
    [ms, count],
  );

test(
  'without show_performance: no panel, nothing is measured and a still card draws no frame',
  { timeout: TIMEOUT },
  async () => {
    for (const extra of [{}, { show_performance: 'no' }]) {
      const { page, errors } = await open(house({ entities: lamps(3), ...extra }));
      const before = await frames(page);
      await page.waitForTimeout(700);
      const seen = await page.evaluate(() => {
        const card = window.__card;
        return { meter: !!card._meter, panel: !!card._panel, animating: !!card._to_animate };
      });
      assert.deepEqual(seen, { meter: false, panel: false, animating: false });
      assert.equal(await performancePanel(page), null);
      assert.equal(await frames(page), before, 'no frame is drawn');
      assert.deepEqual(errors, []);
      await page.close();
    }
  },
);

test(
  'show_performance: the numbers of renderer.info, the frames per second while something moves, still otherwise, and no frame of its own',
  { timeout: TIMEOUT },
  async () => {
    const { page, errors } = await open(
      house({ show_performance: 'yes', language: 'en', entities: [fan, ...lamps(3).slice(1)] }),
      states({ 'light.lamp_1': { state: 'off', attributes: {} } }),
      smallCard,
    );
    const number = (text) => Number(text.replace(/,/g, ''));
    const info = () =>
      page.evaluate(() => {
        const card = window.__card;
        const { render, memory } = card._renderer.info;
        const canvas = card._renderer.domElement;
        return {
          frame: render.frame,
          triangles: render.triangles,
          calls: render.calls,
          textures: memory.textures,
          geometries: memory.geometries,
          resolution: `${canvas.width} × ${canvas.height} (1.00×)`,
          lamps: card._shadowLights.filter((l) => l.castShadow).length - 1,
          animating: !!card._to_animate,
        };
      });
    const same = async (message) => {
      const [shown, real] = [await performancePanel(page), await info()];
      for (const key of ['triangles', 'calls', 'textures', 'geometries'])
        assert.equal(number(shown[key]), real[key], message + ': ' + key);
      assert.equal(shown.resolution, real.resolution);
      assert.equal(shown.shadows, (real.lamps === 1 ? '1 lamp' : real.lamps + ' lamps') + ' + sun');
      assert.match(shown.draw, /^[\d,]+\.\d ms$/);
      // Only what the browser tells.
      const heap = await page.evaluate(() => performance.memory?.usedJSHeapSize > 0);
      assert.equal('memory' in shown, heap);
      return real;
    };
    await eventually(() => performancePanel(page), 'the panel shows');
    await page.waitForTimeout(600);
    const still1 = await same('still');
    assert.ok(still1.calls > 0 && still1.triangles > 0);
    assert.equal((await performancePanel(page)).fps, 'still', 'no number for a card that is still');
    await page.waitForTimeout(1200);
    const still2 = await info();
    assert.equal(still2.frame, still1.frame, 'the panel draws no frame');
    assert.equal(still2.animating, false, 'nor does it keep the loop running');

    // A tap goes through it to the model.
    assert.equal(
      await page.evaluate(
        () => getComputedStyle(window.__card.shadowRoot.querySelector('.f3d-performance')).pointerEvents,
      ),
      'none',
    );

    // A frame for a change of state: new numbers, still no movement. The lamp is off: fewer shadow maps.
    await page.evaluate(() => window.__setState('light.lamp_2', 'off', {}));
    await page.waitForTimeout(700);
    await same('after a change of state');
    assert.equal((await performancePanel(page)).fps, 'still');

    // The fan turns: the frames per second of the loop, from the times of its frames.
    await fakeFrames(page);
    await page.evaluate(() => window.__setState('light.lamp_1', 'on', {}));
    await loopFrames(page, 50, 24);
    await eventually(async () => (await performancePanel(page)).fps === '20', '20 frames a second');
    await loopFrames(page, 25, 46);
    await eventually(async () => (await performancePanel(page)).fps === '40', '40 frames a second');
    await same('while it moves');
    // It stops: still again, without a frame.
    await page.evaluate(() => window.__setState('light.lamp_1', 'off', {}));
    const stopped = await frames(page);
    await eventually(async () => (await performancePanel(page)).fps === 'still', 'still again');
    assert.equal(await frames(page), stopped);

    // Set up again: one panel, and its timer doesn't outlive the card.
    await page.evaluate(() => window.__card.rerender());
    await until(page, () => window.__card._modelready, null, 'the model is back');
    await page.waitForTimeout(600);
    assert.equal(await page.evaluate(() => window.__card.shadowRoot.querySelectorAll('.f3d-performance').length), 1);
    await same('set up again');
    assert.deepEqual(errors, []);
    await page.close();
  },
);

test(
  'show_performance: the view turned by hand has its frames per second, and no frame more than the turns',
  { timeout: TIMEOUT },
  async () => {
    const { page, errors } = await open(house({ show_performance: 'yes', language: 'en', shadow: 'no', sun: 'no' }));
    await page.waitForTimeout(400);
    const before = await frames(page);
    const box = await page.evaluate(() => {
      const r = window.__card._renderer.domElement.getBoundingClientRect();
      return [r.left + r.width / 2, r.top + r.height / 2];
    });
    await page.mouse.move(...box);
    await page.mouse.down();
    let moving;
    for (let i = 1; i < 120 && !moving; i++) {
      await page.mouse.move(box[0] + i * 2, box[1]);
      const { fps } = (await performancePanel(page)) || {};
      if (/^\d+$/.test(fps || '')) moving = Number(fps);
    }
    await page.mouse.up();
    assert.ok(moving > 0, 'frames per second while the view turns');
    await page.waitForTimeout(300);
    const after = await frames(page);
    assert.ok(after > before);
    await eventually(async () => (await performancePanel(page)).fps === 'still', 'still at the end');
    assert.equal(await frames(page), after, 'no frame after the last turn');
    assert.deepEqual(errors, []);
    await page.close();
  },
);

// A screen of pixel ratio 2.
const sharpScreen = async (page) => {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 900,
    height: 700,
    deviceScaleFactor: 2,
    mobile: false,
  });
};

const smallScreen = async (page) => {
  await sharpScreen(page);
  await smallCard(page);
};

// What adaptive_quality changes, and what it must not.
const QUALITY = () => {
  const card = window.__card;
  const canvas = card._renderer.domElement;
  const casting = card._shadowLights.filter((l) => l.castShadow);
  const { position } = card._camera;
  return {
    step: card._pace ? card._pace.step : null,
    ratio: card._renderer.getPixelRatio(),
    width: canvas.width,
    shown: canvas.clientWidth,
    lamps: casting.filter((l) => l !== card._env.sun).map((l) => l.name.replace('_light', '')),
    sun: casting.includes(card._env.sun),
    camera: [position.x, position.y, position.z, ...card._controls.target.toArray()].map(Math.round).join(),
  };
};
const quality = (page) => page.evaluate(QUALITY);

// seconds of frames of the loop that took ms each, by the clock of the test (fakeFrames): what the card
// draws after each change of step, with the brightness of the canvas as the loop left it, before the page
// shows it (a canvas that changes size is emptied). Only those frames are drawn for real.
const paceFrames = (page, ms, seconds) =>
  page.evaluate(
    ([ms, seconds, quality]) => {
      const card = window.__card;
      const look = eval('(' + quality + ')');
      const light = () => {
        const canvas = document.createElement('canvas');
        canvas.width = canvas.height = 32;
        const g = canvas.getContext('2d');
        g.drawImage(card._renderer.domElement, 0, 0, 32, 32);
        return g.getImageData(0, 0, 32, 32).data.reduce((sum, v, i) => sum + (i % 4 < 3 ? v : 0), 0);
      };
      const changes = [];
      if (!card.__draw) {
        card.__draw = card._renderer.render.bind(card._renderer);
        card._renderer.render = (...args) => window.__drawing && card.__draw(...args);
      }
      for (let t = 0; t < seconds * 1000; t += ms) {
        const before = card._pace?.step;
        // Drawn when the step changes: the resolution and the shadows are set before the frame.
        Object.defineProperty(window, '__drawing', { configurable: true, get: () => card._pace?.step !== before });
        card._animationLoop((window.__time += ms));
        if (card._pace?.step !== before) changes.push({ ...look(), light: light() });
      }
      Object.defineProperty(window, '__drawing', { configurable: true, value: true });
      return changes;
    },
    [ms, seconds, QUALITY.toString()],
  );

test(
  'adaptive_quality: slow frames lower the resolution, then the lamps with a shadow, fast ones bring them back; the limits of the configuration hold',
  { timeout: TIMEOUT },
  async () => {
    const { page, errors } = await open(
      house({
        adaptive_quality: 'yes',
        show_performance: 'yes',
        language: 'en',
        max_pixel_ratio: 1.6,
        max_shadows: 4,
        entities: [fan, ...lamps(8).slice(1)],
      }),
      // The first two lamps of the configuration are off.
      states({ 'light.lamp_2': { state: 'off', attributes: {} }, 'light.lamp_3': { state: 'off', attributes: {} } }),
      smallScreen,
    );
    await fakeFrames(page);
    const top = await quality(page);
    assert.deepEqual(
      [top.step, top.ratio, top.lamps, top.sun],
      [0, 1.6, ['lamp_2', 'lamp_3', 'lamp_4', 'lamp_5'], true],
      'the configuration',
    );

    // Frames in between: nothing changes. Slow: a step at a time, and it stops at the last one.
    assert.deepEqual(await paceFrames(page, 33, 60), []);
    const down = await paceFrames(page, 70, 40);
    assert.deepEqual(
      down.map((s) => [s.step, Math.round(s.ratio * 100) / 100, s.lamps, s.sun]),
      [
        [1, 1.2, top.lamps, true],
        [2, 0.8, top.lamps, true],
        [3, 0.8, ['lamp_4', 'lamp_5'], true], // those that are on
        [4, 0.8, ['lamp_4'], true],
      ],
    );
    assert.equal(down[1].width, Math.floor(top.shown * 0.8), 'fewer pixels');
    await eventually(async () => (await performancePanel(page)).quality === 'reduced, 4 of 4', 'the panel says so');

    // A lamp switched on while only one casts a shadow, and the one that does switched off.
    await page.evaluate(() => window.__setState('light.lamp_4', 'off', {}));
    assert.deepEqual((await quality(page)).lamps, ['lamp_5'], 'the shadow goes to a lamp that is on');
    await page.evaluate(() => window.__setState('light.lamp_4', 'on', { brightness: 60 }));
    assert.deepEqual((await quality(page)).lamps, ['lamp_4']);

    const up = await paceFrames(page, 16.7, 100);
    assert.deepEqual(
      up.map((s) => s.step),
      [3, 2, 1, 0],
    );
    for (const s of [...down, ...up]) {
      assert.ok(s.light > 0, 'the canvas is drawn in the frame of the change: step ' + s.step);
      assert.equal(s.camera, top.camera, 'the camera stays');
      assert.equal(s.shown, top.shown, 'as large on the page');
      assert.ok(s.ratio <= 1.6 && s.lamps.length <= 4, 'never over the configuration');
    }
    assert.deepEqual(await quality(page), top, 'as at the start');
    assert.deepEqual(await paceFrames(page, 8, 200), [], 'and no higher');
    await eventually(async () => (await performancePanel(page)).quality === 'full', 'the panel says so');

    // A pause is not slow: the page in the background, and the card out of sight.
    for (let i = 0; i < 6; i++) {
      assert.deepEqual(await paceFrames(page, 70, 3), []);
      await page.evaluate((i) => {
        const card = window.__card;
        window.__time += 60000;
        if (i % 2) return;
        card._isVisible = false;
        card._startOrStopAnimationLoop();
        window.__time += 900;
        card._isVisible = true;
        card._startOrStopAnimationLoop();
      }, i);
    }
    assert.equal((await quality(page)).step, 0);

    // Set up again (a lost context, the reload of the editor): from the configuration.
    await paceFrames(page, 70, 40);
    assert.equal((await quality(page)).step, 4);
    await page.evaluate(() => window.__card.rerender());
    await until(page, () => window.__card._modelready, null, 'the model is back');
    const again = await quality(page);
    assert.deepEqual([again.step, again.ratio, again.lamps], [0, 1.6, top.lamps]);
    assert.deepEqual(errors, []);
    await page.close();
  },
);

test(
  'adaptive_quality: a low max_fps is not slow, quality: low is the limit with it and stays as it is without it',
  { timeout: TIMEOUT },
  async () => {
    const run = async (extra, ms, seconds = 40) => {
      const { page, errors } = await open(
        house({ entities: [fan, ...lamps(8).slice(1)], ...extra }),
        states(),
        smallScreen,
      );
      await fakeFrames(page);
      const start = await quality(page);
      const changes = await paceFrames(page, ms, seconds);
      assert.deepEqual(errors, []);
      await page.close();
      return { start, changes };
    };
    const on = { adaptive_quality: 'yes' };
    assert.deepEqual((await run({ ...on, max_fps: 10 }, 100)).changes, [], 'max_fps: 10 draws 10 frames a second');
    assert.equal((await run({ ...on, max_fps: 10 }, 200)).changes.length, 4, 'and 5 are too few for it');

    const low = await run({ ...on, quality: 'low' }, 33.4);
    assert.deepEqual([low.start.ratio, low.start.lamps.length], [1, 4]);
    assert.deepEqual(low.changes, [], '30 frames a second, as quality: low asks');
    const slow = (await run({ ...on, quality: 'low' }, 70)).changes;
    assert.ok(slow.length > 0 && slow.every((s) => s.ratio <= 1 && s.lamps.length <= 4));

    for (const extra of [{ quality: 'low' }, {}, { adaptive_quality: 'no' }]) {
      const without = await run(extra, 70);
      assert.equal(without.start.step, null);
      assert.deepEqual(without.changes, [], 'without the option nothing changes');
    }
  },
);

for (const extralightmode of ['no', 'yes'])
  test(
    `adaptive_quality: 20 changes of step leave the memory of the GPU and the scene as they were (extralightmode: ${extralightmode})`,
    { timeout: TIMEOUT },
    async () => {
      const { page, errors } = await open(
        house({ adaptive_quality: 'yes', extralightmode, max_shadows: 4, entities: [fan, ...lamps(8).slice(1)] }),
        states(),
        smallScreen,
      );
      await fakeFrames(page);
      const look = () =>
        page.evaluate(() => {
          const card = window.__card;
          card._render();
          let objects = 0;
          card._scene.traverse(() => objects++);
          const { memory, programs } = card._renderer.info;
          return { objects, geometries: memory.geometries, textures: memory.textures, programs: programs.length };
        });
      const [before, top] = [await look(), await quality(page)];
      const steps = [];
      let first;
      while (steps.length < 20) {
        for (const ms of [70, 16.7]) {
          // The wait to go up again gets longer each time: not what is tried here.
          await page.evaluate(() => (window.__card._pace = { ...window.__card._pace, rise: 10000, trial: -1 }));
          steps.push(...(await paceFrames(page, ms, ms > 50 ? 25 : 60)).map((s) => s.step));
        }
        first ||= await look();
      }
      assert.deepEqual(steps.slice(0, 8), [1, 2, 3, 4, 3, 2, 1, 0]);
      const after = await look();
      assert.deepEqual(await quality(page), top);
      assert.deepEqual(
        [after.objects, after.geometries, after.textures],
        [before.objects, before.geometries, before.textures],
      );
      // The shaders of each step are made once and kept, as three.js does for every number of lights.
      assert.equal(after.programs, first.programs, 'no shader more after the first time');
      assert.ok((await brightness(page)) > 0.03, 'the model is drawn');
      assert.deepEqual(errors, []);
      await page.close();
    },
  );

test(
  'adaptive_quality: the view turned by hand counts too, a frame now and then does not',
  { timeout: TIMEOUT },
  async () => {
    const { page, errors } = await open(
      house({ adaptive_quality: 'yes', shadow: 'no', sun: 'no' }),
      states(),
      sharpScreen,
    );
    // The frames of the page, at the times of the test. ask: every so many frames the view turns.
    const turn = (ms, seconds, every = 1) =>
      page.evaluate(
        ([ms, seconds, every]) => {
          const card = window.__card;
          window.__queue ||= [];
          window.__time ||= performance.now();
          window.requestAnimationFrame = (callback) => window.__queue.push(callback);
          let drawn = 0;
          const render = card._renderer.render;
          card._renderer.render = () => drawn++;
          let turns = 0;
          for (let i = 0; i * ms < seconds * 1000; i++) {
            if (i % every === 0) {
              card._changeListener();
              turns++;
            }
            window.__time += ms;
            window.__queue.splice(0).forEach((callback) => callback(window.__time));
          }
          window.__time += ms;
          window.__queue.splice(0).forEach((callback) => callback(window.__time));
          card._renderer.render = render;
          return { step: card._pace.step, ratio: card._renderer.getPixelRatio(), extra: drawn - turns };
        },
        [ms, seconds, every],
      );
    assert.deepEqual(await turn(70, 60, 20), { step: 0, ratio: 2, extra: 0 }, 'a frame now and then');
    assert.deepEqual(await turn(16.7, 20), { step: 0, ratio: 2, extra: 0 });
    // A frame more for each change, in the task that empties the canvas.
    assert.deepEqual(await turn(70, 30), { step: 2, ratio: 1, extra: 2 }, 'the view turns slowly');
    assert.deepEqual(await turn(16.7, 50), { step: 0, ratio: 2, extra: 2 });
    assert.deepEqual(errors, []);
    await page.close();
  },
);

test(
  'show_performance: a card that was away while something moved shows its frames per second again',
  { timeout: TIMEOUT },
  async () => {
    const { page, errors } = await open(
      house({ show_performance: 'yes', adaptive_quality: 'yes', language: 'en', shadow: 'no', entities: [fan] }),
      states(),
      smallCard,
    );
    await fakeFrames(page);
    await loopFrames(page, 50, 24);
    await eventually(async () => (await performancePanel(page)).fps === '20', '20 frames a second');
    // Another view of the dashboard for an hour, by the clock of the frames; the fan never stopped.
    const pace = await page.evaluate(() => {
      const card = window.__card;
      const parent = card.parentNode;
      card.remove();
      window.__time += 3600000;
      parent.appendChild(card);
      for (let i = 0; i < 50; i++) card._animationLoop((window.__time += 25));
      return { kept: card._meter._frames.length, step: card._pace.step };
    });
    assert.ok(pace.kept <= 50, 'the time away is not a frame: ' + pace.kept);
    assert.equal(pace.step, 0);
    assert.deepEqual(errors, []);
    await page.close();
  },
);

test(
  'adaptive_quality: a context lost and given back while fewer lamps have a shadow, then all of them again',
  { timeout: TIMEOUT },
  async () => {
    const { page, errors } = await open(
      house({ adaptive_quality: 'yes', sun: 'no', max_shadows: 4, entities: [fan, ...lamps(8).slice(1)] }),
      states(),
      smallScreen,
    );
    await fakeFrames(page);
    const light = await brightness(page);
    await paceFrames(page, 70, 30);
    assert.equal((await quality(page)).lamps.length, 1);
    await page.evaluate(async () => {
      const card = window.__card;
      const back = new Promise((r) => card._renderer.domElement.addEventListener('webglcontextrestored', r));
      const lose = card._renderer.getContext().getExtension('WEBGL_lose_context');
      lose.loseContext();
      await new Promise((r) => setTimeout(r, 100));
      lose.restoreContext();
      await back;
    });
    // The lamps go off before they get their shadow back.
    for (let k = 2; k <= 8; k++) await page.evaluate((k) => window.__setState('light.lamp_' + k, 'off', {}), k);
    await paceFrames(page, 16.7, 80);
    assert.deepEqual([(await quality(page)).step, (await quality(page)).lamps.length], [0, 4]);
    assert.equal(
      await page.evaluate(() => {
        const card = window.__card;
        card._render();
        return card._renderer.getContext().getError();
      }),
      0,
      'every shadow map is there',
    );
    for (let k = 2; k <= 8; k++)
      await page.evaluate((k) => window.__setState('light.lamp_' + k, 'on', { brightness: 60 }), k);
    assert.ok(Math.abs((await brightness(page)) - light) < 0.01, 'drawn as before');
    assert.deepEqual(errors, []);
    await page.close();
  },
);

test(
  'adaptive_quality: with extralightmode the lamps that come on later can give up their shadows too',
  { timeout: TIMEOUT },
  async () => {
    const off = Object.fromEntries(
      Array.from({ length: 8 }, (_, k) => [`light.lamp_${k + 1}`, { state: k ? 'off' : 'on', attributes: {} }]),
    );
    const { page, errors } = await open(
      house({ adaptive_quality: 'yes', extralightmode: 'yes', entities: [fan, ...lamps(8).slice(1)] }),
      states(off),
      smallScreen,
    );
    await fakeFrames(page);
    assert.deepEqual(
      (await paceFrames(page, 70, 60)).map((s) => s.step),
      [1, 2],
      'by day: the resolution only',
    );
    for (let k = 2; k <= 8; k++)
      await page.evaluate((k) => window.__setState('light.lamp_' + k, 'on', { brightness: 60 }), k);
    assert.equal((await quality(page)).lamps.length, 7);
    const evening = await paceFrames(page, 70, 60);
    assert.deepEqual(
      evening.map((s) => [s.step, s.lamps.length]),
      [
        [3, 3],
        [4, 1],
      ],
    );
    for (let k = 2; k <= 8; k++) await page.evaluate((k) => window.__setState('light.lamp_' + k, 'off', {}), k);
    assert.deepEqual([(await quality(page)).lamps.length, (await quality(page)).step], [0, 2]);
    assert.deepEqual(errors, []);
    await page.close();
  },
);

// The camera in the direction of the house configuration, at a distance from the middle.
const cameraAt = (page, distance) =>
  page.evaluate((distance) => {
    const card = window.__card;
    card._camera.position.set(0, 0.762 * distance, 0.648 * distance);
    card._controls.update();
    card._render();
  }, distance);

test(
  'hide_small_objects: from afar the smallest objects are not drawn and near they all come back; never what an entity, a view, a marker or a group names, and a tap finds them all',
  { timeout: TIMEOUT },
  async () => {
    const config = {
      objfile: 'full.obj',
      click: 'yes',
      sun: 'yes',
      camera_max_distance: 20000,
      object_groups: [{ object_group: 'set', objects: ['cup_4'] }],
      zoom_areas: [{ zoom: 'Cup', object_id: 'cup_3' }],
      markers: [{ entity: 'sensor.t_living', object_id: 'cup_2' }],
      entities: [
        { entity: 'light.lamp_1', type3d: 'light', object_id: 'lamp_1', light: { lumens: 300 } },
        { entity: 'light.group', type3d: 'color', object_id: 'cup_1', colorcondition: [{ state: 'on', color: 'red' }] },
        {
          entity: 'light.lamp_2',
          type3d: 'gesture',
          object_id: 'cup_2*',
          gesture: { domain: 'light', service: 'toggle' },
        },
      ],
    };
    const look = (page) =>
      page.evaluate(() => {
        const card = window.__card;
        card._render();
        const { calls, triangles } = card._renderer.info.render;
        const drawn = [];
        card._bboxmodel.traverse((o) => o.isMesh && o.layers.test(card._camera.layers) && drawn.push(o.name));
        let objects = 0;
        card._scene.traverse(() => objects++);
        return { calls, triangles, drawn, objects, memory: { ...card._renderer.info.memory } };
      });
    const { page: plain, errors: e1 } = await open(house(config), states(), smallCard);
    const { page, errors } = await open(house({ ...config, hide_small_objects: 'yes' }), states(), smallCard);

    // Near: the same as without the option.
    for (const p of [plain, page]) await cameraAt(p, 700);
    const near = [await look(plain), await look(page)];
    const all = near[0].drawn.length;
    assert.ok(near[1].drawn.length > all * 0.5);
    for (const p of [plain, page]) await cameraAt(p, 250);
    const close = [await look(plain), await look(page)];
    assert.equal(close[1].drawn.length, all, 'near, every object is there');
    assert.deepEqual([close[1].calls, close[1].triangles], [close[0].calls, close[0].triangles]);
    assert.equal(close[1].objects, close[0].objects, 'no object more in the scene');

    // From afar: fewer, and only small ones that nothing names.
    for (const p of [plain, page]) await cameraAt(p, 5000);
    const far = [await look(plain), await look(page)];
    assert.equal(far[0].drawn.length, all, 'without the option all of them');
    assert.ok(far[1].calls < far[0].calls - 50, `fewer draw calls: ${far[1].calls} of ${far[0].calls}`);
    assert.ok(far[1].triangles < far[0].triangles - 600, `and triangles: ${far[1].triangles} of ${far[0].triangles}`);
    const hidden = far[0].drawn.filter((name) => !far[1].drawn.includes(name));
    assert.ok(hidden.length >= 40 && hidden.includes('cup_5'));
    assert.ok(
      !hidden.some((name) => /^(wall|floor|ground|bed|sofa|table|wardrobe|tv)/.test(name)),
      'not the large ones',
    );
    for (const name of ['cup_1', 'cup_2', 'cup_3', 'cup_4', 'cup_20', 'cup_29', 'lamp_1'])
      assert.ok(far[1].drawn.includes(name), name + ' is named by the configuration');
    assert.deepEqual(far[1].memory, close[1].memory, 'nothing is made or freed');

    // A tap from there finds the hidden objects too, and the entities do what they do.
    const taps = (p) =>
      p.evaluate(() => {
        const card = window.__card;
        const rect = card._renderer.domElement.getBoundingClientRect();
        return ['cup_1', 'cup_5', 'cup_21', 'bed'].map((name) => {
          const o = card._scene.getObjectByName(name);
          o.geometry.computeBoundingBox();
          const at = o.geometry.boundingBox.getCenter(card._camera.position.clone());
          at.y = o.geometry.boundingBox.max.y;
          at.applyMatrix4(o.matrixWorld).project(card._camera);
          const hits = card._getintersect(
            rect.left + ((at.x + 1) / 2) * rect.width,
            rect.top + ((1 - at.y) / 2) * rect.height,
          );
          return hits.some((hit) => hit.object.name === name);
        });
      });
    assert.deepEqual(await taps(page), await taps(plain));
    assert.equal((await taps(page))[1], true, 'a hidden cup is still there for a tap');

    // No flicker at the limit: hidden under 6 pixels, drawn again from 7. Between them, as it was.
    const shownAt = (pixels) =>
      page.evaluate((pixels) => {
        const card = window.__card;
        const cup = card._scene.getObjectByName('cup_5');
        cup.geometry.computeBoundingSphere();
        const { center, radius } = cup.geometry.boundingSphere.clone().applyMatrix4(cup.matrixWorld);
        const scale = card._renderer.domElement.clientHeight / 2 / Math.tan((card._camera.fov * Math.PI) / 360);
        const away = card._camera.position.clone().set(0, 0.762, 0.648).normalize();
        card._camera.position.copy(center).addScaledVector(away, (2 * radius * scale) / pixels);
        card._render();
        return cup.layers.test(card._camera.layers);
      }, pixels);
    const shown = [];
    for (const pixels of [8, 6.5, 5.8, 6.5, 7.2, 6.5]) shown.push(await shownAt(pixels));
    assert.deepEqual(shown, [true, true, false, false, true, true]);

    // A frame drawn while the card takes no room (a hidden tab) hides nothing more.
    await cameraAt(page, 250);
    const inTab = await page.evaluate(() => {
      const card = window.__card;
      const count = () => {
        let drawn = 0;
        card._bboxmodel.traverse((o) => o.isMesh && o.layers.test(card._camera.layers) && drawn++);
        return drawn;
      };
      card.style.display = 'none';
      card._render();
      const hidden = count();
      card.style.display = '';
      // selectionMode: whatever a tap may colour is drawn, from afar too.
      card._selectionModeEnabled = true;
      card._camera.position.multiplyScalar(20);
      card._render();
      const selecting = count();
      card._selectionModeEnabled = false;
      card._render();
      return [hidden, selecting, count()];
    });
    assert.deepEqual(inTab.slice(0, 2), [all, all]);
    assert.ok(inTab[2] < all - 40);

    // Back near: as at the start.
    await cameraAt(page, 250);
    assert.deepEqual((await look(page)).drawn, close[1].drawn);
    assert.deepEqual([...errors, ...e1], []);
    await page.close();
    await plain.close();
  },
);

test(
  'hide_small_objects: the shadows are drawn with the hidden objects too, also after a context given back; no frame more while the card is still',
  { timeout: TIMEOUT },
  async () => {
    // The draw calls of the shadow maps alone, from afar.
    const shadows = (page) =>
      page.evaluate(() => {
        const card = window.__card;
        card._render();
        const without = card._renderer.info.render.calls;
        card._invalidateShadows();
        card._render();
        return card._renderer.info.render.calls - without;
      });
    const config = { objfile: 'full.obj', camera_max_distance: 20000, entities: lamps(2) };
    const counts = [];
    for (const hide_small_objects of ['no', 'yes']) {
      const { page, errors } = await open(house({ ...config, hide_small_objects }), states(), smallCard);
      await cameraAt(page, 5000);
      counts.push(await shadows(page));
      await page.evaluate(async () => {
        const card = window.__card;
        const back = new Promise((r) => card._renderer.domElement.addEventListener('webglcontextrestored', r));
        const lose = card._renderer.getContext().getExtension('WEBGL_lose_context');
        lose.loseContext();
        await new Promise((r) => setTimeout(r, 100));
        lose.restoreContext();
        await back;
      });
      counts.push(await shadows(page));
      const before = await frames(page);
      await page.waitForTimeout(500);
      assert.equal(await frames(page), before, 'a still card draws nothing');
      assert.deepEqual(errors, []);
      await page.close();
    }
    assert.ok(counts[0] > 100);
    assert.equal(counts[2], counts[0], 'the same shadows with the option');
    assert.equal(counts[3], counts[1], 'and after the context is back');
  },
);

// What light-extras.ts put in the scene, and the mean colour of an object in the middle of the canvas.
const extras = (page) =>
  page.evaluate(() => {
    const card = window.__card;
    card._render();
    const mirrors = {};
    card._bboxmodel.traverse((o) => o.isMesh && o.material.envMap && (mirrors[o.name] = o.material.reflectivity));
    const indirect = card._scene.getObjectByName('f3d_indirect');
    const volumes = [];
    card._scene.traverse((o) => o.isMesh && o.material.userData?.f3dMatt && volumes.push(o.material));
    let objects = 0;
    card._scene.traverse(() => objects++);
    const { memory, programs, render } = card._renderer.info;
    return {
      mirrors,
      volumes: volumes.length,
      mirrorsOfVolumes: volumes.filter((m) => m.envMap).length,
      indirect: indirect && indirect.visible ? indirect.intensity : undefined,
      color: indirect && [indirect.color.r, indirect.color.g, indirect.color.b],
      objects,
      calls: render.calls,
      geometries: memory.geometries,
      textures: memory.textures,
      programs: programs.length,
      units: card._textureUnits.units,
    };
  });
// The frame asked for by the last change of state is drawn: from here a still card draws none.
const settled = (page) =>
  page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
const sunAt = (elevation) => ({
  'sun.sun': { state: elevation > 0 ? 'above_horizon' : 'below_horizon', attributes: { azimuth: 200, elevation } },
});
// The coloured volume of a room: see-through, but not glass (the name of the object must have "room").
const ROOM = {
  entity: 'sensor.t_living',
  type3d: 'room',
  object_id: 'floor_living_room',
  room: { color: '#cccccc' },
};
const shiny = (extra = {}) => house({ mtlfile: 'shiny.mtl', entities: lamps(2), ...extra });

test(
  'reflections: only the shiny materials mirror, less at night, with no draw call more; without the option nothing changes',
  { timeout: TIMEOUT },
  async () => {
    server.serve('/local/floor3d/rooms.obj', objFile().replace('\no floor_living\n', '\no floor_living_room\n'));
    const shots = [];
    const seen = [];
    for (const reflections of [undefined, 'no', 'yes']) {
      const { page, errors } = await open(
        shiny({
          objfile: 'rooms.obj',
          reflections,
          entities: [...lamps(2), ROOM],
          camera_position: { x: 250, y: 620, z: 620 },
        }),
        states(),
        smallCard,
      );
      seen.push(await extras(page));
      shots.push(await brightness(page));
      if (reflections === 'yes') {
        // At night the surroundings are dark too.
        await page.evaluate(() => window.__setState('sun.sun', 'below_horizon', { azimuth: 300, elevation: -20 }));
        const night = await extras(page);
        assert.deepEqual(Object.keys(night.mirrors), Object.keys(seen[2].mirrors));
        assert.ok(night.mirrors.floor_bed > 0 && night.mirrors.floor_bed < seen[2].mirrors.floor_bed / 4);
        await settled(page);
        const before = await frames(page);
        await page.waitForTimeout(500);
        assert.equal(await frames(page), before, 'a still card draws nothing');
      }
      assert.deepEqual(errors, []);
      await page.close();
    }
    const [none, no, yes] = seen;
    assert.deepEqual(no, none);
    assert.equal(shots[1], shots[0]);
    assert.deepEqual(none.mirrors, {});
    for (const name of ['floor_bed', 'floor_living_room', 'table', 'tv_screen', 'wardrobe'])
      assert.ok(yes.mirrors[name] > 0, name);
    assert.ok(yes.volumes > 0 && !yes.mirrorsOfVolumes, 'nor the coloured volume of a room');
    assert.ok(!Object.keys(yes.mirrors).some((name) => /^(wall|ground|bed|sofa)/.test(name)), 'not the matt ones');
    assert.ok(shots[2] > shots[0] + 0.001, 'and it shows');
    assert.deepEqual([yes.objects, yes.calls, yes.geometries], [none.objects, none.calls, none.geometries]);
    assert.equal(yes.textures, none.textures + 1, 'one small texture');
  },
);

test(
  'reflections: in a GLB model what is metal or smooth; the texture it takes is counted for the shadows; a context given back has them again',
  { timeout: TIMEOUT },
  async () => {
    const config = { objfile: 'shiny.glb', mtlfile: undefined, sun: 'no' };
    const { page: plain } = await open(shiny(config), states(), smallCard);
    const { page, errors } = await open(shiny({ ...config, reflections: 'yes' }), states(), smallCard);
    const [without, seen] = [await extras(plain), await extras(page)];
    assert.ok('wardrobe' in seen.mirrors && 'floor_bed' in seen.mirrors);
    assert.ok(!Object.keys(seen.mirrors).some((name) => /^(wall|sofa|bed)/.test(name)));
    // The units of a model whose wardrobe has a picture too: the lookup table, the picture, the surroundings.
    const units = (p) =>
      p.evaluate(() => {
        const card = window.__card;
        const { material } = card._scene.getObjectByName('wardrobe');
        material.map = { isTexture: true };
        const { units } = card._materialTextures();
        material.map = null;
        return units;
      });
    assert.deepEqual([await units(plain), await units(page)], [2, 3]);
    assert.deepEqual(without.mirrors, {});
    const light = await brightness(page);
    const dull = await brightness(plain);
    assert.ok(light > dull + 0.001);
    await page.evaluate(async () => {
      const card = window.__card;
      const back = new Promise((r) => card._renderer.domElement.addEventListener('webglcontextrestored', r));
      const lose = card._renderer.getContext().getExtension('WEBGL_lose_context');
      lose.loseContext();
      await new Promise((r) => setTimeout(r, 100));
      lose.restoreContext();
      await back;
    });
    assert.ok(Math.abs((await brightness(page)) - light) < (light - dull) / 10, 'drawn as before');
    assert.deepEqual(errors, []);
    await page.close();
    await plain.close();
  },
);

test(
  'indirect_light: it follows the lamps that are on and the sun, in their colour, and there is none without them',
  { timeout: TIMEOUT },
  async () => {
    const { page: plain } = await open(shiny(), states(sunAt(-20)), smallCard);
    const { page, errors } = await open(shiny({ indirect_light: 'yes' }), states(sunAt(-20)), smallCard);
    const lamp = (k, state, attributes = {}) =>
      page.evaluate(
        ([k, state, attributes]) => window.__setState('light.lamp_' + k, state, attributes),
        [k, state, attributes],
      );
    const two = await extras(page);
    assert.ok(two.indirect > 0);
    const without = await extras(plain);
    assert.equal(two.calls, without.calls, 'no draw call more');
    assert.equal(two.objects, without.objects + 1, 'one light');
    assert.equal(without.indirect, undefined);
    assert.ok((await brightness(page)) > (await brightness(plain)) + 0.001);

    await lamp(1, 'off');
    await eventually(async () => Math.abs((await extras(page)).indirect - two.indirect / 2) < 1e-6, 'half of it');
    await lamp(2, 'on', { brightness: 60, rgb_color: [255, 0, 0] });
    await eventually(async () => {
      const { color } = await extras(page);
      return color[0] === 1 && color[1] < 0.05 && color[2] < 0.05;
    }, 'red as the lamp');
    // A lamp of a level that is hidden lights nothing.
    const hidden = await page.evaluate(() => {
      const card = window.__card;
      const lamp = card._scene.getObjectByName('lamp_2_light');
      lamp.parent.visible = false;
      card._render();
      const { intensity } = card._scene.getObjectByName('f3d_indirect');
      lamp.parent.visible = true;
      return intensity;
    });
    assert.equal(hidden, 0);
    await lamp(2, 'off');
    await eventually(async () => (await extras(page)).indirect === 0, 'none');
    assert.equal(await brightness(page), await plainOff(plain), 'the same as without the option');

    await page.evaluate(() => window.__setState('sun.sun', 'above_horizon', { azimuth: 200, elevation: 20 }));
    const low = (await extras(page)).indirect;
    await page.evaluate(() => window.__setState('sun.sun', 'above_horizon', { azimuth: 200, elevation: 60 }));
    assert.ok(low > 0 && (await extras(page)).indirect > low * 2, 'more with the sun high');
    await settled(page);
    const before = await frames(page);
    await page.waitForTimeout(500);
    assert.equal(await frames(page), before, 'a still card draws nothing');
    assert.deepEqual(errors, []);
    await page.close();
    await plain.close();
  },
);
// The brightness of a card once its two lamps are off.
async function plainOff(page) {
  for (const k of [1, 2]) await page.evaluate((k) => window.__setState('light.lamp_' + k, 'off', {}), k);
  await eventually(() => page.evaluate(() => window.__card._shadowLights.every((l) => l.intensity === 0)), 'all off');
  return brightness(page);
}

test(
  'adaptive_quality: the reflections and the indirect light are the first to go and the last to come back; 20 changes leave the memory as it was',
  { timeout: TIMEOUT },
  async () => {
    const { page, errors } = await open(
      shiny({
        adaptive_quality: 'yes',
        reflections: 'yes',
        indirect_light: 'yes',
        entities: [fan, ...lamps(4).slice(1), { ...COLOR_FLOOR }],
      }),
      states({ 'sensor.floor': { state: '1', attributes: {} } }),
      smallScreen,
    );
    await fakeFrames(page);
    const top = await extras(page);
    const light = await brightness(page);
    const ratio = (await quality(page)).ratio;
    assert.ok(top.indirect > 0 && 'floor_living' in top.mirrors);
    await paceFrames(page, 60, 5);
    const less = await extras(page);
    assert.equal((await quality(page)).step, 1);
    assert.equal((await quality(page)).ratio, ratio, 'the resolution stays');
    assert.deepEqual([less.mirrors, less.indirect], [{}, undefined]);
    // An entity that takes the copy of a material made before the change has no reflections either.
    await page.evaluate(() => window.__setState('sensor.floor', '30', {}));
    assert.deepEqual((await extras(page)).mirrors, {});
    await page.evaluate(() => window.__setState('sensor.floor', '1', {}));

    const change = (shown) =>
      page.evaluate((shown) => {
        window.__card._extras.show(shown);
        window.__card._render();
      }, shown);
    await change(true);
    const first = await extras(page);
    for (let k = 0; k < 20; k++) await change(k % 2 === 1);
    assert.deepEqual(await extras(page), first, 'geometries, textures, programs and objects as before');
    await change(false);
    // Down to the last step and up again, a step at a time: the resolution and the shadows come back before.
    await paceFrames(page, 60, 40);
    await page.evaluate(() => (window.__card._pace = { ...window.__card._pace, rise: 10000, trial: -1 }));
    const last = (await quality(page)).step;
    assert.ok(last > 2);
    const seen = [];
    while ((await quality(page)).step > 0 && seen.length < 20) {
      await paceFrames(page, 16.7, 12);
      seen.push([(await quality(page)).step, 'floor_living' in (await extras(page)).mirrors]);
    }
    assert.ok(seen.every(([step, mirrors]) => mirrors === (step === 0)) && seen.at(-1)[0] === 0);
    const back = await extras(page);
    assert.deepEqual([back.mirrors, back.indirect], [top.mirrors, top.indirect]);
    assert.ok(Math.abs((await brightness(page)) - light) < 0.002, 'drawn as at the start');
    assert.deepEqual(errors, []);
    await page.close();
  },
);
const COLOR_FLOOR = {
  entity: 'sensor.floor',
  type3d: 'color',
  object_id: 'floor_living',
  colorcondition: [{ above: 25, color: '#ff0000' }],
};
