import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { build } from 'vite';

const root = fileURLToPath(new URL('../', import.meta.url));
let browser;
let page;

before(async () => {
  const bundle = await build({
    root,
    configFile: false,
    logLevel: 'error',
    define: { 'process.env.NODE_ENV': '"production"' },
    build: {
      write: false,
      target: 'chrome120',
      lib: { entry: `${root}scripts/headless/entry.ts`, formats: ['iife'], name: 'ConverterHeadless' },
    },
  });
  const attempts = [
    ...(process.env.CHROME_PATH ? [{ executablePath: process.env.CHROME_PATH }] : []),
    {},
    { channel: 'chrome' },
  ];
  for (const [i, options] of attempts.entries()) {
    try {
      browser = await chromium.launch(options);
      break;
    } catch (error) {
      if (i === attempts.length - 1) throw error;
    }
  }
  page = await browser.newPage();
  await page.route('http://converter.test/**', (route) => route.fulfill({
    contentType: 'text/html', body: '<!doctype html><title>Conversion tests</title>',
  }));
  await page.goto('http://converter.test/');
  const output = (Array.isArray(bundle) ? bundle[0] : bundle).output;
  await page.addScriptTag({ content: output.find((chunk) => chunk.type === 'chunk').code });
});

after(async () => { await browser?.close(); });

