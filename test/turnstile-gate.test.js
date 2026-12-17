"use strict";

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const SOURCE = fs.readFileSync(path.join(__dirname, "../html/turnstile-gate.js"), "utf8");
const STORAGE_KEY = "globeTurnstileExp";

function memoryStorage(initial) {
  const data = Object.assign({}, initial);
  return {
    data,
    getItem: (k) => (k in data ? data[k] : null),
    setItem: (k, v) => { data[k] = String(v); },
    removeItem: (k) => { delete data[k]; },
  };
}

// Loads turnstile-gate.js into a fresh context with a stub DOM, Turnstile API
// and token endpoint. Timers are recorded, and run only when a test calls one.
// `onExecute` replaces the default challenge, which passes at once.
// `clock`, when given, replaces Date.now inside the gate: { t: <ms> }.
// `cookiesKept: false` makes document.cookie drop writes, as a per-site block does.
// `silentKey` sets turnstileSilentSiteKey; `onSilentExecute` replaces the silent
// widget's challenge, which passes at once by default.
// `protocol` sets location.protocol; every document.cookie write is recorded.
// `deviceAhead` (ms) gives the token response a Date header: the device clock
// minus that much. Without it the response has no Date header.
// Listeners for focus and visibilitychange are kept in `listeners`.
// `refusalMarker`, when given, is a function whose value the token answer
// carries as `refusalMarker` (left out when it returns undefined).
function loadGate({ storage, mintExp = 2000000000, onExecute, scriptFails = false, cookieEnabled, cookiesKept = true, clock, silentKey, onSilentExecute, protocol = "https:", deviceAhead, refusalMarker } = {}) {
  const calls = { scripts: 0, executes: 0, silentExecutes: 0, posts: 0, bodies: [], cookieWrites: [] };
  const listeners = [];
  const deviceNow = () => (clock ? clock.t : Date.now());
  const timers = [];
  const elements = [];
  let renderOptions = null;
  let silentOptions = null;
  const ctx = {
    turnstileSiteKey: "0xSITEKEY",
    turnstileSilentSiteKey: silentKey,
    localStorage: storage,
    Date: clock ? { now: () => clock.t, parse: Date.parse } : Date,
    JSON,
    Promise,
    parseInt,
    String,
    Error,
    setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    clearTimeout: () => {},
    fetch: (_url, init) => {
      calls.posts++;
      calls.bodies.push(JSON.parse(init.body));
      const date = deviceAhead === undefined ? null : new Date(deviceNow() - deviceAhead).toUTCString();
      return Promise.resolve({
        ok: true,
        headers: { get: (name) => (name === "Date" ? date : null) },
        json: () => {
          const marker = refusalMarker ? refusalMarker() : undefined;
          return Promise.resolve(marker === undefined ? { ok: true, exp: mintExp } : { ok: true, exp: mintExp, refusalMarker: marker });
        },
      });
    },
    turnstile: {
      render: (_el, opts) => {
        if (opts.sitekey === silentKey) { silentOptions = opts; return "silent"; }
        renderOptions = opts;
        return "w1";
      },
      execute: (id) => {
        if (id === "silent") {
          calls.silentExecutes++;
          if (onSilentExecute) onSilentExecute(silentOptions);
          else Promise.resolve().then(() => silentOptions.callback("silent-tok"));
          return;
        }
        calls.executes++;
        if (onExecute) onExecute(renderOptions);
        else Promise.resolve().then(() => renderOptions.callback("tok"));
      },
      reset: () => {},
    },
  };
  ctx.document = {
    body: { appendChild: () => {} },
    head: {
      appendChild: (el) => {
        calls.scripts++;
        Promise.resolve().then(() => (scriptFails ? el.onerror() : ctx.globeOnTurnstileLoad()));
      },
    },
    getElementById: () => null,
    createElement: () => {
      const el = {
        style: {}, setAttribute: () => {}, appendChild: () => {},
        addEventListener: (type, fn) => { if (type === "click") el.click = fn; },
      };
      elements.push(el);
      return el;
    },
    addEventListener: (type, fn) => listeners.push({ type, fn }),
    hidden: false,
  };
  let jar = "";
  Object.defineProperty(ctx.document, "cookie", {
    get: () => jar,
    set: (v) => {
      calls.cookieWrites.push(v);
      if (!cookiesKept) return;
      const [pair] = v.split(";");
      jar = /Max-Age=0/.test(v) ? "" : pair;
    },
  });
  ctx.addEventListener = (type, fn) => listeners.push({ type, fn });
  ctx.location = { protocol };
  if (cookieEnabled !== undefined) ctx.navigator = { cookieEnabled };
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(SOURCE, ctx);
  return { ctx, calls, timers, elements, listeners };
}

