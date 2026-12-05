---
title: Colour by state
description: type3d color, a colour for each state of the entity.
sidebar:
  order: 3
---

The objects take a colour for each state of the entity, and their own colours in the other states.

```yaml
- entity: binary_sensor.front_door
  type3d: color
  object_id: Front_door
  colorcondition:
    - state: 'on'
      color: '#ff0000'
    - state: 'off'
      color: green
```

A colour is `#rrggbb`, a name (`red`) or `r, g, b` (`255, 0, 0`). With an [`entity_template`](/floor3d-card/entities/overview/#templates) the state can be made from a number: `hot` above 25 °C, for example.

## Colours for numbers: above, below, gradient

Since 2.16.0 a state that is a number can have its colour from limits and from a gradient, in the same `colorcondition`. The same rows work for [`type3d: room`](/floor3d-card/entities/room/).

```yaml
- entity: sensor.living_room_temperature
  type3d: color
  object_id: Radiator
  colorcondition:
    - state: unavailable # an exact state comes first
      color: grey
    - above: 28 # over 28: red, with its glow
      color: red
      glow: 1.5
    - below: 15 # under 15: blue
      color: blue
    - gradient: # in between: green at 15 to yellow at 28
        - value: 15
          color: '#00ff00'
        - value: 28
          color: '#ffff00'
```

| Option of a condition | |
| --- | --- |
| `above` | The state is a number over this one. |
| `below` | The state is a number under this one. With `above` too, a range: `above: 18` and `below: 25` is every number between them. |
| `gradient` | Two points or more, each a `value` and a `color` (`#rrggbb`, a name or `r, g, b`), in any order. The colour is mixed between the two points around the state, as the colours of the [sensor maps](/floor3d-card/features/rooms/) are, and it is the first or the last colour beyond them. |

- **The order:** first a row with the exact `state` (as always), then the rows with `above` and `below`, in the order they are written, the first that holds wins, then the first `gradient`. A row with a `state` only has its state.
- `above` and `below` are strict, as `numeric_state` of Home Assistant: a state of exactly 25 is not above 25 nor below 25. For a value on its own use `state`.
- A state that is not a number (`unavailable`, `unknown`, `on`) only has the rows with a `state`; with none for it the objects keep their own colours, as before.
- `glow` works on any row of `type3d: color`, also on a gradient (the same glow all along it).
- Without `above`, `below` and `gradient` nothing changes. In the editor each colour has the fields *Above* and *Below*, and **Add gradient** adds a row whose points are a list of value and colour.

## A colour that glows

A dark object, or one with a texture, stays almost black with a colour only: the colour multiplies its own. With `glow` (since 2.14.0) a condition also makes the objects shine in its colour, as strong as the number: a console that lights up in blue when it is on.

```yaml
- entity: switch.console
  type3d: color
  object_id: <Console>
  colorcondition:
    - state: 'on'
      color: '#00aaff'
      glow: 1.5
```

| Option of a condition | Default | |
| --- | --- | --- |
| `state` | | The state of the entity. |
| `color` | | Its colour. |
| `glow` | none | From `0`: the objects also glow in the colour, this much (`1` is the colour itself, more is brighter). Without it, only the colour, as before. |

Around `1` to `1.5` the texture still shows under the colour; from about `2.5` the objects are the colour itself, bright. The glow doesn't light the room around the objects. In the editor, the field is next to the colour of each state.

## The colour of a light

With `color.light: yes` (since 2.13.4) the objects take the colour of a light entity while it is on, and glow with its brightness: a LED strip, a lamp shade, a lit sign. The entity is the light itself.

```yaml
- entity: light.kitchen_led_strip
  type3d: color
  object_id: Led_strip
  color:
    light: yes
    glow: 1.5
```

| Option | Default | |
| --- | --- | --- |
| `light` | `no` | `yes`: while the entity is on, the colour it reports (`rgb_color`, or its colour temperature; white when it reports none). |
| `glow` | `1` | How much the objects glow, times the brightness of the light. `0`: coloured, without glow. |

Off, the objects have their own colours again. A `colorcondition` whose state is the state of the entity comes first: `unavailable` in grey, for example. The glow doesn't light the room: for that, give the lamp a [light](/floor3d-card/entities/light/) entity too.

The card can also colour the doors and the rooms by itself: open doors in amber, rooms by temperature, presence or any sensor (see the `state_colors` and `rooms` options).
