import { optimize } from 'svgo';
import type { ImagePadding, FillMethod } from '../../entities/image/model/types';

const TARGET_WIDTH = 178;
const TARGET_HEIGHT = 82;
const TARGET_COLOR = '#565B63';
const TWO_TONE_OPACITY = 0.15;
const DARK_BACKING_CLEAR_LUMA = 0.2;
const DARK_BACKING_KEEP_LUMA = 0.55;
const DARK_BACKING_MIN_LIGHT_SHARE = 0.25;

const SKIP_TAGS = new Set([
  'defs',
  'clipPath',
  'mask',
  'pattern',
  'linearGradient',
  'radialGradient',
  'filter',
]);

const SHAPE_TAGS = new Set([
  'rect',
  'path',
  'polygon',
  'polyline',
  'circle',
  'ellipse',
  'line',
  'use',
  'image',
]);

let maskIdCounter = 0;

// --- Brand-color recolor -----------------------------------------------------
// Background removal decides what is empty. Recoloring must preserve every
// remaining pixel, including white lettering enclosed by a darker outline.
const BRAND_RGB = hexToRgb(TARGET_COLOR);

function recolorToBrandPalette(imageData: ImageData, removeDarkBacking = false): void {
  const { data } = imageData;
  const lightness = (i: number) => (0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2]) / 255;
  if (removeDarkBacking) {
    // Only key dark backing when there is substantial light/coloured artwork
    // to keep. An entirely dark logo on a checkerboard must survive unchanged.
    let opaque = 0, light = 0;
    for (let i = 0; i < data.length; i += 4) {
      if (data[i + 3] < ALPHA_OPAQUE) continue;
      opaque++;
      if (lightness(i) >= DARK_BACKING_KEEP_LUMA) light++;
    }
    removeDarkBacking = opaque > 0 && light / opaque >= DARK_BACKING_MIN_LIGHT_SHARE;
  }
  for (let i = 0; i < data.length; i += 4) {
    if (data[i + 3] === 0) continue;
    if (removeDarkBacking) {
      // Dark outlines/backplates become empty space, not a pale grey panel.
      const coverage = Math.max(0, Math.min(1,
        (lightness(i) - DARK_BACKING_CLEAR_LUMA) / (DARK_BACKING_KEEP_LUMA - DARK_BACKING_CLEAR_LUMA),
      ));
      data[i + 3] = Math.round(data[i + 3] * coverage);
    }
    data[i] = BRAND_RGB[0];
    data[i + 1] = BRAND_RGB[1];
    data[i + 2] = BRAND_RGB[2];
  }
}

// --- Background removal ------------------------------------------------------
// Raster logos often arrive sitting on a solid card/background (a white box, a
// coloured panel, …). We key that background out so the exported asset is
// transparent instead of a filled rectangle. Detection is deliberately
// conservative: the image border must contain a uniform colour or a repeating
// grey checkerboard. Busy / full-bleed artwork and logos that are already
// transparent are left untouched. Solid-background removal is colour-distance based
// (global, not a flood fill from the edge) so the enclosed holes inside letters
// become transparent too, with a feathered band so anti-aliased edges stay soft.

const BG_KEY_LOW = 26; // pixels within this RGB distance of the bg are fully cleared
const BG_KEY_HIGH = 64; // beyond this they are fully kept; the band between is feathered
const BG_BORDER_TOL = 42; // a ring pixel counts as "background-coloured" within this
const BG_BORDER_MATCH = 0.85; // share of opaque ring pixels that must agree on the colour
const BG_BORDER_OPAQUE = 0.5; // share of the ring that must be opaque to bother looking
const BG_WHITE_BORDER_MATCH = 0.65; // relaxed only when all four corners are white
const BG_MIN_FOREGROUND = 0.004; // need at least this share of content unlike the bg, else
                                 // the "background" IS the subject (a solid icon) — leave it

const ALPHA_OPAQUE = 128;
const CHECKER_MIN_CONTRAST = 30;
const CHECKER_MAX_CONTRAST = 110;
const CHECKER_MIN_COLOUR_SHARE = 0.2;
const CHECKER_MIN_AGREEMENT = 0.75;
const CHECKER_MAX_CELL = 64;
const BADGE_FRAME_RATIO = 0.035;
const BADGE_MIN_REGION_SHARE = 0.0004;
const BADGE_MAX_REGIONS = 4096;
const BADGE_MAX_ASPECT = 2;
const BADGE_MIN_COVERAGE = 0.35;
const BADGE_MAX_DARK_CHANNEL = 190;
const BADGE_CORNER_ALPHA = 220;
const BADGE_CHROMA = 40;

interface ColourRegion {
  start: number;
  size: number;
  rgb: [number, number, number];
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  parent: number;
}

const isChromatic = (rgb: number[]) => Math.max(...rgb) - Math.min(...rgb) > BADGE_CHROMA;

