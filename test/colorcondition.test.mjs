// Tests of src/colorcondition.ts: the colour a colorcondition gives to a state, with exact states,
// limits (above, below) and gradients. npm test (Node 22 or newer).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chooseColor, gradientStops, normalizeHex } from '../src/colorcondition.ts';
import { colorAt } from '../src/maps.ts';

const pick = (rows, state) => chooseColor(rows, state, colorAt);
const color = (rows, state) => pick(rows, state)?.color;

test('colorcondition: an exact state, as before (== : 22 and "22" are the same), in a list or in the object of rows', () => {
  const rows = [
    { state: 'on', color: '#ff0000', glow: 2 },
    { state: '22', color: 'blue' },
  ];
  assert.deepEqual(pick(rows, 'on'), { color: '#ff0000', glow: 2 });
  assert.equal(color(rows, 22), 'blue', 'a number is the text');
  assert.equal(color(rows, '22'), 'blue');
  assert.equal(color(rows, 'off'), undefined);
  assert.equal(color({ a: rows[0], b: rows[1] }, 'on'), '#ff0000', 'the object of rows the card has always read');
  assert.equal(color(undefined, 'on'), undefined);
  assert.equal(color([], 'on'), undefined);
  assert.equal(color([null, 'text', { color: 'red' }], 'on'), undefined, 'rows that are not rows');
  // The first of two rows for the same state.
  assert.equal(
    color(
      [
        { state: 'on', color: 'a' },
        { state: 'on', color: 'b' },
      ],
      'on',
    ),
    'a',
  );
  // An empty state is still a state when the row has nothing else.
  assert.equal(color([{ state: '', color: 'red' }], ''), 'red');
});

test('colorcondition: above and below, strict as numeric_state of Home Assistant; both make a range', () => {
  const rows = [
    { above: 25, color: 'red', glow: 1.5 },
    { below: 18, color: 'blue' },
    { above: 18, below: 25, color: 'green' },
  ];
  assert.deepEqual(pick(rows, '26'), { color: 'red', glow: 1.5 });
  assert.equal(color(rows, 30.5), 'red');
  assert.equal(color(rows, '25'), undefined, '25 is not above 25 nor below 25');
  assert.equal(color(rows, '24.9'), 'green');
  assert.equal(color(rows, '17.9'), 'blue');
  assert.equal(color(rows, '18'), undefined, 'neither below 18 nor above 18');
  assert.equal(color(rows, '21'), 'green');
  assert.equal(color(rows, '-5'), 'blue', 'negative numbers');
  assert.equal(color(rows, '0'), 'blue', '0 is a number');
  assert.equal(color([{ above: 0, color: 'x' }], '1'), 'x', 'an above of 0 counts');
  assert.equal(color([{ above: '10', color: 'x' }], '11'), 'x', 'limits written as text');
});

test('colorcondition: the limits go in the order written, the first that holds wins', () => {
  const rows = [
    { above: 10, color: 'first' },
    { above: 20, color: 'second' },
  ];
  assert.equal(color(rows, 25), 'first');
  assert.equal(color([...rows].reverse(), 25), 'second');
});

test('colorcondition: a state that is not a number only has the exact states', () => {
  const rows = [
    { above: 0, color: 'limit' },
    {
      gradient: [
        { value: 0, color: '#000000' },
        { value: 10, color: '#ffffff' },
      ],
      color: 'unused',
    },
    { state: 'unavailable', color: 'grey' },
  ];
  assert.equal(color(rows, 'unavailable'), 'grey');
  ['unknown', 'on', '', ' ', undefined, null, 'NaN', 'Infinity', '12abc'].forEach((state) =>
    assert.equal(color(rows, state), undefined, JSON.stringify(state)),
  );
});

