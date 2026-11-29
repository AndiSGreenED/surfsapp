import assert from "node:assert/strict";
import { chromium } from "playwright";
import { PNG } from "pngjs";

const baseUrl = process.env.BASE_URL ?? "http://127.0.0.1:4173/";
const images = [
  { selector: ".wing-art", mask: "wingfoiler-mask.svg" },
  { selector: ".surf-art", mask: "surferin-mask.svg" },
];

function opaquePixels(buffer) {
  const png = PNG.sync.read(buffer);
  let count = 0;
  for (let i = 3; i < png.data.length; i += 4) {
    if (png.data[i] >= 240) count += 1;
  }
  return count;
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
      await image.evaluate(async (element) => {
        await element.decode();
      });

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
      const masked = opaquePixels(await image.screenshot({ omitBackground: true }));
      await image.evaluate((element) => {
        element.style.maskImage = "none";
        element.style.webkitMaskImage = "none";
      });
      const unmasked = opaquePixels(await image.screenshot({ omitBackground: true }));

      assert.ok(masked > 100, `${viewport.label}: ${item.selector} rendered no visible artwork`);
      assert.ok(unmasked > masked,
        `${viewport.label}: ${item.mask} did not remove any opaque pixels from the artwork (masked=${masked}, unmasked=${unmasked})`);

      console.log(
        `PASS ${viewport.label} ${item.selector}: ${state.naturalWidth}x${state.naturalHeight}, ${masked} visible opaque pixels after mask, ${unmasked - masked} pixels removed by mask`,
      );
    }
    await page.close();
  }
} finally {
  await browser.close();
}