// Recolouring neighbouring fills identically hides inset marks. Recognise
// enclosed colour regions on transparent badges before removing their backing.
// Two layers become a filled badge with a knockout mark (G); three layers keep
// the outer silhouette as a frame, then alternate artwork and holes (house).
function preserveRasterBadgeDetails(imageData: ImageData): boolean {
  const { data, width, height } = imageData;
  const n = width * height;
  const labels = new Int32Array(n).fill(-1);
  const queue = new Int32Array(n);
  const regions: ColourRegion[] = [];
  const neighbours = (p: number, visit: (q: number) => void) => {
    if (p % width > 0) visit(p - 1);
    if (p % width + 1 < width) visit(p + 1);
    if (p >= width) visit(p - width);
    if (p + width < n) visit(p + width);
  };
  for (let start = 0; start < n; start++) {
    if (labels[start] !== -1 || data[start * 4 + 3] < ALPHA_OPAQUE) continue;
    // Busy photos/gradients are not flat-colour badges.
    if (regions.length === BADGE_MAX_REGIONS) return false;
    const rgb: [number, number, number] = [data[start * 4], data[start * 4 + 1], data[start * 4 + 2]];
    const id = regions.length;
    const region: ColourRegion = { start, size: 0, rgb, minX: width, minY: height, maxX: -1, maxY: -1, parent: -1 };
    let sumR = 0, sumG = 0, sumB = 0;
    let head = 0, tail = 0;
    const visit = (p: number) => {
      const i = p * 4;
      if (labels[p] !== -1 || data[i + 3] < ALPHA_OPAQUE ||
          colorDist(data[i], data[i + 1], data[i + 2], ...rgb) > BG_BORDER_TOL) return;
      labels[p] = id;
      queue[tail++] = p;
    };
    visit(start);
    while (head < tail) {
      const p = queue[head++];
      sumR += data[p * 4]; sumG += data[p * 4 + 1]; sumB += data[p * 4 + 2];
      const x = p % width, y = Math.floor(p / width);
      region.minX = Math.min(region.minX, x);
      region.maxX = Math.max(region.maxX, x);
      region.minY = Math.min(region.minY, y);
      region.maxY = Math.max(region.maxY, y);
      neighbours(p, visit);
    }
    region.size = tail;
    region.rgb = [sumR / tail, sumG / tail, sumB / tail];
    regions.push(region);
  }
  const significant = regions.map((_, id) => id).filter((id) => regions[id].size >= Math.max(12, n * BADGE_MIN_REGION_SHARE));
  const visited = new Uint32Array(n);
  let pass = 0;
  // BBox containment alone is insufficient: an open C-shaped mark must not
  // turn a nearby, disconnected letter into a hole. Verify actual enclosure.
  const encloses = (outer: number, inner: number) => {
    const a = regions[outer], b = regions[inner];
    if (b.minX <= a.minX || b.maxX >= a.maxX || b.minY <= a.minY || b.maxY >= a.maxY) return false;
    pass++;
    let head = 0, tail = 0, escaped = false;
    const visit = (p: number) => {
      if (visited[p] === pass || labels[p] === outer) return;
      visited[p] = pass;
      const x = p % width, y = Math.floor(p / width);
      if (x <= a.minX || x >= a.maxX || y <= a.minY || y >= a.maxY) { escaped = true; return; }
      queue[tail++] = p;
    };
    visit(b.start);
    while (head < tail && !escaped) neighbours(queue[head++], visit);
    return !escaped;
  };
  for (const id of significant) {
    const parents = significant.filter((other) => other !== id && encloses(other, id));
    parents.sort((a, b) => {
      const area = (r: ColourRegion) => (r.maxX - r.minX + 1) * (r.maxY - r.minY + 1);
      return area(regions[a]) - area(regions[b]);
    });
    regions[id].parent = parents[0] ?? -1;
  }
  let changed = false;
  for (const rootId of significant) {
    const root = regions[rootId];
    if (root.parent !== -1 || Math.max(...root.rgb) > BADGE_MAX_DARK_CHANNEL) continue;
    const bw = root.maxX - root.minX + 1, bh = root.maxY - root.minY + 1;
    if (bw / bh < 1 / BADGE_MAX_ASPECT || bw / bh > BADGE_MAX_ASPECT || root.size / (bw * bh) < BADGE_MIN_COVERAGE) continue;
    // A flat rectangular full-canvas background is still a background. Badges
    // have transparent corners around their rounded/curved outer silhouette.
    if ([root.minY * width + root.minX, root.minY * width + root.maxX,
      root.maxY * width + root.minX, root.maxY * width + root.maxX]
      .some((p) => data[p * 4 + 3] > BADGE_CORNER_ALPHA)) continue;
    const children = significant.filter((id) => regions[id].parent === rootId);
    if (!children.some((id) => isChromatic(regions[id].rgb) || isChromatic(root.rgb))) continue;
    const levels = new Map<number, number>([[rootId, 0]]);
    for (let depth = 1; depth <= significant.length; depth++) {
      const layer = significant.filter((id) => levels.get(regions[id].parent) === depth - 1);
      if (!layer.length) break;
      layer.forEach((id) => levels.set(id, depth));
    }
    const framed = [...levels.values()].some((depth) => depth >= 2);
    const stroke = Math.max(1, Math.min(bw, bh) * BADGE_FRAME_RATIO);
    // Distance from the original alpha silhouette, before cutting internal
    // regions, gives an inset outline that follows the original rounded corners.
    const distance = new Float32Array(n);
    if (framed) {
      for (let p = 0; p < n; p++) distance[p] = data[p * 4 + 3] >= ALPHA_OPAQUE ? n : 0;
      for (let p = 0; p < n; p++) {
        const x = p % width;
        distance[p] = Math.min(distance[p], x === 0 || p < width ? 1 : n,
          x > 0 ? distance[p - 1] + 1 : n, p >= width ? distance[p - width] + 1 : n,
          x > 0 && p >= width ? distance[p - width - 1] + Math.SQRT2 : n,
          x + 1 < width && p >= width ? distance[p - width + 1] + Math.SQRT2 : n);
      }
      for (let p = n - 1; p >= 0; p--) {
        const x = p % width;
        distance[p] = Math.min(distance[p], x === width - 1 || p >= n - width ? 1 : n,
          x + 1 < width ? distance[p + 1] + 1 : n, p + width < n ? distance[p + width] + 1 : n,
          x > 0 && p + width < n ? distance[p + width - 1] + Math.SQRT2 : n,
          x + 1 < width && p + width < n ? distance[p + width + 1] + Math.SQRT2 : n);
      }
    }
    const palette = [...levels.keys()];
    for (let y = root.minY; y <= root.maxY; y++) {
      for (let x = root.minX; x <= root.maxX; x++) {
        const p = y * width + x, i = p * 4;
        if (data[i + 3] === 0) continue;
        let id = labels[p];
        if (!levels.has(id)) {
          // Classify small anti-alias bands with the nearest significant fill.
          id = palette.reduce((best, candidate) =>
            colorDist(data[i], data[i + 1], data[i + 2], ...regions[candidate].rgb) <
            colorDist(data[i], data[i + 1], data[i + 2], ...regions[best].rgb) ? candidate : best);
        }
        const depth = levels.get(id)!;
        if (depth === 0 && framed) {
          data[i + 3] = Math.round(data[i + 3] * Math.max(0, Math.min(1, stroke + 0.5 - distance[p])));
        } else if (depth % 2 === (framed ? 0 : 1)) {
          const parent = regions[regions[id].parent];
          if (!parent) continue;
          const d = colorDist(data[i], data[i + 1], data[i + 2], ...regions[id].rgb);
          const contrast = colorDist(...parent.rgb, ...regions[id].rgb);
          data[i + 3] = Math.round(data[i + 3] * Math.max(0, Math.min(1, (d - BG_KEY_LOW) / (contrast - BG_KEY_LOW))));
        }
      }
    }
    changed = true;
  }
  return changed;
}

