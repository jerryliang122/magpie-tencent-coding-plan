// Standalone browser check with the same sandbox permissions as a static plugin page.
const { chromium } = require("playwright");
const assert = require("node:assert/strict");
const path = require("node:path");
(async () => {
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH,
  });
  try {
    const page = await browser.newPage({
      viewport: { width: 375, height: 800 },
    });
    await page.route("https://fixture.test/**", (route) => {
      const file = new URL(route.request().url()).pathname.slice(1);
      if (!file)
        return route.fulfill({
          contentType: "text/html",
          body: '<iframe width="345" height="720" sandbox="allow-scripts" src="/index.html"></iframe>',
        });
      if (file === "_magpie/bridge.js")
        return route.fulfill({
          contentType: "application/javascript",
          body: "window.magpie={ready:Promise.resolve(),options:{get:async()=>window.opts||{},set:async o=>{window.opts=structuredClone(o)}}}",
        });
      return route.fulfill({ path: path.join(process.cwd(), "page", file) });
    });
    await page.goto("https://fixture.test");
    const f = page.frames()[1];
    if (process.env.SCREENSHOT) {
      await page.setViewportSize({ width: 850, height: 1200 });
      await page.locator("iframe").evaluate((frame) => {
        frame.width = "810";
        frame.height = "1150";
      });
      await f.fill("#models", "example-model");
      await f.fill("#short", "850");
      await f.fill("#week", "8650");
      await f.fill("#month", "17650");
      await f.fill("#weekly", "2026-12-21T00:00");
      await f.fill("#monthly", "2027-01-07T00:00");
      await f.locator("h1").click();
      await f.locator("main").screenshot({ path: "docs/calibration.png" });
      await page.locator("iframe").evaluate((frame) => {
        frame.width = "345";
        frame.height = "720";
      });
      await page.setViewportSize({ width: 375, height: 800 });
    }
    await f.fill("#models", "glm-5, glm-5");
    await f.selectOption("#plan", "Pro");
    await f.click("#full");
    assert.equal(await f.inputValue("#short"), "6000");
    await f.fill("#weekly", "2099-01-01T00:00");
    await f.fill("#monthly", "2099-01-07T00:00");
    await f.check("#confirm");
    await f.click("#save");
    const saved = await f.evaluate(() => window.opts.calibration);
    assert.deepEqual(saved.left, [6000, 45000, 90000]);
    assert.equal(saved.weekly, Date.parse("2098-12-31T16:00:00Z"));
    await f.check("#free");
    await f.click("#settings");
    const opts = await f.evaluate(() => window.opts);
    assert.deepEqual(opts.calibration, saved);
    assert.deepEqual(opts.models, ["glm-5"]);
    assert.equal(opts.free, true);
    assert(
      await f.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    );
    console.log("Page calibration and options passed");
  } finally {
    await browser.close();
  }
})();
