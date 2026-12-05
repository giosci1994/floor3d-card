---
title: Markers
description: Any entity as a chip over the model, with its icon and its state, at a point or over an object.
sidebar:
  order: 6
---

`markers` (since 2.13.4) puts a chip over the model for any entity: its icon and its state, as Home Assistant writes it (in the language of the user, with its unit). The chip follows the view, takes the colour of the theme while the entity is on or open, fades while it is unavailable, and a tap opens the entity. They are in the *Markers* section of the editor.

```yaml
markers:
  - entity: sensor.living_room_temperature
    position: [500, 150, 700] # picked in the editor
  - entity: light.table_lamp
    object_id: Table # over the top of the table
    icon: mdi:lamp
  - entity: binary_sensor.kitchen_window
    object_id: Window_kitchen
    state: no # only the icon
```

| Option | Default | |
| --- | --- | --- |
| `entity` | required | Any entity. |
| `position` | | A point of the model: `[x, y, z]`, in the coordinates of the model file. |
| `object_id` | | Else the object the marker stays over, also when it moves (a door, a cover). |
| `level` | | The marker shows only with this level. Over an object, the level of the object. |
| `name` | its name | The name of the marker, shown when the pointer is over it. |
| `icon` | its icon | The icon. |
| `state` | `yes` | `no`: only the icon. |

| `tap_action` | none | An [action of Home Assistant](/floor3d-card/entities/overview/#actions-of-home-assistant) for a tap, with `click: yes`. |
| `hold_action` | none | The same for a long press (with or without `click`). |
| `double_tap_action` | none | The same for two taps, with `click: yes`. |

`markers_show: no` hides all the markers and keeps their settings.

In the editor, **Pick in the preview** and a tap on the model fill `position` and, when the model has more than one level, `level`; the button next to the object picks the object with a tap. A marker over an object hides with its level, and while the object is hidden.

The icons of the [cameras of the house](/floor3d-card/features/cameras/) work the same way, and open the camera with its live.

## Actions

Since 2.16.0 a marker can have `tap_action`, `hold_action` and `double_tap_action`, written as for the [entities](/floor3d-card/entities/overview/#actions-of-home-assistant): `more-info`, `toggle`, `navigate`, `url`, `perform-action` with its `data` and `target`, `assist` or `none`. Home Assistant runs them, with its confirmations and paths. The editor has the selector of Home Assistant for the three.

```yaml
click: yes
markers:
  - entity: light.table_lamp
    object_id: Table
    tap_action:
      action: toggle
    hold_action:
      action: more-info
```

- Without actions a tap opens the entity, as before.
- As on the model, `tap_action` and `double_tap_action` work with `click: yes`; with `click` off they are ignored and a tap opens the entity. `hold_action` works in both cases.
- With `click: yes`, a marker with a `tap_action` runs it instead of opening the entity (`none`: nothing happens), and one with only a `double_tap_action` opens the entity on a single tap.
- With a `double_tap_action` a single tap on the marker **waits a quarter of a second** to see if a second one comes.
