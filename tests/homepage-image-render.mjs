import assert from "node:assert/strict";
import { chromium } from "playwright";
import { PNG } from "pngjs";

const baseUrl = process.env.BASE_URL ?? "http://127.0.0.1:4173/";
const images = [
  { selector: ".wing-art", mask: "wingfoiler-mask.svg" },
  { selector: ".surf-art", mask: "surferin-mask.svg" },
  { selector: ".icon", mask: "symbol-hand-gap-mask.svg", symbolGap: true },
];

function opaquePixels(buffer) {
  const png = PNG.sync.read(buffer);
  let count = 0;
  for (let i = 3; i < png.data.length; i += 4) {
    if (png.data[i] >= 240) count += 1;
  }
  return count;
}

function alphaAt(buffer, sourceX, sourceY, sourceSize = 1024) {
  const png = PNG.sync.read(buffer);
  const x = Math.min(png.width - 1, Math.floor(sourceX * png.width / sourceSize));
  const y = Math.min(png.height - 1, Math.floor(sourceY * png.height / sourceSize));
  return png.data[(y * png.width + x) * 4 + 3];
}

const browser = await chromium.launch({ headless: true });
try {
  for (const viewport of [
    { width: 1440, height: 1000, label: "desktop" },
    { width: 390, height: 844, label: "mobile" },
  ]) {
    const page = await browser.newPage({ viewport });
    const assetResponses = new Map();
    page.on("response", (response) => {
      const url = response.url();
      for (const { mask } of images) {
        if (url.includes(mask)) assetResponses.set(mask, response.status());
      }
    });

    await page.goto(baseUrl, { waitUntil: "domcontentloaded" });
    await page.addStyleTag({ content: "html,body,main,.hero-visual{background:transparent!important;background-image:none!important}" });

    for (const item of images) {
      const image = page.locator(item.selector);
      await image.evaluate(async (element) => { await element.decode(); });
      const state = await image.evaluate((element) => {
        const style = getComputedStyle(element);
        const box = element.getBoundingClientRect();
        return {
          complete: element.complete,
          naturalWidth: element.naturalWidth,
          naturalHeight: element.naturalHeight,
          width: box.width,
          height: box.height,
          standardMask: style.maskImage,
          webkitMask: style.webkitMaskImage,
        };
      });

      assert.equal(state.complete, true, `${viewport.label}: ${item.selector} did not complete loading`);
      assert.ok(state.naturalWidth > 0 && state.naturalHeight > 0,
        `${viewport.label}: ${item.selector} has no decoded image dimensions`);
      assert.ok(state.width > 20 && state.height > 20,
        `${viewport.label}: ${item.selector} has no visible layout size`);

      const expectedWidth = item.selector === ".surf-art"
        ? (viewport.width <= 560
            ? Math.min(viewport.width * 0.266, 142.5)
            : Math.min(viewport.width * 0.19, 180.5))
        : item.selector === ".wing-art"
          ? (viewport.width <= 560
              ? Math.min(viewport.width * 0.28, 150)
              : Math.min(viewport.width * 0.22, 205))
          : (viewport.width <= 560
              ? Math.min(viewport.width * 0.28, 150)
              : Math.min(viewport.width * 0.20, 170));
      assert.ok(Math.abs(state.width - expectedWidth) <= 0.75,
        `${viewport.label}: ${item.selector} width ${state.width.toFixed(2)}px does not match expected ${expectedWidth.toFixed(2)}px`);
      assert.ok(
        state.standardMask.includes(item.mask) || state.webkitMask.includes(item.mask),
        `${viewport.label}: ${item.selector} has no CSS alpha mask`,
      );

      await page.waitForFunction((maskName) =>
        performance.getEntriesByType("resource").some((entry) => entry.name.includes(maskName)),
        item.mask,
      );
      assert.equal(assetResponses.get(item.mask), 200,
        `${viewport.label}: ${item.mask} returned ${assetResponses.get(item.mask) ?? "no response"}`);

      await image.evaluate((element) => { element.style.filter = "none"; });
      const maskedBuffer = await image.screenshot({ omitBackground: true });
      const masked = opaquePixels(maskedBuffer);
      const unmaskedBuffer = await image.evaluate((element) => {
        element.style.maskImage = "none";
        element.style.webkitMaskImage = "none";
      }).then(() => image.screenshot({ omitBackground: true })).then(async (buffer) => buffer);
      const unmasked = opaquePixels(unmaskedBuffer);

      assert.ok(masked > 100, `${viewport.label}: ${item.selector} rendered no visible artwork`);
      assert.ok(unmasked > masked,
        `${viewport.label}: ${item.mask} did not remove any opaque pixels from the artwork (masked=${masked}, unmasked=${unmasked})`);

      if (item.symbolGap) {
        const source = await page.evaluate(async () => {
          const image = new Image();
          image.src = "symbol.png?v=3";
          await image.decode();
          const canvas = document.createElement("canvas");
          canvas.width = image.naturalWidth;
          canvas.height = image.naturalHeight;
          const context = canvas.getContext("2d", { willReadFrequently: true });
          context.drawImage(image, 0, 0);
          const data = context.getImageData(0, 0, canvas.width, canvas.height).data;
          const read = (x, y) => {
            const i = (y * canvas.width + x) * 4;
            return { r:data[i], g:data[i+1], b:data[i+2], a:data[i+3] };
          };
          return { gap:read(520,480), sail:read(500,360) };
        });
        assert.ok(source.gap.r > 225 && source.gap.g > 225 && source.gap.b > 225 && source.gap.a > 200,
          "The selected between-hands source pixel is not opaque white");
        assert.ok(source.sail.r > 225 && source.sail.g > 225 && source.sail.b > 225 && source.sail.a > 200,
          "The reference sail-window pixel is not opaque white");
        assert.ok(alphaAt(maskedBuffer,520,480) < 40,
          `${viewport.label}: white between-hands gap is still visible`);
        assert.ok(alphaAt(maskedBuffer,500,360) > 200,
          `${viewport.label}: white sail window was incorrectly removed`);
      }

      console.log(
        `PASS ${viewport.label} ${item.selector}: ${state.naturalWidth}x${state.naturalHeight}, ${masked} visible opaque pixels after mask, ${unmasked - masked} pixels removed by mask`,
      );
    }
    await page.close();
  }
} finally {
  await browser.close();
}
