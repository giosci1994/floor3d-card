// Fields of the editor, as ha-form schemas. Their labels, help texts, menu entries and headings are
// in the language files of the editor (src/localize/editor/), by the name of the field: see
// localizeSchema, labelFor and helperFor. The defaults written in the help texts are the values the
// card uses when an option is missing.

import type { Simulator } from './simulation';

export type Schema = any;

// The states of the entity of a sleeping person the card takes for sleeping when sleep_states is missing.
const SLEEP_STATES = ['on', 'sleeping', 'asleep'];

const text = (name: string, options: any = {}): Schema => ({ name, selector: { text: options } });
const num = (name: string, options: any = {}): Schema => ({
  name,
  selector: { number: { mode: 'box', step: 'any', ...options } },
});
const bool = (name: string): Schema => ({ name, selector: { boolean: {} } });
// A menu: the label of each value is the text <key>.<value> (options.<name>.<value> by default).
const choice = (name: string, values: string[], key = 'options.' + name): Schema => ({
  name,
  options_key: key,
  selector: { select: { mode: 'dropdown', options: values.map((value) => ({ value, label: value })) } },
});
// An action as Home Assistant's own cards have it (the official selector of its editor).
const action = (name: string): Schema => ({ name, selector: { ui_action: {} } });
const entity = (name: string, domain?: string | string[], multiple = false): Schema => ({
  name,
  selector: { entity: { ...(domain ? { filter: { domain } } : {}), ...(multiple ? { multiple: true } : {}) } },
});
// Show a box: off hides it and keeps its settings (one help text for all).
const show = (name: string): Schema => ({ ...bool(name), helper_key: 'box_show' });
// The corner of a box, with the texts of the corners of the overlay.
const corners = (name: string): Schema =>
  choice(name, ['top-left', 'top-right', 'bottom-left', 'bottom-right'], 'options.overlay_alignment');
// Several fields side by side, their values at the same level as the others.
const row = (...schema: Schema[]): Schema => ({
  type: 'grid',
  name: '',
  flatten: true,
  column_min_width: '140px',
  schema,
});
// { x, y, z } (or the given keys) stored under one name.
export const vector = (name: string, keys = ['x', 'y', 'z']): Schema => ({
  type: 'grid',
  name,
  column_min_width: '70px',
  schema: keys.map((key) => num(key)),
});

// An object of the model: a list of its objects and groups, where any other name can be typed too.
export const objectField = (name: string, objects: string[]): Schema => ({
  name,
  selector: { select: { mode: 'dropdown', custom_value: true, sort: false, options: objects } },
});
export const objectListField = (name: string, objects: string[]): Schema => ({
  name,
  selector: { select: { mode: 'dropdown', custom_value: true, multiple: true, options: objects } },
});

// The same inside the options block of a type.
export const BLOCK_SWITCHES: { [block: string]: { [key: string]: 'yes' | 'no' } } = {
  light: { single: 'no' },
  image: { lighting_shadow: 'yes' },
  room: { label: 'no' },
  tracker: { label: 'yes', flip_x: 'no', flip_y: 'no' },
  color: { light: 'no' },
};
// Options written as [x, y, z] lists, edited as three numbers.
export const ARRAY_VECTORS: { [block: string]: string[] } = {
  info: ['position'],
  tracker: ['sensor_position'],
};

export interface Section {
  key: string; // its title is the text sections.<key>
  icon: string;
  // Fields and headings, in order; a heading is a string.
  content: (config: any) => (Schema[] | string)[];
}

