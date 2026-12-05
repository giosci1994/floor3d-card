// The weather in 3D (weather_effects): what each condition of the weather entity draws, the wind, and
// the ring around the house where drops, flakes and clouds are. No three.js and no Home Assistant:
// the tests run in Node.

// What a condition draws: rain and snow from 0 to 1 (the share of the drops and flakes shown), clouds
// from 0 to 1 (the share of the clouds), and whether lightning strikes.
export interface Look {
  rain: number;
  snow: number;
  clouds: number;
  lightning: boolean;
}

const NONE: Look = { rain: 0, snow: 0, clouds: 0, lightning: false };
const LOOKS: { [condition: string]: Look } = {
  partlycloudy: { rain: 0, snow: 0, clouds: 0.45, lightning: false },
  cloudy: { rain: 0, snow: 0, clouds: 0.9, lightning: false },
  rainy: { rain: 0.5, snow: 0, clouds: 1, lightning: false },
  pouring: { rain: 1, snow: 0, clouds: 1, lightning: false },
  snowy: { rain: 0, snow: 0.8, clouds: 1, lightning: false },
  'snowy-rainy': { rain: 0.3, snow: 0.5, clouds: 1, lightning: false },
  lightning: { rain: 0, snow: 0, clouds: 1, lightning: true },
  'lightning-rainy': { rain: 0.8, snow: 0, clouds: 1, lightning: true },
  hail: { rain: 0, snow: 0, clouds: 1, lightning: false },
};

// The look of a condition (the state of the weather entity); sunny, clear-night, fog and the rest
// draw nothing. The result is shared: it is not to be changed.
export function weatherLook(condition?: unknown): Look {
  return (typeof condition === 'string' && LOOKS[condition]) || NONE;
}

export const hasLook = (look: Look): boolean => look.rain > 0 || look.snow > 0 || look.clouds > 0 || look.lightning;

// --- Wind -------------------------------------------------------------------------------------------

// The unit of wind_speed in km/h; the units of Home Assistant's weather entities (km/h when it isn't said).
const TO_KMH: { [unit: string]: number } = {
  'km/h': 1,
  'm/s': 3.6,
  mph: 1.609344,
  kn: 1.852,
  kt: 1.852,
  'ft/s': 1.09728,
  'mi/h': 1.609344,
};

const COMPASS = ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'];

// wind_bearing in degrees: a number (or a number as text), or a point of the compass (N, NNE, ...). The
// weather entities give where the wind comes from. NaN when it isn't there.
export function bearingDegrees(bearing: unknown): number {
  if (typeof bearing === 'number') return bearing;
  if (typeof bearing !== 'string' || bearing.trim() === '') return NaN;
  const n = Number(bearing);
  if (!isNaN(n)) return n;
  const k = COMPASS.indexOf(bearing.trim().toUpperCase());
  return k < 0 ? NaN : k * 22.5;
}

// wind_speed in km/h (0 when it isn't a number).
export function windKmh(speed: unknown, unit?: unknown): number {
  const n = Number(speed);
  if (speed === null || speed === undefined || speed === '' || isNaN(n) || n < 0) return 0;
  const factor = typeof unit === 'string' ? TO_KMH[unit.trim().toLowerCase()] : undefined;
  return n * (factor ?? 1);
}

// How strong the wind is, 0 (calm) to 1 (a gale: 50 km/h and over).
export const windStrength = (kmh: number): number => Math.min(1, Math.max(0, kmh / 50));

export interface Wind {
  x: number; // where the air goes, as a unit vector on the floor plane (x, z of the scene)
  z: number;
  strength: number; // 0 to 1
}

// Where the wind blows in the scene. The bearing is where it comes from, clockwise from the north of
// the model (config north, -z by default); the air goes the other way. With no bearing the air goes
// east, as a calm day's clouds do: slowly.
export function windPush(
  bearing: unknown,
  speed: unknown,
  unit: unknown,
  north: { x: number; z: number } = { x: 0, z: -1 },
): Wind {
  const strength = windStrength(windKmh(speed, unit));
  const length = Math.hypot(north.x, north.z) || 1;
  const nx = north.x / length;
  const nz = north.z / length;
  const ex = -nz; // east: the north turned a quarter clockwise seen from above
  const ez = nx;
  const degrees = bearingDegrees(bearing);
  if (isNaN(degrees)) return { x: ex, z: ez, strength };
  const b = (degrees * Math.PI) / 180;
  return { x: -(nx * Math.cos(b) + ex * Math.sin(b)), z: -(nz * Math.cos(b) + ez * Math.sin(b)), strength };
}

