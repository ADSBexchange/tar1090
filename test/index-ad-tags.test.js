"use strict";

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");

const WUNDERKIND_TAG_ID = "adsbexchange_1x1_bouncex";
const INDEX_HTML_PATH = path.join(__dirname, "../html/index.html");

test("the classic globe carries no Wunderkind tag", () => {
  const indexHtml = fs.readFileSync(INDEX_HTML_PATH, "utf8");
  assert.ok(!indexHtml.includes(WUNDERKIND_TAG_ID));
});