function colorDist(
  r1: number, g1: number, b1: number,
  r2: number, g2: number, b2: number,
): number {
  const dr = r1 - r2, dg = g1 - g2, db = b1 - b2;
  return Math.sqrt(dr * dr + dg * dg + db * db);
}

// Some PNGs contain an opaque, baked-in transparency checkerboard. Require two
// neutral colours AND a repeating alternation on both axes before removing it.
// Flood from the exterior so similar greys inside the artwork survive.
function removeCheckerboardBackground(
  imageData: ImageData,
  ringPixels: number[],
  bounds: { minX: number; minY: number; maxX: number; maxY: number },
): boolean {
  const { data, width, height } = imageData;
  const { minX, minY, maxX, maxY } = bounds;
  const brightness = (i: number) => (data[i] + data[i + 1] + data[i + 2]) / 3;
  const sorted = ringPixels.map(brightness).sort((a, b) => a - b);
  let dark = sorted[Math.floor(sorted.length * 0.25)];
  let light = sorted[Math.floor(sorted.length * 0.75)];
  if (light - dark < CHECKER_MIN_CONTRAST) return false;

  let darkCount = 0;
  for (let pass = 0; pass < 6; pass++) {
    let darkSum = 0, lightSum = 0;
    darkCount = 0;
    for (const i of ringPixels) {
      const value = brightness(i);
      if (Math.abs(value - dark) < Math.abs(value - light)) {
        darkSum += value;
        darkCount++;
      } else {
        lightSum += value;
      }
    }
    if (darkCount === 0 || darkCount === ringPixels.length) return false;
    dark = darkSum / darkCount;
    light = lightSum / (ringPixels.length - darkCount);
  }
  if (darkCount / ringPixels.length < CHECKER_MIN_COLOUR_SHARE ||
      darkCount / ringPixels.length > 1 - CHECKER_MIN_COLOUR_SHARE ||
      light - dark < CHECKER_MIN_CONTRAST || light - dark > CHECKER_MAX_CONTRAST) return false;

  const distance = (i: number) => Math.min(
    colorDist(data[i], data[i + 1], data[i + 2], dark, dark, dark),
    colorDist(data[i], data[i + 1], data[i + 2], light, light, light),
  );
  const match = ringPixels.filter((i) => distance(i) <= BG_BORDER_TOL).length;
  if (match / ringPixels.length < BG_BORDER_MATCH) return false;

  const row = Array.from({ length: maxX - minX + 1 }, (_, x) =>
    brightness((minY * width + minX + x) * 4) < (dark + light) / 2);
  const column = Array.from({ length: maxY - minY + 1 }, (_, y) =>
    brightness(((minY + y) * width + minX) * 4) < (dark + light) / 2);
  const repeats = (line: boolean[], shift: number, same: boolean) => {
    let count = 0;
    for (let i = 0; i + shift < line.length; i++) {
      if ((line[i] === line[i + shift]) === same) count++;
    }
    return count / (line.length - shift) >= CHECKER_MIN_AGREEMENT;
  };
  const maxCell = Math.min(CHECKER_MAX_CELL, Math.floor(Math.min(row.length, column.length) / 6));
  let checker = false;
  for (let cell = 2; cell <= maxCell; cell++) {
    if ([row, column].every((line) => repeats(line, cell, false) && repeats(line, 2 * cell, true))) {
      checker = true;
      break;
    }
  }
  if (!checker) return false;

  const visited = new Uint8Array(width * height);
  const queue = new Int32Array(width * height);
  let head = 0, tail = 0;
  const visit = (p: number) => {
    if (visited[p]) return;
    visited[p] = 1;
    if (data[p * 4 + 3] > 8 && distance(p * 4) > BG_KEY_HIGH) return;
    queue[tail++] = p;
    data[p * 4 + 3] = 0;
  };
  for (let x = 0; x < width; x++) {
    visit(x);
    visit((height - 1) * width + x);
  }
  for (let y = 0; y < height; y++) {
    visit(y * width);
    visit(y * width + width - 1);
  }
  while (head < tail) {
    const p = queue[head++];
    const x = p % width;
    if (x > 0) visit(p - 1);
    if (x + 1 < width) visit(p + 1);
    if (p >= width) visit(p - width);
    if (p + width < visited.length) visit(p + width);
  }
  return true;
}

type BackgroundKind = 'none' | 'solid' | 'checkerboard';

