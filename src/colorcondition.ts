// The colour a colorcondition gives to a state (type3d: color and room). A row has a state, or numeric
// limits (above, below), or a gradient: first an exact state, then the limits in the order written,
// then the gradient. A state that is not a number only has the exact states. Worked out here, without
// three.js and without the page, so that the tests run in Node.

// The points of a gradient as the sensor maps have them (maps.ts): a value and its colour #rrggbb. As
// the other modules tested in Node, this one imports nothing: the card gives it colorAt() of maps.ts.
export type Stops = [number, string][];
export type Mix = (stops: Stops, value: number) => string;

export interface ColorChoice {
  color: string; // as written in the row (#rrggbb, a name, r,g,b), or #rrggbb from a gradient
  glow?: unknown; // the glow of the row, as written
}

const isRow = (value: unknown): value is { [key: string]: any } =>
  !!value && typeof value === 'object' && !Array.isArray(value);

// A finite number from a number or a numeric text; NaN from anything else ('' is not 0).
function num(value: unknown): number {
  if (typeof value === 'number') return isFinite(value) ? value : NaN;
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value);
    return isFinite(n) ? n : NaN;
  }
  return NaN;
}

// #rrggbb, #rgb or r,g,b (0 to 255) as #rrggbb; undefined for anything else (a name: see colorHex of
// lamps.ts, which asks three.js).
export function normalizeHex(color: unknown): string | undefined {
  if (typeof color !== 'string') return undefined;
  const text = color.trim();
  let match = /^#([0-9a-f]{6})$/i.exec(text);
  if (match) return '#' + match[1].toLowerCase();
  match = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/i.exec(text);
  if (match) return ('#' + match[1] + match[1] + match[2] + match[2] + match[3] + match[3]).toLowerCase();
  const parts = text.split(',');
  if (parts.length === 3 && parts.every((p) => p.trim() !== '' && isFinite(Number(p)))) {
    return (
      '#' +
      parts
        .map((p) =>
          Math.max(0, Math.min(255, Math.round(Number(p))))
            .toString(16)
            .padStart(2, '0'),
        )
        .join('')
    );
  }
  return undefined;
}

const hasLimits = (row: { [key: string]: any }): boolean => !isNaN(num(row.above)) || !isNaN(num(row.below));
const hasGradient = (row: { [key: string]: any }): boolean => Array.isArray(row.gradient);

// A row for an exact state: it has a state (an empty one only when the row has nothing else).
const isState = (row: { [key: string]: any }): boolean =>
  row.state !== undefined && row.state !== null && (row.state !== '' || (!hasLimits(row) && !hasGradient(row)));

// The points of a gradient as stops, from the lowest value: { value, color } or [value, color]; the
// ones without a number or a colour are left out. At least two are needed.
export function gradientStops(gradient: unknown, toHex: (color: string) => string | undefined): Stops | undefined {
  if (!Array.isArray(gradient)) return undefined;
  const stops: Stops = [];
  gradient.forEach((point: any) => {
    const [value, color] = Array.isArray(point) ? point : isRow(point) ? [point.value, point.color] : [];
    const n = num(value);
    const hex = typeof color === 'string' ? toHex(color) : undefined;
    if (!isNaN(n) && hex) stops.push([n, hex]);
  });
  stops.sort((a, b) => a[0] - b[0]);
  return stops.length >= 2 ? stops : undefined;
}

// The colour for a state out of the rows of colorcondition (a list, or the object of rows the card has
// always read): undefined when no row gives one.
//  1. the first row whose state is the state (as before: ==, so 22 and '22' are the same);
//  2. the first row whose limits hold, strictly like numeric_state of Home Assistant: above (the state
//     over it), below (under it), both (between them);
//  3. the first gradient with two points or more: the colour between the points around the value, the
//     ends beyond the first and the last.
// mix is colorAt() of maps.ts, the colour of a value among stops; toHex turns the colour of a gradient
// point into #rrggbb.
export function chooseColor(
  conditions: unknown,
  state: unknown,
  mix: Mix,
  toHex: (color: string) => string | undefined = normalizeHex,
): ColorChoice | undefined {
  const rows = (Array.isArray(conditions) ? conditions : isRow(conditions) ? Object.values(conditions) : []).filter(
    isRow,
  );
  const exact = rows.find((row) => isState(row) && state == row.state);
  if (exact) return { color: exact.color, glow: exact.glow };
  const value = num(state);
  if (isNaN(value)) return undefined;
  const limited = rows.find((row) => {
    if (isState(row) || !hasLimits(row)) return false;
    const above = num(row.above);
    const below = num(row.below);
    return (isNaN(above) || value > above) && (isNaN(below) || value < below);
  });
  if (limited) return { color: limited.color, glow: limited.glow };
  for (const row of rows) {
    if (isState(row) || !hasGradient(row)) continue;
    const stops = gradientStops(row.gradient, toHex);
    if (stops) return { color: mix(stops, value), glow: row.glow };
  }
  return undefined;
}
