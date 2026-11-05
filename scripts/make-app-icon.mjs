// 从 web/public/branding 下的矢量源生成应用图标：app-icon.png（1024）、app-icon.icns（macOS）、app-icon.ico（Windows）。
// app-icon.svg 为主图；app-icon-small.svg 为 16/32px 简化版（去高光、放大圆球、眼睛与星芒）。
// 用本机 Google Chrome 栅格化：node scripts/make-app-icon.mjs
import { chromium } from "playwright-core";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const dir = path.resolve(import.meta.dirname, "../web/public/branding");
const main = readFileSync(path.join(dir, "app-icon.svg"), "utf8");
const small = readFileSync(path.join(dir, "app-icon-small.svg"), "utf8");
// Windows 图标自带圆角、不加投影，裁到方块外沿 20px，铺满更多画布。
const windows = (svg) => svg.replace('viewBox="0 0 1024 1024"', 'viewBox="80 80 864 864"').replace(' filter="url(#shadow)"', "");
const chrome = process.env.CHROME_PATH ?? (process.platform === "darwin" ? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" : undefined);

const browser = await chromium.launch({ executablePath: chrome });
// 每个尺寸单独开页，避免改视口后截到上一尺寸的残帧。
async function render(svg, px) {
  const page = await browser.newPage({ viewport: { width: px, height: px }, deviceScaleFactor: 1 });
  await page.setContent(`<html><body style="margin:0;background:transparent">${svg.replace(/width="1024" height="1024"/, `width="${px}" height="${px}"`)}</body></html>`);
  const png = await page.screenshot({ omitBackground: true, clip: { x: 0, y: 0, width: px, height: px } });
  await page.close();
  return png;
}
// 64px 及以下去掉投影，避免小图标边缘发灰。
const noShadow = (svg) => svg.replace(' filter="url(#shadow)"', "");
const pick = (px) => (px <= 32 ? noShadow(small) : px <= 64 ? noShadow(main) : main);

writeFileSync(path.join(dir, "app-icon.png"), await render(main, 1024));

const work = mkdtempSync(path.join(tmpdir(), "app-icon-"));
const iconset = path.join(work, "app-icon.iconset");
mkdirSync(iconset);
for (const base of [16, 32, 128, 256, 512]) for (const scale of [1, 2]) {
  const px = base * scale;
  writeFileSync(path.join(iconset, `icon_${base}x${base}${scale === 2 ? "@2x" : ""}.png`), await render(pick(px), px));
}
execFileSync("iconutil", ["-c", "icns", iconset, "-o", path.join(dir, "app-icon.icns")]);

const sizes = [16, 24, 32, 48, 64, 128, 256];
const images = [];
for (const px of sizes) images.push(await render(windows(pick(px)), px));
const header = Buffer.alloc(6 + 16 * sizes.length);
header.writeUInt16LE(0, 0); header.writeUInt16LE(1, 2); header.writeUInt16LE(sizes.length, 4);
let offset = header.length;
sizes.forEach((px, i) => {
  const e = 6 + 16 * i;
  header.writeUInt8(px % 256, e); header.writeUInt8(px % 256, e + 1);
  header.writeUInt16LE(1, e + 4); header.writeUInt16LE(32, e + 6);
  header.writeUInt32LE(images[i].length, e + 8); header.writeUInt32LE(offset, e + 12);
  offset += images[i].length;
});
writeFileSync(path.join(dir, "app-icon.ico"), Buffer.concat([header, ...images]));

await browser.close();
rmSync(work, { recursive: true, force: true });
console.log("app-icon.png / app-icon.icns / app-icon.ico 已生成于", dir);