function removeBackground(imageData: ImageData): BackgroundKind {
  const { data, width, height } = imageData;
  if (width < 3 || height < 3) return 'none';

  // The artwork rarely fills the whole canvas — exported SVGs clip/inset it, so
  // the real edges are transparent. Find the bounding box of the opaque content
  // (the card/box + logo) and sample the background from inside *that*, not the
  // canvas border.
  let minX = width, minY = height, maxX = -1, maxY = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (data[(y * width + x) * 4 + 3] >= ALPHA_OPAQUE) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX < 0) return 'none'; // nothing opaque
  const bw = maxX - minX + 1, bh = maxY - minY + 1;
  if (bw < 3 || bh < 3) return 'none';

  // A ring just inside the content box — a couple percent thick, but at least a
  // pixel. A genuine background fills this ring with one uniform colour.
  const ring = Math.max(1, Math.round(Math.min(bw, bh) * 0.04));
  const onRing = (x: number, y: number) =>
    x >= minX && x <= maxX && y >= minY && y <= maxY &&
    (x < minX + ring || x > maxX - ring || y < minY + ring || y > maxY - ring);

  // Average colour of the opaque ring pixels — our background estimate.
  let sumR = 0, sumG = 0, sumB = 0, opaque = 0, total = 0;
  const ringPixels: number[] = [];
  for (let y = minY; y <= maxY; y++) {
    for (let x = minX; x <= maxX; x++) {
      if (!onRing(x, y)) continue;
      total++;
      const i = (y * width + x) * 4;
      if (data[i + 3] < ALPHA_OPAQUE) continue;
      opaque++;
      ringPixels.push(i);
      sumR += data[i]; sumG += data[i + 1]; sumB += data[i + 2];
    }
  }
  if (total === 0 || opaque / total < BG_BORDER_OPAQUE) return 'none'; // ring not a solid fill

  if (removeCheckerboardBackground(imageData, ringPixels, { minX, minY, maxX, maxY })) return 'checkerboard';

  let bgR = sumR / opaque, bgG = sumG / opaque, bgB = sumB / opaque;

  // Only proceed if the ring is genuinely uniform (one background colour),
  // otherwise we'd be punching holes in real artwork.
  let match = 0;
  for (let y = minY; y <= maxY; y++) {
    for (let x = minX; x <= maxX; x++) {
      if (!onRing(x, y)) continue;
      const i = (y * width + x) * 4;
      if (data[i + 3] < ALPHA_OPAQUE) continue;
      if (colorDist(data[i], data[i + 1], data[i + 2], bgR, bgG, bgB) <= BG_BORDER_TOL) match++;
    }
  }
  if (match / opaque < BG_BORDER_MATCH) {
    // A badge can touch one edge of an otherwise white canvas. Require all
    // four corners to agree on white before accepting this less uniform ring.
    const corners = [minY * width + minX, minY * width + maxX,
      maxY * width + minX, maxY * width + maxX].map((p) => p * 4);
    if (!corners.every((i) => data[i + 3] >= ALPHA_OPAQUE &&
      Math.min(data[i], data[i + 1], data[i + 2]) >= 245)) return 'none';
    bgR = 255; bgG = 255; bgB = 255;
    if (ringPixels.filter((i) => colorDist(data[i], data[i + 1], data[i + 2], bgR, bgG, bgB) <= BG_BORDER_TOL)
      .length / opaque < BG_WHITE_BORDER_MATCH) return 'none';
  }

  // Guard: make sure there's an actual subject sitting on this background. If
  // almost every opaque pixel matches the ring colour, the "background" is the
  // whole image (e.g. a solid filled icon) — removing it would erase everything.
  let contentOpaque = 0, foreground = 0;
  const n = width * height;
  for (let p = 0; p < n; p++) {
    const i = p * 4;
    if (data[i + 3] < ALPHA_OPAQUE) continue;
    contentOpaque++;
    if (colorDist(data[i], data[i + 1], data[i + 2], bgR, bgG, bgB) >= BG_KEY_HIGH) foreground++;
  }
  if (contentOpaque === 0 || foreground / contentOpaque < BG_MIN_FOREGROUND) return 'none';

  // Clear the background colour wherever it appears (globally, so the holes
  // inside letters go transparent too), feathering the transition band so the
  // logo's anti-aliased edges don't turn jagged.
  const span = BG_KEY_HIGH - BG_KEY_LOW;
  for (let p = 0; p < n; p++) {
    const i = p * 4;
    if (data[i + 3] === 0) continue;
    const d = colorDist(data[i], data[i + 1], data[i + 2], bgR, bgG, bgB);
    if (d <= BG_KEY_LOW) {
      data[i + 3] = 0;
    } else if (d < BG_KEY_HIGH) {
      data[i + 3] = Math.round(data[i + 3] * ((d - BG_KEY_LOW) / span));
    }
  }
  return 'solid';
}

// Padding auto-added (per side) where content sits flush. The card is much
// shorter than it is wide, so the vertical margin is smaller than the horizontal
// one — otherwise a top/bottom-flush logo gets shrunk too much.
const AUTO_PAD_H = 15;
const AUTO_PAD_V = 7;
// Content within this fraction of the card edge counts as "(almost) flush".
const FLUSH_RATIO = 0.06;

// Inspect a file's actual content (non-transparent pixels) and suggest padding:
// if the content runs (almost) edge-to-edge on an axis once fitted into the
// card, add a comfortable margin on that axis so it doesn't touch the border.
export function computeAutoPadding(file: File): Promise<ImagePadding> {
  const none: ImagePadding = { top: 0, right: 0, bottom: 0, left: 0 };
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      const natW = img.naturalWidth || 100;
      const natH = img.naturalHeight || 100;
      const s = Math.min(1, 400 / Math.max(natW, natH)); // cap analysis resolution
      const aw = Math.max(1, Math.round(natW * s));
      const ah = Math.max(1, Math.round(natH * s));

      const canvas = document.createElement('canvas');
      canvas.width = aw;
      canvas.height = ah;
      const ctx = canvas.getContext('2d')!;
      ctx.drawImage(img, 0, 0, aw, ah);
      URL.revokeObjectURL(url);

      let data: Uint8ClampedArray;
      try {
        data = ctx.getImageData(0, 0, aw, ah).data;
      } catch {
        resolve(none);
        return;
      }

      // Tight bounding box of visible pixels.
      let minX = aw, minY = ah, maxX = -1, maxY = -1;
      for (let y = 0; y < ah; y++) {
        for (let x = 0; x < aw; x++) {
          if (data[(y * aw + x) * 4 + 3] > 8) {
            if (x < minX) minX = x;
            if (x > maxX) maxX = x;
            if (y < minY) minY = y;
            if (y > maxY) maxY = y;
          }
        }
      }
      if (maxX < 0) {
        resolve(none); // fully transparent
        return;
      }

      // Fit the frame (same aspect as the source) into the card, then measure
      // the gap between the content and each card edge.
      const scale = Math.min(TARGET_WIDTH / aw, TARGET_HEIGHT / ah);
      const offX = (TARGET_WIDTH - aw * scale) / 2;
      const offY = (TARGET_HEIGHT - ah * scale) / 2;
      const gapLeft = offX + minX * scale;
      const gapRight = TARGET_WIDTH - (offX + (maxX + 1) * scale);
      const gapTop = offY + minY * scale;
      const gapBottom = TARGET_HEIGHT - (offY + (maxY + 1) * scale);

      const hThresh = TARGET_WIDTH * FLUSH_RATIO;
      const vThresh = TARGET_HEIGHT * FLUSH_RATIO;
      const pad: ImagePadding = { top: 0, right: 0, bottom: 0, left: 0 };
      if (gapLeft < hThresh && gapRight < hThresh) {
        pad.left = AUTO_PAD_H;
        pad.right = AUTO_PAD_H;
      }
      if (gapTop < vThresh && gapBottom < vThresh) {
        pad.top = AUTO_PAD_V;
        pad.bottom = AUTO_PAD_V;
      }
      resolve(pad);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      resolve(none);
    };
    img.src = url;
  });
}

