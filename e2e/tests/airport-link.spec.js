// @ts-check
const { test } = require("@playwright/test");
const { expect, isDevTarget } = require("../lib/globe");
const { expectNoUiOverlap } = require("../lib/ui-layout-check");
const { openMap } = require("../lib/map-page");

const NAV_ROW = ".mapDestinationLinks";
const AIRPORTS_LINK = '.mapDestinationLinks a[href="/airports"]';
const AIRPORTS_PATH = "/airports";
const AIRPORTS_TEXT = "Airports";
const NEW_TAB_TARGET = "_blank";
const SIDEBAR_TOGGLE = "#toggle_sidebar_control";
const HTTP_OK = 200;
const AIRPORT_INDEX_MARKER = 'id="hero-title"';
const LOCAL_SKIP_REASON = "the local recipe serves no airport pages; nginx falls back to index.html";
const NAV_ROW_GAP_PX = 2;
const CROPPED_BACKGROUND_ICONS = ["destinationIcon", "svg"];
const LAYOUT_SIZES = {
  desktop: [{ width: 1400, height: 900 }, { width: 800, height: 900 }],
  mobile: [null],
};

async function revealNavRow(page) {
  await expect(page.locator(NAV_ROW).first()).toBeAttached();
  if (!(await page.locator(NAV_ROW).first().isVisible())) await page.locator(SIDEBAR_TOGGLE).click();
}

test("the Airports card is visible in the right panel with a new-tab link to /airports", async ({ page, baseURL }) => {
  await openMap(page, baseURL);
  await revealNavRow(page);
  const link = page.locator(AIRPORTS_LINK);
  await expect(link).toBeVisible();
  await expect(link).toContainText(AIRPORTS_TEXT);
  await expect(link).toHaveAttribute("target", NEW_TAB_TARGET);
});

test("nothing in the destination row overlaps the Airports card", async ({ page, baseURL }, testInfo) => {
  const sizes = LAYOUT_SIZES[testInfo.project.name] || [null];
  await openMap(page, baseURL);
  for (const size of sizes) {
    if (size) await page.setViewportSize(size);
    await revealNavRow(page);
    await expect(page.locator(AIRPORTS_LINK)).toBeVisible();
    await expectNoUiOverlap(page, { within: NAV_ROW, minGapPx: NAV_ROW_GAP_PX, ignore: CROPPED_BACKGROUND_ICONS });
  }
});

test("the Airports link resolves", async ({ page, baseURL, request }) => {
  test.skip(!isDevTarget(), LOCAL_SKIP_REASON);
  await openMap(page, baseURL);
  await revealNavRow(page);
  const href = await page.locator(AIRPORTS_LINK).getAttribute("href");
  const response = await request.get(href);
  expect(response.status()).toBe(HTTP_OK);
  expect(await response.text()).toContain(AIRPORT_INDEX_MARKER);
});
