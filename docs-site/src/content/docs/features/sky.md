---
title: Sky, weather and ground
description: A sky that follows the sun, with stars and the moon at night, the forecast, rain, snow, clouds and lightning around the house, and a lawn under it.
sidebar:
  order: 4
---

## Sky

`backgroundColor: sky` draws a sky behind the model that follows the elevation of the sun (`sun.sun`, or `sun_entity`): dark blue at night, orange at the horizon at sunrise and sunset, light blue by day. With a `weather` entity, clouds turn it grey. It is drawn behind the canvas, so it costs nothing to the GPU, and it changes nothing else: lights, colours and ground stay the same.

At night the sky gets its **stars**, which come out when the sun is 3° below the horizon, and the **moon**, from the sunset, with its phase of the day (lit on the right while it grows, on the other side south of the equator). Clouds hide the stars and dim the moon.

| Option | Default | |
| --- | --- | --- |
| `stars_show` | `yes` | `no` hides the stars. |
| `moon_show` | `yes` | `no` hides the moon. |
| `moon_size` | `30` | The width of the moon, in pixels. |
| `sky_clouds` | `yes` | `no`: the sky ignores the clouds of the weather entity, and stars and moon always show. |

The `sky: yes` of the original card is ignored: it changed the lights and the colours of the model.

## Weather

`weather` puts a box in a corner with the weather now and the next forecasts, in the language of the card. A tap opens the entity.

| Option | Default | |
| --- | --- | --- |
| `weather_position` | `bottom-left` | `bottom-left`, `bottom-right`, `top-left` or `top-right`. |
| `weather_forecast` | `daily` | `daily`, `hourly` or `twice_daily`; if the entity doesn't have it, the one it has. |
| `weather_count` | `4` | The forecasts shown; `0` for the weather now only. |
| `weather_show` | `yes` | `no` hides the box and keeps its settings. |

```yaml
backgroundColor: sky
ground: grass
weather: weather.home
weather_forecast: hourly
```

![The sky by day and at sunset, with the forecast box](../../../assets/images/sky-weather.jpg)

## Weather in 3D

`weather_effects: yes` (since 2.16.0) draws the weather of the `weather` entity around the house: rain, snow, clouds passing, lightning and wind. It is off by default, and with it off the card adds nothing to the scene and draws nothing more than before. In the editor, [any weather can be tried](/floor3d-card/editor/configure/#the-weather) in the preview.

| Condition | What is drawn |
| --- | --- |
| `rainy` | Rain, and the clouds. |
| `pouring` | Heavier rain. |
| `lightning-rainy` | Rain, the clouds, and strikes of lightning. |
| `lightning` | The clouds and the strikes, without rain. |
| `snowy` | Snow, and the clouds. |
| `snowy-rainy` | Some rain and some snow. |
| `cloudy`, `partlycloudy` | Clouds passing: many, or fewer. |
| `hail` | The clouds only. |
| `sunny`, `clear-night`, `fog`, `windy` and the others | Nothing. |

Everything stays in a **ring around the house**: from its box, and a margin around it, out to 0.8 times the radius of the model from it on every side (at least 6 metres). There are no drops or flakes over the roof or in the rooms, and a cloud that drifts over the house fades out before it gets there: what is left of a drop or a puff inside the box of the house is cut. The clouds are high above the ring, the rain falls from just under them to the ground (to `ground_floor_level` when the ground is raised), and a strike goes from a cloud to the ground in the ring. At night, drops, flakes and clouds are dimmer, from the elevation of the sun.

The **wind** comes from `wind_bearing` and `wind_speed` of the entity (a number of degrees, or `N`, `NNE`, ...; the speed in the unit the entity says in `wind_speed_unit`: `km/h`, `m/s`, `mph` or `kn`, and km/h when it doesn't): the rain leans away from where the wind comes from, up to about 35° at 50 km/h and over, the snow drifts, and the clouds go that way, faster the stronger it is. Where north is follows `north` of the configuration, as for the sun; with no wind data the clouds drift slowly east and the rain falls straight.

```yaml
weather: weather.home
weather_effects: yes
weather_density: 1.5
```

| Option | Default | |
| --- | --- | --- |
| `weather_effects` | `no` | `yes`: rain, snow, clouds and lightning around the house, from the `weather` entity. |
| `weather_density` | `1` | How many drops, flakes and clouds: `0.5` half as many, `2` twice as many (from `0.1` to `3`). |
| `weather_clouds` | `puffs` | `layer`: one layer of clouds over everything, in place of the puffs. See below. |

#### Clouds as a layer

With `weather_clouds: layer` (since 2.17.0) the clouds are one layer over the house and what is around it, as on a weather map seen from above. It is made for a model with its surroundings, seen from far. How much of the sky it covers comes from `cloud_coverage` of the weather entity, also with a condition that has no clouds, or from the condition when the entity doesn't say it. It drifts with the wind, thins out over the house and when the camera comes near, and with the camera near the ground it goes up in the sky. Rain and snow stay around the house, and fade out when the camera is over the clouds.

| Option | Default | |
| --- | --- | --- |
| `weather_clouds_opacity` | `0.85` | From `0` to `1`. |
| `weather_clouds_house` | `0.3` | What is left of the clouds over the house: `0` none, `1` as elsewhere. |
| `weather_clouds_radius` | 6 times the radius of the model | How far the clouds go, in cm. |

A **button** next to the menus (a cloud with rain) turns the effects off and on again on this device, and is remembered there, as the folded boxes are. The effects don't change the lights or the sky background, and a tap goes through them to the model. In `kiosk: yes` the button is hidden and the effects stay.

### Performance

Each kind is one object that is made once, when the model is set up: lines for the rain, points for the snow, the clouds and the bolt. Nothing is made while it runs. The animation loop runs only while the weather draws something that moves (rain, snow, clouds or lightning), and stops with `sunny`, with the button off, and when the card is out of sight; `max_fps` limits it as it does for a fan. `quality: low` halves the drops, flakes and clouds (and sets 30 frames a second). On a weak tablet with a stormy day it is still the loop of a fan that never stops: if it gets warm, lower `weather_density`, or use `quality: low`, or turn the button off.

## Ground

`ground` lays a surface under the house: `grass` for a lawn, or a colour (`'#806040'`). It is two and a half times as wide as the house and fades into the background at its edge, so that the sky still shows around it. With `shadow: yes` it takes the shadows of the sun. It isn't part of the model: taps go through it, and it doesn't lower the number of shadows the lamps can have. A model with a ground of its own keeps it.

`ground_floor_level` raises the ground above the bottom of the model, in its units (centimetres for Sweet Home 3D): for a house with a basement, the height of the basement (for example `270`), so that the ground is at the floor of the ground floor. When only the levels under the ground are shown, it opens over them, with sides of earth, so that the basement can be seen from above.

![The lawn of the card under the house, with the shadow of the sun](../../../assets/images/ground.jpg)