function isInsideSkipped(el: Element, root: Element): boolean {
  let node: Element | null = el.parentElement;
  while (node && node !== root) {
    if (SKIP_TAGS.has(node.tagName.toLowerCase())) return true;
    node = node.parentElement;
  }
  return false;
}

function isVisibleCandidate(el: Element, root: Element): boolean {
  if (SKIP_TAGS.has(el.tagName.toLowerCase())) return false;
  if (isInsideSkipped(el, root)) return false;
  return true;
}

function findBackgroundEl(svg: Element): Element | null {
  const all = svg.querySelectorAll('*');
  for (const el of Array.from(all)) {
    if (!isVisibleCandidate(el, svg)) continue;
    if (SHAPE_TAGS.has(el.tagName.toLowerCase())) return el;
  }
  return null;
}

function recolorElement(el: Element, fillColor: string | null, strokeColor: string | null) {
  const fill = el.getAttribute('fill');
  if (fillColor && fill && fill !== 'none' && fill !== 'transparent') {
    el.setAttribute('fill', fillColor);
  }
  const stroke = el.getAttribute('stroke');
  if (strokeColor && stroke && stroke !== 'none' && stroke !== 'transparent') {
    el.setAttribute('stroke', strokeColor);
  }
  const style = el.getAttribute('style');
  if (style) {
    let newStyle = style;
    if (fillColor) {
      newStyle = newStyle.replace(
        /fill\s*:\s*(?!none|transparent)[^;]+/gi,
        `fill: ${fillColor}`,
      );
    }
    if (strokeColor) {
      newStyle = newStyle.replace(
        /stroke\s*:\s*(?!none|transparent)[^;]+/gi,
        `stroke: ${strokeColor}`,
      );
    }
    el.setAttribute('style', newStyle);
  }
}

function recolorAll(svg: Element, fillColor: string | null, strokeColor: string | null) {
  svg.querySelectorAll('*').forEach((el) => {
    if (!isVisibleCandidate(el, svg)) return;
    recolorElement(el, fillColor, strokeColor);
  });
}

function forcePaint(el: Element, fillColor: string, strokeColor: string | null) {
  el.setAttribute('fill', fillColor);
  if (strokeColor && el.getAttribute('stroke') && el.getAttribute('stroke') !== 'none') {
    el.setAttribute('stroke', strokeColor);
  }
  const style = el.getAttribute('style');
  if (style) {
    let newStyle = style.replace(/fill\s*:\s*[^;]+/gi, `fill: ${fillColor}`);
    if (strokeColor) {
      newStyle = newStyle.replace(/stroke\s*:\s*(?!none)[^;]+/gi, `stroke: ${strokeColor}`);
    }
    el.setAttribute('style', newStyle);
  }
}

function fitSvg(svg: Element, pad: ImagePadding): { origW: number; origH: number } {
  const origW = parseFloat(svg.getAttribute('width') || '0') ||
    parseFloat((svg.getAttribute('viewBox') || '').split(/\s+/)[2] || '0') || 100;
  const origH = parseFloat(svg.getAttribute('height') || '0') ||
    parseFloat((svg.getAttribute('viewBox') || '').split(/\s+/)[3] || '0') || 100;

  const innerW = TARGET_WIDTH - pad.left - pad.right;
  const innerH = TARGET_HEIGHT - pad.top - pad.bottom;

  const scale = Math.min(innerW / origW, innerH / origH);
  const fitW = origW * scale;
  const fitH = origH * scale;
  const offsetX = pad.left + (innerW - fitW) / 2;
  const offsetY = pad.top + (innerH - fitH) / 2;

  if (!svg.getAttribute('viewBox')) {
    svg.setAttribute('viewBox', `0 0 ${origW} ${origH}`);
  }

  svg.setAttribute('width', `${fitW}`);
  svg.setAttribute('height', `${fitH}`);
  svg.setAttribute('x', `${offsetX}`);
  svg.setAttribute('y', `${offsetY}`);

  return { origW, origH };
}

function wrapInOuter(innerSvgString: string, extraDefs = '', gAttrs = ''): string {
  const defs = extraDefs ? `<defs>${extraDefs}</defs>` : '';
  const body = gAttrs ? `<g ${gAttrs}>${innerSvgString}</g>` : innerSvgString;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${TARGET_WIDTH}px" height="${TARGET_HEIGHT}px" viewBox="0 0 ${TARGET_WIDTH} ${TARGET_HEIGHT}">${defs}${body}</svg>`;
}

