---
title: The camera and views
description: Where the camera starts, the views of the Views menu, and views opened from the page address.
sidebar:
  order: 9
---

## The initial view

`camera_position`, `camera_target` and `camera_rotate` set where the camera starts: where it is, the point it looks at, and its rotation. They are in the *Camera and navigation* section of the editor. To find them, move the camera where you want it in a dashboard in edit mode, and double click on an empty point of the model: the card shows the three of them, to copy into the YAML.

```yaml
camera_position: { x: 609, y: 905, z: 1376 }
camera_target: { x: 0, y: 0, z: 0 }
```

![Camera position, target and axes](../../../assets/images/camera-coordinates.jpg)

`lock_camera: yes` stops the zoom and the rotation of the camera.

## How near and how far

The camera stops before it is so near that nothing seems to move any more, and before the model is a dot (since 2.17.0). The limits come from the size of the model, and the initial view and the [views](#views) are always within them. Two options set others:

| Option | Default | |
| --- | --- | --- |
| `camera_min_distance` | a tenth of the radius of the model | How near the camera goes to the point it looks at, in cm. |
| `camera_max_distance` | 14 times the radius of the model | How far it goes from it, in cm. |
| `camera_pan` | `screen` | Where two fingers (or the right button of the mouse) move the view: `screen` up, down and sideways on the screen, `ground` along the ground, never under it or up in the sky. |

On a phone a lamp is a few pixels wide: with `click: yes`, a tap within 24 pixels of a lamp (8 with a mouse) is for that lamp, when what is under the finger has no tap of its own and no wall hides the lamp. A finger that begins on the icon of a camera or of a marker and moves on turns the view.

## Views

`zoom_areas` are views of the model, in the **Views** menu at the top right: the camera flies there, and back to the initial view. `hideZoomMenu: yes` shows a row of buttons instead of the menu.

| Field | Default | |
| --- | --- | --- |
| `zoom` | required | The name of the view. |
| `object_id` | | The object the view looks at (a floor, a room). |
| `distance` | `500` | How far the camera is from it, in cm. |
| `direction` | `{x: 0, y: 1, z: 0}` | Where the camera is from it: from above by default. |
| `rotation` | | The rotation of the camera. |
| `camera_position`, `camera_target`, `camera_rotate` | | Instead of an object: the camera as in the initial view. |
| `level` | all the levels | The view shows only this level. |

In the editor, **Use the current view** fills the camera of a view from the preview.

## Views from the page address

With `url_parameters`, a parameter of the page address picks the view, so any card can open it, a button for example:

```yaml
url_parameters:
  zoom: area # the name of the parameter: ?area=...
zoom_areas:
  - zoom: Kitchen
    object_id: Kitchen_floor
    distance: 400
```

```yaml
type: button
name: Kitchen
tap_action:
  action: navigate
  navigation_path: /dashboard-home/0?area=kitchen
```

- The value is compared with the names of the views without case, spaces, `_` and `-`: `kitchen`, `Kitchen` and `living_room` for "Living room" all work.
- When the card opens with the parameter in the address, it starts on that view. Later the camera flies to the view when the parameter changes, also with the back button.
- A value that names no view leaves the camera where it is, with a warning in the browser console.

The idea and the syntax come from [MephistoJB/floor3d-card](https://github.com/MephistoJB/floor3d-card).
