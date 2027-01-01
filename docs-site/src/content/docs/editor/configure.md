---
title: Configure and Live
description: Set up the card by touching the house, try lights, doors, shades and the weather without moving the real ones, find what is wrong in the configuration, and see the card as it is on the dashboard.
sidebar:
  order: 3
---

Two buttons at the top of the editor say what a tap on the [preview](/floor3d-card/editor/preview/) does. The editor opens in **Configure**. They are not options of the card: nothing of them is written in the configuration, and the cards of the dashboard don't change.

## Configure

A tap on an object of the preview opens the entity that uses it, also when it uses it through an [object group](/floor3d-card/model/objects/) or a name with `*`. When several entities use the same object, tap it again for the next one.

An object no entity uses opens a **new entity** with that object already written in. Choose its entity and its type, then its options. Until the entity is chosen nothing is added to the card: the arrow back leaves everything as it was.

While you configure, a tap runs nothing: lights don't switch, and the actions of objects, markers, camera icons and boxes wait for Live. The view still turns and zooms, and the menus of the card still work. On a phone, where the preview is under the editor, what a tap opens scrolls into view.

With [`selectionMode: yes`](/floor3d-card/model/objects/) a tap goes on listing objects, as before, until the button of the card turns that off.

## Try it in the preview

An entity of type light, door or cover has a box to try it in the preview:

- a **light**: on or off, its brightness and its colour, as far as the light has them;
- a **door** or a window: open or closed;
- a **cover**: its position, from 0 % (closed) to 100 % (open). A cover with `motion: none`, which only turns its slats, has nothing to try.

**Nothing is sent to Home Assistant**: the real lamp, door or shade doesn't move. A line in the editor and one on the preview say that the simulation is on. Several entities can be tried together, and the simulation stays while you change options and when real states arrive. What else shows the same entity in the preview (a colour, a marker, a box) follows it too.

**Turn off**, in either line, goes back to the states Home Assistant has at that moment. Going to Live and closing the editor turn it off as well. An `entity_template` is left aside for the simulated light, door or cover: on is on.

### The weather

With a [weather entity](/floor3d-card/features/sky/) in the card, its section (*Boxes*) has a box to try another weather in the preview, without waiting for the snow:

- the **condition**: sunny, cloudy, fog, rain, snow, a thunderstorm and the others of Home Assistant;
- the **clouds**, from 0 to 100 %. Another condition brings its own clouds: change them after it;
- the **wind**: its speed, in the unit of the entity, and where it comes from.

The preview shows it as it would the real one: rain, snow, clouds and lightning around the house with `weather_effects: yes`, the icon of the weather box, the sky with `backgroundColor: sky`. With the weather in 3D off nothing falls around the house, and a line says so; the same when the button by the menus has turned it off on this device. With the clouds as puffs their number follows the condition only, as on the dashboard: the amount shows in the sky, or with `weather_clouds: layer`. The temperature and the forecasts stay the real ones, and the sun stays where it is.

It is the same simulation as that of the lights: nothing is sent and nothing is saved, both can be on together, and **Turn off** ends both.

## Problems to fix

When something in the configuration can't work, the editor lists it at its top, in one place:

- an **entity** that Home Assistant doesn't have (renamed, removed or disabled), in the entities of the card, its rooms, boxes, cameras and markers, and the weather;
- an **object** that the model doesn't have, after exporting it again for example, an **object group** that doesn't exist or is empty, a name with `*` that matches nothing or is used where only one object goes;
- an entity **without an object** or **without a type**, a room without its floor, a door or a cover that doesn't know which way to go, a view, a marker or a camera without a place, a card without a model;
- more lights with shadows than the GPU of this device draws.

Each line says where it is and what is wrong. **Tap it** and the editor opens that item, or that section, with the field outlined. Once corrected, the line goes away by itself; without problems there is no list. It only reads: nothing is changed for you, and nothing of it is written in the configuration.

The objects are checked once the preview has loaded the model, and the entities once Home Assistant has started. An entity that is `unavailable` or `unknown` exists, and is not a problem.

## Live

The preview is the card as on the dashboard: no outlines, no names under the mouse (unless `show_object_names` is on), and the taps and gestures you set up. They are real: a tap on a lamp switches it. The camera stays where it is when you change from one to the other. The tour of [`kiosk: yes`](/floor3d-card/features/wall-tablets/) doesn't start in the preview.
