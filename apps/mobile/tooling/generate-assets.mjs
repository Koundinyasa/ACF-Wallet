/**
 * Generates the Android launcher icons and splash screen images from the PIKS logo.
 *
 *   pnpm --filter @acf/mobile assets
 *
 * Source: apps/mobile/assets/logo.png if it exists, else the extension's brand logo
 * (apps/extension/public/brand/piks.png, 256x256). The logo is the glyph on black. For sharper
 * icons and splash, put a larger version (1024x1024 or more, same look) at apps/mobile/assets/logo.png
 * and run this again. The output is committed; the build doesn't run this.
 *
 * Writes into android/app/src/main/res/:
 *   mipmap-<density>/ic_launcher.png            legacy icon (rounded square), Android 7
 *   mipmap-<density>/ic_launcher_round.png      legacy round icon, Android 7
 *   mipmap-<density>/ic_launcher_foreground.png adaptive icon foreground (Android 8+), on a black background
 *   mipmap-<density>/ic_launcher_monochrome.png themed icon (Android 13+): the glyph as a white silhouette
 *   drawable-<density>/splash_icon.png          splash screen icon (Android 12+ system splash, and older phones)
 *   drawable-<density>/splash_brand.png         the "PIKS" name under the icon on the splash screen
 */
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import sharp from "sharp";

const here = (p) => fileURLToPath(new URL(p, import.meta.url));
const RES = here("../android/app/src/main/res/");
const SOURCE = [here("../assets/logo.png"), here("../../extension/public/brand/piks.png")].find((p) => existsSync(p));

const DENSITIES = { mdpi: 1, hdpi: 1.5, xhdpi: 2, xxhdpi: 3, xxxhdpi: 4 };
const BLACK = { r: 0, g: 0, b: 0, alpha: 1 };
const CLEAR = { r: 0, g: 0, b: 0, alpha: 0 };

/** The glyph, cropped to its edges (the black margin around it removed). */
const glyph = await sharp(SOURCE).trim({ background: "#000", threshold: 24 }).png().toBuffer();
const glyphMeta = await sharp(glyph).metadata();

/** The glyph scaled to fit `size` px, centred on a `canvas` px square. */
async function placed(canvas, size, background = BLACK, input = glyph) {
  const fit = await sharp(input).resize(Math.round(size), Math.round(size), { fit: "contain", background, kernel: "lanczos3" }).png().toBuffer();
  return sharp({ create: { width: canvas, height: canvas, channels: 4, background } })
    .composite([{ input: fit, gravity: "center" }])
    .png();
}

const mask = (size, shape) =>
  Buffer.from(
    shape === "circle"
      ? `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}"><circle cx="${size / 2}" cy="${size / 2}" r="${size / 2}"/></svg>`
      : `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}"><rect width="${size}" height="${size}" rx="${size * 0.22}"/></svg>`,
  );

/** White silhouette: brightness becomes opacity, so the glyph's shape survives Android's tinting. */
async function silhouette() {
  const { data, info } = await sharp(glyph).removeAlpha().greyscale().raw().toBuffer({ resolveWithObject: true });
  const alpha = Buffer.from(data.map((v) => Math.min(255, Math.round(v * 2.2))));
  return sharp({ create: { width: info.width, height: info.height, channels: 3, background: "#fff" } })
    .joinChannel(alpha, { raw: { width: info.width, height: info.height, channels: 1 } })
    .png()
    .toBuffer();
}

/** "PIKS" in white, spaced out, on transparent. Android 12 shows it below the icon (max 200x80dp). */
function wordmark(scale) {
  const w = Math.round(200 * scale);
  const h = Math.round(80 * scale);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}">
    <text x="50%" y="${h * 0.66}" text-anchor="middle" fill="#ffffff"
      font-family="Segoe UI, Roboto, Helvetica, Arial, sans-serif" font-weight="700"
      font-size="${32 * scale}" letter-spacing="${9 * scale}">PIKS</text></svg>`;
  return sharp(Buffer.from(svg)).png();
}

const write = async (dir, name, image) => {
  await mkdir(`${RES}${dir}`, { recursive: true });
  await image.toFile(`${RES}${dir}/${name}`);
};

const mono = await silhouette();
for (const [density, scale] of Object.entries(DENSITIES)) {
  const px = (dp) => Math.round(dp * scale);

  // Legacy icons: 48dp, glyph at 70%.
  const legacy = await (await placed(px(48), px(48) * 0.7)).toBuffer();
  for (const [name, shape] of [["ic_launcher.png", "square"], ["ic_launcher_round.png", "circle"]]) {
    await write(`mipmap-${density}`, name, sharp(legacy).composite([{ input: mask(px(48), shape), blend: "dest-in" }]).png());
  }

  // Adaptive icon: 108dp canvas; the launcher may crop to a 66dp circle, so the glyph is 52dp.
  await write(`mipmap-${density}`, "ic_launcher_foreground.png", await placed(px(108), px(52)));
  await write(`mipmap-${density}`, "ic_launcher_monochrome.png", await placed(px(108), px(52), CLEAR, mono));

  // Splash icon: Android 12+ shows it on a 288dp canvas, cropped to a 192dp circle. Glyph 120dp.
  await write(`drawable-${density}`, "splash_icon.png", await placed(px(288), px(120)));
  await write(`drawable-${density}`, "splash_brand.png", wordmark(scale));
}

console.log(`Icons and splash generated from ${SOURCE} (${glyphMeta.width}x${glyphMeta.height} glyph).`);