// Keep native SVG geometry: a local luminance mask separates inset marks from
// their panels without removing unrelated lettering elsewhere in the logo.
function preserveVectorBadgeDetails(svg: Element): void {
  const ns = 'http://www.w3.org/2000/svg';
  const matrixAttribute = (m: DOMMatrix | SVGMatrix) => `matrix(${m.a} ${m.b} ${m.c} ${m.d} ${m.e} ${m.f})`;
  const original = Array.from(svg.querySelectorAll('*'));
  const probe = document.importNode(svg, true) as unknown as SVGSVGElement;
  probe.style.position = 'absolute';
  probe.style.visibility = 'hidden';
  probe.style.pointerEvents = 'none';
  document.body.appendChild(probe);
  try {
    const rootMatrix = probe.getCTM();
    if (!rootMatrix) return;
    const shapes = Array.from(probe.querySelectorAll('*')).flatMap((el, index) => {
      if (!(el instanceof SVGGeometryElement) || !isVisibleCandidate(el, probe)) return [];
      const style = getComputedStyle(el);
      const rgb = style.fill.match(/^rgb\(\s*(\d+)[, ]+\s*(\d+)[, ]+\s*(\d+)\s*\)$/)?.slice(1).map(Number);
      const ctm = el.getCTM();
      if (!rgb || !ctm || style.display === 'none' || Number(style.fillOpacity) < 1 || Number(style.opacity) < 1) return [];
      const box = el.getBBox();
      if (box.width <= 0 || box.height <= 0) return [];
      const matrix = rootMatrix.inverse().multiply(ctm);
      const corners = [[box.x, box.y], [box.x + box.width, box.y],
        [box.x, box.y + box.height], [box.x + box.width, box.y + box.height]]
        .map(([x, y]) => new DOMPoint(x, y).matrixTransform(matrix));
      return [{ el, original: original[index], rgb, matrix, parent: -1,
        minX: Math.min(...corners.map((p) => p.x)), maxX: Math.max(...corners.map((p) => p.x)),
        minY: Math.min(...corners.map((p) => p.y)), maxY: Math.max(...corners.map((p) => p.y)) }];
    });
    for (let i = 0; i < shapes.length; i++) {
      const b = shapes[i];
      for (let j = i - 1; j >= 0; j--) {
        const a = shapes[j];
        if (b.minX <= a.minX || b.maxX >= a.maxX || b.minY <= a.minY || b.maxY >= a.maxY ||
            colorDist(...a.rgb as [number, number, number], ...b.rgb as [number, number, number]) < BG_KEY_HIGH) continue;
        const inverse = a.matrix.inverse();
        if (![[b.minX, b.minY], [b.maxX, b.minY], [b.minX, b.maxY], [b.maxX, b.maxY]]
          .every(([x, y]) => a.el.isPointInFill(new DOMPoint(x, y).matrixTransform(inverse)))) continue;
        b.parent = j;
        break;
      }
    }
    const defs = document.createElementNS(ns, 'defs');
    for (let i = 0; i < shapes.length; i++) {
      const root = shapes[i];
      if (root.parent !== -1 || !['rect', 'circle', 'ellipse'].includes(root.el.localName) ||
          !shapes.some((child) => child.parent === i && (isChromatic(root.rgb) || isChromatic(child.rgb)))) continue;
      const levels = new Map<number, number>([[i, 0]]);
      for (let j = i + 1; j < shapes.length; j++) {
        const parentDepth = levels.get(shapes[j].parent);
        if (parentDepth !== undefined) levels.set(j, parentDepth + 1);
      }
      const framed = [...levels.values()].some((depth) => depth >= 2);
      const mask = document.createElementNS(ns, 'mask');
      const id = `badge-${++maskIdCounter}`;
      mask.setAttribute('id', id);
      mask.setAttribute('maskUnits', 'userSpaceOnUse');
      const bounds = { x: root.minX, y: root.minY, width: root.maxX - root.minX, height: root.maxY - root.minY };
      for (const [key, value] of Object.entries(bounds)) mask.setAttribute(key, `${value}`);
      for (const [j, depth] of levels) {
        const shape = shapes[j];
        const clone = shape.original.cloneNode(true) as Element;
        clone.removeAttribute('id');
        clone.setAttribute('transform', matrixAttribute(shape.matrix));
        const paint = depth % 2 === (framed ? 1 : 0) ? 'white' : 'black';
        forcePaint(clone, paint, paint);
        if (depth === 0 && framed) {
          clone.setAttribute('fill', 'none');
          clone.setAttribute('stroke', 'white');
          clone.setAttribute('stroke-width', `${2 * Math.min(bounds.width, bounds.height) * BADGE_FRAME_RATIO / Math.hypot(shape.matrix.a, shape.matrix.b)}`);
          clone.removeAttribute('style');
        }
        mask.appendChild(clone);
        if (depth > 0) shape.original.remove();
      }
      defs.appendChild(mask);
      const panel = document.createElementNS(ns, 'rect');
      for (const [key, value] of Object.entries(bounds)) panel.setAttribute(key, `${value}`);
      panel.setAttribute('fill', TARGET_COLOR);
      panel.setAttribute('mask', `url(#${id})`);
      // The mask and replacement panel use the SVG root's coordinate system.
      const parent = root.original.parentElement!;
      const parentProbe = root.el.parentElement as unknown as SVGGraphicsElement;
      const parentCtm = parentProbe.getCTM();
      if (parentCtm) panel.setAttribute('transform', matrixAttribute(rootMatrix.inverse().multiply(parentCtm).inverse()));
      parent.replaceChild(panel, root.original);
    }
    if (defs.childElementCount) svg.insertBefore(defs, svg.firstChild);
  } finally {
    probe.remove();
  }
}

function applyDefault(svg: Element): string {
  preserveVectorBadgeDetails(svg);
  recolorAll(svg, TARGET_COLOR, TARGET_COLOR);

  const hasVisibleFill = Array.from(svg.querySelectorAll('*')).some(
    (el) => isVisibleCandidate(el, svg) && el.getAttribute('fill'),
  );
  if (!hasVisibleFill) {
    svg.setAttribute('fill', TARGET_COLOR);
  }
  return new XMLSerializer().serializeToString(svg);
}

function applyForeground(svg: Element): string {
  const bg = findBackgroundEl(svg);
  if (bg && bg.parentElement) {
    bg.parentElement.removeChild(bg);
  }
  return applyDefault(svg);
}

function applyTwoTone(svg: Element): string {
  const bg = findBackgroundEl(svg);
  recolorAll(svg, TARGET_COLOR, TARGET_COLOR);

  const hasVisibleFill = Array.from(svg.querySelectorAll('*')).some(
    (el) => isVisibleCandidate(el, svg) && el.getAttribute('fill'),
  );
  if (!hasVisibleFill) {
    svg.setAttribute('fill', TARGET_COLOR);
  }

  if (bg) {
    forcePaint(bg, TARGET_COLOR, bg.getAttribute('stroke') ? TARGET_COLOR : null);
    bg.setAttribute('fill-opacity', String(TWO_TONE_OPACITY));
    if (bg.getAttribute('stroke') && bg.getAttribute('stroke') !== 'none') {
      bg.setAttribute('stroke-opacity', String(TWO_TONE_OPACITY));
    }
  }
  return new XMLSerializer().serializeToString(svg);
}

