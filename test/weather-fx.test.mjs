// Tests of src/weather-fx.ts, the weather in 3D: npm test (Node 22 or newer).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  FLASH_SECONDS,
  bearingDegrees,
  cloudAlpha,
  expandRect,
  flashLevel,
  hasLook,
  insideRect,
  ringAround,
  ringPoint,
  strikeGap,
  weatherLook,
  windKmh,
  windPush,
  windStrength,
} from '../src/weather-fx.ts';

// A seeded random source, so that a failure can be repeated.
const random =
  (seed = 1) =>
  () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };

test('weatherLook: rain, snow, clouds and lightning by condition; sunny and the rest draw nothing', () => {
  assert.ok(weatherLook('rainy').rain > 0 && weatherLook('rainy').snow === 0);
  assert.ok(weatherLook('pouring').rain > weatherLook('rainy').rain, 'pouring rains harder');
  assert.ok(weatherLook('snowy').snow > 0 && weatherLook('snowy').rain === 0);
  const mixed = weatherLook('snowy-rainy');
  assert.ok(mixed.rain > 0 && mixed.snow > 0, 'snowy-rainy is both');
  assert.ok(weatherLook('cloudy').clouds > weatherLook('partlycloudy').clouds, 'more clouds when cloudy');
  assert.equal(weatherLook('cloudy').rain, 0);
  assert.equal(weatherLook('lightning').lightning, true);
  assert.equal(weatherLook('lightning-rainy').lightning, true);
  assert.ok(weatherLook('lightning-rainy').rain > 0);
  assert.equal(weatherLook('rainy').lightning, false);
  for (const nothing of ['sunny', 'clear-night', 'fog', 'windy', 'exceptional', 'unavailable', '', undefined, 3]) {
    assert.equal(hasLook(weatherLook(nothing)), false, String(nothing));
  }
});

test('wind: units, strength and the compass', () => {
  assert.equal(windKmh(10, 'm/s'), 36);
  assert.equal(windKmh(10, 'km/h'), 10);
  assert.equal(windKmh(10), 10, 'km/h when the unit is not said');
  assert.ok(Math.abs(windKmh(10, 'mph') - 16.09344) < 1e-9);
  assert.equal(windKmh('abc'), 0);
  assert.equal(windKmh(null), 0);
  assert.equal(windKmh(-5), 0);
  assert.equal(windStrength(0), 0);
  assert.equal(windStrength(25), 0.5);
  assert.equal(windStrength(200), 1, 'a gale is the most');
  assert.equal(bearingDegrees(90), 90);
  assert.equal(bearingDegrees('180'), 180);
  assert.equal(bearingDegrees('NNE'), 22.5);
  assert.equal(bearingDegrees('sw'), 225);
  assert.ok(isNaN(bearingDegrees('')) && isNaN(bearingDegrees('up')) && isNaN(bearingDegrees(undefined)));
});

test('windPush: the air goes where the wind does not come from, by the north of the model', () => {
  const near = (a, b, message) => assert.ok(Math.abs(a - b) < 1e-9, message + ': ' + a + ' is not ' + b);
  // North is -z, east +x. A wind from the north goes south (+z).
  let w = windPush(0, 20, 'km/h');
  near(w.x, 0, 'from the north: x');
  near(w.z, 1, 'from the north: z');
  near(w.strength, 0.4, 'strength');
  w = windPush(90, 20, 'km/h'); // from the east: goes west
  near(w.x, -1, 'from the east: x');
  near(w.z, 0, 'from the east: z');
  w = windPush('S', 20); // from the south: goes north
  near(w.x, 0, 'from the south: x');
  near(w.z, -1, 'from the south: z');
  w = windPush(270, 20, 'km/h'); // from the west: goes east
  near(w.x, 1, 'from the west: x');
  // Another north: +x. East is then +z, and a wind from the north goes to -x.
  w = windPush(0, 20, 'km/h', { x: 1, z: 0 });
  near(w.x, -1, 'north +x: x');
  near(w.z, 0, 'north +x: z');
  w = windPush(90, 20, 'km/h', { x: 1, z: 0 }); // from the east (+z): goes to -z
  near(w.x, 0, 'north +x, from the east: x');
  near(w.z, -1, 'north +x, from the east: z');
  // A north that is not a unit vector is read as its direction.
  near(windPush(0, 20, 'km/h', { x: 0, z: -5 }).z, 1, 'a long north');
  // Without a bearing: east, slowly or not at all.
  w = windPush(undefined, 0);
  assert.deepEqual([w.x, w.z, w.strength], [1, 0, 0]);
  // The wind changes the direction the air goes.
  const a = windPush(0, 20, 'km/h');
  const b = windPush(180, 20, 'km/h');
  assert.ok(a.z > 0 && b.z < 0);
});