const flush = () => new Promise((r) => setImmediate(r));
// Token request bodies without the device clock, which every one carries.
const withoutClock = (bodies) => bodies.map(({ clientNow, ...rest }) => rest);
const overlayOf = (elements) => elements.find((el) => el.id === "turnstile-gate-overlay");
const titleOf = (elements) => elements.find((el) => el.id === "turnstile-gate-title");

const nowSec = () => Math.floor(Date.now() / 1000);

test("mints on load when nothing is stored, and stores the expiry", async () => {
  const storage = memoryStorage();
  const exp = nowSec() + 3600;
  const { ctx, calls } = loadGate({ storage, mintExp: exp });
  await ctx.globeTokenReady;
  assert.strictEqual(calls.executes, 1);
  assert.strictEqual(calls.posts, 1);
  assert.strictEqual(storage.data[STORAGE_KEY], String(exp));
});

test("skips the challenge when a stored expiry has life left", async () => {
  const storage = memoryStorage({ [STORAGE_KEY]: String(nowSec() + 1800) });
  const { ctx, calls } = loadGate({ storage });
  await ctx.globeTokenReady;
  assert.strictEqual(calls.scripts, 0);
  assert.strictEqual(calls.executes, 0);
  assert.strictEqual(calls.posts, 0);
});

test("mints when the stored expiry is inside the refresh margin", async () => {
  const storage = memoryStorage({ [STORAGE_KEY]: String(nowSec() + 120) });
  const { ctx, calls } = loadGate({ storage });
  await ctx.globeTokenReady;
  assert.strictEqual(calls.posts, 1);
});

test("a forced mint ignores and replaces the stored expiry", async () => {
  const storage = memoryStorage({ [STORAGE_KEY]: String(nowSec() + 1800) });
  const exp = nowSec() + 3600;
  const { ctx, calls } = loadGate({ storage, mintExp: exp });
  await ctx.globeTokenReady;
  await ctx.globeEnsureToken(true);
  assert.strictEqual(calls.posts, 1);
  assert.strictEqual(storage.data[STORAGE_KEY], String(exp));
});

test("mints when storage throws", async () => {
  const throwing = {
    getItem: () => { throw new Error("blocked"); },
    setItem: () => { throw new Error("blocked"); },
    removeItem: () => { throw new Error("blocked"); },
  };
  const { ctx, calls } = loadGate({ storage: throwing });
  await ctx.globeTokenReady;
  assert.strictEqual(calls.posts, 1);
});

test("the refresh timer adopts a fresher expiry stored by another tab", async () => {
  const storage = memoryStorage({ [STORAGE_KEY]: String(nowSec() + 1800) });
  const { ctx, calls, timers } = loadGate({ storage });
  await ctx.globeTokenReady;
  const refresh = timers.find((t) => t.ms > 60 * 1000);
  const fresher = nowSec() + 3600;
  storage.data[STORAGE_KEY] = String(fresher);
  refresh.fn();
  assert.strictEqual(calls.posts, 0);
  const rescheduled = timers[timers.length - 1];
  assert.ok(rescheduled.ms > 50 * 60 * 1000);
});

test("the refresh timer mints when no fresher expiry is stored", async () => {
  const storage = memoryStorage({ [STORAGE_KEY]: String(nowSec() + 1800) });
  const { ctx, calls, timers } = loadGate({ storage });
  await ctx.globeTokenReady;
  const refresh = timers.find((t) => t.ms > 60 * 1000);
  storage.data[STORAGE_KEY] = String(nowSec() + 60);
  refresh.fn();
  await ctx.globeEnsureToken(false);
  assert.strictEqual(calls.posts, 1);
});

// A session stored by an earlier load, so that the load mints nothing.
const storedSession = () => memoryStorage({ [STORAGE_KEY]: String(nowSec() + 1800) });

test("a tick after the silent-challenge timeout still mints", async () => {
  const storage = storedSession();
  let opts = null;
  const { ctx, calls, timers, elements } = loadGate({
    storage,
    onExecute: (o) => { opts = o; o["before-interactive-callback"](); },
  });
  const done = ctx.globeEnsureToken(true);
  await flush();
  assert.strictEqual(overlayOf(elements).style.visibility, "visible");
  const timeout = timers.find((t) => t.ms === 30 * 1000);
  timeout.fn();
  timers[timers.length - 1].fn();
  assert.strictEqual(calls.posts, 0);
  opts["after-interactive-callback"]();
  opts.callback("tok");
  await done;
  assert.strictEqual(calls.posts, 1);
  assert.strictEqual(overlayOf(elements).style.visibility, "hidden");
});