export const SECTIONS: Section[] = [
  {
    key: 'model',
    icon: 'mdi:cube-outline',
    content: (config) => [
      [row(text('name'), choice('language', ['auto', 'en', 'it', 'de', 'nb'])), bool('header')],
      [text('path'), row(text('objfile'), text('mtlfile')), text('objectlist')],
      [
        row(
          // A colour, or one of the backgrounds of the menu: the sky that follows the sun, or none.
          {
            name: 'backgroundColor',
            options_key: 'options.backgroundColor',
            selector: {
              select: {
                mode: 'dropdown',
                custom_value: true,
                options: ['sky', 'transparent'].map((value) => ({ value, label: value })),
              },
            },
          },
          text('style'),
        ),
        // The night of the sky background.
        ...(config.backgroundColor === 'sky'
          ? [
              row(bool('stars_show'), bool('moon_show')),
              row(num('moon_size', { min: 8, max: 300, step: 1, unit_of_measurement: 'px' }), bool('sky_clouds')),
            ]
          : []),
        // The ground under the house: a lawn, or a colour typed in.
        {
          name: 'ground',
          options_key: 'options.ground',
          selector: { select: { mode: 'dropdown', custom_value: true, options: [{ value: 'grass', label: 'grass' }] } },
        },
        num('ground_floor_level', { unit_of_measurement: 'cm' }),
        // The walls in the way of the view: faded or cut low (walls.ts), and which objects are walls.
        {
          name: 'walls',
          options_key: 'options.walls',
          selector: {
            select: { mode: 'dropdown', options: ['none', 'fade', 'low'].map((value) => ({ value, label: value })) },
          },
        },
        ...(config.walls === 'fade' || config.walls === 'low'
          ? [
              row(
                text('walls_objects'),
                config.walls === 'fade'
                  ? num('walls_opacity', { min: 0, max: 1, step: 0.05 })
                  : num('walls_height', { min: 10, max: 500, step: 10, unit_of_measurement: 'cm' }),
              ),
            ]
          : []),
      ],
    ],
  },
  {
    key: 'view',
    icon: 'mdi:camera-outline',
    content: () => [
      'initial_view',
      [vector('camera_position')],
      [vector('camera_target')],
      [vector('camera_rotate')],
      [
        row(bool('lock_camera'), bool('hideZoomMenu')),
        row(bool('hideLevelsMenu'), bool('hideMapMenu')),
        num('initialLevel', { step: 1 }),
        // How near and how far the camera goes, and where two fingers move it.
        row(
          num('camera_min_distance', { min: 0, unit_of_measurement: 'cm' }),
          num('camera_max_distance', { min: 0, unit_of_measurement: 'cm' }),
        ),
        choice('camera_pan', ['screen', 'ground']),
      ],
      [
        {
          name: 'url_parameters',
          type: 'grid',
          column_min_width: '140px',
          schema: [{ ...text('zoom'), label_key: 'url_zoom', helper_key: 'url_zoom' }],
        },
      ],
      'north',
      [vector('north', ['x', 'z'])],
    ],
  },
  {
    key: 'light',
    icon: 'mdi:lightbulb-on-outline',
    content: (config) => [
      [
        row(text('globalLightPower'), num('light_power', { min: 0 })),
        row(num('exposure', { min: 0 }), choice('tone_mapping', ['neutral', 'agx', 'aces', 'linear'])),
        row(bool('shadow'), bool('extralightmode')),
      ],
      // How many shadows the preview draws, against the limit of the GPU.
      ...(config.shadow === 'yes' || config.shadow === true ? ['shadow_status'] : []),
      [
        text('sky_power'),
        // The colours of the sky light, once it is on (a number other than 0, or a sensor).
        ...(config.sky_power != null && Number(config.sky_power) !== 0
          ? [row(text('sky_color'), text('ground_color'))]
          : []),
        bool('sun'),
      ],
      // What costs the GPU more, and adaptive_quality gives up first.
      [row(bool('reflections'), bool('indirect_light'))],
      ...(config.sun === 'yes' || config.sun === true
        ? [[row(entity('sun_entity', 'sun'), text('sun_power')), bool('sun_shadow')], 'sun_roof']
        : []),
    ],
  },
  {
    // Boxes in the corners of the card (boxes.ts and the weather).
    key: 'boxes',
    icon: 'mdi:card-text-outline',
    content: (config) => [
      'weather',
      [
        row(show('weather_show'), corners('weather_position')),
        entity('weather', 'weather'),
        row(
          choice('weather_forecast', ['daily', 'hourly', 'twice_daily']),
          num('weather_count', { min: 0, max: 12, step: 1 }),
        ),
        row(bool('weather_effects'), num('weather_density', { min: 0.1, max: 3, step: 0.1 })),
        ...(config.weather_effects === 'yes' || config.weather_effects === true
          ? [choice('weather_clouds', ['puffs', 'layer'])]
          : []),
        ...((config.weather_effects === 'yes' || config.weather_effects === true) && config.weather_clouds === 'layer'
          ? [
              row(
                num('weather_clouds_opacity', { min: 0, max: 1, step: 0.05 }),
                num('weather_clouds_house', { min: 0, max: 1, step: 0.05 }),
              ),
              num('weather_clouds_radius', { min: 0, unit_of_measurement: 'cm' }),
            ]
          : []),
      ],
      'weather_simulator',
      'status',
      [row(bool('status_show'), corners('status_position'))],
      'energy',
      [
        row(show('energy_show'), corners('energy_position')),
        row(entity('energy_power', 'sensor'), entity('energy_solar', 'sensor')),
        row(entity('energy_grid', 'sensor'), entity('energy_battery', 'sensor')),
        entity('energy_plugs', 'sensor', true),
        num('energy_top', { min: 0, max: 10, step: 1 }),
      ],
      'people',
      [row(show('people_show'), corners('people_position'))],
      'people_list',
      'alarm_panel',
      [row(show('alarm_panel_show'), corners('alarm_panel_position')), entity('alarm_panel', 'alarm_control_panel')],
      'chips',
      [row(show('chips_show'), corners('chips_position')), entity('chips', undefined, true)],
    ],
  },
  {
    // Cameras (cameras.ts): their icons on the map and the picture that pops up.
    key: 'cameras',
    icon: 'mdi:cctv',
    content: () => [
      [row(show('cameras_show'), bool('cameras_button'))],
      'cameras_list',
      'camera_popup',
      [
        row(show('camera_popup_show'), corners('camera_popup_position')),
        num('camera_popup_duration', { min: 1, step: 1, unit_of_measurement: 's' }),
      ],
    ],
  },
  {
    // Markers (markers.ts): any entity as a chip over the model.
    key: 'markers',
    icon: 'mdi:map-marker-radius',
    content: () => [[row(show('markers_show'))], 'markers_list'],
  },
  {
    key: 'interaction',
    icon: 'mdi:gesture-tap',
    content: (config) => [
      [
        row(bool('click'), bool('editModeNotifications')),
        row(bool('selectionMode'), bool('show_axes')),
        row(bool('show_object_names')),
        bool('overlay'),
      ],
      ...(config.overlay === 'yes' || config.overlay === true
        ? [
            'overlay',
            [
              row(text('overlay_bgcolor'), text('overlay_fgcolor')),
              row(
                choice('overlay_alignment', ['top-left', 'top-right', 'bottom-left', 'bottom-right']),
                num('overlay_width', { min: 0, max: 100, unit_of_measurement: '%' }),
                num('overlay_height', { min: 0, max: 100, unit_of_measurement: '%' }),
              ),
              row(text('overlay_font'), text('overlay_fontsize')),
            ],
          ]
        : []),
    ],
  },
  {
    key: 'colours',
    icon: 'mdi:palette-outline',
    content: () => [
      [
        bool('state_colors'),
        row(text('open_color'), text('alarm_color')),
        entity('alarm_entity', 'alarm_control_panel'),
        row(
          choice('room_colors', ['none', 'temperature', 'presence', 'illuminance', ...MAP_KEYS]),
          text('presence_color'),
        ),
        row(num('temperature_min'), num('temperature_max')),
        row(num('illuminance_min', { min: 0 }), num('illuminance_max', { min: 0 })),
        bool('alarm_view'),
      ],
      'rooms',
      'maps',
    ],
  },
  {
    // kiosk: yes (kiosk.ts): a tablet on a wall, without menus, with a tour of the views.
    key: 'kiosk',
    icon: 'mdi:tablet-dashboard',
    content: (config) => [
      [
        bool('kiosk'),
        ...(config.kiosk === 'yes' || config.kiosk === true
          ? [
              row(
                num('kiosk_tour', { min: 0, step: 1, unit_of_measurement: 's' }),
                num('kiosk_idle', { min: 0, step: 1, unit_of_measurement: 's' }),
              ),
            ]
          : []),
      ],
    ],
  },
  {
    key: 'rendering',
    icon: 'mdi:tune-variant',
    content: () => [
      [
        // quality.ts: low for a weak tablet, auto when the device looks weak.
        row(choice('quality', ['high', 'low', 'auto']), num('max_shadows', { min: 0, step: 1 })),
        row(num('max_pixel_ratio', { min: 0.5, max: 4 }), bool('log_depth')),
        row(num('max_fps', { min: 1, max: 240, step: 1 }), bool('reversed_depth')),
        row(bool('adaptive_quality'), bool('hide_small_objects')),
        bool('show_performance'),
        text('draco_decoder_path'),
      ],
    ],
  },
];

