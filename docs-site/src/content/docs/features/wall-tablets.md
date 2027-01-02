---
title: Wall tablets
description: Kiosk mode without menus, a tour of the views, and a lighter quality for weak tablets.
sidebar:
  order: 10
---

A tablet on a wall shows the house all day, often on a weak device. Since 2.13.4 the card has a kiosk mode and a quality profile for it, in the *Wall tablet* and *Rendering* sections of the editor.

```yaml
kiosk: yes
kiosk_tour: 20 # seconds of each view
kiosk_idle: 60 # seconds after a touch
quality: auto
```

## Kiosk mode

`kiosk: yes` hides the header of the card and all its menus and buttons: the views menu (or its buttons), the levels, the Map menu and the button of the cameras. The boxes, the markers and the icons of the cameras stay, and a tap on an object still runs its action.

| Option | Default | |
| --- | --- | --- |
| `kiosk` | `no` | `yes`: no header, menus or buttons. |
| `kiosk_tour` | none | Every so many seconds the camera flies to the next view: the initial view, then each [view](/floor3d-card/features/views/#views) (`zoom_areas`) with its level, then the initial view again. |
| `kiosk_idle` | `60` | Seconds after the last touch before the tour goes on from the initial view. Without a tour, the camera goes back to the initial view. `0`: never. |

A touch on the card (the model, a box, a marker) stops the tour, so that the camera doesn't fly away while someone looks around. With [`alarm_view: yes`](/floor3d-card/features/alarms/) the camera stays on the room of an alarm while it is on, and the tour goes on after. The tour doesn't run in the preview of the card editor, where the camera is where the editor puts it.

The card hides only its own menus: the header and the sidebar of Home Assistant are hidden by a [panel view](https://www.home-assistant.io/dashboards/panel/) with an integration such as *kiosk-mode* from HACS, or by the browser of the tablet (Fully Kiosk Browser, for example).

## Quality

The card draws the model as sharp as the screen allows and with all the shadows the GPU takes. A weak tablet then turns the model slowly and gets warm. `quality: low` asks less of it:

- the canvas at 1 pixel per pixel of the screen, instead of up to 2 (`max_pixel_ratio` wins when set);
- at most 4 lamps casting a shadow at once, plus the sun (`max_shadows` wins when set): the first 4 lamps in the order of the entities, or with `extralightmode: yes` 4 of the lamps that are on;
- a smaller shadow map for the sun: a quarter of the memory, with softer edges;
- at most 30 frames a second while something moves (`max_fps` wins when set).
- half the drops, flakes and clouds of the [weather in 3D](/floor3d-card/features/sky/#weather-in-3d), when it is on.
- fewer notes, puffs of air and Z letters in the [animations of the rooms](/floor3d-card/features/room-animations/#the-button-performance-and-levels), when they are on.

`quality: auto` is low on a device that looks weak: 2 GB of memory or less (Chrome and the Android browsers tell it, Safari doesn't), 2 cores or fewer, or a touch screen with 4 cores or fewer. Elsewhere it is high, so the same dashboard is sharp on a computer and light on the tablet.

| Option | Default | |
| --- | --- | --- |
| `quality` | `high` | `low` or `auto`. |
| `max_shadows` | as many as the GPU takes | Lamps casting a shadow at once, the sun aside. With any quality. |
| `max_pixel_ratio` | `2`, `1` with quality low | The highest resolution, in pixels per CSS pixel. |
| `max_fps` | as many as the screen shows, `30` with quality low | The most frames per second the card draws while something moves. See below. |
| `adaptive_quality` | `no` | `yes`: a little less quality while the frames are slow, and back when there is room. See below. |
| `hide_small_objects` | `no` | `yes`: what is only a few pixels on the screen is not drawn until the camera gets near. See below. |
| `show_performance` | `no` | `yes`: a panel with the frames per second and what a frame costs. See below. |

### Frames per second

The card draws only when something changes, and goes on drawing frame after frame only while something moves: a fan, a door, a tracker, an alarm that blinks, the camera flying to a view. A wall tablet with a fan or a robot always on the move draws 60 frames a second (120 on some screens) for it. `max_fps: 30` draws half of them: the card skips the frames that come too soon, and the movement keeps its speed (a fan turns as fast as without the limit, in fewer and larger steps). A change of state or a touch is drawn at once, without waiting. `quality: low` sets 30 when `max_fps` is not set; a `max_fps` of your own wins, lower or higher. A number above what the screen shows changes nothing, and so does `0`, which counts as not set.

Other options that help a weak tablet: `shadow: no` (no shadows at all), `log_depth: no` (the default), and `extralightmode: yes`, so that only the lamps that are on cast a shadow.

### Adaptive quality

`quality: auto` is decided once, from what the browser tells about the device. `adaptive_quality: yes` looks at the frames instead: while something moves (the animations of the card, or the view turned by hand) it measures how long they take, and when they stay slow for a few seconds, under 25 a second, the card goes down a step:

1. the [reflections and the indirect light](/floor3d-card/features/light/#reflections-and-indirect-light), if they are on;
2. the resolution, to three quarters, then to half of what the settings give (never under 0.75 pixels per pixel of the screen, unless your `max_pixel_ratio` is lower);
3. the lamps that cast a shadow, to half, then to a quarter of them: those that are on come first, and the last one keeps its shadow. The sun keeps its shadow.

When the frames are fast again, over 40 a second or as many as `max_fps` lets through, it goes back up a step after ten seconds of movement. If the step above is too slow again, the next try waits twice as long, so the card doesn't go up and down.

`quality`, `max_pixel_ratio` and `max_shadows` are the highest the card uses: adaptive quality only goes down from them. A low `max_fps` is not slowness, nor is a pause, a page in the background or a card that is still. The time of a frame is the one of the whole page, so a heavy card also lowers the others beside it. The step is for this device and for now: it is not written in the configuration, and the card starts from the full quality when it is loaded again. At the step without the indirect light, and at those with fewer shadows, the browser prepares new shaders, which can take a moment the first time.

```yaml
adaptive_quality: yes
max_pixel_ratio: 2 # never over this
```

### Small objects from afar

Every object of the model is a draw call, a cup as much as a wall: in a house with thousands of objects they are what a weak processor spends its time on. `hide_small_objects: yes` leaves out those smaller than 6 pixels on the screen from where the camera is, and brings them back as it gets near.

An object that the configuration names, alone, in a group or with a `*`, is always drawn: those of the entities, the rooms, the views, the markers and the cameras. The hidden ones are still found by a tap and by the editor, and their shadows stay.

In a test house with 2,200 objects, most of them smaller than 25 cm, the view of the whole house took 27% fewer draw calls, and from twice as far 56%, with about one pixel in a thousand that changed. In a house with few objects there is nothing to gain: the panel below shows the draw calls with and without.

### The performance panel

`show_performance: yes` shows a small panel on the left of the card, to see what a change of the model or of the settings is worth on the device where it matters:

| Line | |
| --- | --- |
| Frames per second | While something moves. *still* otherwise: the card draws only when something changes, so a card that is still isn't slow. |
| Time to draw | How long the browser works to draw a frame, the mean of the last ones. The work of the graphics chip comes after and browsers don't tell it: with a short time here and few frames per second, the graphics chip is the one that is slow (the resolution and the shadows weigh on it). |
| Triangles, draw calls | In the last frame, with the shadow maps drawn in it. Many draw calls weigh on the processor: a model with fewer, larger objects has fewer. |
| Textures, geometries | What the graphics chip keeps in its memory. |
| Resolution | The pixels of the canvas, and how many for each pixel of the page. |
| Shadows | The lights that cast a shadow now. |
| Quality | With `adaptive_quality: yes`: full, or the step it is at. |
| Memory (JS) | The memory of the page, where the browser tells it (Chrome and the like). |

The panel is written a few times a second while frames are drawn, and it draws none itself. Taps go through it.
