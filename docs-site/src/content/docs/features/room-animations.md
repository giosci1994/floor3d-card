---
title: Animations in the rooms
description: Notes rising from a room while the music plays, cold or warm air while a climate cools or heats, and Z letters over a person who sleeps.
sidebar:
  order: 7
---

Three small animations (since 2.16.0), each switched on by an option of its own: notes while a media player plays, air while a climate cools or heats, and Z letters over a person who is asleep. They are **off by default**: without the options the card adds nothing to the scene, shows no button and draws no frame more than before.

## Music

`music` in a room (a `media_player`) makes notes rise from the middle of its floor while the player is `playing`. They stop when it pauses, goes idle or off.

```yaml
rooms:
  - name: Living room
    object_id: floor_living
    music: media_player.living_room
```

## Cold and warm air

`air` in a room (a `climate`) draws air in the room while it cools or heats, read as the room maps and the [heating and cooling](/floor3d-card/entities/climate/) objects read it: `hvac_action` of the thermostat, and without it its mode and its temperatures. **Cooling** gives light blue puffs that start high, spread and sink; **heating** gives orange puffs that start low, shimmer and rise. Idle, off, drying, fan only and unavailable give none. Any other entity (a `switch`, an `input_boolean`, a `binary_sensor`) heats while it is on, as for `type3d: climate`.

```yaml
rooms:
  - name: Bedroom
    object_id: floor_bed
    air: climate.bedroom_split
```

## Z letters over a person

`sleep_entity` in a person of `people` says when they sleep: three Z letters, bigger as they rise, drift up and to the side over them while the state of that entity is one of `sleep_states` (`on`, `sleeping` and `asleep` when it is missing). It can be a `binary_sensor` of the bed, an `input_boolean` of a night mode, the sleep state of a phone: **the card doesn't guess it**.

```yaml
people:
  - entity: person.mario
    room: sensor.mario_room # optional, as before
    sleep_entity: binary_sensor.bed_mario
  - entity: person.anna
    sleep_entity: input_boolean.night_anna
    sleep_states: [night, dnd] # instead of on, sleeping and asleep
```

The letters go where the person is shown in the model, the first of:

1. over their **tracker**: an entity of `type3d: tracker` whose `entity` is the person (they follow it, and hide with it when nobody is there);
2. over their **marker**: a marker of `markers` with the same entity, at its position or over its object (and with its level);
3. in the **room** their `room` entity names, if it is the `name` of one of `rooms` (without a room the entity is not read).

If none of them is there, nothing is drawn.

## From an object

`effect` in an entity of `entities` gives the notes or the air to its objects instead of to a room: `music` (the entity is a media player) or `air` (a climate, or any entity that heats while it is on; its `mode: cool` in `climate` makes it cool). They come from the top of the object: a speaker, a split on the wall. The type of the entity doesn't matter.

```yaml
entities:
  - entity: climate.living_room_split
    type3d: climate
    object_id: split_living
    effect: air
  - entity: media_player.tv
    type3d: image
    object_id: tv_screen
    effect: music
```

## The button, performance and levels

A **button** by the menus (a music note) turns all the animations off and on again on this device, and is remembered there, as the folded boxes and the [weather](/floor3d-card/features/sky/#weather-in-3d) are. It is there only when an option asks for something and the model has it, and it is hidden in `kiosk: yes`, where the animations stay.

Each kind is one object, made once when the model is set up, with the particles of all its places: notes, puffs of air and Z letters are points that are moved in place; nothing is made while they run, and 20 changes of state leave the memory of the GPU as it was. A room has 6 notes and 10 puffs, a person 3 letters; with `quality: low` it is 3, 5 and 2. The animation loop runs only while one is on or going out, at most 30 frames a second (`max_fps` wins when it is lower), and stops with the card out of sight. Notes and air of a hidden [level](/floor3d-card/model/levels/) hide with it, and come back with it.

| Option | Where | |
| --- | --- | --- |
| `music` | in a room of `rooms` | A `media_player`: notes while it plays. |
| `air` | in a room of `rooms` | A `climate` (or a switch): air while it cools or heats. |
| `effect` | in an entity of `entities` | `music` or `air`, from its objects. |
| `sleep_entity` | in a person of `people` | The entity that says the person sleeps. |
| `sleep_states` | in a person of `people` | The states that mean sleeping. Default `on`, `sleeping`, `asleep`. |

The editor has the fields in the room (*Animations in the room*), in the person and in the entity (*Animation*).
