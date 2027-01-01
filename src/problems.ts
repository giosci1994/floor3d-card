// The problems of a configuration, for the panel of the card editor: entities Home Assistant doesn't
// have, objects the model doesn't have, fields left empty that the card can't do without. Each one says
// where it is, so that a tap on it opens the field. It only reads: nothing is corrected here.
// No three.js, no Home Assistant and no import that runs: the tests run in Node (the functions of other
// files it needs are given to it).

export type ProblemList =
  'entities' | 'object_groups' | 'zoom_areas' | 'rooms' | 'maps' | 'people' | 'cameras' | 'markers';

export interface Problem {
  text: string; // its text is problems.<text> in the language files of the editor
  vars: { [name: string]: string };
  // Where it is: an item of a list, or a section of the editor; then the field, by its name in the form.
  list?: ProblemList;
  index?: number;
  section?: string;
  field?: string;
  row?: number; // the row of a list inside the item (image.overrides) the field is in
}

// What the problems are looked for in. Missing: not known yet, and what needs it is not checked.
export interface Known {
  states?: { [entityId: string]: unknown }; // the entities of Home Assistant
  objects?: ObjectNames; // the objects of the model
  types: string[]; // the types an entity can have
  mapKeys: string[]; // the sensors of a room the card has a map for
  roomKeys: string[]; // the other keys of a room: a map of the configuration can't take their name
}

type Pattern = (id: string) => RegExp | null;

// Parts of the model the card keeps out of the list of its objects (_initobjects in floor3d-card.ts): they
// may well be there.
const UNLISTED = /transparent_slab|_hole_/;

// The names of the objects of the model, with what was looked for in them: the editor asks at every new
// state of Home Assistant, and a name with * goes through them all.
export class ObjectNames {
  private _names: Set<string>;
  private _matches = new Map<string, boolean>();
  private _pattern: Pattern;

  // pattern: objectPattern in config.ts.
  constructor(names: string[], pattern: Pattern) {
    this._names = new Set(names);
    this._pattern = pattern;
  }

  // An object with this name, or one that matches it when it has *.
  public has(id: string): boolean {
    if (this._names.has(id) || UNLISTED.test(id)) return true;
    const pattern = this._pattern(id);
    if (!pattern) return false;
    let found = this._matches.get(id);
    if (found === undefined) {
      found = Array.from(this._names).some((name) => pattern.test(name));
      this._matches.set(id, found);
    }
    return found;
  }
}

const isObject = (value: unknown): boolean => !!value && typeof value === 'object' && !Array.isArray(value);
const list = (value: unknown): any[] => (Array.isArray(value) ? value : value ? [value] : []);
const ids = (value: unknown): string[] => list(value).filter((id) => typeof id === 'string' && id.trim() !== '');
const on = (value: unknown, fallback = false): boolean =>
  value === undefined || value === null || value === '' ? fallback : value === 'yes' || value === true;
// A point of the model is there: [x, y, z] or { x, y, z }, three numbers (as point() in cameras.ts).
const placed = (value: any): boolean => {
  const numbers = Array.isArray(value) ? value : isObject(value) ? [value.x, value.y, value.z] : [];
  return (
    numbers.length === 3 &&
    numbers.every((n) => n !== null && n !== '' && typeof n !== 'boolean' && isFinite(Number(n)))
  );
};
const SIDES = ['up', 'down', 'left', 'right'];
// A list in a sentence: the first three names.
const some = (names: string[]): string => names.slice(0, 3).join(', ') + (names.length > 3 ? '…' : '');

const groupName = (id: string): string | undefined => /^<(.*)>$/.exec(id)?.[1];
const findGroup = (config: any, name: string): any =>
  list(config.object_groups).find((group) => isObject(group) && String(group.object_group) === name);
const objectsOf = (group: any): string[] =>
  list(group.objects)
    .map((object) => (isObject(object) ? object.object_id : object))
    .filter((id) => typeof id === 'string' && id !== '');

// What is wrong with the object an option names: an object of the model, a name with * or a <group>.
// plain: the card takes the name of an object only there. A group is checked without the model too.
export function objectProblem(
  config: any,
  id: unknown,
  objects: ObjectNames | undefined,
  takes: 'all' | 'group' | 'plain' = 'all',
): { text: string; vars: { id: string } } | undefined {
  if (typeof id !== 'string' || id === '') return undefined;
  const group = groupName(id);
  if (group !== undefined) {
    if (takes === 'plain') return { text: 'no_group_here', vars: { id } };
    const found = findGroup(config, group);
    if (!found) return { text: 'group_missing', vars: { id: group } };
    return objectsOf(found).length ? undefined : { text: 'group_empty', vars: { id: group } };
  }
  if (takes !== 'all' && id.includes('*'))
    return objects && !objects.has(id) ? { text: 'no_match', vars: { id } } : { text: 'no_star_here', vars: { id } };
  if (!objects || objects.has(id)) return undefined;
  return { text: id.includes('*') ? 'no_match' : 'object_missing', vars: { id } };
}