// Types of entity and their icons; the name of each is the text types.<type>.
export const TYPES: [string, string][] = [
  ['light', 'mdi:lightbulb-outline'],
  ['hide', 'mdi:eye-off-outline'],
  ['show', 'mdi:eye-outline'],
  ['color', 'mdi:palette-outline'],
  ['text', 'mdi:format-text'],
  ['room', 'mdi:floor-plan'],
  ['door', 'mdi:door-open'],
  ['cover', 'mdi:window-shutter'],
  ['rotate', 'mdi:fan'],
  ['gesture', 'mdi:gesture-tap'],
  ['camera', 'mdi:cctv'],
  ['image', 'mdi:television'],
  ['info', 'mdi:information-outline'],
  ['shower', 'mdi:shower-head'],
  ['tracker', 'mdi:account-search-outline'],
  ['climate', 'mdi:radiator'],
  ['alarm', 'mdi:alarm-light-outline'],
];

const ACTIONS = ['more-info', 'overlay', 'default'];

// The animation an entity gives to its objects (effect); none is the same as without it.
export const EFFECTS = ['none', 'music', 'air'];

// First fields of an entity (object_id is added by the editor, with the objects of the model).
export const entitySchema = (): Schema[] => [
  entity('entity'),
  {
    name: 'type3d',
    options_key: 'types',
    selector: { select: { mode: 'dropdown', options: TYPES.map(([value]) => ({ value, label: value })) } },
  },
  // Notes or air from its objects while it plays, cools or heats (room-effects.ts).
  choice('effect', EFFECTS),
];
// An action of Home Assistant is set when it has its action (the card reads it the same way).
const actionSet = (entity: any, key: string): boolean =>
  !!entity && !!entity[key] && typeof entity[key] === 'object' && typeof entity[key].action === 'string';