function applyCutout(svg: Element): { inner: string; defs: string; gAttrs: string } | null {
  const bg = findBackgroundEl(svg);
  if (!bg) return null;

  const BG_MARKER = 'data-fill-bg-role';
  bg.setAttribute(BG_MARKER, '1');

  const maskSvg = svg.cloneNode(true) as Element;

  maskSvg.querySelectorAll('*').forEach((el) => {
    if (!isVisibleCandidate(el, maskSvg)) return;
    forcePaint(el, 'black', el.getAttribute('stroke') ? 'black' : null);
  });
  const bgInMask = maskSvg.querySelector(`[${BG_MARKER}]`);
  if (bgInMask) {
    forcePaint(bgInMask, 'white', bgInMask.getAttribute('stroke') ? 'white' : null);
    bgInMask.removeAttribute(BG_MARKER);
  }

  bg.removeAttribute(BG_MARKER);

  recolorAll(svg, TARGET_COLOR, TARGET_COLOR);
  const hasVisibleFill = Array.from(svg.querySelectorAll('*')).some(
    (el) => isVisibleCandidate(el, svg) && el.getAttribute('fill'),
  );
  if (!hasVisibleFill) {
    svg.setAttribute('fill', TARGET_COLOR);
  }

  const maskId = `cutout-${++maskIdCounter}`;
  const serializer = new XMLSerializer();
  const maskContent = serializer.serializeToString(maskSvg);
  const paintedInner = serializer.serializeToString(svg);

  const maskEl = `<mask id="${maskId}" maskUnits="userSpaceOnUse" x="0" y="0" width="${TARGET_WIDTH}" height="${TARGET_HEIGHT}"><rect x="0" y="0" width="${TARGET_WIDTH}" height="${TARGET_HEIGHT}" fill="black"/>${maskContent}</mask>`;

  return { inner: paintedInner, defs: maskEl, gAttrs: `mask="url(#${maskId})"` };
}

// <foreignObject> taints a canvas in Chromium even when drawn from a same-origin
// blob, which makes the later WebP export (canvas.toBlob) throw a SecurityError.
// Non-data hrefs (external URLs, blob:) never load in <img> context anyway, so
// dropping them loses nothing visible.
function sanitizeSvgForCanvas(svg: Element): void {
  svg.querySelectorAll('foreignObject, script').forEach((el) => el.remove());
  svg.querySelectorAll('image, use').forEach((el) => {
    const href =
      el.getAttribute('href') ||
      el.getAttributeNS('http://www.w3.org/1999/xlink', 'href') ||
      '';
    if (href && !href.startsWith('#') && !href.startsWith('data:')) el.remove();
  });
}

// Colors declared in <style> blocks (`.cls-1 { fill: #fff }`) are invisible to
// the attribute-based recolor pass, and a class rule outranks any fill/stroke
// presentation attribute we set later — so the artwork stays its original
// color. Inline those declarations onto the matching elements (existing inline
// styles keep priority) and drop the <style> blocks.
function inlineStyleElements(svg: Element): void {
  const styleEls = Array.from(svg.querySelectorAll('style'));
  if (styleEls.length === 0) return;

  const collected = new Map<Element, Map<string, string>>();
  for (const styleEl of styleEls) {
    const css = (styleEl.textContent || '').replace(/\/\*[\s\S]*?\*\//g, '');
    const ruleRe = /([^{}]+)\{([^{}]*)\}/g;
    let m: RegExpExecArray | null;
    while ((m = ruleRe.exec(css))) {
      const selector = m[1].trim();
      if (!selector || selector.startsWith('@')) continue;
      let targets: NodeListOf<Element>;
      try {
        targets = svg.querySelectorAll(selector);
      } catch {
        continue;
      }
      const declarations = m[2];
      targets.forEach((el) => {
        let props = collected.get(el);
        if (!props) collected.set(el, (props = new Map()));
        for (const decl of declarations.split(';')) {
          const colon = decl.indexOf(':');
          if (colon === -1) continue;
          const prop = decl.slice(0, colon).trim();
          const value = decl.slice(colon + 1).trim();
          if (prop && value) props.set(prop, value);
        }
      });
    }
    styleEl.remove();
  }

  collected.forEach((props, el) => {
    const fromCss = Array.from(props, ([p, v]) => `${p}: ${v}`).join('; ');
    const existing = el.getAttribute('style');
    // Existing inline declarations go last so they win over the class rules,
    // matching CSS priority.
    el.setAttribute('style', existing ? `${fromCss}; ${existing}` : fromCss);
  });
}

function svgStringToMonochrome(svgText: string, pad: ImagePadding, fillMethod: FillMethod): string {
  const parser = new DOMParser();
  const doc = parser.parseFromString(svgText, 'image/svg+xml');
  const svg = doc.documentElement;

  inlineStyleElements(svg);
  sanitizeSvgForCanvas(svg);
  fitSvg(svg, pad);

  if (fillMethod === 'cutout') {
    const result = applyCutout(svg);
    if (result) {
      return wrapInOuter(result.inner, result.defs, result.gAttrs);
    }
    // Fallback: no background detected, behave like default
  }

  let inner: string;
  if (fillMethod === 'foreground') {
    inner = applyForeground(svg);
  } else if (fillMethod === 'two-tone') {
    inner = applyTwoTone(svg);
  } else {
    inner = applyDefault(svg);
  }
  return wrapInOuter(inner);
}

function fmt(n: number): string {
  return `${Math.round(n * 1000) / 1000}`;
}

function hexToRgb(hex: string): [number, number, number] {
  const h = hex.replace('#', '');
  return [
    parseInt(h.slice(0, 2), 16),
    parseInt(h.slice(2, 4), 16),
    parseInt(h.slice(4, 6), 16),
  ];
}

// At least this many rendered pixels per fitted user-unit — matches a 4x retina
// WebP export, so even small sources stay crisp.
const MIN_RENDER_SCALE = 4;
// Hard cap on the rendered raster's longest edge, to bound memory.
const MAX_RENDER_DIM = 2400;

function rasterToMonochromeSvg(
  imageUrl: string,
  pad: ImagePadding,
  intrinsicSize?: { w: number; h: number },
  nativePx?: { w: number; h: number },
): Promise<string> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      const innerW = TARGET_WIDTH - pad.left - pad.right;
      const innerH = TARGET_HEIGHT - pad.top - pad.bottom;

      const srcW = intrinsicSize?.w || img.naturalWidth;
      const srcH = intrinsicSize?.h || img.naturalHeight;

      const fitScale = Math.min(innerW / srcW, innerH / srcH);
      const fitW = srcW * fitScale;
      const fitH = srcH * fitScale;
      const offsetX = pad.left + (innerW - fitW) / 2;
      const offsetY = pad.top + (innerH - fitH) / 2;

      // Render at the source's own resolution where we can: an SVG that embeds a
      // 1383px raster shouldn't be squashed to 712px just because it's fitted
      // into a small box. Take the larger of the retina floor and the source's
      // native pixel density, capped so we never blow up memory.
      const nativeW = nativePx?.w || img.naturalWidth || fitW;
      const nativeH = nativePx?.h || img.naturalHeight || fitH;
      const nativeScale = Math.max(nativeW / fitW, nativeH / fitH);
      const renderScale = Math.min(
        Math.max(MIN_RENDER_SCALE, nativeScale),
        MAX_RENDER_DIM / Math.max(fitW, fitH),
      );

      const canvasW = Math.max(1, Math.round(fitW * renderScale));
      const canvasH = Math.max(1, Math.round(fitH * renderScale));

      const canvas = document.createElement('canvas');
      canvas.width = canvasW;
      canvas.height = canvasH;
      const ctx = canvas.getContext('2d')!;
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';

      ctx.drawImage(img, 0, 0, canvasW, canvasH);

      // Drop a solid background (white card, coloured panel, …) so the export is
      // transparent, then recolor what remains to the brand palette, keeping
      // alpha so edges stay smooth.
      const imageData = ctx.getImageData(0, 0, canvasW, canvasH);
      // Preserve inset coloured marks before background keying can erase the
      // rounded badge itself. Retry after keying for badges on a flat backdrop.
      const badge = preserveRasterBadgeDetails(imageData);
      const background = badge ? 'none' : removeBackground(imageData);
      if (!badge && background === 'solid') preserveRasterBadgeDetails(imageData);
      recolorToBrandPalette(imageData, background === 'checkerboard');
      ctx.putImageData(imageData, 0, 0);

      const dataUrl = canvas.toDataURL('image/png');
      const svg =
        `<svg xmlns="http://www.w3.org/2000/svg" width="${TARGET_WIDTH}px" height="${TARGET_HEIGHT}px" viewBox="0 0 ${TARGET_WIDTH} ${TARGET_HEIGHT}">` +
        `<image x="${fmt(offsetX)}" y="${fmt(offsetY)}" width="${fmt(fitW)}" height="${fmt(fitH)}" preserveAspectRatio="none" href="${dataUrl}"/>` +
        `</svg>`;
      resolve(svg);
    };
    img.onerror = () => reject(new Error('Failed to load image'));
    img.src = imageUrl;
  });
}