test("a failure while the checkbox is shown replaces it with the reload message", async () => {
  const storage = storedSession();
  const { ctx, calls, elements } = loadGate({
    storage,
    onExecute: (o) => { o["before-interactive-callback"](); o["error-callback"](); },
  });
  await ctx.globeEnsureToken(true);
  assert.strictEqual(calls.posts, 0);
  assert.strictEqual(overlayOf(elements).style.visibility, "visible");
  assert.strictEqual(titleOf(elements).textContent, "Flight data could not be verified");
  assert.ok(elements.some((el) => /challenges\.cloudflare\.com/.test(el.textContent || "")));
});

test("a failure during a silent challenge keeps the overlay hidden", async () => {
  const storage = memoryStorage();
  const { ctx, elements } = loadGate({
    storage,
    onExecute: (o) => { o["error-callback"](); },
  });
  await ctx.globeTokenReady;
  assert.strictEqual(overlayOf(elements).style.visibility, "hidden");
});

const hintOf = (elements) => elements.map((el) => el.textContent || "").join(" ");

test("a refusal right after a mint retries without minting again", async () => {
  const storage = memoryStorage();
  const clock = { t: Date.now() };
  const { ctx, calls } = loadGate({ storage, mintExp: nowSec() + 3600, clock });
  await ctx.globeTokenReady;
  clock.t += 3000;
  await ctx.globeEnsureToken(true);
  assert.strictEqual(calls.posts, 1);
});

const retryOf = (elements) => elements.find((el) => el.textContent === "Retry");
const noticeOf = (elements) => elements.find((el) => el.id === "turnstile-gate-notice");
// The notice's line.
const noticeTextOf = (elements) => elements[elements.indexOf(noticeOf(elements)) + 1].textContent;
const AUTO_RETRY_MIN = [5, 15, 30, 60];

// Three refusal-driven mints 15 s apart after the load-time mint.
async function reachStuck(ctx, clock) {
  await ctx.globeTokenReady;
  for (let i = 0; i < 3; i++) {
    clock.t += 15000;
    await ctx.globeEnsureToken(true);
  }
}

test("a third refusal-driven mint inside two minutes shows the notice, not the card, and stops minting", async () => {
  const storage = memoryStorage();
  const clock = { t: Date.now() };
  const { ctx, calls, elements, timers } = loadGate({ storage, mintExp: nowSec() + 3600, clock });
  await ctx.globeTokenReady;
  for (let i = 0; i < 2; i++) {
    clock.t += 15000;
    await ctx.globeEnsureToken(true);
  }
  assert.strictEqual(noticeOf(elements), undefined);
  clock.t += 15000;
  await ctx.globeEnsureToken(true);
  assert.strictEqual(calls.posts, 4);
  assert.strictEqual(overlayOf(elements).style.visibility, "hidden");
  assert.strictEqual(noticeOf(elements).style.display, "flex");
  assert.strictEqual(noticeTextOf(elements), "Flight history is paused.");
  assert.ok(retryOf(elements));
  assert.strictEqual(timers.at(-1).ms, 5 * 60 * 1000);
  clock.t += 15000;
  await ctx.globeEnsureToken(true);
  assert.strictEqual(calls.executes, 4);
});

test("refusal-driven mints further apart than two minutes do not stop the gate", async () => {
  const clock = { t: Date.now() };
  const { ctx, calls, elements } = loadGate({ storage: memoryStorage(), mintExp: nowSec() + 3600, clock });
  await ctx.globeTokenReady;
  for (let i = 0; i < 4; i++) {
    clock.t += 61000;
    await ctx.globeEnsureToken(true);
  }
  assert.strictEqual(calls.posts, 5);
  assert.strictEqual(overlayOf(elements).style.visibility, "hidden");
});

test("scheduled, backoff and focus mints do not count towards the stuck card", async () => {
  // Every mint answers with an expiry already inside the margin, so each one
  // schedules the next a minute later; focus events mint in between.
  const clock = { t: Date.now() };
  const { ctx, calls, timers, elements, listeners } = loadGate({
    storage: memoryStorage(), mintExp: Math.floor(clock.t / 1000) + 60, clock,
  });
  await ctx.globeTokenReady;
  const focus = listeners.find((l) => l.type === "focus").fn;
  for (let i = 0; i < 3; i++) {
    clock.t += 20000;
    focus();
    await ctx.globeEnsureToken(false);
    clock.t += 20000;
    timers[timers.length - 1].fn();
    await ctx.globeEnsureToken(false);
  }
  assert.ok(calls.posts >= 6, String(calls.posts));
  assert.notStrictEqual(overlayOf(elements).style.visibility, "visible");
});

