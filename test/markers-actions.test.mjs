// The actions of the markers (tap_action, hold_action, double_tap_action): src/markers.ts keeps the
// ones that have their action and leaves the marker as it was without them. npm test (Node 22 or newer).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { markerList } from '../src/markers.ts';

test('markers: tap_action, hold_action and double_tap_action are kept when they have their action', () => {
  const tap = { action: 'toggle' };
  const hold = { action: 'navigate', navigation_path: '/lovelace/kitchen' };
  const double = { action: 'perform-action', perform_action: 'light.turn_on', data: { brightness: 100 } };
  const [marker] = markerList([
    { entity: 'light.l', object_id: 'lamp', tap_action: tap, hold_action: hold, double_tap_action: double },
  ]);
  assert.deepEqual(marker.tap_action, tap);
  assert.deepEqual(marker.hold_action, hold);
  assert.deepEqual(marker.double_tap_action, double);
  assert.equal(marker.state, true, 'the rest as before');
});

test('markers: an action without its action, or not an object, is left out, and a marker without actions has no such keys', () => {
  const [a] = markerList([
    { entity: 'light.l', object_id: 'lamp', tap_action: {}, hold_action: 'toggle', double_tap_action: null },
  ]);
  assert.deepEqual(Object.keys(a).sort(), ['entity', 'icon', 'level', 'name', 'object_id', 'position', 'state']);
  const [b] = markerList([{ entity: 'light.l', object_id: 'lamp', tap_action: { action: 'none' } }]);
  assert.deepEqual(b.tap_action, { action: 'none' }, 'none is an action: the marker does nothing');
  assert.equal('hold_action' in b, false);
});