// entity: the entity being edited. The card actions of before (action, long_press_action) are hidden
// when the action of Home Assistant that takes their place is set; without it, all show.
export const entityActionsSchema = (entity?: any): Schema[] => [
  ...(actionSet(entity, 'tap_action') && actionSet(entity, 'hold_action')
    ? []
    : [
        row(
          ...(actionSet(entity, 'tap_action') ? [] : [choice('action', ACTIONS)]),
          ...(actionSet(entity, 'hold_action') ? [] : [choice('long_press_action', ACTIONS, 'options.action')]),
        ),
      ]),
  action('tap_action'),
  action('hold_action'),
  action('double_tap_action'),
  text('entity_template'),
];

// The conditions of the weather entities of Home Assistant, from a clear sky to snow.
export const CONDITIONS = [
  'sunny',
  'clear-night',
  'partlycloudy',
  'cloudy',
  'fog',
  'windy',
  'windy-variant',
  'rainy',
  'pouring',
  'lightning',
  'lightning-rainy',
  'hail',
  'snowy',
  'snowy-rainy',
  'exceptional',
];

// The simulator of an entity, or of the weather (simulation.ts): what can be tried on it in the preview.
export const simulatorSchema = (simulator: Simulator, on = true): Schema[] => {
  const percent = (name: string, min: number): Schema =>
    num(name, { mode: 'slider', min, max: 100, step: 1, unit_of_measurement: '%' });
  if (simulator?.kind === 'door') return [bool('simulated_open')];
  if (simulator?.kind === 'cover') return [percent('simulated_position', 0)];
  if (simulator?.kind === 'weather')
    return [
      { ...choice('simulated_condition', CONDITIONS), required: true },
      percent('simulated_clouds', 0),
      row(
        num('simulated_wind', {
          mode: 'slider',
          min: 0,
          max: simulator.unit === 'm/s' ? 30 : 100,
          step: 1,
          unit_of_measurement: simulator.unit,
        }),
        num('simulated_wind_from', { mode: 'slider', min: 0, max: 360, step: 1, unit_of_measurement: '°' }),
      ),
    ];
  if (simulator?.kind !== 'light') return [];
  return [
    bool('simulated_on'),
    ...(on && simulator.brightness ? [percent('simulated_brightness', 1)] : []),
    ...(on && simulator.color ? [{ name: 'simulated_color', selector: { color_rgb: {} } }] : []),
  ];
};