test("a refusal right after a scheduled mint still retries without minting", async () => {
  const clock = { t: Date.now() };
  const storage = memoryStorage({ [STORAGE_KEY]: String(Math.floor(clock.t / 1000) + 1800) });
  const { ctx, calls, timers } = loadGate({ storage, mintExp: Math.floor(clock.t / 1000) + 3600, clock });
  await ctx.globeTokenReady;
  clock.t += 1500 * 1000;
  storage.data[STORAGE_KEY] = String(Math.floor(clock.t / 1000) + 60);
  timers.find((t) => t.ms > 60 * 1000).fn();
  await ctx.globeEnsureToken(false);
  assert.strictEqual(calls.posts, 1);
  clock.t += 3000;
  await ctx.globeEnsureToken(true);
  assert.strictEqual(calls.posts, 1);
});

test("Retry mints at once, removes the notice and counts refusals afresh", async () => {
  const clock = { t: Date.now() };
  const { ctx, calls, elements } = loadGate({ storage: memoryStorage(), mintExp: nowSec() + 3600, clock });
  await reachStuck(ctx, clock);
  assert.strictEqual(calls.posts, 4);
  clock.t += 15000;
  const done = retryOf(elements).click();
  assert.strictEqual(retryOf(elements).disabled, true);
  assert.strictEqual(noticeTextOf(elements), "Flight history is paused.");
  assert.strictEqual(await done, true);
  assert.strictEqual(calls.posts, 5);
  assert.strictEqual(retryOf(elements).disabled, false);
  assert.strictEqual(noticeOf(elements).style.display, "none");
  clock.t += 15000;
  await ctx.globeEnsureToken(true);
  assert.strictEqual(calls.posts, 6);
  assert.strictEqual(noticeOf(elements).style.display, "none");
  assert.strictEqual(overlayOf(elements).style.visibility, "hidden");
});

test("the stuck stop retries by itself after 5 minutes, and later stops wait 15, 30 and 60", async () => {
  const clock = { t: Date.now() };
  const { ctx, calls, elements, timers } = loadGate({ storage: memoryStorage(), mintExp: nowSec() + 3600, clock });
  await ctx.globeTokenReady;
  for (const min of [...AUTO_RETRY_MIN, 60]) {
    for (let i = 0; i < 3; i++) {
      clock.t += 15000;
      await ctx.globeEnsureToken(true);
    }
    assert.strictEqual(noticeOf(elements).style.display, "flex");
    const auto = timers[timers.length - 1];
    assert.strictEqual(auto.ms, min * 60 * 1000);
    const before = calls.posts;
    clock.t += auto.ms;
    auto.fn();
    await ctx.globeEnsureToken(false);
    await flush();
    assert.strictEqual(calls.posts, before + 1);
    // Recovery takes the notice away without a word.
    assert.strictEqual(noticeOf(elements).style.display, "none");
  }
});

test("Retry cancels the automatic retry", async () => {
  const clock = { t: Date.now() };
  const { ctx, calls, elements, timers } = loadGate({ storage: memoryStorage(), mintExp: nowSec() + 3600, clock });
  await reachStuck(ctx, clock);
  const auto = timers[timers.length - 1];
  await retryOf(elements).click();
  const after = calls.posts;
  auto.fn();
  await flush();
  assert.strictEqual(calls.posts, after);
});

test("a scheduled refresh that mints starts the retry waits again at 5 minutes", async () => {
  const clock = { t: Date.now() };
  const { ctx, elements, timers } = loadGate({ storage: memoryStorage(), mintExp: nowSec() + 3600, clock });
  await reachStuck(ctx, clock);
  timers.find((t) => t.ms === 5 * 60 * 1000).fn();
  await ctx.globeEnsureToken(false);
  for (let i = 0; i < 3; i++) {
    clock.t += 15000;
    await ctx.globeEnsureToken(true);
  }
  assert.strictEqual(timers.at(-1).ms, 15 * 60 * 1000);
  await retryOf(elements).click();
  // The retry's session reaches its scheduled refresh.
  clock.t += 3600 * 1000;
  timers.filter((t) => t.ms === 60 * 1000 || t.ms >= 50 * 60 * 1000).at(-1).fn();
  await ctx.globeEnsureToken(false);
  for (let i = 0; i < 3; i++) {
    clock.t += 15000;
    await ctx.globeEnsureToken(true);
  }
  assert.strictEqual(timers.at(-1).ms, 5 * 60 * 1000);
});

test("a retry whose token request is refused reports false and is stuck again, at the same wait", async () => {
  const clock = { t: Date.now() };
  const { ctx, calls, elements, timers } = loadGate({ storage: memoryStorage(), mintExp: nowSec() + 3600, clock });
  await reachStuck(ctx, clock);
  ctx.fetch = (_url, init) => {
    calls.posts++;
    calls.bodies.push(JSON.parse(init.body));
    return Promise.resolve({ ok: false, headers: { get: () => null }, json: () => Promise.resolve({ ok: false }) });
  };
  assert.strictEqual(await retryOf(elements).click(), false);
  assert.strictEqual(noticeOf(elements).style.display, "flex");
  assert.strictEqual(timers.at(-1).ms, 5 * 60 * 1000);
});

