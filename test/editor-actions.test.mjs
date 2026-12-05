// The fields of the actions of an entity in the editor: the card actions of before are hidden while the
// action of Home Assistant that takes their place is set, and their labels are short enough not to be
// cut in the editor (two fields side by side). npm test (Node 22 or newer).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { entityActionsSchema } from '../src/editor-schema.ts';

const read = (language) =>
  JSON.parse(fs.readFileSync(new URL(`../src/localize/editor/${language}.json`, import.meta.url), 'utf8'));
const names = (entity) =>
  entityActionsSchema(entity).flatMap((s) => (s.schema ? s.schema.map((x) => x.name) : [s.name]));

test('entityActionsSchema: the old fields show until their action of Home Assistant is set', () => {
  const all = ['action', 'long_press_action', 'tap_action', 'hold_action', 'double_tap_action', 'entity_template'];
  assert.deepEqual(names(), all, 'no entity: every field');
  assert.deepEqual(names({}), all);
  assert.deepEqual(names({ tap_action: {} }), all, 'a tap_action without its action is not set');
  assert.deepEqual(names({ tap_action: '' }), all);
  assert.deepEqual(
    names({ tap_action: { action: 'toggle' } }),
    all.filter((n) => n !== 'action'),
  );
  assert.deepEqual(
    names({ hold_action: { action: 'none' } }),
    all.filter((n) => n !== 'long_press_action'),
    'none counts as set',
  );
  assert.deepEqual(
    names({ tap_action: { action: 'toggle' }, hold_action: { action: 'more-info' } }),
    all.filter((n) => n !== 'action' && n !== 'long_press_action'),
  );
  assert.deepEqual(names({ double_tap_action: { action: 'toggle' } }), all, 'a double tap does not replace them');
});

test('the labels of the old action fields are short, in every language of the editor', () => {
  for (const language of ['en', 'it', 'de']) {
    const labels = read(language).labels;
    for (const key of ['action', 'long_press_action'])
      assert.ok(labels[key].length <= 22, `${language} ${key}: "${labels[key]}" is too long`);
  }
});