// Options of each type, stored under its name (light: {...}), except the text style of text and room.
// parts: the objects of the entity (those of its group, or those its name with * matches).
export const typeSchema = (
  type: string,
  objects: string[],
  item: any = {},
  parts: string[] = [],
): (Schema[] | string)[] => {
  switch (type) {
    case 'light': {
      const single =
        item.light && (item.light.single === 'yes' || item.light.single === true || item.light.light_object);
      return [
        [
          {
            name: 'light',
            type: 'grid',
            column_min_width: '140px',
            schema: [
              num('lumens', { min: 0, max: 20000, step: 50 }),
              text('color'),
              num('decay', { min: 0 }),
              num('distance', { min: 0, unit_of_measurement: 'cm' }),
              choice('shadow', ['yes', 'no']),
              choice('vertical_alignment', ['top', 'middle', 'bottom']),
            ],
          },
        ],
        // A lamp made of several objects: one light for them all.
        [
          {
            name: 'light',
            type: 'grid',
            column_min_width: '140px',
            schema: [bool('single'), ...(single ? [objectField('light_object', parts.length ? parts : objects)] : [])],
          },
        ],
        'spot',
        [
          {
            name: 'light',
            type: 'grid',
            column_min_width: '140px',
            schema: [
              objectField('light_target', objects),
              num('angle', { min: 0, max: 180, unit_of_measurement: '°' }),
            ],
          },
        ],
        'light.light_direction',
      ];
    }
    case 'door':
      return [
        [
          {
            name: 'door',
            type: 'grid',
            column_min_width: '140px',
            schema: [
              choice('doortype', ['swing', 'slide']),
              choice('side', ['left', 'right', 'up', 'down']),
              choice('direction', ['inner', 'outer']),
              num('degrees', { min: -180, max: 180, unit_of_measurement: '°' }),
              num('percentage', { min: 0, max: 100, unit_of_measurement: '%' }),
              objectField('hinge', objects),
              objectField('pane', objects),
              // A window that also tilts, with a second contact.
              entity('tilt', ['binary_sensor', 'input_boolean']),
              num('tilt_degrees', { min: 0, max: 90, unit_of_measurement: '°' }),
              choice('tilt_direction', ['inner', 'outer'], 'options.direction'),
            ],
          },
        ],
      ];
    case 'cover':
      return [
        [
          {
            name: 'cover',
            type: 'grid',
            column_min_width: '140px',
            schema: [
              objectField('pane', objects),
              choice('side', ['up', 'down', 'left', 'right']),
              choice('motion', ['slide', 'shrink', 'none']),
            ],
          },
        ],
        // Venetian blinds: the slats turn with the tilt of the cover.
        'slats',
        [
          {
            name: 'cover',
            type: 'grid',
            column_min_width: '140px',
            schema: [
              objectField('slats', objects),
              num('tilt_closed', { min: -180, max: 180, unit_of_measurement: '°' }),
              num('tilt_open', { min: -180, max: 180, unit_of_measurement: '°' }),
            ],
          },
        ],
      ];
    case 'rotate':
      return [
        [
          {
            name: 'rotate',
            type: 'grid',
            column_min_width: '140px',
            schema: [
              choice('axis', ['x', 'y', 'z']),
              num('round_per_second', { min: 0 }),
              num('ramp', { min: 0, unit_of_measurement: 's' }),
              objectField('hinge', objects),
            ],
          },
        ],
        // A row each: the speed sensor and its multiplier, the angle sensor and its offset, the limits.
        'sensor_control',
        [
          {
            name: 'rotate',
            type: 'grid',
            column_min_width: '140px',
            schema: [entity('speed_entity'), num('speed_multiplier', { min: 0 })],
          },
        ],
        [
          {
            name: 'rotate',
            type: 'grid',
            column_min_width: '140px',
            schema: [entity('angle_entity'), num('angle_offset', { unit_of_measurement: '°' })],
          },
        ],
        [
          {
            name: 'rotate',
            type: 'grid',
            column_min_width: '140px',
            schema: [num('angle_min', { unit_of_measurement: '°' }), num('angle_max', { unit_of_measurement: '°' })],
          },
        ],
      ];
    case 'room':
      return [
        [
          {
            name: 'room',
            type: 'grid',
            column_min_width: '140px',
            schema: [
              text('color'),
              num('transparency', { min: 0, max: 100, unit_of_measurement: '%' }),
              num('elevation', { min: 0, unit_of_measurement: 'cm' }),
              bool('label'),
              choice('label_text', ['state', 'template']),
              text('attribute'),
              num('width', { min: 0 }),
              num('height', { min: 0 }),
            ],
          },
        ],
        'label_text',
        textStyle('room'),
        'colorcondition',
      ];
    case 'text':
      return [
        [
          {
            name: 'text',
            type: 'grid',
            column_min_width: '140px',
            schema: [text('attribute'), choice('mapping', ['flat', 'model'])],
          },
        ],
        textStyle('text'),
      ];
    case 'color':
      return [
        // The colour of the light (a LED strip), after the colours of the states.
        [
          {
            name: 'color',
            type: 'grid',
            column_min_width: '140px',
            schema: [
              { ...bool('light'), label_key: 'color_light', helper_key: 'color_light' },
              { ...num('glow', { min: 0, max: 3, step: 0.1 }), helper_key: 'color_glow' },
            ],
          },
        ],
        'colorcondition',
      ];
    case 'hide':
    case 'show':
      return [[{ name: type, type: 'grid', column_min_width: '140px', schema: [text('state')] }]];
    case 'gesture':
      return [
        [{ name: 'gesture', type: 'grid', column_min_width: '140px', schema: [text('domain'), text('service')] }],
        // What the service gets besides the entity, and what it acts on besides it.
        [
          {
            name: 'gesture',
            type: 'grid',
            column_min_width: '300px',
            schema: [
              { name: 'data', selector: { object: {} } },
              { name: 'target', selector: { target: {} } },
            ],
          },
        ],
      ];
    case 'image':
      return [
        [
          {
            name: 'image',
            type: 'grid',
            column_min_width: '140px',
            schema: [
              { ...text('attribute'), helper_key: 'image_attribute' },
              num('rotate', { unit_of_measurement: '°' }),
              bool('mirror'),
              num('lumens', { min: 0 }),
            ],
          },
        ],
        'image_overrides',
        'picture_light',
        [
          {
            name: 'image',
            type: 'grid',
            column_min_width: '140px',
            schema: [
              num('lighting_lumens', { min: 0 }),
              choice('lighting_direction', [
                'positive_z',
                'negative_z',
                'positive_x',
                'negative_x',
                'positive_y',
                'negative_y',
              ]),
              num('lighting_distance', { min: 0, unit_of_measurement: 'cm' }),
              text('lighting_off_state'),
              bool('lighting_shadow'),
            ],
          },
        ],
      ];
    case 'info':
      return [
        [
          {
            name: 'info',
            type: 'grid',
            column_min_width: '140px',
            schema: [text('text'), text('textfgcolor'), text('textbgcolor'), text('font'), num('size', { min: 0 })],
          },
        ],
        'info.position',
      ];
    case 'shower':
      return [
        [
          {
            name: 'shower',
            type: 'grid',
            column_min_width: '140px',
            schema: [
              num('velocity', { min: 0 }),
              num('count', { min: 1, step: 1 }),
              text('color'),
              num('size', { min: 0 }),
              num('width', { min: 0, unit_of_measurement: 'cm' }),
              num('height', { min: 0, unit_of_measurement: 'cm' }),
            ],
          },
        ],
      ];
    case 'tracker':
      return [
        [
          {
            name: 'tracker',
            type: 'grid',
            column_min_width: '140px',
            schema: [
              entity('sensor_x', 'sensor'),
              entity('sensor_y', 'sensor'),
              choice('unit', ['mm', 'cm', 'm']),
              num('scale', { min: 0 }),
              bool('flip_x'),
              bool('flip_y'),
              entity('zone'),
              bool('label'),
              text('color'),
              num('size', { min: 0 }),
              num('height', { min: 0, unit_of_measurement: 'cm' }),
              num('sensor_rotation', { unit_of_measurement: '°' }),
              // A model in place of the pin (a robot vacuum), turned by a heading sensor.
              { ...text('model'), label_key: 'tracker_model', helper_key: 'tracker_model' },
              num('model_scale', { min: 0 }),
              num('model_rotation', { unit_of_measurement: '°' }),
              entity('sensor_heading', 'sensor'),
            ],
          },
        ],
        'tracker.sensor_position',
      ];
    case 'climate':
      return [
        [
          {
            name: 'climate',
            type: 'grid',
            column_min_width: '140px',
            schema: [
              text('heat_color'),
              text('cool_color'),
              num('glow', { min: 0, max: 3, step: 0.1 }),
              choice('mode', ['heat', 'cool']),
            ],
          },
        ],
      ];
    case 'alarm':
      return [
        [
          {
            name: 'alarm',
            type: 'grid',
            column_min_width: '140px',
            schema: [{ ...text('color'), helper_key: 'alarm_object_color' }],
          },
        ],
      ];
    default:
      return [];
  }
};

