import { test, expect } from "@playwright/test";

// The landing page's product loop (components/HeroLoop.tsx): it sits below
// the trust bar, can be paused, and does not start for reduced motion.

test("the demo sits between the trust bar and the features, inside the page width", async ({ page }) => {
  await page.goto("/");
  const demo = page.getByRole("region", { name: "Product demo" });
  await expect(demo).toBeVisible();
  const [trustY, demoY, featuresY] = await Promise.all([
    page.getByText(/Trusted by .* SoundCloud users/).first().evaluate((el) => el.getBoundingClientRect().top),
    demo.evaluate((el) => el.getBoundingClientRect().top),
    page.locator("#features").evaluate((el) => el.getBoundingClientRect().top),
  ]);
  expect(trustY).toBeLessThan(demoY);
  expect(demoY).toBeLessThan(featuresY);
  const video = demo.locator("video");
  const box = await video.boundingBox();
  const width = page.viewportSize()!.width;
  expect(box!.x).toBeGreaterThanOrEqual(0);
  expect(box!.x + box!.width).toBeLessThanOrEqual(width);
});

test("the demo plays muted and the button pauses and resumes it", async ({ page }) => {
  await page.goto("/");
  const video = page.locator("video");
  await expect(video).toHaveJSProperty("muted", true);
  const pause = page.getByRole("button", { name: "Pause the demo" });
  await expect(pause).toBeVisible();
  await pause.click();
  await expect(video).toHaveJSProperty("paused", true);
  const play = page.getByRole("button", { name: "Play the demo" });
  await play.click();
  await expect(video).toHaveJSProperty("paused", false);
});

test.describe("with reduced motion", () => {
  test.use({ reducedMotion: "reduce" });

  test("the demo stays on its poster until asked to play", async ({ page }) => {
    await page.goto("/");
    const video = page.locator("video");
    await expect(page.getByRole("button", { name: "Play the demo" })).toBeVisible();
    await page.waitForTimeout(500);
    await expect(video).toHaveJSProperty("paused", true);
    expect(await video.evaluate((v: HTMLVideoElement) => v.currentTime)).toBe(0);
  });
});

test("phones get the portrait cut and wider screens the wide one", async ({ page }) => {
  await page.goto("/");
  const video = page.locator("video");
  await expect(video).toHaveJSProperty("paused", false);
  const phone = page.viewportSize()!.width < 640;
  const src = await video.evaluate((v: HTMLVideoElement) => new URL(v.currentSrc).pathname);
  expect(src).toBe(phone ? "/hero-loop-phone.mp4" : "/hero-loop.mp4");
  const { ratio, poster } = await video.evaluate((v) => {
    const r = v.getBoundingClientRect();
    return { ratio: r.width / r.height, poster: getComputedStyle(v).backgroundImage };
  });
  expect(ratio).toBeCloseTo(phone ? 20 / 29 : 8 / 5, 1);
  expect(poster).toContain(phone ? "hero-loop-phone-poster.webp" : "hero-loop-poster.webp");
  // The button never covers the phone cut.
  const [v, b] = await Promise.all([video.boundingBox(), page.getByRole("button", { name: "Pause the demo" }).boundingBox()]);
  if (phone) expect(b!.y).toBeGreaterThanOrEqual(v!.y + v!.height - 1);
});
