// The animations of the rooms (room-effects.ts): what the options ask for, which state turns each one on,
// and how a particle moves. No three.js and no Home Assistant, so that the tests run in Node.

// What each one draws: notes rising from a room or an object while a media player plays, air that is cold
// (blue, it sinks) or warm (orange, it rises) while a climate cools or heats, Z letters over a person who
// sleeps.
export type FxKind = 'music' | 'air' | 'sleep';
export type Air = 'cool' | 'heat';

// Where an emitter comes from in the configuration, and the entities that turn it on.
export interface FxSpec {
  kind: FxKind;
  entity: string; // the media player, the climate, the entity that says a person sleeps
  // music, air: a room (rooms[].music, rooms[].air) or the object of an entity (entities[].effect).
  room?: string; // the name of the room
  index?: number; // the position of the entity in entities
  // air: what a switch (not a climate) does while it is on; sleep: the person and what they sleep in.
  mode?: 'heat' | 'cool';
  person?: string; // the person entity of people[]
  place?: string; // the entity of people[] whose state names the room
  states?: string[]; // the states of the entity that mean sleeping
}

// One entity id, or a list: the ids, without empty ones.
export function ids(value: unknown): string[] {
  const list = Array.isArray(value) ? value : value ? [value] : [];
  return list.filter((id): id is string => typeof id === 'string' && id.trim() !== '').map((id) => id.trim());
}

// What counts as sleeping when sleep_states is missing.
export const SLEEP_STATES = ['on', 'sleeping', 'asleep'];

// sleep_states: a list, or the states in a text with commas; the default ones when it says none.
export function sleepStates(value: unknown): string[] {
  const list = (Array.isArray(value) ? value : typeof value === 'string' ? value.split(',') : [])
    .map((s) => String(s).trim().toLowerCase())
    .filter((s) => s !== '');
  return list.length ? list : SLEEP_STATES;
}

// The state of the entity of a person is one of the states that mean sleeping.
export const isAsleep = (state: unknown, states: string[]): boolean =>
  typeof state === 'string' && states.includes(state.trim().toLowerCase());

// A media player is playing.
export const isPlaying = (state: unknown): boolean => state === 'playing';

// The air a climate gives out, from its action (climateAction() of maps.ts, the one of the rooms and objects
// that heat or cool, given by the caller: this file imports nothing): cool or heat; idle, off, fan, drying
// and no action give none.
export function airOf(action: string | null | undefined): Air | null {
  return action === 'heat' || action === 'cool' ? action : null;
}

// What the options of the card ask for: rooms[].music and rooms[].air (an entity each), entities[].effect
// ('music' or 'air', from the object of the entity) and people[].sleep_entity (with sleep_states).
export function fxSpecs(config: any): FxSpec[] {
  const specs: FxSpec[] = [];
  const rooms: any[] = Array.isArray(config.rooms) ? config.rooms : [];
  rooms.forEach((room) => {
    if (!room || typeof room !== 'object') return;
    const name = String(room.name || room.object_id || '');
    ids(room.music).forEach((entity) => specs.push({ kind: 'music', entity, room: name }));
    ids(room.air).forEach((entity) => specs.push({ kind: 'air', entity, room: name }));
  });
  const entities: any[] = Array.isArray(config.entities) ? config.entities : [];
  entities.forEach((entity, index) => {
    if (!entity || typeof entity !== 'object' || !entity.entity) return;
    if (entity.effect === 'music') specs.push({ kind: 'music', entity: String(entity.entity), index });
    else if (entity.effect === 'air')
      specs.push({
        kind: 'air',
        entity: String(entity.entity),
        index,
        mode: entity.climate && entity.climate.mode === 'cool' ? 'cool' : 'heat',
      });
  });
  // One person may be written alone, as peopleList (boxes.ts) accepts.
  const people: any[] = Array.isArray(config.people) ? config.people : config.people ? [config.people] : [];
  people.forEach((person) => {
    if (!person || typeof person !== 'object' || !person.entity || typeof person.sleep_entity !== 'string') return;
    if (person.sleep_entity.trim() === '') return;
    specs.push({
      kind: 'sleep',
      entity: person.sleep_entity.trim(),
      person: String(person.entity),
      place: person.room ? String(person.room) : undefined,
      states: sleepStates(person.sleep_states),
    });
  });
  return specs;
}

