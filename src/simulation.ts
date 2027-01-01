// The simulator of the card editor: made-up states of lights, openings, covers and the weather, over those
// of Home Assistant, for the preview only. The preview takes its hass from here (previewState.simulation, in
// preview.ts) and draws it with what it has for real states; the services of that hass do nothing.
// Loaded with the editor; nothing of this is written in the configuration.
import type { HassEntity } from 'home-assistant-js-websocket';
import type { HomeAssistant } from './ha';

// What can be tried on an entity of the card: none when it is no light, opening or cover, or Home
// Assistant doesn't have it.
export type Simulator =
  | { kind: 'light'; brightness: boolean; color: boolean }
  | { kind: 'door' }
  | { kind: 'cover' }
  | { kind: 'weather'; unit: string } // the unit of the speed of its wind
  | undefined;

// The values of the fields: on, brightness (1 to 100) and color of a light, open of a door, position
// (0 closed to 100 open) of a cover; condition, clouds (0 to 100), wind and wind_from (degrees) of the
// weather.
export interface SimulatedValues {
  on?: boolean;
  brightness?: number;
  color?: number[];
  open?: boolean;
  position?: number;
  condition?: string;
  clouds?: number;
  wind?: number;
  wind_from?: number;
}

const COLOR_MODES = ['hs', 'rgb', 'rgbw', 'rgbww', 'xy'];
const OPEN = ['on', 'open', 'opening'];

const domain = (stateObj: HassEntity): string => String(stateObj.entity_id).split('.')[0];

// Brightness and colour as the light says it has them (supported_color_modes), both when it doesn't say;
// a switch only turns on and off. A cover that only turns its slats (motion: none) has no position.
export function simulatorOf(entity: any, stateObj?: HassEntity): Simulator {
  if (!entity || !stateObj) return undefined;
  if (entity.type3d === 'light') {
    const modes = stateObj.attributes.supported_color_modes;
    const light = domain(stateObj) === 'light';
    const known = Array.isArray(modes) && modes.length > 0;
    return {
      kind: 'light',
      brightness: light && (!known || modes.some((mode: string) => mode !== 'onoff')),
      color: light && (!known || modes.some((mode: string) => COLOR_MODES.includes(mode))),
    };
  }
  if (entity.type3d === 'door') return { kind: 'door' };
  if (entity.type3d === 'cover' && entity.cover?.motion !== 'none') return { kind: 'cover' };
  return undefined;
}

// The weather entity of the card (its weather option): none when Home Assistant doesn't have it.
export function weatherSimulator(stateObj?: HassEntity): Simulator {
  if (!stateObj || domain(stateObj) !== 'weather') return undefined;
  return { kind: 'weather', unit: String(stateObj.attributes.wind_speed_unit || 'km/h') };
}

// How the card reads the clouds of a weather entity, 0 to 1 (weatherClouds in sky.ts). Given to the two
// functions below, so that this file imports nothing and the tests run it in Node.
type Clouds = (stateObj: { state: string; attributes: { [key: string]: unknown } }) => number;

// What the fields show for the real weather. bearing: its wind_bearing in degrees.
export function weatherOf(stateObj: HassEntity, clouds: Clouds, bearing: number): SimulatedValues {
  const wind = Number(stateObj.attributes.wind_speed ?? NaN);
  return {
    // Unavailable: no condition to go on from, and the real one counts when it comes back.
    ...(['unavailable', 'unknown'].includes(stateObj.state)
      ? {}
      : { condition: stateObj.state, clouds: Math.round(clouds(stateObj) * 100) }),
    ...(isNaN(wind) ? {} : { wind }),
    ...(isNaN(bearing) ? {} : { wind_from: bearing }),
  };
}

// The values after a change in the fields of the weather. Another condition brings its own clouds (a
// storm would keep the clear sky of a moment ago): they can be changed after it.
export function weatherChange(before: SimulatedValues, next: SimulatedValues, clouds: Clouds): SimulatedValues {
  if (!next.condition) return { ...next, condition: before.condition }; // cleared: the one of before
  if (next.condition === before.condition) return next;
  return { ...next, clouds: Math.round(clouds({ state: next.condition, attributes: {} }) * 100) };
}

// What the fields show for a state of a light, an opening or a cover, real or simulated.
export function valuesOf(simulator: Simulator, stateObj: HassEntity): SimulatedValues {
  const { state, attributes } = stateObj;
  if (simulator?.kind === 'light') {
    const brightness = Number(attributes.brightness);
    return {
      on: state === 'on',
      ...(simulator.brightness
        ? { brightness: brightness > 0 ? Math.max(1, Math.round((brightness / 255) * 100)) : 100 }
        : {}),
      ...(simulator.color && Array.isArray(attributes.rgb_color) ? { color: attributes.rgb_color.slice(0, 3) } : {}),
    };
  }
  const open = OPEN.includes(state);
  if (simulator?.kind === 'door') return { open };
  const position = attributes.current_position;
  return { position: typeof position === 'number' ? position : open ? 100 : 0 };
}