test('colorcondition: a state row wins over the limits and the gradient; the limits win over the gradient', () => {
  const gradient = [
    { value: 0, color: '#000000' },
    { value: 100, color: '#ffffff' },
  ];
  const rows = [{ gradient }, { above: 50, color: 'limit' }, { state: '80', color: 'exact' }];
  assert.equal(color(rows, 80), 'exact', 'an exact state first, whatever its place');
  assert.equal(color(rows, 60), 'limit', 'then the limits, though the gradient is written first');
  assert.equal(color(rows, 40), '#666666', 'then the gradient');
  // A row with a state and limits is a state row only.
  assert.equal(color([{ state: 'on', above: 5, color: 'x' }], 10), undefined);
  // An empty state next to limits leaves them.
  assert.equal(color([{ state: '', above: 5, color: 'x' }], 10), 'x');
});

test('colorcondition: a gradient mixes the colours around the value, as the legend of a map, and keeps the ends beyond', () => {
  const gradient = [
    { value: 16, color: '#0000ff' },
    { value: 22, color: '#00ff00' },
    { value: 30, color: '#ff0000' },
  ];
  const rows = [{ gradient, glow: 0.5 }];
  assert.equal(color(rows, 10), '#0000ff', 'under the first');
  assert.equal(color(rows, 16), '#0000ff');
  assert.equal(color(rows, 19), '#008080', 'half way between blue and green');
  assert.equal(color(rows, 22), '#00ff00');
  assert.equal(color(rows, 26), '#808000', 'half way between green and red');
  assert.equal(color(rows, 99), '#ff0000', 'over the last');
  assert.equal(pick(rows, 19).glow, 0.5);
  // It is colorAt() of the sensor maps: the same colours as the legend.
  const stops = gradient.map((p) => [p.value, p.color]);
  [12, 17.3, 21, 23.7, 29, 35].forEach((v) => assert.equal(color(rows, v), colorAt(stops, v), String(v)));
});

test('colorcondition: the points of a gradient may be in any order, as [value, color] too, with colours of every kind', () => {
  assert.deepEqual(gradientStops([{ value: '30', color: '255,0,0' }, [16, '#00f']], normalizeHex), [
    [16, '#0000ff'],
    [30, '#ff0000'],
  ]);
  // The points without a number or a colour are left out; two are needed.
  assert.deepEqual(
    gradientStops(
      [
        { value: 'a', color: '#ff0000' },
        { value: 1, color: 'notacolor' },
        { value: 2, color: '#000000' },
        { value: 3, color: '#ffffff' },
      ],
      normalizeHex,
    ),
    [
      [2, '#000000'],
      [3, '#ffffff'],
    ],
  );
  assert.equal(gradientStops([{ value: 1, color: '#000000' }], normalizeHex), undefined, 'one point is not a gradient');
  assert.equal(gradientStops('gradient', normalizeHex), undefined);
  assert.equal(gradientStops(undefined, normalizeHex), undefined);
  // A name goes through toHex, as the card asks three.js.
  const named = chooseColor(
    [
      {
        gradient: [
          { value: 0, color: 'blue' },
          { value: 10, color: 'red' },
        ],
      },
    ],
    0,
    colorAt,
    (c) => ({ blue: '#0000ff', red: '#ff0000' })[c],
  );
  assert.equal(named.color, '#0000ff');
  // The first gradient that has two points wins.
  assert.equal(
    color(
      [
        { gradient: [{ value: 0, color: '#ffffff' }] },
        {
          gradient: [
            { value: 0, color: '#111111' },
            { value: 9, color: '#999999' },
          ],
        },
      ],
      0,
    ),
    '#111111',
  );
});

test('colorcondition: #rrggbb, #rgb and r,g,b become #rrggbb; names and the rest are left to three.js', () => {
  assert.equal(normalizeHex('#FF8800'), '#ff8800');
  assert.equal(normalizeHex(' #f80 '), '#ff8800');
  assert.equal(normalizeHex('255, 136, 0'), '#ff8800');
  assert.equal(normalizeHex('300,-4,0'), '#ff0000', 'clamped');
  assert.equal(normalizeHex('red'), undefined);
  assert.equal(normalizeHex('1,2'), undefined);
  assert.equal(normalizeHex('#12'), undefined);
  assert.equal(normalizeHex(undefined), undefined);
});