// --- Motion ---------------------------------------------------------------------------------------------

// How a particle looks at one moment: x and z from -1 to 1 (in half the width of the emitter), y from 0 (the
// bottom of its way) to 1 (the top), size from 0 to 1 of the biggest, alpha from 0 to 1.
export interface Motion {
  x: number;
  y: number;
  z: number;
  size: number;
  alpha: number;
}

export const newMotion = (): Motion => ({ x: 0, y: 0, z: 0, size: 1, alpha: 1 });

const smooth = (a: number, b: number, x: number): number => {
  const k = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return k * k * (3 - 2 * k);
};
// Faded in over the first part of its life, and out over the last.
const lifeAlpha = (age: number, inEnd: number, outStart: number): number =>
  smooth(0, inEnd, age) * (1 - smooth(outStart, 1, age));

// Where a particle is at age (from 0 to 1, every life it starts again), with its two numbers a and b (from 0
// to 1, its own for ever: where it starts, how it sways). Written into out: no object is made.
// - music: a note that rises and sways, of the size of its own;
// - air, cool: puffs from the top that spread and sink; heat: puffs from the bottom that spread less and
//   rise, with a shimmer;
// - sleep: a Z that grows as it goes up and drifts to one side (x is to the right of the viewer).
export function motion(kind: FxKind, air: Air | null, age: number, a: number, b: number, out: Motion): Motion {
  const tau = Math.PI * 2;
  if (kind === 'music') {
    out.x = (a * 2 - 1) * 0.8 + 0.25 * Math.sin(tau * (age * 1.5 + b));
    out.z = (b * 2 - 1) * 0.8;
    out.y = age;
    out.size = 0.7 + 0.3 * a;
    out.alpha = lifeAlpha(age, 0.12, 0.65);
  } else if (kind === 'air') {
    const spread = air === 'cool' ? 0.2 + 0.8 * age : 0.3 + 0.5 * age;
    out.x = (a * 2 - 1) * spread + (air === 'heat' ? 0.12 * Math.sin(tau * (age * 2 + a)) : 0);
    out.z = (b * 2 - 1) * spread;
    out.y = air === 'cool' ? 1 - 0.85 * age : 0.1 + 0.9 * age;
    out.size = 0.45 + 0.55 * age;
    out.alpha = lifeAlpha(age, 0.15, 0.6);
  } else {
    out.x = 0.1 + 0.8 * age + 0.1 * Math.sin(tau * age * 1.2);
    out.z = 0;
    out.y = age;
    out.size = 0.5 + 0.5 * age;
    out.alpha = lifeAlpha(age, 0.1, 0.7);
  }
  return out;
}

// The age of the particle number i of count, at time t (seconds), for a life of period seconds: the particles
// of an emitter are spread over its life, and each starts again when it ends.
export function ageAt(t: number, period: number, i: number, count: number): number {
  const x = t / period + i / count;
  return x - Math.floor(x);
}

// --- How many, how fast and how big ---------------------------------------------------------------------

// What an emitter has: the particles (fewer with quality: low), the seconds of a life, the size of the
// biggest particle and how high it goes, in radii of the house.
export interface FxLook {
  count: number;
  low: number;
  period: number;
  size: number;
  rise: number; // how high it goes, in radii of the house
}

export const LOOKS: { [kind in FxKind]: FxLook } = {
  music: { count: 6, low: 3, period: 3.6, size: 0.09, rise: 0.3 },
  air: { count: 10, low: 5, period: 3, size: 0.15, rise: 0.3 },
  sleep: { count: 3, low: 2, period: 3.9, size: 0.13, rise: 0.2 },
};

export const fxCount = (kind: FxKind, lowQuality: boolean): number =>
  lowQuality ? LOOKS[kind].low : LOOKS[kind].count;

// The levels of an emitter: it comes in and goes out in this many seconds, not at once.
export const FADE_SECONDS = 0.4;
export const fadeStep = (level: number, on: boolean, dt: number): number =>
  on ? Math.min(1, level + dt / FADE_SECONDS) : Math.max(0, level - dt / FADE_SECONDS);

// The colours of the air (as the rooms of the maps and the objects that heat or cool): blue and orange.
export const AIR_COLORS: { [air in Air]: string } = { cool: '#38bdf8', heat: '#ff6a00' };