// The problems of a configuration, in the order of the editor. config: as normalizeConfig() writes it.
export function findProblems(config: any, known: Known): Problem[] {
  const problems: Problem[] = [];
  if (!isObject(config)) return problems;
  type Place = Pick<Problem, 'list' | 'index' | 'section' | 'field' | 'row'>;
  const add = (place: Place, text: string, vars: { [name: string]: string } = {}): void => {
    problems.push({ ...place, text, vars });
  };
  // An entity of an option, or several. unavailable and unknown are states: the entity is there.
  const entity = (place: Place, value: unknown): void => {
    if (!known.states) return;
    ids(value).forEach((id) => {
      if (!(id in known.states)) add(place, 'entity_missing', { id });
    });
  };
  const object = (place: Place, id: unknown, takes?: 'all' | 'group' | 'plain'): void => {
    const problem = objectProblem(config, id, known.objects, takes);
    if (problem) add(place, problem.text, problem.vars);
  };

  // --- The sections --------------------------------------------------------------------------------

  const file = typeof config.objfile === 'string' ? config.objfile.trim() : '';
  if (!config.path || !file) {
    add({ section: 'model', field: config.path ? 'objfile' : 'path' }, 'no_model');
  } else if (!/\.(obj|glb)$/.test(file.split('?')[0])) {
    add({ section: 'model', field: 'objfile' }, 'model_type', { id: file });
  }
  if (config.walls === 'fade' || config.walls === 'low') {
    object({ section: 'model', field: 'walls_objects' }, String(config.walls_objects || 'wall_*'));
  }
  // A light power: a number, or a sensor.
  const power = (field: string): void => {
    const value = config[field];
    if (typeof value === 'string' && value.trim() !== '' && isNaN(Number(value)))
      entity({ section: 'light', field }, value);
  };
  power('globalLightPower');
  power('sky_power');
  if (on(config.sun)) {
    entity({ section: 'light', field: 'sun_entity' }, config.sun_entity);
    power('sun_power');
    const roof = { section: 'light', field: 'sun_roof' };
    const floors = ids(config.sun_roof);
    const odd = floors.filter((id) => id.includes('*') || groupName(id) !== undefined);
    const gone = known.objects ? floors.filter((id) => !odd.includes(id) && !known.objects.has(id)) : [];
    if (odd.length) add(roof, 'roof_plain', { id: some(odd) });
    if (gone.length) add(roof, 'object_missing', { id: some(gone) });
  }
  entity({ section: 'boxes', field: 'weather' }, config.weather);
  if (on(config.energy_show, true)) {
    ['energy_power', 'energy_solar', 'energy_grid', 'energy_battery', 'energy_plugs'].forEach((field) =>
      entity({ section: 'boxes', field }, config[field]),
    );
  }
  if (on(config.alarm_panel_show, true)) entity({ section: 'boxes', field: 'alarm_panel' }, config.alarm_panel);
  if (on(config.chips_show, true)) {
    const chips = list(config.chips).map((chip) => (isObject(chip) ? chip.entity : chip));
    entity({ section: 'boxes', field: 'chips' }, chips);
  }
  entity({ section: 'colours', field: 'alarm_entity' }, config.alarm_entity);

  // --- The lists -------------------------------------------------------------------------------------

  // As the editor shows them: a list, each item an object or the id of an entity. An empty line of the YAML
  // is no item for the card.
  const each = (key: ProblemList, check: (item: any, at: (field: string) => Place) => void): void =>
    (Array.isArray(config[key]) ? config[key] : []).forEach((item: unknown, index: number) => {
      if (!isObject(item) && typeof item !== 'string') return;
      check(isObject(item) ? item : { entity: item }, (field) => ({ list: key, index, field }));
    });

  const actions = ['tap_action', 'hold_action', 'double_tap_action', 'action', 'long_press_action'];
  each('entities', (item, at) => {
    if (!item.entity) {
      add(at('entity'), 'no_entity'); // the first thing to choose: the rest comes after it
      return;
    }
    entity(at('entity'), item.entity);
    // Without a type an animation or an action of its own still works.
    const acts = ['music', 'air'].includes(item.effect) || actions.some((key) => item[key]);
    if (!item.type3d && !acts) add(at('type3d'), 'no_type');
    else if (item.type3d && !known.types.includes(item.type3d))
      add(at('type3d'), 'type_unknown', { id: String(item.type3d) });
    // A tracker draws its own marker: its object_id is a name for it, or nothing.
    if (item.type3d !== 'tracker') {
      if (item.object_id) object(at('object_id'), item.object_id);
      else add(at('object_id'), 'no_object');
    }
    // The other objects and entities of its type.
    const { light = {}, door = {}, cover = {}, rotate = {}, tracker = {}, image = {} } = item;
    if (item.type3d === 'light') {
      object(at('light_object'), light?.light_object, 'plain');
      if (!light?.light_direction) object(at('light_target'), light?.light_target, 'plain');
    } else if (item.type3d === 'door') {
      object(at('hinge'), door?.hinge, 'plain');
      object(at('pane'), door?.pane, 'plain');
      entity(at('tilt'), door?.tilt);
      // What it can't move without (openings.ts); the names of the original card count too.
      const side = (door?.doortype === 'slide' ? door?.slide_side : door?.swing_side) || door?.side;
      if (!['swing', 'slide'].includes(door?.doortype)) add(at('doortype'), 'door_type');
      else if (!SIDES.includes(side) && !(door.doortype === 'swing' && door.hinge)) add(at('side'), 'move_side');
      if (door?.doortype === 'swing' && !['inner', 'outer'].includes(door.swing_direction || door.direction))
        add(at('direction'), 'door_direction');
    } else if (item.type3d === 'cover') {
      object(at('pane'), cover?.pane, 'plain');
      ids(cover?.slats).forEach((id) => object(at('slats'), id));
      if ((cover?.motion || 'slide') === 'slide' && !SIDES.includes(cover?.side)) add(at('side'), 'move_side');
    } else if (item.type3d === 'rotate') {
      object(at('hinge'), rotate?.hinge, 'plain');
      entity(at('speed_entity'), rotate?.speed_entity);
      entity(at('angle_entity'), rotate?.angle_entity);
    } else if (item.type3d === 'tracker') {
      ['sensor_x', 'sensor_y', 'zone', 'sensor_heading'].forEach((field) => entity(at(field), tracker?.[field]));
    } else if (item.type3d === 'image') {
      list(image?.overrides).forEach((override, row) => {
        if (isObject(override)) entity({ ...at('entity'), row }, override.entity);
      });
    }
  });

  each('object_groups', (group, at) => {
    if (!group.object_group) add(at('object_group'), 'no_name');
    if (!known.objects) return;
    const gone = objectsOf(group).filter((id) => !known.objects.has(id));
    if (gone.length) add(at('objects'), 'object_missing', { id: some(gone) });
  });

  each('zoom_areas', (view, at) => {
    if (!view.zoom) add(at('zoom'), 'no_name');
    if (view.object_id) object(at('object_id'), view.object_id, 'plain');
    else if (!isObject(view.camera_position)) add(at('camera_position'), 'view_place');
    else if (!isObject(view.camera_target)) add(at('camera_target'), 'view_target');
  });

  // The sensors of a room: those of the ready maps, and of the maps of the configuration.
  const custom = list(config.maps)
    .map((map) => (isObject(map) ? map.key : undefined))
    .filter((key) => key && !known.mapKeys.includes(key) && !known.roomKeys.includes(key));
  const sensors = ['temperature', 'illuminance', 'presence', ...known.mapKeys, ...custom];
  each('rooms', (room, at) => {
    if (room.object_id) object(at('object_id'), room.object_id, 'group');
    else add(at('object_id'), 'no_floor');
    // The floors of its group by their names: the card looks for no others there.
    const group = typeof room.object_id === 'string' ? groupName(room.object_id) : undefined;
    const floors = group === undefined ? [] : objectsOf(findGroup(config, group) || {});
    if (floors.length && floors.every((id) => id.includes('*')))
      add(at('object_id'), 'no_star_here', { id: some(floors) });
    [...sensors, 'alarms', 'climate', 'music', 'air'].forEach((field) => entity(at(field), room[field]));
  });
  each('maps', (map, at) => {
    if (!map.key) add(at('key'), 'map_key');
  });

  // Without the box, a person is still drawn asleep.
  const box = on(config.people_show, true);
  each('people', (person, at) => {
    if (!box && !person.sleep_entity) return;
    if (!person.entity) add(at('entity'), 'no_entity');
    ['entity', 'room', 'sleep_entity'].forEach((field) => entity(at(field), person[field]));
  });
  each('cameras', (camera, at) => {
    if (!camera.entity) add(at('entity'), 'no_entity');
    ['entity', 'popup_on'].forEach((field) => entity(at(field), camera[field]));
    if (camera.entity && on(config.cameras_show, true) && !placed(camera.position) && !ids(camera.popup_on).length)
      add(at('position'), 'camera_place');
  });
  each('markers', (marker, at) => {
    if (!on(config.markers_show, true)) return;
    if (!marker.entity) add(at('entity'), 'no_entity');
    entity(at('entity'), marker.entity);
    if (placed(marker.position)) return;
    if (marker.object_id) object(at('object_id'), marker.object_id, 'plain');
    else if (marker.entity) add(at('object_id'), 'marker_place');
  });
  return problems;
}