test("the cookie stop takes no Retry and does not retry by itself", async () => {
  const { ctx, calls, timers } = loadGate({ storage: memoryStorage(), cookieEnabled: false });
  await ctx.globeTokenReady;
  assert.strictEqual(timers.some((t) => t.ms >= 5 * 60 * 1000), false);
  assert.strictEqual(calls.posts, 0);
});

test("each token request carries the device clock, read after the challenge", async () => {
  const clock = { t: Date.now() };
  let pass = null;
  const { ctx, calls } = loadGate({ storage: memoryStorage(), clock, onExecute: (o) => { pass = o; } });
  await flush();
  clock.t += 20000;
  pass.callback("tok");
  await ctx.globeTokenReady;
  assert.strictEqual(calls.bodies[0].clientNow, clock.t);
});

for (const [label, ahead] of [["2 h fast", 2 * 3600 * 1000], ["2 h slow", -2 * 3600 * 1000]]) {
  test(`a device clock ${label} schedules the refresh 5 minutes before the server expiry`, async () => {
    const clock = { t: Math.floor(Date.now() / 1000) * 1000 };
    const serverSec = Math.floor((clock.t - ahead) / 1000);
    const storage = memoryStorage();
    const { ctx, calls, timers, listeners } = loadGate({ storage, mintExp: serverSec + 3600, clock, deviceAhead: ahead });
    await ctx.globeTokenReady;
    assert.strictEqual(calls.posts, 1);
    assert.strictEqual(storage.data["globeTurnstileClockOffset"], String(-ahead));
    assert.strictEqual(timers[timers.length - 1].ms, 55 * 60 * 1000);
    const focus = listeners.find((l) => l.type === "focus").fn;
    const visible = listeners.find((l) => l.type === "visibilitychange").fn;
    for (let i = 0; i < 54; i++) {
      clock.t += 60000;
      focus();
      visible();
    }
    await ctx.globeEnsureToken(false);
    assert.strictEqual(calls.posts, 2, "only the explicit call above mints");
  });

  test(`a device clock ${label} adopts a stored session with its stored offset`, async () => {
    const clock = { t: Math.floor(Date.now() / 1000) * 1000 };
    const serverSec = Math.floor((clock.t - ahead) / 1000);
    const storage = memoryStorage({ [STORAGE_KEY]: String(serverSec + 1800), globeTurnstileClockOffset: String(-ahead) });
    const { ctx, calls, timers } = loadGate({ storage, clock, deviceAhead: ahead });
    await ctx.globeTokenReady;
    assert.strictEqual(calls.posts, 0);
    assert.strictEqual(timers.find((t) => t.ms > 60 * 1000).ms, 25 * 60 * 1000);
  });
}

test("without a Date header the expiry is compared with the device clock", async () => {
  const clock = { t: Math.floor(Date.now() / 1000) * 1000 };
  const storage = memoryStorage();
  const { ctx, timers } = loadGate({ storage, mintExp: clock.t / 1000 + 3600, clock });
  await ctx.globeTokenReady;
  assert.strictEqual(storage.data["globeTurnstileClockOffset"], "0");
  assert.strictEqual(timers[timers.length - 1].ms, 55 * 60 * 1000);
});

test("an unparsable or implausible stored offset is ignored", async () => {
  for (const bad of ["abc", "", String(1e15), "Infinity"]) {
    const clock = { t: Math.floor(Date.now() / 1000) * 1000 };
    const storage = memoryStorage({ [STORAGE_KEY]: String(clock.t / 1000 + 1800), globeTurnstileClockOffset: bad });
    const { ctx, calls, timers } = loadGate({ storage, clock });
    await ctx.globeTokenReady;
    assert.strictEqual(calls.posts, 0, bad);
    assert.strictEqual(timers.find((t) => t.ms > 60 * 1000).ms, 25 * 60 * 1000, bad);
  }
});

