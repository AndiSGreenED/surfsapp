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

  // Diagnostic: locate opaque near-white regions in the original artwork.
  {
    const page = await browser.newPage();
    await page.goto(baseUrl, { waitUntil: "domcontentloaded" });
    for (const asset of ["wingfoiler.webp", "surferin.webp", "symbol.png"]) {
      const components = await page.evaluate(async (src) => {
        const image = new Image();
        image.src = src;
        await image.decode();
        const canvas = document.createElement("canvas");
        canvas.width = image.naturalWidth;
        canvas.height = image.naturalHeight;
        const context = canvas.getContext("2d", { willReadFrequently: true });
        context.drawImage(image, 0, 0);
        const { data } = context.getImageData(0, 0, canvas.width, canvas.height);
        const seen = new Uint8Array(canvas.width * canvas.height);
        const result = [];
        let targetPixels = null;
        for (let y = 0; y < canvas.height; y++) {
          for (let x = 0; x < canvas.width; x++) {
            const start = y * canvas.width + x;
            const p = start * 4;
            if (seen[start] || data[p + 3] < 128 ||
                data[p] < 225 || data[p + 1] < 225 || data[p + 2] < 225) continue;
            const queue = [start];
            const componentPixels = [];
            seen[start] = 1;
            let minX=x,maxX=x,minY=y,maxY=y,count=0;
            while(queue.length) {
              const index=queue.pop(), px=index%canvas.width, py=Math.floor(index/canvas.width);
              componentPixels.push(index);
              count++; minX=Math.min(minX,px); maxX=Math.max(maxX,px); minY=Math.min(minY,py); maxY=Math.max(maxY,py);
              for(const [nx,ny] of [[px-1,py],[px+1,py],[px,py-1],[px,py+1]]) {
                if(nx<0||ny<0||nx>=canvas.width||ny>=canvas.height) continue;
                const ni=ny*canvas.width+nx, qi=ni*4;
                if(seen[ni]||data[qi+3]<128||data[qi]<225||data[qi+1]<225||data[qi+2]<225) continue;
                seen[ni]=1; queue.push(ni);
              }
            }
            if(count>=4) result.push({count,minX,minY,maxX,maxY});
            if(src==="symbol.png" && minX===496 && minY===465 && maxX===635 && maxY===548) targetPixels = componentPixels;
          }
        }
        let targetPath = "";
        if(targetPixels) {
          const membership = new Uint8Array(canvas.width * canvas.height);
          for(const index of targetPixels) membership[index] = 1;
          const rectangles = [];
          for(let py=0;py<canvas.height;py++) {
            let px=0;
            while(px<canvas.width) {
              if(!membership[py*canvas.width+px]) { px++; continue; }
              const x0=px;
              while(px<canvas.width && membership[py*canvas.width+px]) px++;
              rectangles.push({x:x0,y:py,width:px-x0});
            }
          }
          targetPath = rectangles.map(r=>"M"+r.x+" "+r.y+"h"+r.width+"v1h-"+r.width+"Z").join("");
        }
        return {components:result.sort((a,b)=>b.count-a.count).slice(0,80),targetPath};
      }, asset);
      console.log("WHITE_COMPONENTS", asset, JSON.stringify(components.components));
      if(asset==="symbol.png") console.log("TARGET_GAP_PATH",components.targetPath);
    }
    await page.close();
  }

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
