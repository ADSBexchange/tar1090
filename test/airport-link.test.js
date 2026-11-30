"use strict";

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");

const INDEX_HTML = fs.readFileSync(path.join(__dirname, "..", "html", "index.html"), "utf8");
const ROW_PATTERN = /<span class="largeText mapNavigationLinks">([\s\S]*?)<\/span>/;
const ANCHOR_PATTERN = /<a\b[^>]*>[\s\S]*?<\/a>/g;
const AIRPORTS_PATH = "/airports";
const AIRPORTS_HREF = `href="${AIRPORTS_PATH}"`;
const HREF_VALUE_PATTERN = /\bhref="([^"]*)"/;
const AIRPORTS_TEXT_END = "Airports</a>";
const DISCORD_HREF = "discord.com/invite";
const TAILVISION_ID = 'id="tailvision_link"';
const TARGET_BLANK = 'target="_blank"';
const LARGE_TEXT_CLASS = 'class="largeText"';
const CLASS_ATTRIBUTE = 'class="';
const ICON_OPENING = '<svg class="navLinkIcon" width="16" height="16" viewBox="0 0 24 24" aria-hidden="true">';

const row = INDEX_HTML.match(ROW_PATTERN);
const anchors = (row && row[1].match(ANCHOR_PATTERN)) || [];
const airportsIndex = anchors.findIndex((anchor) => anchor.includes(AIRPORTS_HREF));
const airportsAnchor = anchors[airportsIndex] || "";
const openingTag = airportsAnchor.slice(0, airportsAnchor.indexOf(">") + 1);

test("exactly one Airports anchor ends with the Airports label", () => {
  assert.strictEqual(anchors.filter((anchor) => anchor.includes(AIRPORTS_HREF)).length, 1);
  assert.ok(airportsAnchor.endsWith(AIRPORTS_TEXT_END));
});

test("Airports anchor sits between Join Discord and Tailvision", () => {
  const discordIndex = anchors.findIndex((anchor) => anchor.includes(DISCORD_HREF));
  const tailvisionIndex = anchors.findIndex((anchor) => anchor.includes(TAILVISION_ID));
  assert.ok(discordIndex >= 0);
  assert.strictEqual(airportsIndex, discordIndex + 1);
  assert.strictEqual(tailvisionIndex, airportsIndex + 1);
});

test("Airports anchor opens in a new tab with a single largeText class", () => {
  assert.ok(openingTag.includes(TARGET_BLANK));
  assert.ok(openingTag.includes(LARGE_TEXT_CLASS));
  assert.strictEqual(openingTag.split(CLASS_ATTRIBUTE).length - 1, 1);
});

test("Airports anchor carries the inline nav icon", () => {
  assert.ok(airportsAnchor.includes(ICON_OPENING));
});

test("the Airports link's href is exactly /airports", () => {
  const labelled = anchors.filter((anchor) => anchor.endsWith(AIRPORTS_TEXT_END));
  assert.strictEqual(labelled.length, 1);
  const hrefMatch = labelled[0].match(HREF_VALUE_PATTERN);
  assert.ok(hrefMatch);
  assert.strictEqual(hrefMatch[1], AIRPORTS_PATH);
});
