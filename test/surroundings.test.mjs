// Tests of src/surroundings.ts: npm test (Node 22 or newer).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { shine, surroundings } from '../src/surroundings.ts';

const phong = (level, shininess, more = {}) => ({
  isMeshPhongMaterial: true,
  specular: { r: level, g: level, b: level },
  shininess,
  opacity: 1,
  ...more,
});
const standard = (metalness, roughness, more = {}) => ({
  isMeshStandardMaterial: true,
  metalness,
  roughness,
  opacity: 1,
  ...more,
});

test('reflections: a matt material mirrors nothing, a shiny one the more the shinier, glass always', () => {
  assert.equal(shine(phong(0, 30)), 0);
  assert.equal(shine(phong(0.0056, 30)), 0, 'the specular of three.js when the file has none');
  const shares = [0.05, 0.2, 0.5, 1].map((level) => shine(phong(level, 64)));
  shares.forEach((share, i) => assert.ok(share > (shares[i - 1] ?? 0) && share <= 0.16, String(share)));
  assert.ok(shine(phong(0.5, 10)) < shine(phong(0.5, 60)), 'a wide highlight is a dull surface');
  assert.ok(shine(phong(0, 0, { transparent: true, opacity: 0.4 })) > 0.1);
  assert.equal(shine(phong(0, 0, { transparent: true, opacity: 0 })), 0, 'a slab nobody sees');
  const room = phong(0, 0, { transparent: true, opacity: 0.5, userData: { f3dMatt: true } });
  assert.equal(shine(room), 0, 'the volume of a room is not glass');
});

test('reflections: a standard material when it is smooth or metal; others, or with a picture of their own, never', () => {
  assert.equal(shine(standard(0, 0.9)), 0);
  assert.ok(shine(standard(1, 0.9)) > 0);
  assert.ok(shine(standard(0, 0.2)) > 0);
  assert.ok(shine(standard(0, 1, { transparent: true, opacity: 0.3 })) > 0);
  assert.equal(shine(standard(1, 0.1, { envMap: {} })), 0);
  assert.equal(shine({ isMeshLambertMaterial: true, opacity: 1 }), 0);
  assert.equal(shine({ isMeshBasicMaterial: true, transparent: true, opacity: 0.5 }), 0);
});

test('reflections: the surroundings are colours, with four equal windows over the horizon', () => {
  const at = (azimuth, elevation) => {
    const [a, e] = [azimuth, elevation].map((d) => (d * Math.PI) / 180);
    return surroundings(Math.cos(a) * Math.cos(e), Math.sin(e), Math.sin(a) * Math.cos(e));
  };
  for (let a = 0; a < 360; a += 15)
    for (let e = -90; e <= 90; e += 15) at(a, e).forEach((c) => assert.ok(Number.isInteger(c) && c >= 0 && c <= 255));
  for (const a of [0, 90, 180, 270]) assert.deepEqual(at(a, 30), [255, 255, 255]);
  assert.ok(at(45, 30)[0] < 150, 'the wall between them');
  assert.ok(at(0, 90)[0] < at(45, 0)[0], 'the ceiling is darker than the horizon');
});