// Font and colours of the text of the text and room types, in their block (text:, room:).
const textStyle = (block: string): Schema[] => [
  {
    name: block,
    type: 'grid',
    column_min_width: '140px',
    schema: [
      text('font'),
      num('span', { min: 0, max: 100, unit_of_measurement: '%' }),
      text('textfgcolor'),
      text('textbgcolor'),
    ],
  },
];

export const groupSchema = (): Schema[] => [text('object_group')];
export const roomSchema = (objects: string[]): Schema[] => [
  row(text('name'), objectField('object_id', objects)),
  row(entity('temperature', 'sensor'), entity('illuminance', 'sensor')),
  entity('presence', ['binary_sensor', 'person', 'device_tracker'], true),
];
// The animations of a room: notes while a media player plays, air while a climate cools or heats.
export const roomEffectsSchema = (): Schema[] => [
  entity('music', 'media_player'),
  entity('air', ['climate', 'switch', 'input_boolean', 'binary_sensor']),
];
// The sensors of a room for the sensor maps: the ready ones, then those of the maps of the
// configuration (custom: [{ key, name }]), labelled with their name.
export const MAP_KEYS = ['humidity', 'co2', 'pm25', 'pm10', 'voc', 'hcho', 'radon', 'noise', 'power'];
export const roomSensorsSchema = (custom: { key: string; name?: string }[] = []): Schema[] => [
  row(entity('humidity', 'sensor'), entity('co2', 'sensor')),
  row(entity('pm25', 'sensor'), entity('pm10', 'sensor')),
  row(entity('voc', 'sensor'), entity('hcho', 'sensor')),
  row(entity('radon', 'sensor'), entity('noise', 'sensor')),
  entity('power', 'sensor', true),
  ...custom.map((m) => ({ ...entity(m.key, 'sensor'), label_text: m.name || m.key })),
];
export const roomAlarmsSchema = (): Schema[] => [
  entity('alarms', ['binary_sensor'], true),
  entity('climate', ['climate', 'switch', 'input_boolean', 'binary_sensor']),
];
// A map of the configuration: a ready one with other colours, or a map for other sensors.
export const mapSchema = (): Schema[] => [
  row(
    {
      name: 'key',
      options_key: 'options.map_key',
      selector: {
        select: { mode: 'dropdown', custom_value: true, options: MAP_KEYS.map((v) => ({ value: v, label: v })) },
      },
    },
    text('name'),
  ),
  row(text('unit'), choice('aggregate', ['mean', 'sum', 'max'])),
  row(num('min'), num('max'), num('decimals', { min: 0, max: 3, step: 1 })),
  { name: 'colors', selector: { text: { multiple: true } } },
];
// A camera: the camera, its name and icon on the map; where it is (a point of the model, picked in the
// preview, and its level); the sensors that make its picture pop up.
export const cameraSchema = (): Schema[] => [
  entity('entity', 'camera'),
  row(text('name'), { name: 'icon', selector: { icon: {} } }),
];
export const cameraPlaceSchema = (): Schema[] => [
  vector('position'),
  { ...num('level', { min: 0, step: 1 }), helper_key: 'camera_level' },
];
export const cameraPopupSchema = (): Schema[] => [
  entity('popup_on', ['binary_sensor', 'event', 'input_boolean', 'switch'], true),
];
// A marker: the entity, its name and icon, and its state next to the icon (marker-overlay.ts); then
// its place, a point of the model (picked in the preview, with its level) or an object.
export const markerSchema = (): Schema[] => [
  entity('entity'),
  row(text('name'), { name: 'icon', selector: { icon: {} } }),
  { ...bool('state'), label_key: 'marker_state', helper_key: 'marker_state' },
  // What a tap, a long press and two taps do instead of opening the entity (2.16.0).
  ...(['tap_action', 'hold_action', 'double_tap_action'] as const).map((name): Schema => ({
    ...action(name),
    helper_key: 'marker_' + name,
  })),
];
export const markerPlaceSchema = (): Schema[] => [
  vector('position'),
  { ...num('level', { min: 0, step: 1 }), helper_key: 'marker_level' },
];
// A person of the people box: the person, and an entity whose state is the room where they are.
export const personSchema = (): Schema[] => [
  entity('entity', 'person'),
  { ...entity('room'), label_key: 'person_room', helper_key: 'person_room' },
  // The Z letters over a person while this entity is in one of these states (room-effects.ts).
  entity('sleep_entity'),
  {
    name: 'sleep_states',
    selector: {
      select: {
        mode: 'dropdown',
        custom_value: true,
        multiple: true,
        options: SLEEP_STATES.map((value) => ({ value, label: value })),
      },
    },
  },
];
export const zoomSchema = (): Schema[] => [row(text('zoom'), num('level', { step: 1 }))];
export const zoomObjectSchema = (objects: string[]): Schema[] => [
  row(objectField('object_id', objects), num('distance', { min: 0, unit_of_measurement: 'cm' })),
];
// A colour for a state, or for the numbers above and below limits (2.16.0); in the color type also its
// glow (a room has none).
const conditionGlow = (glow: boolean): Schema[] => [
  ...(glow ? [{ ...num('glow', { min: 0, max: 5, step: 0.1 }), helper_key: 'condition_glow' }] : []),
];
export const colorConditionSchema = (glow = false): Schema[] => [
  row(
    text('state'),
    { ...num('above'), helper_key: 'condition_above' },
    { ...num('below'), helper_key: 'condition_below' },
    text('color'),
    ...conditionGlow(glow),
  ),
];
// A gradient of colours for the numbers (2.16.0): the points are value and colour, the list selector of
// Home Assistant (a box of YAML on a version without it). The labels of their fields: labels.gradient_*.
export const colorGradientSchema = (glow = false): Schema[] => [
  {
    name: 'gradient',
    helper_key: 'condition_gradient',
    selector: {
      object: {
        multiple: true,
        label_field: 'value',
        description_field: 'color',
        fields: {
          value: { required: true, selector: { number: { mode: 'box', step: 'any' } } },
          color: { required: true, selector: { text: {} } },
        },
      },
    },
  },
  ...conditionGlow(glow),
];

