"use strict";

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");

const INDEX_HTML = fs.readFileSync(path.join(__dirname, "..", "html", "index.html"), "utf8");
const NAV_ROW_PATTERN = /<span class="largeText mapNavigationLinks">([\s\S]*?)<\/span>\s*<\/div>/;
const DESTINATION_ROW_PATTERN = /<div class="mapDestinationLinks">([\s\S]*?)<\/div>/;
const ANCHOR_PATTERN = /<a\b[^>]*>[\s\S]*?<\/a>/g;
const AIRPORTS_PATH = "/airports";
const AIRPORTS_HREF = `href="${AIRPORTS_PATH}"`;
const HREF_VALUE_PATTERN = /\bhref="([^"]*)"/;
const AIRPORTS_TITLE = '<span class="destinationTitle">Airports<span class="newBadge">NEW</span></span>';
const TAILVISION_ID = 'id="tailvision_link"';
const AIRPORTS_ID = 'id="airports_link"';
const TARGET_BLANK = 'target="_blank"';
const DESTINATION_CLASS = 'class="destinationLink"';
const CLASS_ATTRIBUTE = 'class="';
const ICON_OPENING = '<span class="destinationTile"><svg class="destinationIcon" width="72" height="72" viewBox="0 0 24 24" aria-hidden="true">';
const DESCRIPTION_CLASS = 'class="destinationDescription"';

const navRow = INDEX_HTML.match(NAV_ROW_PATTERN);
const destinationRow = INDEX_HTML.match(DESTINATION_ROW_PATTERN);
const navAnchors = (navRow && navRow[1].match(ANCHOR_PATTERN)) || [];
const anchors = (destinationRow && destinationRow[1].match(ANCHOR_PATTERN)) || [];
const airportsIndex = anchors.findIndex((anchor) => anchor.includes(AIRPORTS_HREF));
const airportsAnchor = anchors[airportsIndex] || "";
const openingTag = airportsAnchor.slice(0, airportsAnchor.indexOf(">") + 1);

test("the help chip row no longer carries Airports or Tailvision", () => {
  assert.ok(navAnchors.length > 0);
  assert.strictEqual(navAnchors.filter((anchor) => anchor.includes(AIRPORTS_HREF) || anchor.includes(TAILVISION_ID)).length, 0);
});

test("Airports shares the destination row with Tailvision, after it", () => {
  const tailvisionIndex = anchors.findIndex((anchor) => anchor.includes(TAILVISION_ID));
  assert.strictEqual(anchors.length, 2);
  assert.strictEqual(tailvisionIndex, 0);
  assert.strictEqual(airportsIndex, 1);
});

test("Airports card opens in a new tab with one destinationLink class and its id", () => {
  assert.ok(openingTag.includes(TARGET_BLANK));
  assert.ok(openingTag.includes(DESTINATION_CLASS));
  assert.ok(openingTag.includes(AIRPORTS_ID));
  assert.strictEqual(openingTag.split(CLASS_ATTRIBUTE).length - 1, 1);
});

test("Airports card carries the plane icon, NEW badge and a description", () => {
  assert.ok(airportsAnchor.includes(ICON_OPENING));
  assert.ok(airportsAnchor.includes(AIRPORTS_TITLE));
  assert.ok(airportsAnchor.includes(DESCRIPTION_CLASS));
});

test("the Airports link's href is exactly /airports", () => {
  const hrefMatch = openingTag.match(HREF_VALUE_PATTERN);
  assert.ok(hrefMatch);
  assert.strictEqual(hrefMatch[1], AIRPORTS_PATH);
});
