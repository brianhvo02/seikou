// SPDX-License-Identifier: LGPL-3.0-or-later
// Draws the Apple TV app's icon and top shelf pictures from the site's logo (public/favicon.svg) with Playwright's
// Chrome, into tvos/app/Assets.xcassets. Run with `npx tsx tvos/tools/make-icons.ts` after changing the logo, and
// commit the output. The icon is two layers, which tvOS moves against each other under the focus: the night behind,
// the disc in front.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser } from '@playwright/test';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const BRAND = `${ROOT}tvos/app/Assets.xcassets/App Icon & Top Shelf Image.brandassets/`;
const INFO = { author: 'xcode', version: 1 };

const logo = `data:image/svg+xml;base64,${readFileSync(`${ROOT}public/favicon.svg`).toString('base64')}`;
const font = readFileSync(`${ROOT}tvos/app/Resources/Fonts/InstrumentSans[wdth,wght].ttf`).toString('base64');

/** The app's night, lit from where the disc sits (`x`, a share of the width). */
function night(x: number): string {
  return `radial-gradient(ellipse 70% 120% at ${x * 100}% 50%, #18265a 0%, #101c46 38%, #0a1330 72%, #070e26 100%)`;
}

/** A page of `w` by `h` holding `body`, as HTML. */
function page(w: number, h: number, background: string, body: string): string {
  return (
    `<html><head><style>@font-face{font-family:"Instrument Sans";src:url(data:font/ttf;base64,${font});font-weight:400 700}` +
    `body{margin:0;width:${w}px;height:${h}px;display:flex;align-items:center;justify-content:center;background:${background};` +
    `font-family:"Instrument Sans";color:#edf1ff}</style></head><body>${body}</body></html>`
  );
}

/** The disc, `size` pixels across, with the light it throws. */
function disc(size: number): string {
  return `<img src="${logo}" width="${size}" height="${size}" style="filter:drop-shadow(0 0 ${Math.round(size * 0.12)}px rgba(91,140,255,.55))">`;
}

function json(path: string, value: unknown): void {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

/** Renders `html` at `w` by `h` points and each of `scales` into `<folder><name>[@2x].png`, and returns the files. */
async function render(
  browser: Browser,
  folder: string,
  name: string,
  w: number,
  h: number,
  scales: readonly number[],
  html: string,
  transparent: boolean,
): Promise<{ filename: string; idiom: string; scale: string }[]> {
  mkdirSync(folder, { recursive: true });
  const images = [];
  for (const scale of scales) {
    const filename = scale === 1 ? `${name}.png` : `${name}@${scale}x.png`;
    const tab = await browser.newPage({ viewport: { width: w, height: h }, deviceScaleFactor: scale });
    await tab.setContent(html);
    await tab.evaluate(async () => {
      await document.fonts.ready;
      await Promise.all([...document.images].map((img) => img.decode()));
    });
    await tab.screenshot({ path: `${folder}${filename}`, omitBackground: transparent });
    await tab.close();
    images.push({ filename, idiom: 'tv', scale: `${scale}x` });
  }
  return images;
}

/** One icon of `w` by `h`: the disc in front of the night. */
async function icon(browser: Browser, stack: string, w: number, h: number, scales: readonly number[]): Promise<void> {
  const layers = [
    { name: 'Front', html: page(w, h, 'transparent', disc(Math.round(h * 0.74))), transparent: true },
    { name: 'Back', html: page(w, h, night(0.5), ''), transparent: false },
  ];
  for (const layer of layers) {
    const folder = `${stack}${layer.name}.imagestacklayer/`;
    const images = await render(browser, `${folder}Content.imageset/`, layer.name.toLowerCase(), w, h, scales, layer.html, layer.transparent);
    json(`${folder}Content.imageset/Contents.json`, { images, info: INFO });
    json(`${folder}Contents.json`, { info: INFO });
  }
  json(`${stack}Contents.json`, { layers: layers.map((layer) => ({ filename: `${layer.name}.imagestacklayer` })), info: INFO });
}

/** A top shelf picture of `w` by `h`: the disc beside the name. */
async function shelf(browser: Browser, set: string, w: number, h: number): Promise<void> {
  const body =
    `<div style="display:flex;align-items:center;gap:${Math.round(h * 0.11)}px">${disc(Math.round(h * 0.56))}` +
    `<div lang="en" style="font-size:${Math.round(h * 0.26)}px;font-weight:600;letter-spacing:-.02em">Seikō</div></div>`;
  const images = await render(browser, set, 'shelf', w, h, [1, 2], page(w, h, night(0.36), body), false);
  json(`${set}Contents.json`, { images, info: INFO });
}

rmSync(`${ROOT}tvos/app/Assets.xcassets`, { recursive: true, force: true });
mkdirSync(BRAND, { recursive: true });
const browser = await chromium.launch({ channel: 'chrome' });
try {
  await icon(browser, `${BRAND}App Icon.imagestack/`, 400, 240, [1, 2]);
  await icon(browser, `${BRAND}App Icon - App Store.imagestack/`, 1280, 768, [1]);
  await shelf(browser, `${BRAND}Top Shelf Image.imageset/`, 1920, 720);
  await shelf(browser, `${BRAND}Top Shelf Image Wide.imageset/`, 2320, 720);
} finally {
  await browser.close();
}
json(`${ROOT}tvos/app/Assets.xcassets/Contents.json`, { info: INFO });
json(`${BRAND}Contents.json`, {
  assets: [
    { filename: 'App Icon.imagestack', idiom: 'tv', role: 'primary-app-icon', size: '400x240' },
    { filename: 'App Icon - App Store.imagestack', idiom: 'tv', role: 'primary-app-icon', size: '1280x768' },
    { filename: 'Top Shelf Image.imageset', idiom: 'tv', role: 'top-shelf-image', size: '1920x720' },
    { filename: 'Top Shelf Image Wide.imageset', idiom: 'tv', role: 'top-shelf-image-wide', size: '2320x720' },
  ],
  info: INFO,
});