function minifySvg(svgString: string): string {
  const result = optimize(svgString, {
    multipass: true,
    plugins: [
      {
        name: 'preset-default',
        params: {
          overrides: {
            removeViewBox: false,
          },
        },
      } as never,
      'removeXMLNS',
      'sortAttrs',
    ],
  });
  return result.data.replace('<svg', '<svg xmlns="http://www.w3.org/2000/svg"');
}

function svgHasEmbeddedRaster(svgText: string): boolean {
  const parser = new DOMParser();
  const doc = parser.parseFromString(svgText, 'image/svg+xml');
  const images = doc.documentElement.getElementsByTagName('image');
  for (let i = 0; i < images.length; i++) {
    const href =
      images[i].getAttribute('href') ||
      images[i].getAttributeNS('http://www.w3.org/1999/xlink', 'href') ||
      '';
    if (/^data:image\/[^;]+;base64,/i.test(href)) return true;
  }
  return false;
}

// The largest embedded raster's native pixel size — its real resolution, which
// is what we should render at rather than the SVG's (much smaller) layout size.
function getSvgRasterPixelSize(svgText: string): { w: number; h: number } | null {
  const parser = new DOMParser();
  const doc = parser.parseFromString(svgText, 'image/svg+xml');
  const images = doc.documentElement.getElementsByTagName('image');
  let w = 0, h = 0;
  for (let i = 0; i < images.length; i++) {
    const href =
      images[i].getAttribute('href') ||
      images[i].getAttributeNS('http://www.w3.org/1999/xlink', 'href') ||
      '';
    if (!/^data:image\/[^;]+;base64,/i.test(href)) continue;
    const iw = parseFloat(images[i].getAttribute('width') || '0');
    const ih = parseFloat(images[i].getAttribute('height') || '0');
    if (iw > w) w = iw;
    if (ih > h) h = ih;
  }
  return w > 0 && h > 0 ? { w, h } : null;
}

function getSvgIntrinsicSize(svgText: string): { w: number; h: number } {
  const parser = new DOMParser();
  const doc = parser.parseFromString(svgText, 'image/svg+xml');
  const svg = doc.documentElement;
  const vb = (svg.getAttribute('viewBox') || '').split(/\s+/);
  const w = parseFloat(svg.getAttribute('width') || '0') || parseFloat(vb[2] || '0') || 100;
  const h = parseFloat(svg.getAttribute('height') || '0') || parseFloat(vb[3] || '0') || 100;
  return { w, h };
}

export async function isSvgVector(file: File): Promise<boolean> {
  const isSvg = file.type === 'image/svg+xml' || file.name.endsWith('.svg');
  if (!isSvg) return false;
  const text = await file.text();
  return !svgHasEmbeddedRaster(text);
}

export async function convertToSvg(
  file: File,
  padding: ImagePadding,
  fillMethod: FillMethod = 'default',
): Promise<string> {
  if (file.type === 'image/svg+xml' || file.name.endsWith('.svg')) {
    const text = await file.text();
    if (svgHasEmbeddedRaster(text)) {
      const blob = new Blob([text], { type: 'image/svg+xml' });
      const url = URL.createObjectURL(blob);
      try {
        // Bulk is a base64 raster — SVGO can't shrink it, so skip minify.
        return await rasterToMonochromeSvg(
          url,
          padding,
          getSvgIntrinsicSize(text),
          getSvgRasterPixelSize(text) ?? undefined,
        );
      } finally {
        URL.revokeObjectURL(url);
      }
    }
    return minifySvg(svgStringToMonochrome(text, padding, fillMethod));
  }

  const url = URL.createObjectURL(file);
  try {
    return await rasterToMonochromeSvg(url, padding);
  } finally {
    URL.revokeObjectURL(url);
  }
}