// The state those values stand for, written as the entity writes its own: a contact sensor is on or
// off, a cover open or closed.
function stateOf(simulator: Simulator, real: HassEntity, values: SimulatedValues): HassEntity {
  let state: string;
  let attributes: Record<string, unknown> = {};
  if (simulator?.kind === 'light') {
    state = values.on ? 'on' : 'off';
    if (simulator.brightness)
      attributes.brightness = values.on ? Math.max(1, Math.round(((values.brightness ?? 100) / 100) * 255)) : null;
    if (values.color && simulator.color) attributes.rgb_color = values.on ? values.color : null;
  } else if (simulator?.kind === 'weather') {
    // The temperature, the units and the forecasts stay the real ones.
    state = values.condition ?? real.state;
    attributes = { cloud_coverage: values.clouds, wind_speed: values.wind, wind_bearing: values.wind_from };
  } else {
    const open = simulator?.kind === 'door' ? !!values.open : (values.position ?? 0) > 0;
    const words = domain(real) === 'cover' || ['open', 'closed', 'opening', 'closing'].includes(real.state);
    state = words ? (open ? 'open' : 'closed') : open ? 'on' : 'off';
    if (simulator?.kind === 'cover') attributes.current_position = values.position ?? 0;
    else if (domain(real) === 'cover') attributes.current_position = open ? 100 : 0;
  }
  // f3dSimulated: the state the type shows, not one to put through entity_template (see
  // _statewithtemplate in floor3d-card.ts). A simulated weather is one more weather: it goes through it.
  const own = simulator?.kind === 'weather' ? {} : { f3dSimulated: true };
  return { ...real, state, attributes: { ...real.attributes, ...attributes }, ...own } as HassEntity;
}

export class Simulation {
  private _values = new Map<string, { simulator: Simulator; values: SimulatedValues }>();
  // The state made for each entity, kept while the real one and the values are the same: the card
  // compares states to know what changed.
  private _made = new Map<string, { real: HassEntity; values: SimulatedValues; state: HassEntity }>();

  public get active(): boolean {
    return this._values.size > 0;
  }

  public set(entityId: string, simulator: Simulator, values: SimulatedValues): void {
    this._values.set(entityId, { simulator, values });
  }

  // The values an entity is simulated with, by a simulator of this kind.
  public values(entityId: string, simulator: Simulator): SimulatedValues | undefined {
    const simulated = this._values.get(entityId);
    return simulated && simulated.simulator?.kind === simulator?.kind ? simulated.values : undefined;
  }

  // Only the entities still simulated by a simulator of the kind they have now: true if some went.
  public keep(kindOf: (entityId: string) => string[]): boolean {
    const before = this._values.size;
    this._values.forEach(({ simulator }, id) => {
      if (!kindOf(id).includes(simulator.kind)) this._values.delete(id);
    });
    return this._values.size < before;
  }

  public clear(): void {
    this._values.clear();
    this._made.clear();
  }

  // The state of an entity while it is simulated.
  private _state(entityId: string, real: HassEntity): HassEntity {
    const simulated = this._values.get(entityId);
    if (!simulated || !real) return real;
    const { simulator, values } = simulated;
    const made = this._made.get(entityId);
    if (made && made.real === real && made.values === values) return made.state;
    const state = stateOf(simulator, real, values);
    this._made.set(entityId, { real, values, state });
    return state;
  }

  // The hass of the preview: the states of hass with the simulated ones in their place. Its services
  // do nothing, whatever calls them.
  public hass(hass: HomeAssistant): HomeAssistant {
    if (!this.active) return hass;
    const states = { ...hass.states };
    this._values.forEach((_, id) => {
      if (states[id]) states[id] = this._state(id, states[id]);
    });
    return { ...hass, states, callService: () => Promise.resolve(undefined) };
  }
}

// The line over the preview that says a simulation is on, with the button that ends it.
export function simulationNotice(text: string, button: string, stop: () => void): HTMLElement {
  const notice = document.createElement('div');
  notice.className = 'f3d-simulation';
  notice.setAttribute('role', 'status');
  notice.style.cssText =
    'position: absolute; left: 50%; bottom: 12px; transform: translateX(-50%); z-index: 1001; display: flex;' +
    ' align-items: center; gap: 10px; box-sizing: border-box; width: max-content; max-width: calc(100% - 24px);' +
    ' padding: 6px 6px 6px 14px; border-radius: 20px; background: #b45309; color: white; font-size: 13px;' +
    ' line-height: 1.3; box-shadow: 0 2px 8px rgba(0, 0, 0, 0.4);';
  const label = document.createElement('span');
  label.textContent = text;
  const end = document.createElement('button');
  end.textContent = button;
  end.style.cssText =
    'font: inherit; font-weight: 500; flex: none; min-height: 32px; padding: 0 12px; border: 0; border-radius: 16px;' +
    ' background: white; color: #92400e; cursor: pointer;';
  end.addEventListener('click', (ev) => {
    ev.stopPropagation();
    stop();
  });
  notice.append(label, end);
  return notice;
}
