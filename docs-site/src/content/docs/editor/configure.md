---
title: Configure and Live
description: Set up the card by touching the house, try lights, doors and shades without moving the real ones, and see the card as it is on the dashboard.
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

## Live

The preview is the card as on the dashboard: no outlines, no names under the mouse (unless `show_object_names` is on), and the taps and gestures you set up. They are real: a tap on a lamp switches it. The camera stays where it is when you change from one to the other. The tour of [`kiosk: yes`](/floor3d-card/features/wall-tablets/) doesn't start in the preview.