async function convertFixture(kind) {
  return page.evaluate(async (kind) => {
    const canvas = document.createElement('canvas');
    canvas.width = 178;
    canvas.height = 82;
    const ctx = canvas.getContext('2d');
    if (kind === 'white-background') {
      ctx.fillStyle = 'white';
      ctx.fillRect(0, 0, 178, 82);
    }
    if (kind === 'black-background') {
      ctx.fillStyle = 'black';
      ctx.fillRect(0, 0, 178, 82);
    }
    if (kind.startsWith('checkerboard') || kind === 'stripes') {
      for (let y = 0; y < 82; y++) {
        for (let x = 0; x < 178; x++) {
          const row = kind.startsWith('checkerboard') ? Math.floor(y / 4) : 0;
          const shade = (Math.floor(x / 4) + row) % 2 === 0 ? 130 : 194;
          // Deterministic noise models compression in a flattened checkerboard.
          const value = shade + ((x * 17 + y * 11) % 9) - 4;
          ctx.fillStyle = `rgb(${value}, ${value}, ${value})`;
          ctx.fillRect(x, y, 1, 1);
        }
      }
      ctx.fillStyle = 'black';
      ctx.fillRect(15, 20, 145, 45);
      ctx.fillStyle = 'rgb(130, 130, 130)';
      ctx.fillRect(50, 30, 20, 20);
    }
    if (kind === 'enclosed-white') {
      ctx.fillStyle = 'black';
      ctx.beginPath();
      ctx.arc(40, 41, 28, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = 'white';
      ctx.beginPath();
      ctx.arc(40, 41, 10, 0, Math.PI * 2);
      ctx.fill();
    } else {
      ctx.fillStyle = kind === 'all-white' ? 'white' : 'black';
      ctx.fillRect(20, 25, 25, 30);
    }
    if (['transparent-mixed', 'all-white', 'outlined-white', 'black-background', 'checkerboard'].includes(kind)) {
      ctx.fillStyle = 'white';
      ctx.fillRect(90, 25, 60, 30);
      if (kind === 'checkerboard') {
        ctx.fillStyle = '#ffdc00';
        ctx.fillRect(90, 25, 20, 30);
        ctx.fillStyle = 'black';
        ctx.fillRect(112, 35, 4, 10);
      }
      if (kind === 'outlined-white' || kind === 'black-background') {
        ctx.strokeStyle = '#999';
        ctx.lineWidth = 2;
        ctx.strokeRect(90, 25, 60, 30);
      }
    }
    const png = canvas.toDataURL('image/png');
    const hybrid = kind === 'hybrid-svg' || kind.startsWith('checkerboard');
    // Like the reported logo: a raster mark and separate white vector lettering.
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="178" height="82"><image href="${png}" width="178" height="82"/>${kind === 'hybrid-svg' ? '<path fill="white" d="M90 25h60v30H90z"/>' : ''}</svg>`;
    const result = await window.__converter.convert({
      name: hybrid ? 'logo.svg' : 'logo.png',
      mime: hybrid ? 'image/svg+xml' : 'image/png',
      base64: hybrid ? btoa(svg) : png.split(',')[1],
      fill: 'default',
      padding: { top: 0, right: 0, bottom: 0, left: 0 },
      webpScale: 1,
    });
    const samples = {};
    for (const [format, url] of Object.entries({
      svg: `data:image/svg+xml;base64,${btoa(result.svg)}`,
      webp: `data:image/webp;base64,${result.webpBase64}`,
    })) {
      const img = new Image();
      img.src = url;
      await img.decode();
      ctx.clearRect(0, 0, 178, 82);
      ctx.drawImage(img, 0, 0);
      samples[format] = Object.fromEntries(Object.entries({
        mark: [32, 40], lettering: [120, 40], empty: [170, 5],
        counter: [40, 41], ring: [60, 41],
        backgroundLight: [172, 5],
        backing: [80, 40], letterHole: [114, 40], yellow: [100, 40],
      }).map(([name, [x, y]]) => [name, Array.from(ctx.getImageData(x, y, 1, 1).data)]));
    }
    return samples;
  }, kind);
}

function assertBrand(pixel) {
  assert.ok(pixel[3] > 245, `Expected opaque artwork, got ${pixel}`);
  [86, 91, 99].forEach((channel, i) => assert.ok(Math.abs(channel - pixel[i]) <= 5));
}

for (const kind of ['hybrid-svg', 'transparent-mixed', 'all-white', 'outlined-white']) {
  test(`${kind}: preserves white artwork in SVG and WebP`, async () => {
    for (const samples of Object.values(await convertFixture(kind))) {
      assertBrand(samples.mark);
      assertBrand(samples.lettering);
      assert.equal(samples.empty[3], 0);
    }
  });
}

test('removes a solid white background', async () => {
  for (const samples of Object.values(await convertFixture('white-background'))) {
    assertBrand(samples.mark);
    assert.equal(samples.empty[3], 0);
  }
});

test('preserves enclosed white artwork instead of treating it as empty space', async () => {
  for (const samples of Object.values(await convertFixture('enclosed-white'))) {
    assertBrand(samples.ring);
    assertBrand(samples.counter);
    assert.equal(samples.empty[3], 0);
  }
});

test('removes a black background without losing outlined white lettering', async () => {
  for (const samples of Object.values(await convertFixture('black-background'))) {
    assertBrand(samples.lettering);
    assert.equal(samples.empty[3], 0);
  }
});

test('removes checkerboard and dark backing instead of leaving a pale grey plate', async () => {
  for (const samples of Object.values(await convertFixture('checkerboard'))) {
    assertBrand(samples.lettering);
    assert.equal(samples.empty[3], 0);
    assert.equal(samples.backgroundLight[3], 0);
    assert.equal(samples.mark[3], 0);
    assert.equal(samples.backing[3], 0);
    assert.equal(samples.letterHole[3], 0);
    assertBrand(samples.yellow);
    // A similar grey inside the dark outline belongs to the logo.
    assert.ok(samples.ring[3] > 140);
  }
});

test('preserves an entirely dark logo after clearing its checkerboard', async () => {
  for (const samples of Object.values(await convertFixture('checkerboard-dark'))) {
    assertBrand(samples.mark);
    assertBrand(samples.backing);
    assert.equal(samples.empty[3], 0);
    assert.equal(samples.backgroundLight[3], 0);
  }
});

test('does not mistake non-checkerboard artwork for a transparency grid', async () => {
  for (const samples of Object.values(await convertFixture('stripes'))) {
    assertBrand(samples.empty);
    assertBrand(samples.backgroundLight);
  }
});

async function convertLogo(fixture, raster = false, backdrop = false) {
  const source = await readFile(new URL(`fixtures/${fixture}`, import.meta.url));
  return page.evaluate(async ({ base64, fixture, raster, backdrop }) => {
    let mime = fixture.endsWith('.svg') ? 'image/svg+xml' : 'image/png';
    const source = new Image();
    source.src = `data:${mime};base64,${base64}`;
    await source.decode();
    const canvas = document.createElement('canvas');
    canvas.width = source.naturalWidth;
    canvas.height = source.naturalHeight;
    const ctx = canvas.getContext('2d');
    if (raster) {
      if (backdrop) {
        ctx.fillStyle = 'white';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
      }
      ctx.drawImage(source, 0, 0);
      base64 = canvas.toDataURL('image/png').split(',')[1];
      mime = 'image/png';
    }
    const result = await window.__converter.convert({
      name: mime === 'image/png' ? 'logo.png' : fixture, mime, base64, fill: 'default',
      padding: { top: 0, right: 0, bottom: 0, left: 0 }, webpScale: 3,
    });
    const points = fixture === 'house.png' ? {
      frameTop: [256, 8], frameSide: [8, 256], frameBottom: [256, 503],
      corner: [2, 2], backing: [70, 256], house: [150, 300], door: [256, 300],
    } : {
      backing: [15, 60], letterG: [38, 59], counterG: [60, 59],
      blackText: [151, 51], orangeText: [339, 40], empty: [130, 10],
    };
    const scale = Math.min(178 / source.naturalWidth, 82 / source.naturalHeight);
    const offX = (178 - source.naturalWidth * scale) / 2;
    const offY = (82 - source.naturalHeight * scale) / 2;
    canvas.width = 534;
    canvas.height = 246;
    const samples = {};
    for (const [format, url] of Object.entries({
      svg: `data:image/svg+xml;base64,${btoa(result.svg)}`,
      webp: `data:image/webp;base64,${result.webpBase64}`,
    })) {
      const img = new Image();
      img.src = url;
      await img.decode();
      ctx.clearRect(0, 0, 534, 246);
      ctx.drawImage(img, 0, 0, 534, 246);
      samples[format] = Object.fromEntries(Object.entries(points).map(([name, [x, y]]) =>
        [name, Array.from(ctx.getImageData(Math.floor((offX + x * scale) * 3), Math.floor((offY + y * scale) * 3), 1, 1).data)]));
    }
    return { samples, svg: result.svg };
  }, { base64: source.toString('base64'), fixture, raster, backdrop });
}

test('house: preserves the rounded frame, house and transparent door', async () => {
  const { samples } = await convertLogo('house.png');
  for (const pixels of Object.values(samples)) {
    for (const key of ['frameTop', 'frameSide', 'frameBottom', 'house']) assertBrand(pixels[key]);
    for (const key of ['corner', 'backing', 'door']) assert.equal(pixels[key][3], 0, key);
  }
});

for (const mode of ['vector', 'raster', 'white-backdrop']) {
  test(`GlobalProxy (${mode}): preserves G as a cutout and keeps both text colours`, async () => {
    const { samples, svg } = await convertLogo('globalproxy.svg', mode !== 'vector', mode === 'white-backdrop');
    if (mode === 'vector') assert.ok(!svg.includes('<image'), 'Vector artwork must remain vector');
    for (const pixels of Object.values(samples)) {
      for (const key of ['backing', 'counterG', 'blackText', 'orangeText']) assertBrand(pixels[key]);
      for (const key of ['letterG', 'empty']) assert.equal(pixels[key][3], 0, key);
    }
  });
}