// --- The ring around the house ------------------------------------------------------------------------

export interface Rect {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
}

export const expandRect = (r: Rect, by: number): Rect => ({
  minX: r.minX - by,
  maxX: r.maxX + by,
  minZ: r.minZ - by,
  maxZ: r.maxZ + by,
});

export const insideRect = (x: number, z: number, r: Rect): boolean =>
  x > r.minX && x < r.maxX && z > r.minZ && z < r.maxZ;

export interface Ring {
  inner: Rect; // the house and a margin: nothing in it
  outer: Rect; // the edge of the weather
}

// The house (its box on the floor plane) and its radius: the margin around the house, then the ring
// as wide as 0.8 times the radius (at least 6 m in centimetres).
export function ringAround(house: Rect, radius: number): Ring {
  const inner = expandRect(house, Math.max(0.05 * radius, 30));
  return { inner, outer: expandRect(inner, Math.max(0.8 * radius, 600)) };
}

// A point of the ring from three random numbers (0 to 1), evenly spread over its area, written into
// out as x, z: no object per call. Never inside the inner rectangle.
export function ringPoint(u: number, v: number, w: number, ring: Ring, out: { x: number; z: number }): void {
  const { inner: i, outer: o } = ring;
  const north = (o.maxX - o.minX) * (i.minZ - o.minZ); // the four slabs around the inner rectangle
  const south = (o.maxX - o.minX) * (o.maxZ - i.maxZ);
  const west = (i.minX - o.minX) * (i.maxZ - i.minZ);
  const east = (o.maxX - i.maxX) * (i.maxZ - i.minZ);
  let at = u * (north + south + west + east);
  let x0 = o.minX;
  let x1 = o.maxX;
  let z0 = o.minZ;
  let z1 = i.minZ;
  if ((at -= north) >= 0) {
    if ((at -= south) < 0) {
      z0 = i.maxZ;
      z1 = o.maxZ;
    } else if ((at -= west) < 0) {
      x1 = i.minX;
      z0 = i.minZ;
      z1 = i.maxZ;
    } else {
      x0 = i.maxX;
      z0 = i.minZ;
      z1 = i.maxZ;
    }
  }
  out.x = x0 + (x1 - x0) * v;
  out.z = z0 + (z1 - z0) * w;
}

const smooth = (t: number): number => {
  const c = Math.min(1, Math.max(0, t));
  return c * c * (3 - 2 * c);
};

// How much a cloud shows at a point: all of it in the ring, fading to nothing towards the house (inner)
// and towards the edge of the weather (outer), over `band`, so that a cloud that drifts over the house
// goes out of sight, and one that wraps around the edge comes in unseen.
export function cloudAlpha(x: number, z: number, ring: Ring, band: number): number {
  const { inner: i, outer: o } = ring;
  const away = Math.max(i.minX - x, x - i.maxX, i.minZ - z, z - i.maxZ); // > 0 outside the inner rectangle
  const within = Math.min(x - o.minX, o.maxX - x, z - o.minZ, o.maxZ - z); // > 0 inside the outer one
  return smooth(away / band) * smooth(within / band);
}

// --- Lightning ----------------------------------------------------------------------------------------

export const FLASH_SECONDS = 0.5;

// How bright a strike is t seconds after it begins, 0 to 1: a flash, a flicker, a fading glow.
export function flashLevel(t: number): number {
  if (t < 0 || t >= FLASH_SECONDS) return 0;
  if (t < 0.08) return 1;
  if (t < 0.15) return 0.15;
  return 0.9 * (1 - (t - 0.15) / (FLASH_SECONDS - 0.15));
}

// Seconds until the next strike, from a random number (0 to 1): 2 to 7.
export const strikeGap = (random: number): number => 2 + 5 * random;
