// What the shiny materials mirror with reflections: yes, and how much (light-extras.ts). This module reads
// nothing of the card, for the unit tests.

const STANDARD_LEVEL = 0.6; // of the surroundings on a standard material (a GLB model)
const PHONG_MOST = 0.16; // of the surroundings on the shiniest Phong material (an OBJ model), over its own colour
const GLASS_LEAST = 0.12; // on glass, however dull the file says it is
const MIN_SHARE = 0.015; // a reflection weaker than this isn't worth a texture

const smoothstep = (x: number, min: number, max: number): number => {
  const t = Math.min(1, Math.max(0, (x - min) / (max - min)));
  return t * t * (3 - 2 * t);
};

// How much a material mirrors, from 0 (nothing) to 1. Phong (OBJ models): from its specular colour and how
// sharp its highlights are, as Sweet Home 3D writes the shininess of a texture; glass mirrors anyway.
// Standard (GLB models): what is smooth or metal, whole, as the material itself knows how much.
export function shine(material: any): number {
  if (material.envMap || material.userData?.f3dMatt) return 0; // its own, or not a thing of the house (a room)
  const glass = material.transparent && material.opacity > 0 && material.opacity < 0.9;
  if (material.isMeshStandardMaterial) {
    return glass || material.metalness >= 0.3 || material.roughness < 0.6 ? STANDARD_LEVEL : 0;
  }
  if (!material.isMeshPhongMaterial) return 0;
  const { r, g, b } = material.specular;
  const share = PHONG_MOST * Math.pow(Math.max(r, g, b), 1 / 2.2) * Math.min(1, material.shininess / 60);
  const most = glass ? Math.max(share, GLASS_LEAST) : share;
  return most < MIN_SHARE ? 0 : Math.min(most, PHONG_MOST);
}

// The surroundings seen in a direction (x, y up, z, of length 1), from 0 to 255.
export function surroundings(x: number, y: number, z: number): [number, number, number] {
  const near = 1 - Math.abs(y); // 1 at the horizon, 0 straight up or down
  const tint = y >= 0 ? [0.14, 0.16, 0.19] : [0.12, 0.1, 0.09];
  // Four windows, one on each side, with a soft edge.
  const side = Math.min(Math.abs(x), Math.abs(z)) / Math.max(Math.abs(x), Math.abs(z), 1e-6);
  const window = smoothstep(y, 0.3, 0.4) * (1 - smoothstep(y, 0.62, 0.72)) * (1 - smoothstep(side, 0.16, 0.3));
  return tint.map((c) => {
    const wall = c + 0.25 * near * near;
    return Math.round(255 * (wall + (1 - wall) * window));
  }) as [number, number, number];
}
