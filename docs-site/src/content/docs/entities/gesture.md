---
title: Service on tap
description: type3d gesture, a tap on an object calls a service.
sidebar:
  order: 11
---

A double click on the objects (a tap with `click: yes`) calls a service of Home Assistant with the entity as its target: `domain.service` with `entity_id`.

```yaml
- entity: script.good_night
  type3d: gesture
  object_id: Bed
  gesture:
    domain: script
    service: turn_on
```

Since 2.15.0 the service can have `data` and `target`: they go with the entity, which is always in `entity_id` (a `data.entity_id` of your own takes its place). With a `target` the service also acts on those entities, devices or areas. The editor has the object field and the target selector of Home Assistant.

```yaml
- entity: script.good_night
  type3d: gesture
  object_id: Bed
  gesture:
    domain: script
    service: turn_on
    data:
      variables:
        mode: night
    target:
      area_id: bedroom
```

To run something else on a tap, a long press or a double tap, with the confirmation and the navigation of Home Assistant, see [Actions of Home Assistant](/floor3d-card/entities/overview/#actions-of-home-assistant).
