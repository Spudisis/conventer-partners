import assert from 'node:assert/strict';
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
    if (kind === 'transparent-mixed' || kind === 'all-white') {
      ctx.fillStyle = 'white';
      ctx.fillRect(90, 25, 60, 30);
    }
    const png = canvas.toDataURL('image/png');
    const hybrid = kind === 'hybrid-svg';
    // Like the reported logo: a raster mark and separate white vector lettering.
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="178" height="82"><image href="${png}" width="178" height="82"/><path fill="white" d="M90 25h60v30H90z"/></svg>`;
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
      }).map(([name, [x, y]]) => [name, Array.from(ctx.getImageData(x, y, 1, 1).data)]));
    }
    return samples;
  }, kind);
}

function assertBrand(pixel) {
  assert.ok(pixel[3] > 245, `Expected opaque artwork, got ${pixel}`);
  [86, 91, 99].forEach((channel, i) => assert.ok(Math.abs(channel - pixel[i]) <= 5));
}

for (const kind of ['hybrid-svg', 'transparent-mixed', 'all-white']) {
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

test('preserves knockout of enclosed white counters', async () => {
  for (const samples of Object.values(await convertFixture('enclosed-white'))) {
    assertBrand(samples.ring);
    assert.equal(samples.counter[3], 0);
    assert.equal(samples.empty[3], 0);
  }
});
