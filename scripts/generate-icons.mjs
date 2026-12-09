/**
 * Regenerate every Marshal icon asset from the SVG sources below (#604).
 *
 * Mark: the letter M drawn as five nodes on one line; the outer nodes are
 * sessions, the larger accented centre node is Marshal. Lumen palette.
 *
 * macOS only: rasterises with `sips` (CoreSVG) and packs the .icns with
 * `iconutil`. Run: node scripts/generate-icons.mjs
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const ASSETS = path.resolve(process.cwd(), "assets");
const ICONSET = path.join(ASSETS, "icon.iconset");

const NODES = "24,72 32,30 50,56 68,30 76,72";

// macOS icon grid: an 824 px body centred on a 1024 canvas, corner radius 185.
const appSvg = (size) => `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 1024 1024">
  <g transform="translate(100 100) scale(8.24)">
    <rect width="100" height="100" rx="22.5" fill="#141618"/>
    <polyline points="${NODES}" fill="none" stroke="#2fb3b9" stroke-width="5" stroke-linecap="round" stroke-linejoin="round" opacity=".5"/>
    <g fill="#e6e9eb"><circle cx="24" cy="72" r="7"/><circle cx="32" cy="30" r="7"/><circle cx="68" cy="30" r="7"/><circle cx="76" cy="72" r="7"/></g>
    <circle cx="50" cy="56" r="15" fill="#2fb3b9" opacity=".22"/>
    <circle cx="50" cy="56" r="10.5" fill="#2fb3b9"/>
  </g>
</svg>
`;

const trayGlyph = (fill) =>
  `<polyline points="3,14 5,4 9,10.5 13,4 15,14" fill="none" stroke="${fill}" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/>` +
  `<g fill="${fill}"><circle cx="3" cy="14" r="1.7"/><circle cx="5" cy="4" r="1.7"/><circle cx="13" cy="4" r="1.7"/><circle cx="15" cy="14" r="1.7"/><circle cx="9" cy="10.5" r="2.7"/></g>`;

const traySvg = (size, fill) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 18 18">${trayGlyph(fill)}</svg>\n`;

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "marshal-icons-"));

function render(svg, out) {
  const src = path.join(tmp, "src.svg");
  fs.writeFileSync(src, svg);
  execFileSync("sips", ["-s", "format", "png", src, "--out", out], { stdio: "ignore" });
}

fs.writeFileSync(path.join(ASSETS, "icon.svg"), appSvg(1024));
fs.writeFileSync(path.join(ASSETS, "tray-template.svg"), traySvg(18, "black"));

fs.rmSync(ICONSET, { recursive: true, force: true });
fs.mkdirSync(ICONSET);
for (const base of [16, 32, 128, 256, 512]) {
  render(appSvg(base), path.join(ICONSET, `icon_${base}x${base}.png`));
  render(appSvg(base * 2), path.join(ICONSET, `icon_${base}x${base}@2x.png`));
}
execFileSync("iconutil", ["-c", "icns", ICONSET, "-o", path.join(ASSETS, "icon.icns")]);
render(appSvg(512), path.join(ASSETS, "icon.png"));

render(traySvg(18, "black"), path.join(ASSETS, "tray-icon-template.png"));
render(traySvg(36, "black"), path.join(ASSETS, "tray-icon-template@2x.png"));
render(traySvg(18, "#ff3b30"), path.join(ASSETS, "tray-icon-recording.png"));
render(traySvg(36, "#ff3b30"), path.join(ASSETS, "tray-icon-recording@2x.png"));

fs.rmSync(tmp, { recursive: true, force: true });
console.log("Icons written to assets/");