// A picture of image.overrides: while entity is in state, the screen shows picture.
export const imageOverrideSchema = (): Schema[] => [
  row(entity('entity'), text('state'), { ...text('picture'), helper_key: 'override_picture' }),
];

// The texts of the fields, in the language of the editor (see Translator in localize/editor.ts). A
// field can name its own texts (label_key, helper_key), when its name is used elsewhere with another
// meaning.
export const labelFor =
  (lookup: (key: string) => string | undefined) =>
  (schema: Schema): string =>
    schema.label_text ?? lookup('labels.' + (schema.label_key || schema.name)) ?? schema.name;
export const helperFor =
  (lookup: (key: string) => string | undefined) =>
  (schema: Schema): string | undefined =>
    lookup('helpers.' + (schema.helper_key || schema.name));

// The labels of the menus, in the language of the editor.
export const localizeSchema = (schemas: Schema[], lookup: (key: string) => string | undefined): Schema[] =>
  schemas.map((schema) => {
    if (schema.schema) return { ...schema, schema: localizeSchema(schema.schema, lookup) };
    // The fields of the points of a list (the gradient): their labels are the texts labels.<name>_<field>.
    const list = schema.selector && schema.selector.object;
    if (list && list.fields) {
      const fields = Object.fromEntries(
        Object.entries(list.fields).map(([key, field]: [string, any]) => [
          key,
          { ...field, label: lookup('labels.' + schema.name + '_' + key) ?? key },
        ]),
      );
      return { ...schema, selector: { object: { ...list, fields } } };
    }
    const select = schema.selector && schema.selector.select;
    if (!schema.options_key || !select) return schema;
    const options = select.options.map((o: any) => ({
      value: o.value,
      label: lookup(schema.options_key + '.' + o.value) ?? o.label,
    }));
    return { ...schema, selector: { select: { ...select, options } } };
  });

// Vectors shown under a heading (a grid has no label of its own): the text headings.<name>, with _
// for the . of a vector inside an options block.
export const VECTOR_HEADINGS = [
  'camera_position',
  'camera_target',
  'camera_rotate',
  'light.light_direction',
  'info.position',
  'tracker.sensor_position',
];
export const headingKey = (name: string): string => 'headings.' + name.replace('.', '_');
