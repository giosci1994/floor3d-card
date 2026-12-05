// The help texts of the colour rows in the editor (above, below): one short sentence for each field, and
// not the same under both. npm test (Node 22 or newer).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { colorConditionSchema, helperFor } from '../src/editor-schema.ts';

const read = (language) =>
  JSON.parse(fs.readFileSync(new URL(`../src/localize/editor/${language}.json`, import.meta.url), 'utf8'));

test('colorcondition: Above and Below have a short help each, different from each other', () => {
  const fields = colorConditionSchema(true).flatMap((s) => s.schema || [s]);
  const above = fields.find((f) => f.name === 'above');
  const below = fields.find((f) => f.name === 'below');
  assert.ok(above && below);
  assert.notEqual(above.helper_key, below.helper_key, 'a key each');
  for (const language of ['en', 'it', 'de']) {
    const texts = read(language);
    const help = helperFor((key) => key.split('.').reduce((o, k) => o && o[k], texts));
    const a = help(above);
    const b = help(below);
    assert.ok(a && b, language + ': both have a text');
    assert.notEqual(a, b, language + ': not the same text');
    assert.ok(a.length <= 60 && b.length <= 60, `${language}: short (${a.length}, ${b.length})`);
    assert.doesNotMatch(a + b, /\./, language + ': one sentence, without a full stop in it');
  }
});