test('ringAround: the house and a margin inside, the weather in the ring up to its edge', () => {
  const house = { minX: -600, maxX: 600, minZ: -400, maxZ: 400 };
  const ring = ringAround(house, 750);
  assert.ok(ring.inner.minX < house.minX && ring.inner.maxX > house.maxX, 'a margin around the house');
  assert.ok(ring.inner.minZ < house.minZ && ring.inner.maxZ > house.maxZ);
  assert.ok(ring.outer.maxX > ring.inner.maxX + 500, 'the ring is wide');
  // A small model: the ring has a width of its own.
  const small = ringAround({ minX: -10, maxX: 10, minZ: -10, maxZ: 10 }, 100);
  assert.ok(small.outer.maxX - small.inner.maxX >= 600);
  assert.ok(small.inner.maxX - 10 >= 30);
});

test('ringPoint: every point is in the ring, none in the house, and the four sides are all reached', () => {
  const ring = ringAround({ minX: -600, maxX: 600, minZ: -400, maxZ: 400 }, 750);
  const rnd = random(7);
  const p = { x: 0, z: 0 };
  const sides = { north: 0, south: 0, west: 0, east: 0 };
  let nearHouse = 0;
  for (let k = 0; k < 20000; k++) {
    ringPoint(rnd(), rnd(), rnd(), ring, p);
    assert.ok(!insideRect(p.x, p.z, ring.inner), `a point inside the house: ${p.x}, ${p.z}`);
    assert.ok(p.x >= ring.outer.minX && p.x <= ring.outer.maxX, 'x out of the ring');
    assert.ok(p.z >= ring.outer.minZ && p.z <= ring.outer.maxZ, 'z out of the ring');
    if (p.z <= ring.inner.minZ) sides.north++;
    else if (p.z >= ring.inner.maxZ) sides.south++;
    else if (p.x <= ring.inner.minX) sides.west++;
    else sides.east++;
    if (!insideRect(p.x, p.z, expandRect(ring.inner, 100))) continue;
    nearHouse++;
  }
  for (const [side, count] of Object.entries(sides)) assert.ok(count > 1000, side + ' is reached: ' + count);
  assert.ok(nearHouse > 0, 'the points reach the house');
  // The edges of the random numbers stay in the ring too.
  for (const [u, v, w] of [
    [0, 0, 0],
    [1, 1, 1],
    [0.999999, 0, 1],
    [0.5, 0.5, 0.5],
  ]) {
    ringPoint(u, v, w, ring, p);
    assert.ok(!insideRect(p.x, p.z, ring.inner) && insideRect(p.x, p.z, expandRect(ring.outer, 1e-6)));
  }
});

test('ringPoint: even over the area (a side holds the share of its area)', () => {
  const ring = ringAround({ minX: -600, maxX: 600, minZ: -400, maxZ: 400 }, 750);
  const { inner: i, outer: o } = ring;
  const area = (o.maxX - o.minX) * (o.maxZ - o.minZ) - (i.maxX - i.minX) * (i.maxZ - i.minZ);
  const northShare = ((o.maxX - o.minX) * (i.minZ - o.minZ)) / area;
  const rnd = random(11);
  const p = { x: 0, z: 0 };
  let north = 0;
  const n = 40000;
  for (let k = 0; k < n; k++) {
    ringPoint(rnd(), rnd(), rnd(), ring, p);
    if (p.z <= i.minZ) north++;
  }
  assert.ok(Math.abs(north / n - northShare) < 0.01, `north ${north / n} against ${northShare}`);
});

test('cloudAlpha: out of sight over the house and at the edge, all of it in the middle of the ring', () => {
  const ring = ringAround({ minX: -600, maxX: 600, minZ: -400, maxZ: 400 }, 750);
  const band = 200;
  assert.equal(cloudAlpha(0, 0, ring, band), 0, 'over the house');
  assert.equal(cloudAlpha(ring.inner.maxX, 0, ring, band), 0, 'on the edge of the house');
  assert.equal(cloudAlpha(ring.outer.maxX, 0, ring, band), 0, 'on the edge of the weather');
  assert.equal(cloudAlpha(ring.outer.maxX + 50, 0, ring, band), 0, 'out of the weather');
  const middle = (ring.inner.maxX + ring.outer.maxX) / 2;
  assert.equal(cloudAlpha(middle, 0, ring, band), 1, 'in the ring');
  let last = 0;
  for (let x = ring.inner.maxX; x <= ring.inner.maxX + band; x += 10) {
    const a = cloudAlpha(x, 0, ring, band);
    assert.ok(a >= last, 'it grows away from the house');
    last = a;
  }
  assert.equal(cloudAlpha(-ring.inner.maxX - 5, 0, ring, band) < 0.01, true, 'the same on the other side');
});

test('lightning: a flash, a flicker, a fading glow, then nothing; 2 to 7 seconds between strikes', () => {
  assert.equal(flashLevel(-1), 0);
  assert.equal(flashLevel(0), 1);
  assert.ok(flashLevel(0.1) < 0.3, 'the flicker');
  assert.ok(flashLevel(0.16) > flashLevel(0.4), 'it fades');
  assert.equal(flashLevel(FLASH_SECONDS), 0);
  assert.equal(flashLevel(10), 0);
  for (let t = 0; t < FLASH_SECONDS; t += 0.01) assert.ok(flashLevel(t) >= 0 && flashLevel(t) <= 1);
  assert.equal(strikeGap(0), 2);
  assert.equal(strikeGap(1), 7);
});
