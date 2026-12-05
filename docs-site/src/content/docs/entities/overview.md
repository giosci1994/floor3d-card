---
title: Entities
description: How an entity of Home Assistant is bound to objects of the model, and what a tap on them does.
sidebar:
  order: 1
---

Each entity of the card binds an entity of Home Assistant to objects of the model. Its type (`type3d`) says what the objects do with the state: a lamp lights up, a door opens, a floor takes a colour.

```yaml
entities:
  - entity: light.kitchen
    type3d: light
    object_id: Kitchen_lamp
    light:
      lumens: 900
```

| Field | Default | |
| --- | --- | --- |
| `entity` | required | The entity of Home Assistant. |
| `type3d` | required | The type: see the list below. |
| `object_id` | required | The object, a name with `*` or an `<object group>`: see [Objects and groups](/floor3d-card/model/objects/). |
| `action` | `default` | What a tap does: `default` (the action of the type), `more-info` (the details of the entity), `overlay` (its name and state in the overlay panel). |
| `long_press_action` | `more-info` with `click: yes` | What a long press does: the same choices. |
| `tap_action` | none | An [action of Home Assistant](#actions-of-home-assistant) for a tap. When set, it takes the place of `action`. |
| `hold_action` | none | The same for a long press. When set, it takes the place of `long_press_action`. |
| `double_tap_action` | none | The same for two taps. |
| `entity_template` | none | A template that changes the state the card reads (below). |
| `effect` | none | `music` or `air`: [notes or air](/floor3d-card/features/room-animations/#from-an-object) from its objects while a media player plays or a climate cools or heats. |

The options of a type go in a block with its name: `light:` for a light, `door:` for a door. A type without options needs no block.

## The types

| Type | In the editor | What the objects do |
| --- | --- | --- |
| [`light`](/floor3d-card/entities/light/) | Light | A light in the colour and brightness of the entity |
| [`color`](/floor3d-card/entities/color/) | Colour by state | A colour for each state, or the colour of a light |
| [`hide`, `show`](/floor3d-card/entities/hide-show/) | Hidden / Shown in a state | Hidden or shown in one state |
| [`text`](/floor3d-card/entities/text/) | Text | The state written on the object |
| [`room`](/floor3d-card/entities/room/) | Room label and colour | A coloured box over a floor, with a label |
| [`info`](/floor3d-card/entities/info/) | Info box | A box with a text floating over the object |
| [`door`](/floor3d-card/entities/door/) | Door or window | Swings or slides open |
| [`cover`](/floor3d-card/entities/cover/) | Cover (roller shutter) | Slides, rolls up or turns its slats |
| [`rotate`](/floor3d-card/entities/rotate/) | Rotating object (fan) | Turns, at a speed or to an angle |
| [`gesture`](/floor3d-card/entities/gesture/) | Service on tap | A tap calls a service |
| [`camera`](/floor3d-card/entities/camera/) | Camera | A tap opens the camera |
| [`image`](/floor3d-card/entities/image/) | Picture (TV screen) | The picture of the entity, which lights the room |
| [`shower`](/floor3d-card/entities/shower/) | Shower | Falling water while on |
| [`tracker`](/floor3d-card/entities/tracker/) | Person tracker | The people a presence radar sees |
| [`climate`](/floor3d-card/entities/climate/) | Heating or cooling | Glows while it heats or cools |
| [`alarm`](/floor3d-card/entities/alarm/) | Alarm (smoke, water…) | Blinks while the alarm is on |

## Taps

By default a **double click** on an object runs the action of its type: a light toggles, a gesture calls its service, a camera, a thermostat or an alarm opens its details. With **`click: yes`** a single tap does it, on phones too, and a **long press** opens the details of the entity (or runs `long_press_action`). Dragging, turning or pinching the model doesn't run anything, and the Home Assistant app vibrates.

With **`overlay: yes`** the card has a panel over the model, and the entities with `action: overlay` write their name and state in it when tapped. Its place, size and colours are `overlay_alignment`, `overlay_width`, `overlay_height`, `overlay_bgcolor`, `overlay_fgcolor`, `overlay_font` and `overlay_fontsize`.

```yaml
click: 'yes'
overlay: 'yes'
entities:
  - entity: sensor.kitchen_temperature
    type3d: color
    object_id: Kitchen_floor
    action: overlay
```

## Actions of Home Assistant

Since 2.15.0 an entity can have `tap_action`, `hold_action` and `double_tap_action` written as in the cards of Home Assistant: `more-info`, `toggle`, `navigate`, `url`, `perform-action` (or `call-service`) with its `data` and `target`, `assist` or `none`. The card hands them to Home Assistant, which runs them as it does for its own cards, with `confirmation` and the rest. The editor has the selector of Home Assistant for the three, in the *Tap, long press, double tap and template* panel of the entity.

```yaml
entities:
  - entity: light.kitchen
    type3d: light
    object_id: Kitchen_lamp
    tap_action:
      action: toggle
    hold_action:
      action: more-info
    double_tap_action:
      action: perform-action
      perform_action: light.turn_on
      data:
        brightness_pct: 100
      target:
        entity_id: light.kitchen
```

- `tap_action` and `double_tap_action` work with `click: yes`, like the other taps on the model: then an entity with one of them answers to a **single tap**, and a double click on it no longer runs the action of its type. With `click` off they are ignored and the entity keeps the double click of its type. `hold_action` works in both cases, like `long_press_action`.
- Without `tap_action` the tap is `action`, and without `hold_action` the long press is `long_press_action`, as before: a configuration without the new options behaves as in 2.14.0. `action: none` does nothing, and not even `action` runs then.
- With a `double_tap_action` a single tap on the object **waits a quarter of a second** to see if a second one comes. Objects without it answer at once.
- In the editor with the choice of an object (`selectionMode`) the taps only select, as before.
- In the editor (2.16.0), the fields **Card action on tap** (`action`) and **Card action on hold** (`long_press_action`) go away while the tap action or the hold action that takes their place is set, and come back when it is cleared. What they held stays in the YAML, and the card ignores it while the new action is set.

## Templates

`entity_template` is JavaScript between `[[[` and `]]]`, run in the browser at every change of the entity: what it returns is the state the card uses. `$entity` is the state of the entity, a number when the state is numeric.

```yaml
- entity: sensor.temperature
  type3d: color
  object_id: Radiator
  entity_template: '[[[ if ($entity > 25) { "hot" } else { "cool" } ]]]'
  colorcondition:
    - state: hot
      color: red
```

Above 25, the state is `hot` and the radiator is red.