test("a browser with cookies off gets the cookie message without a challenge", async () => {
  const storage = memoryStorage();
  const { ctx, calls, elements } = loadGate({ storage, cookieEnabled: false });
  await ctx.globeTokenReady;
  assert.strictEqual(calls.scripts, 0);
  assert.strictEqual(overlayOf(elements).style.visibility, "visible");
  assert.match(hintOf(elements), /not keeping this site's cookies/);
});

test("a Turnstile script that fails to load shows the blocker message", async () => {
  const storage = memoryStorage();
  const { ctx, calls, elements } = loadGate({ storage, scriptFails: true });
  await ctx.globeTokenReady;
  assert.strictEqual(calls.posts, 0);
  assert.strictEqual(overlayOf(elements).style.visibility, "visible");
  assert.match(hintOf(elements), /challenges\.cloudflare\.com did not load/);
});

test("a site-level cookie block shows the cookie message without a challenge", async () => {
  const storage = memoryStorage();
  const { ctx, calls, elements } = loadGate({ storage, cookiesKept: false });
  await ctx.globeTokenReady;
  assert.strictEqual(calls.scripts, 0);
  assert.strictEqual(overlayOf(elements).style.visibility, "visible");
  assert.match(hintOf(elements), /not keeping this site's cookies/);
});

test("over HTTPS the cookie probe uses the session cookie's cross-site attributes", async () => {
  const { ctx, calls } = loadGate({ storage: memoryStorage() });
  await ctx.globeTokenReady;
  assert.strictEqual(calls.cookieWrites.length, 2);
  for (const w of calls.cookieWrites) {
    assert.match(w, /^globe_cookie_probe=/);
    assert.match(w, /; SameSite=None; Secure; Partitioned$/);
  }
});

test("over HTTP the cookie probe uses SameSite=Lax without Secure", async () => {
  const { ctx, calls } = loadGate({ storage: memoryStorage(), protocol: "http:" });
  await ctx.globeTokenReady;
  assert.strictEqual(calls.cookieWrites.length, 2);
  for (const w of calls.cookieWrites) {
    assert.match(w, /; SameSite=Lax$/);
    assert.doesNotMatch(w, /Secure/);
  }
});

test("the silent widget's token is sent with widget: silent and the managed widget never runs", async () => {
  const storage = memoryStorage();
  const { ctx, calls } = loadGate({ storage, silentKey: "0xSILENT" });
  await ctx.globeTokenReady;
  assert.strictEqual(calls.silentExecutes, 1);
  assert.strictEqual(calls.executes, 0);
  assert.deepStrictEqual(withoutClock(calls.bodies), [{ token: "silent-tok", widget: "silent" }]);
});

test("a failed silent check falls back to the managed widget", async () => {
  const storage = memoryStorage();
  const { ctx, calls } = loadGate({ storage, silentKey: "0xSILENT", onSilentExecute: (o) => o["error-callback"]() });
  await ctx.globeTokenReady;
  assert.strictEqual(calls.silentExecutes, 1);
  assert.strictEqual(calls.executes, 1);
  assert.deepStrictEqual(withoutClock(calls.bodies), [{ token: "tok" }]);
});

test("a silent check that never settles falls back after the timeout", async () => {
  const storage = memoryStorage();
  const { ctx, calls, timers } = loadGate({ storage, silentKey: "0xSILENT", onSilentExecute: () => {} });
  await flush();
  assert.strictEqual(calls.executes, 0);
  timers.find((t) => t.ms === 30 * 1000).fn();
  await ctx.globeTokenReady;
  assert.strictEqual(calls.executes, 1);
  assert.deepStrictEqual(withoutClock(calls.bodies), [{ token: "tok" }]);
});

test("an unrendered silent key placeholder leaves only the managed widget", async () => {
  const storage = memoryStorage();
  const { ctx, calls } = loadGate({ storage, silentKey: "__TURNSTILE_SILENT_SITE_KEY__" });
  await ctx.globeTokenReady;
  assert.strictEqual(calls.silentExecutes, 0);
  assert.deepStrictEqual(withoutClock(calls.bodies), [{ token: "tok" }]);
});

const MIN_RENEW_MS = 50 * 60 * 1000;

test("a device clock 2 h fast with no Date header mints once, not every 60 s", async () => {
  const ahead = 2 * 3600 * 1000;
  const clock = { t: Date.now() };
  const storage = memoryStorage();
  // The server's hour, from its own clock; without the header the page cannot tell.
  const exp = Math.floor((clock.t - ahead) / 1000) + 3600;
  const { ctx, calls, timers, listeners } = loadGate({ storage, mintExp: exp, clock });
  await ctx.globeTokenReady;
  await flush();
  assert.strictEqual(calls.posts, 1);
  const refresh = timers.at(-1);
  assert.strictEqual(refresh.ms, MIN_RENEW_MS);
  const focus = listeners.find((l) => l.type === "focus").fn;
  for (let i = 0; i < 49; i++) {
    clock.t += 60 * 1000;
    focus();
    await flush();
  }
  assert.strictEqual(calls.posts, 1);
  assert.strictEqual(storage.data.globeTurnstileMintAt, String(clock.t - 49 * 60 * 1000));
  // A reload inside the 50 minutes adopts the session from its mint time.
  const reload = loadGate({ storage, mintExp: exp, clock });
  await reload.ctx.globeTokenReady;
  assert.strictEqual(reload.calls.posts, 0);
  assert.strictEqual(reload.timers.at(-1).ms, 60 * 1000);
  // The first page renews when its timer fires, 50 minutes after the mint.
  clock.t += 60 * 1000;
  refresh.fn();
  await flush();
  await flush();
  assert.strictEqual(calls.posts, 2);
});

test("a refused request still mints inside the 50 minutes, after the 10 s guard", async () => {
  const clock = { t: Date.now() };
  const { ctx, calls } = loadGate({ storage: memoryStorage(), mintExp: nowSec() + 3600, clock });
  await ctx.globeTokenReady;
  clock.t += 20000;
  await ctx.globeEnsureToken(true);
  assert.strictEqual(calls.posts, 2);
});

test("a load-time mint gives up when the challenge wants a tick, and shows nothing", async () => {
  const { ctx, calls, elements } = loadGate({
    storage: memoryStorage(),
    onExecute: (o) => { o["before-interactive-callback"](); },
  });
  await ctx.globeTokenReady;
  await flush();
  assert.strictEqual(calls.posts, 0);
  assert.notStrictEqual(overlayOf(elements).style.visibility, "visible");
});

test("a refused gated request joining the load-time mint lets it show the checkbox", async () => {
  const { ctx, calls, elements } = loadGate({
    storage: memoryStorage(),
    onExecute: (o) => { o["before-interactive-callback"](); },
  });
  void ctx.globeEnsureToken(true);
  await flush();
  assert.strictEqual(calls.executes, 1);
  assert.strictEqual(overlayOf(elements).style.visibility, "visible");
});

test("after a quiet mint gave up on the tick, a refused gated request asks", async () => {
  const { ctx, calls, elements } = loadGate({
    storage: memoryStorage(),
    onExecute: (o) => { o["before-interactive-callback"](); },
  });
  await ctx.globeTokenReady;
  await flush();
  assert.notStrictEqual(overlayOf(elements).style.visibility, "visible");
  void ctx.globeEnsureToken(true);
  await flush();
  assert.strictEqual(calls.executes, 2);
  assert.strictEqual(overlayOf(elements).style.visibility, "visible");
});

test("a quiet refusal (a live poll) does not bring up the checkbox", async () => {
  const { ctx, calls, elements } = loadGate({
    storage: storedSession(),
    onExecute: (o) => { o["before-interactive-callback"](); },
  });
  await ctx.globeEnsureToken(true, true);
  await flush();
  assert.strictEqual(calls.posts, 0);
  assert.notStrictEqual(overlayOf(elements).style.visibility, "visible");
});

test("the stuck state's own retry stays quiet; Retry may show the checkbox", async () => {
  const clock = { t: Date.now() };
  let ask = false;
  const { ctx, calls, elements, timers } = loadGate({
    storage: memoryStorage(), mintExp: nowSec() + 3600, clock,
    onExecute: (o) => {
      if (ask) o["before-interactive-callback"]();
      else Promise.resolve().then(() => o.callback("tok"));
    },
  });
  await reachStuck(ctx, clock);
  ask = true;
  timers.at(-1).fn();
  await flush();
  await flush();
  assert.notStrictEqual(overlayOf(elements).style.visibility, "visible");
  assert.strictEqual(noticeOf(elements).style.display, "flex");
  void retryOf(elements).click();
  await flush();
  await flush();
  assert.strictEqual(overlayOf(elements).style.visibility, "visible");
  assert.strictEqual(calls.posts, 4);
});

// ── The gate's own refusals (refusal marker) ──────────────────────────────

// A refused response as jQuery (getResponseHeader) or fetch (headers.get) gives it.
const jqxhr = (status, marker) => ({ status, getResponseHeader: (name) => (name === "X-Globe-Gate" ? (marker || null) : null) });
const fetchResponse = (status, marker) => ({ status, headers: { get: (name) => (name === "X-Globe-Gate" ? (marker || null) : null) } });

test("an old server (no refusalMarker): every 403 is the gate's, from jQuery or fetch, and three stop", async () => {
  const clock = { t: Date.now() };
  const { ctx, calls, elements } = loadGate({ storage: memoryStorage(), mintExp: nowSec() + 3600, clock });
  await ctx.globeTokenReady;
  assert.strictEqual(ctx.globeGateRefusal(jqxhr(403)), true);
  assert.strictEqual(ctx.globeGateRefusal(fetchResponse(403)), true);
  assert.strictEqual(ctx.globeGateRefusal(jqxhr(404)), false);
  for (let i = 0; i < 3; i++) {
    clock.t += 15000;
    assert.strictEqual(ctx.globeGateRefusal(jqxhr(403)), true);
    await ctx.globeEnsureToken(true, true, "live");
  }
  assert.strictEqual(calls.posts, 4);
  assert.strictEqual(noticeOf(elements).style.display, "flex");
});

test("a server that marks its refusals: an unmarked 403 is not the gate's, on the poll or one-shot requests", async () => {
  const { ctx, calls, elements } = loadGate({ storage: memoryStorage(), mintExp: nowSec() + 3600, refusalMarker: () => true });
  await ctx.globeTokenReady;
  for (let i = 0; i < 5; i++) {
    assert.strictEqual(ctx.globeGateRefusal(jqxhr(403)), false);
    assert.strictEqual(ctx.globeGateRefusal(fetchResponse(403)), false);
  }
  assert.strictEqual(calls.posts, 1);
  assert.strictEqual(noticeOf(elements), undefined);
});

test("a server that marks its refusals: a marked 403 is the gate's, and three mints in two minutes stop", async () => {
  const clock = { t: Date.now() };
  const { ctx, calls, elements } = loadGate({ storage: memoryStorage(), mintExp: nowSec() + 3600, clock, refusalMarker: () => true });
  await ctx.globeTokenReady;
  for (let i = 0; i < 3; i++) {
    clock.t += 15000;
    assert.strictEqual(ctx.globeGateRefusal(i % 2 ? fetchResponse(403, "refused") : jqxhr(403, "refused")), true);
    await ctx.globeEnsureToken(true);
  }
  assert.strictEqual(calls.posts, 4);
  assert.strictEqual(noticeOf(elements).style.display, "flex");
  assert.strictEqual(noticeTextOf(elements), "Flight history is paused.");
});

test("a marked 403 switches the page to the marked rule before any token answer said so", async () => {
  const storage = memoryStorage({ [STORAGE_KEY]: String(nowSec() + 1800) });
  const { ctx, calls } = loadGate({ storage });
  await ctx.globeTokenReady;
  assert.strictEqual(calls.posts, 0);
  assert.strictEqual(ctx.globeGateRefusal(jqxhr(403)), true);
  assert.strictEqual(ctx.globeGateRefusal(jqxhr(403, "refused")), true);
  assert.strictEqual(ctx.globeGateRefusal(jqxhr(403)), false);
});

test("each token answer from the gate sets the rule again, a refused one included", async () => {
  const clock = { t: Date.now() };
  let marker = true;
  const { ctx } = loadGate({ storage: memoryStorage(), mintExp: nowSec() + 3600, clock, refusalMarker: () => marker });
  await ctx.globeTokenReady;
  assert.strictEqual(ctx.globeGateRefusal(jqxhr(403)), false);
  marker = false;
  clock.t += 15000;
  await ctx.globeEnsureToken(true);
  assert.strictEqual(ctx.globeGateRefusal(jqxhr(403)), true);
  ctx.fetch = () => Promise.resolve({ ok: false, status: 403, headers: { get: () => null }, json: () => Promise.resolve({ ok: false, error: "verification_failed", refusalMarker: true }) });
  clock.t += 15000;
  await ctx.globeEnsureToken(true);
  assert.strictEqual(ctx.globeGateRefusal(jqxhr(403)), false);
  // An answer that is not the gate's JSON leaves the rule as it is.
  ctx.fetch = () => Promise.resolve({ ok: false, status: 403, headers: { get: () => null }, json: () => Promise.reject(new Error("not json")) });
  clock.t += 120000;
  await ctx.globeEnsureToken(true);
  assert.strictEqual(ctx.globeGateRefusal(jqxhr(403)), false);
});

test("the notice says live data is paused once a counted refusal was the live poll", async () => {
  const clock = { t: Date.now() };
  const { ctx, elements } = loadGate({ storage: memoryStorage(), mintExp: nowSec() + 3600, clock, refusalMarker: () => true });
  await ctx.globeTokenReady;
  for (const refused of [undefined, "live", undefined]) {
    clock.t += 15000;
    await ctx.globeEnsureToken(true, refused === "live", refused);
  }
  assert.strictEqual(noticeTextOf(elements), "Live flight data is paused.");
});

test("a live refusal while stuck on history switches the notice, and a failed retry keeps it", async () => {
  const clock = { t: Date.now() };
  const { ctx, calls, elements } = loadGate({ storage: memoryStorage(), mintExp: nowSec() + 3600, clock, refusalMarker: () => true });
  await reachStuck(ctx, clock);
  assert.strictEqual(noticeTextOf(elements), "Flight history is paused.");
  await ctx.globeEnsureToken(true);
  assert.strictEqual(noticeTextOf(elements), "Flight history is paused.");
  clock.t += 15000;
  await ctx.globeEnsureToken(true, true, "live");
  assert.strictEqual(noticeTextOf(elements), "Live flight data is paused.");
  assert.strictEqual(calls.posts, 4);
  ctx.fetch = () => Promise.resolve({ ok: false, headers: { get: () => null }, json: () => Promise.resolve({ ok: false, refusalMarker: true }) });
  assert.strictEqual(await retryOf(elements).click(), false);
  assert.strictEqual(noticeTextOf(elements), "Live flight data is paused.");
});
