// Historical-data access gate (client half).
//
// Requests for historical trace/heatmap files under /globe_history/ can require
// a short-lived signed cookie, issued after a Cloudflare Turnstile challenge.
// This module obtains that cookie on page load and refreshes it before it
// expires.
//
// The cookie is HttpOnly, so the page cannot read it. Each successful mint
// stores the cookie's expiry in localStorage instead, shared by every tab on
// the origin. A page load, or a due refresh, that finds a stored expiry more
// than REFRESH_MARGIN_MS away adopts it and runs no challenge, so reloads,
// extra tabs and a tab refreshed by another tab do not each solve one. If the
// cookie is gone despite the stored expiry (cleared cookies, a key rotation),
// the first gated request is refused and its 403 handler re-mints through
// globeEnsureToken, which ignores the stored value.
//
// The expiry is in server time. The token response's Date header gives the
// server's clock; its difference from the device clock is stored beside the
// expiry (globeTurnstileClockOffset, ms), and every expiry check adds it to
// Date.now(). The refresh is then due at the server TTL minus the time since
// the page received it, whatever the device clock says. Without the header
// the offset is 0. Each token request also sends the device clock as
// `clientNow` (ms).
//
// No renewal but a refusal's runs sooner than MIN_RENEW_MS after a successful
// mint, whatever a clock comparison says. The device time of the last mint is
// stored beside the expiry (globeTurnstileMintAt), so a reload or another tab
// within that time adopts the session too.
//
// Only a mint the visitor caused (a refused request for gated data, or Retry)
// may show the checkbox. Any other mint (load, refresh, backoff, the stuck
// state's own retry, a refused live poll) gives up when Turnstile wants a
// tick, and waits for the next attempt.
//
// The server marks each refusal it issues for the gate with the response
// header `X-Globe-Gate: refused`, and each token answer carries
// `refusalMarker: true`. Once the page has seen either, only a marked 403
// re-mints and counts towards the stop rule (globeGateRefusal); an unmarked
// 403 goes to the caller's normal error handling. Until then every 403 counts
// as the gate's. The mode is kept in memory only, and each token answer sets
// it again.
//
// The stuck notice names what was refused: live flight data when one of the
// counted refusals came from the live poll, flight history otherwise.
//
// A page that sets `turnstileGateLazy = true` before this script skips the
// load-time mint and sends its requests with whatever cookie the browser
// already holds, minting only when one of them is refused (a 403 handler calls
// globeEnsureToken). That suits a document whose cookie is normally minted by
// a parent page, such as details.html inside the globe.
//
// When `turnstileSilentSiteKey` is also set, each mint first runs that
// non-interactive widget, which never asks the visitor for anything, and runs
// the `turnstileSiteKey` widget (managed, can show a checkbox) only when the
// silent one fails. The token request names the widget so the server verifies
// it against the matching secret.
//
// It is inert unless `turnstileSiteKey` is a real key: on upstream tar1090
// installs and non-globe deployments the whole module is a no-op, and the
// exported helpers behave as pass-throughs. Enabled-state is resolved lazily at
// startup (DOMContentLoaded), after all config-*.js globals have loaded, so this
// file's position in the script order does not matter.
//
// Exports (globals, since tar1090 has no module system):
//   globeTokenReady          - Promise, resolves once an initial token attempt
//                           settles (or immediately when disabled)
//   globeEnsureToken(force, quiet, refused) - Promise, mint a token now
//                           (called on a 403); `quiet` keeps the checkbox from
//                           showing; `refused` is 'live' for the live poll
//   globeGateRefusal(res)    - bool, whether a refused response (a jqXHR or a
//                           fetch Response) is the gate's and worth a mint
//   globeGateActive()        - bool, whether the gate is active on this page
//   globeEnforcing()         - bool, whether access should block on a token

"use strict";

var globeTokenReady;

(function () {
    var TOKEN_ENDPOINT = '/turnstile-token';
    var TURNSTILE_API = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
    var REFRESH_MARGIN_MS = 5 * 60 * 1000; // re-mint 5 min before expiry
    // The session the server issues. No renewal that a refusal did not ask for
    // runs sooner than MIN_RENEW_MS after a successful mint, so a device clock
    // that makes every expiry look past still renews once per session.
    const SESSION_TTL_MS = 60 * 60 * 1000;
    const MIN_RENEW_MS = SESSION_TTL_MS - 2 * REFRESH_MARGIN_MS;
    var RETRY_DELAY_MS = 60 * 1000;        // back off after a failed attempt
    const ATTEMPT_TIMEOUT_MS = 30 * 1000;  // limit on a silent challenge
    // This many successful mints made after a refused request, inside the
    // window, stop minting and show a one-line notice with a Retry button.
    // Scheduled, backoff and focus/visibility mints do not count.
    const STUCK_MINTS = 3;
    const STUCK_WINDOW_MS = 2 * 60 * 1000;
    // After that stop the gate retries by itself after the first wait, and
    // after each later stop waits the next, the last repeating. A scheduled
    // refresh that mints starts the list again.
    const AUTO_RETRY_DELAYS_MS = [5, 15, 30, 60].map((min) => min * 60 * 1000);
    // A refusal this soon after a mint is a request sent before the cookie was
    // set; its retry carries the new cookie, so no new mint is needed.
    const RECENT_MINT_MS = 10 * 1000;
    const EXP_STORAGE_KEY = 'globeTurnstileExp';
    // Server clock minus device clock in ms, measured at the mint that stored
    // the expiry. Beyond MAX_CLOCK_OFFSET_MS it is ignored (offset 0).
    const OFFSET_STORAGE_KEY = 'globeTurnstileClockOffset';
    // Device clock (epoch ms) at the mint that stored the expiry.
    const MINT_AT_STORAGE_KEY = 'globeTurnstileMintAt';
    const MAX_CLOCK_OFFSET_MS = 100 * 365 * 86400 * 1000;
    // The header, and its value, on every refusal the gate issues.
    const REFUSAL_HEADER = 'X-Globe-Gate';
    const REFUSAL_VALUE = 'refused';

    var enabled = false;
    var enforce = false;
    var lazy = false;        // mint only on demand, never at load
    var apiLoading = null;
    var widgetId = null;
    var executedOnce = false;
    let silentKey = '';
    let silentWidgetId = null;
    let silentExecutedOnce = false;
    let silentAttempt = null;  // { resolve, reject, timer } for the silent widget
    var attempt = null;      // { settle, timer } for the challenge currently running
    var inFlight = null;
    let stopped = false;     // a failure card or the stuck notice is on screen; no further challenges
    let stuck = false;       // the stop is the stuck one, which Retry and the timer can leave
    let autoRetryTimer = null;
    let autoRetryStep = 0;   // index into AUTO_RETRY_DELAYS_MS for the next stuck stop
    let retryMint = false;   // the mint now running was started by a retry
    let lastMintOk = false;  // whether the last mint attempt minted a session
    let mayAsk = false;      // the mint now running may show the checkbox
    let renewFloor = 0;      // device time before which only a refusal mints
    let lastMintAt = 0;      // last successful mint of any kind, for RECENT_MINT_MS
    let forcedMints = [];    // { at, refused } of mints made after a refusal, for STUCK_MINTS
    let forcedPending = false; // a refusal asked for the mint running or about to run
    let pendingRefused = 'history'; // what the refusals behind the pending mint held back
    let stuckRefused = 'history';   // what the stuck notice says is paused
    let markerMode = false;  // the server marks its refusals: only a marked 403 is the gate's
    var refreshTimer = null;
    var tokenExp = 0;
    let clockOffsetMs = 0;   // server clock minus device clock, for tokenExp
    var readyResolvedOnce = false;
    var resolveReady;

    globeTokenReady = new Promise(function (res) { resolveReady = res; });

    function settleReadyOnce() {
        if (!readyResolvedOnce) { readyResolvedOnce = true; resolveReady(); }
    }

    function computeEnabled() {
        var k = (typeof turnstileSiteKey !== 'undefined') ? turnstileSiteKey : '';
        // Guard against an unrendered template placeholder ("__TURNSTILE_SITE_KEY__").
        enabled = !!k && k.indexOf('__') !== 0;
        enforce = enabled && (typeof turnstileEnforce !== 'undefined') && turnstileEnforce === true;
        const sk = (typeof turnstileSilentSiteKey !== 'undefined') ? turnstileSilentSiteKey : '';
        silentKey = enabled && !!sk && sk.indexOf('__') !== 0 ? sk : '';
        lazy = enabled && (typeof turnstileGateLazy !== 'undefined') && turnstileGateLazy === true;
    }

    // The widget renders into a centered card on a dimmed overlay. The overlay
    // stays in the layout but invisible (visibility, not display:none, so the
    // widget can run) and only shows while Turnstile asks the visitor to
    // interact, between the before- and after-interactive callbacks. It has no
    // dismiss control: gated data cannot load until the check passes. If the
    // check fails while the overlay is up, the card says so and offers a reload.
    // Each card carries a short hint on why the check appears and what helps.
    // Two states also show the failure card and stop minting until a reload:
    // the cookie probe failing at load and the Turnstile script failing to load.
    //
    // Repeated refusals after minting stop minting too, but show a one-line
    // notice at the top of the map instead, which takes clicks only on itself
    // and offers Retry; the gate also retries by itself, quietly. The notice
    // goes as soon as a retry mints a session. The live feed needs no session,
    // so the map keeps updating, and the gated requests (historical traces, the
    // heatmap, replay, flight activity) fail as they would without the gate.
    //
    // On the globe the overlay covers only the map, below the in-map ad
    // (#tracking_leaderboard_container, z-index 99), so no ad slot is dimmed or
    // covered: the sidebar ads and the sticky footer are outside the map. Pages
    // without a map get a full-viewport overlay.
    const MAP_OVERLAY_Z = '98';
    const PAGE_OVERLAY_Z = '2147483002';
    let overlay = null;
    let cardTitle = null;
    let cardText = null;
    let cardContainer = null;
    let cardHint = null;
    let reloadButton = null;
    let retryButton = null;
    let awaitingTick = false;  // Turnstile is showing its checkbox
    let notice = null;
    let noticeText = null;

    function buildOverlay() {
        overlay = document.createElement('div');
        overlay.id = 'turnstile-gate-overlay';
        overlay.setAttribute('role', 'dialog');
        overlay.setAttribute('aria-modal', 'true');
        overlay.setAttribute('aria-labelledby', 'turnstile-gate-title');
        const map = document.getElementById('map_container');
        Object.assign(overlay.style, {
            position: map ? 'absolute' : 'fixed', top: '0', right: '0', bottom: '0', left: '0',
            display: 'flex', alignItems: 'center', justifyContent: 'center',
            background: 'rgba(0, 0, 0, 0.6)', zIndex: map ? MAP_OVERLAY_Z : PAGE_OVERLAY_Z,
            visibility: 'hidden', pointerEvents: 'none'
        });

        const card = document.createElement('div');
        Object.assign(card.style, {
            background: '#fff', color: '#222', borderRadius: '8px', padding: '20px 24px',
            maxWidth: 'calc(100vw - 32px)', boxSizing: 'border-box', textAlign: 'center',
            boxShadow: '0 8px 32px rgba(0, 0, 0, 0.4)', fontFamily: 'sans-serif'
        });

        cardTitle = document.createElement('div');
        cardTitle.id = 'turnstile-gate-title';
        Object.assign(cardTitle.style, { fontSize: '18px', fontWeight: 'bold', marginBottom: '6px' });

        cardText = document.createElement('div');
        Object.assign(cardText.style, { fontSize: '14px', marginBottom: '14px' });

        cardContainer = document.createElement('div');
        cardContainer.id = 'turnstile-gate-container';
        Object.assign(cardContainer.style, { display: 'flex', justifyContent: 'center', minHeight: '65px' });

        cardHint = document.createElement('div');
        Object.assign(cardHint.style, {
            fontSize: '12px', color: '#555', maxWidth: '320px', margin: '12px auto 0', lineHeight: '1.4'
        });

        reloadButton = document.createElement('button');
        reloadButton.type = 'button';
        reloadButton.textContent = 'Reload';
        Object.assign(reloadButton.style, {
            padding: '6px 16px', fontSize: '14px', cursor: 'pointer', display: 'none'
        });
        reloadButton.addEventListener('click', () => window.location.reload());

        showCheckCard();
        card.appendChild(cardTitle);
        card.appendChild(cardText);
        card.appendChild(cardContainer);
        card.appendChild(reloadButton);
        card.appendChild(cardHint);
        overlay.appendChild(card);
        (map || document.body).appendChild(overlay);
    }

    const CHECK_HINT = 'Cloudflare asks for this when it cannot confirm your browser ' +
        'automatically, which is common with VPNs, privacy extensions and automated browsers.';
    const FAILED_HINT = 'If this keeps happening, try turning off your VPN or switching servers, ' +
        'allowing challenges.cloudflare.com in your ad or script blocker, allowing cookies for ' +
        'this site, or updating your browser.';
    const COOKIE_HINT = 'Your browser is not keeping this site\'s cookies. Allow cookies for ' +
        'this site, then reload.';
    const BLOCKED_HINT = 'The verification script from challenges.cloudflare.com did not load. ' +
        'Allow it in your ad or script blocker, then reload.';
    const FAILED_TITLE = 'Flight data could not be verified';
    const RELOAD_TEXT = 'Reload the page to try again.';
    const PAUSED_TEXTS = {
        live: 'Live flight data is paused.',
        history: 'Flight history is paused.'
    };

    function showCheckCard() {
        cardTitle.textContent = 'Quick check before we load flight data';
        cardText.textContent = 'Tick the box to confirm you are human.';
        cardHint.textContent = CHECK_HINT;
        cardContainer.style.display = 'flex';
        reloadButton.style.display = 'none';
    }

    function showFailedCard(hint) {
        cardTitle.textContent = FAILED_TITLE;
        cardText.textContent = RELOAD_TEXT;
        cardHint.textContent = hint || FAILED_HINT;
        cardContainer.style.display = 'none';
        reloadButton.style.display = 'inline-block';
    }

    // The stuck notice: one line and Retry, top centre of the map, clear of the
    // in-map ad at the bottom right, and of the whole page without a map.
    function buildNotice() {
        notice = document.createElement('div');
        notice.id = 'turnstile-gate-notice';
        notice.setAttribute('role', 'status');
        notice.setAttribute('aria-live', 'polite');
        const map = document.getElementById('map_container');
        Object.assign(notice.style, {
            position: map ? 'absolute' : 'fixed',
            zIndex: map ? MAP_OVERLAY_Z : PAGE_OVERLAY_Z, display: 'none',
            alignItems: 'center', gap: '10px',
            width: 'max-content', boxSizing: 'border-box',
            padding: '6px 8px 6px 12px', borderRadius: '6px', background: '#fff', color: '#222',
            boxShadow: '0 4px 16px rgba(0, 0, 0, 0.35)', fontFamily: 'sans-serif',
            fontSize: '13px', lineHeight: '1.4', textAlign: 'left'
        });
        noticeText = document.createElement('span');
        noticeText.textContent = PAUSED_TEXTS.history;
        retryButton = document.createElement('button');
        retryButton.type = 'button';
        retryButton.textContent = 'Retry';
        Object.assign(retryButton.style, { padding: '2px 12px', fontSize: '13px', cursor: 'pointer' });
        retryButton.addEventListener('click', function () {
            retryButton.disabled = true;
            return retryAfterStop(true).then(function (ok) {
                retryButton.disabled = false;
                return ok;
            });
        });
        notice.appendChild(noticeText);
        notice.appendChild(retryButton);
        (map || document.body).appendChild(notice);
    }

    // A narrow map (a phone) has its buttons along the top and down the right
    // edge: the notice goes below the top row and left of the column.
    function placeNotice() {
        const narrow = (notice.parentNode && notice.parentNode.clientWidth || 0) < 600;
        Object.assign(notice.style, narrow
            ? { top: '44px', left: '10px', transform: 'none', maxWidth: 'calc(100% - 60px)' }
            : { top: '10px', left: '50%', transform: 'translateX(-50%)', maxWidth: 'min(420px, calc(100% - 20px))' });
    }

    function showNotice() {
        if (!notice) buildNotice();
        noticeText.textContent = PAUSED_TEXTS[stuckRefused];
        placeNotice();
        notice.style.display = 'flex';
    }

    function hideNotice() {
        if (notice) notice.style.display = 'none';
    }

    function overlayVisible() {
        return !!overlay && overlay.style.visibility === 'visible';
    }

    function showOverlay() {
        if (!overlay) return;
        overlay.style.visibility = 'visible';
        overlay.style.pointerEvents = 'auto';
    }

    function onBeforeInteractive() {
        // A mint the visitor did not cause gives up rather than ask.
        if (!mayAsk) {
            settleAttempt(new Error('turnstile wants a tick'));
            return;
        }
        awaitingTick = true;
        if (overlay) showCheckCard();
        showOverlay();
    }

    function onAfterInteractive() {
        awaitingTick = false;
        hideOverlay();
    }

    // Shows the failure card with `hint` and stops minting until the page is
    // reloaded.
    function stopWithCard(hint) {
        stopped = true;
        if (refreshTimer) clearTimeout(refreshTimer);
        if (!overlay) buildOverlay();
        showFailedCard(hint);
        showOverlay();
        settleReadyOnce();
    }

    // The stuck stop: the notice, and a quiet retry by itself after the next wait.
    function stopStuck() {
        stopped = true;
        stuck = true;
        if (refreshTimer) clearTimeout(refreshTimer);
        if (autoRetryTimer) clearTimeout(autoRetryTimer);
        const wait = AUTO_RETRY_DELAYS_MS[Math.min(autoRetryStep, AUTO_RETRY_DELAYS_MS.length - 1)];
        autoRetryTimer = setTimeout(function () {
            autoRetryTimer = null;
            autoRetryStep++;
            retryAfterStop(false);
        }, wait);
        // A retry that failed counted nothing: the notice keeps what it said.
        if (forcedMints.length) {
            stuckRefused = forcedMints.some((m) => m.refused === 'live') ? 'live' : 'history';
        }
        showNotice();
        settleReadyOnce();
    }

    // Leaves the stuck stop, from Retry (`manual`, which may show the checkbox)
    // or the timer: the refusal count starts again and a new mint runs now. A
    // session ends the stop and removes the notice; otherwise the gate is
    // stuck again. Resolves with whether it minted a session.
    function retryAfterStop(manual) {
        if (!stopped || !stuck) return Promise.resolve(false);
        if (autoRetryTimer) clearTimeout(autoRetryTimer);
        autoRetryTimer = null;
        stopped = false;
        stuck = false;
        forcedMints = [];
        forcedPending = false;
        writeStoredExp(0);
        retryMint = true;
        return doMint(!!manual).then(function () {
            if (lastMintOk) hideNotice();
            else if (!stopped) stopStuck();
            return lastMintOk;
        });
    }

    // Counts a mint towards the stuck rule only when a refusal asked for it.
    // Any other mint but a retry's (a scheduled refresh, in practice) means the
    // session held, and the automatic retry waits start again.
    function noteMint() {
        const now = Date.now();
        lastMintAt = now;
        if (!forcedPending) {
            if (!retryMint) autoRetryStep = 0;
            return;
        }
        forcedPending = false;
        forcedMints = forcedMints.filter((m) => now - m.at < STUCK_WINDOW_MS);
        forcedMints.push({ at: now, refused: pendingRefused });
        if (forcedMints.length >= STUCK_MINTS) stopStuck();
    }

    // A check that fails while the visitor can see the card replaces the
    // checkbox with the failure message; a failure during a silent check stays
    // silent and the next attempt runs after RETRY_DELAY_MS.
    function failAttempt(err) {
        awaitingTick = false;
        if (overlayVisible()) showFailedCard();
        settleAttempt(err);
    }

    function hideOverlay() {
        if (!overlay) return;
        overlay.style.visibility = 'hidden';
        overlay.style.pointerEvents = 'none';
    }

    // Settles the challenge currently in flight, exactly once.
    function settleAttempt(err, token) {
        if (token) {
            awaitingTick = false;
            hideOverlay();
        }
        if (!attempt) return;
        var a = attempt;
        attempt = null;
        if (a.timer) clearTimeout(a.timer);
        if (err) a.reject(err); else a.resolve(token);
    }

    function loadTurnstileApi() {
        if (apiLoading) return apiLoading;
        apiLoading = new Promise(function (resolve, reject) {
            // interaction-only + execution:execute keeps the widget hidden until a
            // challenge genuinely needs interaction.
            if (!overlay) buildOverlay();
            window.globeOnTurnstileLoad = function () {
                try {
                    if (silentKey) renderSilentWidget();
                    widgetId = window.turnstile.render('#turnstile-gate-container', {
                        sitekey: turnstileSiteKey,
                        execution: 'execute',
                        appearance: 'interaction-only',
                        callback: function (token) { settleAttempt(null, token); },
                        'before-interactive-callback': onBeforeInteractive,
                        'after-interactive-callback': onAfterInteractive,
                        'error-callback': function () { failAttempt(new Error('turnstile error')); return true; },
                        'timeout-callback': function () { failAttempt(new Error('turnstile timeout')); }
                    });
                    resolve(widgetId);
                } catch (e) {
                    reject(e);
                }
            };
            var s = document.createElement('script');
            s.src = TURNSTILE_API + '&onload=globeOnTurnstileLoad';
            s.async = true;
            s.defer = true;
            s.onerror = function () {
                stopWithCard(BLOCKED_HINT);
                reject(new Error('turnstile api load failed'));
            };
            document.head.appendChild(s);
        });
        return apiLoading;
    }

    // The non-interactive widget runs first and never shows anything. Its
    // container has the widget's normal size, because Turnstile does not run a
    // widget in a zero-size frame, and is kept invisible and click-through.
    // retry:never makes a failure reach error-callback at once, so the managed
    // widget can take over.
    function renderSilentWidget() {
        const box = document.createElement('div');
        box.id = 'turnstile-gate-silent';
        Object.assign(box.style, {
            position: 'fixed', left: '0', bottom: '0', width: '300px', height: '65px',
            visibility: 'hidden', pointerEvents: 'none', zIndex: '-1'
        });
        document.body.appendChild(box);
        silentWidgetId = window.turnstile.render('#turnstile-gate-silent', {
            sitekey: silentKey,
            execution: 'execute',
            appearance: 'interaction-only',
            retry: 'never',
            callback: function (token) { settleSilent(null, token); },
            'error-callback': function () { settleSilent(new Error('silent turnstile error')); return true; },
            'timeout-callback': function () { settleSilent(new Error('silent turnstile timeout')); }
        });
    }

    function settleSilent(err, token) {
        if (!silentAttempt) return;
        const a = silentAttempt;
        silentAttempt = null;
        clearTimeout(a.timer);
        if (err) a.reject(err); else a.resolve(token);
    }

    function runSilentWidget() {
        return new Promise(function (resolve, reject) {
            settleSilent(new Error('superseded'));
            silentAttempt = { resolve: resolve, reject: reject, timer: null };
            silentAttempt.timer = setTimeout(function () { settleSilent(new Error('silent turnstile timeout')); }, ATTEMPT_TIMEOUT_MS);
            try {
                if (silentExecutedOnce) window.turnstile.reset(silentWidgetId);
                window.turnstile.execute(silentWidgetId);
                silentExecutedOnce = true;
            } catch (e) {
                settleSilent(e);
            }
        });
    }

    // Gives a silent challenge 30 s to settle. While the checkbox is on screen
    // the attempt stays open, so a slow tick still mints; Turnstile's own
    // timeout-callback ends an abandoned checkbox.
    function armAttemptTimeout(a) {
        a.timer = setTimeout(function () {
            if (attempt !== a) return;
            if (awaitingTick) { armAttemptTimeout(a); return; }
            settleAttempt(new Error('turnstile timeout'));
        }, ATTEMPT_TIMEOUT_MS);
    }

    // Resolves with { token, widget }: the silent widget's token when it passes,
    // otherwise the managed widget's, which may show the checkbox.
    function getTurnstileToken() {
        return loadTurnstileApi().then(function () {
            const managed = () => runManagedWidget().then((token) => ({ token: token, widget: 'managed' }));
            if (silentWidgetId === null) return managed();
            return runSilentWidget().then((token) => ({ token: token, widget: 'silent' }), managed);
        });
    }

    // Runs the managed widget and resolves with the token delivered to its
    // render-level callback.
    function runManagedWidget() {
        return new Promise(function (resolve, reject) {
            // Only one challenge at a time; abandon any prior wait.
            settleAttempt(new Error('superseded'));
            attempt = { resolve: resolve, reject: reject, timer: null };
            armAttemptTimeout(attempt);
            try {
                if (executedOnce) window.turnstile.reset(widgetId);
                window.turnstile.execute(widgetId);
                executedOnce = true;
            } catch (e) {
                settleAttempt(e);
            }
        });
    }

    // Storage can be unavailable (private windows, blocked site data); every
    // access falls back to minting as if nothing were stored.
    function readStoredExp() {
        try {
            const v = parseInt(localStorage.getItem(EXP_STORAGE_KEY), 10);
            return v > 0 ? v : 0;
        } catch (e) {
            return 0;
        }
    }

    function writeStoredExp(expEpochSec, offsetMs) {
        try {
            if (expEpochSec) {
                localStorage.setItem(OFFSET_STORAGE_KEY, String(offsetMs || 0));
                localStorage.setItem(MINT_AT_STORAGE_KEY, String(Date.now()));
                localStorage.setItem(EXP_STORAGE_KEY, String(expEpochSec));
            } else {
                localStorage.removeItem(EXP_STORAGE_KEY);
                localStorage.removeItem(OFFSET_STORAGE_KEY);
                localStorage.removeItem(MINT_AT_STORAGE_KEY);
            }
        } catch (e) {
            // ignore
        }
    }

    // The stored mint time, or null when none is stored or it is not a number.
    function readStoredMintAt() {
        try {
            const v = parseInt(localStorage.getItem(MINT_AT_STORAGE_KEY), 10);
            return v > 0 ? v : null;
        } catch (e) {
            return null;
        }
    }

    // A clock offset in ms, or null when `value` is not a number within
    // MAX_CLOCK_OFFSET_MS.
    function plausibleOffset(value) {
        return Number.isFinite(value) && Math.abs(value) <= MAX_CLOCK_OFFSET_MS ? Math.round(value) : null;
    }

    function readStoredOffset() {
        try {
            const raw = localStorage.getItem(OFFSET_STORAGE_KEY);
            if (raw === null || String(raw).trim() === '') return null;
            return plausibleOffset(Number(raw));
        } catch (e) {
            return null;
        }
    }

    // Server clock minus device clock from the token response's Date header,
    // or 0 when it is absent, unparsable or implausible.
    function offsetFromResponse(resp) {
        const header = resp && resp.headers && typeof resp.headers.get === 'function'
            ? resp.headers.get('Date') : null;
        const serverTime = header ? Date.parse(header) : NaN;
        if (!Number.isFinite(serverTime)) return 0;
        const offset = plausibleOffset(serverTime - Date.now());
        return offset === null ? 0 : offset;
    }

    // The session's life left in ms: its server-time expiry against the device
    // clock plus the offset.
    function msLeft(expEpochSec, offsetMs) {
        return expEpochSec * 1000 - (Date.now() + offsetMs);
    }

    function hasLifeLeft(expEpochSec, offsetMs) {
        return msLeft(expEpochSec, offsetMs) > REFRESH_MARGIN_MS;
    }

    // Adopts an expiry stored by an earlier page load or another tab when it
    // still has life left, or while its mint is under MIN_RENEW_MS old by the
    // device clock, which needs no server time. Returns whether it did, i.e.
    // whether a mint can be skipped. The stored offset goes with it; without
    // one (written by a version that stores none) the page's own is used.
    function adoptStoredExp() {
        const stored = readStoredExp();
        if (!stored) return false;
        const storedOffset = readStoredOffset();
        const offset = storedOffset === null ? clockOffsetMs : storedOffset;
        const mintAt = readStoredMintAt();
        const age = mintAt === null ? -1 : Date.now() - mintAt;
        const recent = age >= 0 && age < MIN_RENEW_MS;
        if (!recent && !hasLifeLeft(stored, offset)) return false;
        if (recent) renewFloor = Math.max(renewFloor, mintAt + MIN_RENEW_MS);
        scheduleRefresh(stored, offset);
        return true;
    }

    function scheduleRefresh(expEpochSec, offsetMs) {
        tokenExp = expEpochSec;
        clockOffsetMs = offsetMs;
        if (refreshTimer) clearTimeout(refreshTimer);
        var msUntil = msLeft(expEpochSec, offsetMs) - REFRESH_MARGIN_MS;
        if (msUntil < 0) msUntil = RETRY_DELAY_MS;
        msUntil = Math.max(msUntil, renewFloor - Date.now());
        refreshTimer = setTimeout(function () {
            // Another tab may have refreshed the shared cookie in the meantime.
            if (!adoptStoredExp()) doMint();
        }, msUntil);
    }

    // The refresh timer does not fire while the device is asleep or the tab is
    // frozen, so re-check the remaining lifetime when the page comes back.
    function refreshIfDue() {
        if (!enabled) return;
        if (lazy && !tokenExp) return;
        if (Date.now() < renewFloor) return;
        if (tokenExp && hasLifeLeft(tokenExp, clockOffsetMs)) return;
        if (adoptStoredExp()) return;
        doMint();
    }

    function backoff() {
        if (refreshTimer) clearTimeout(refreshTimer);
        refreshTimer = setTimeout(function () { doMint(); }, RETRY_DELAY_MS);
    }

    // `ask`: the visitor caused this mint, so the checkbox may show.
    function doMint(ask) {
        if (!enabled || stopped) { settleReadyOnce(); return Promise.resolve(); }
        if (inFlight) return inFlight;
        mayAsk = !!ask;
        inFlight = getTurnstileToken().then(function (result) {
            const body = result.widget === 'silent' ? { token: result.token, widget: 'silent' } : { token: result.token };
            // Read after the challenge, which can wait minutes on a checkbox.
            body.clientNow = Date.now();
            return fetch(TOKEN_ENDPOINT, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body),
                credentials: 'same-origin'
            });
        }).then(function (resp) {
            return resp.json().catch(function () { return {}; }).then(function (data) {
                // Only the gate's own JSON answer says whether it marks refusals.
                if (data && typeof data.ok === 'boolean') markerMode = data.refusalMarker === true;
                lastMintOk = !!(resp.ok && data && data.ok && data.exp);
                if (lastMintOk) {
                    const offset = offsetFromResponse(resp);
                    renewFloor = Date.now() + MIN_RENEW_MS;
                    writeStoredExp(data.exp, offset);
                    scheduleRefresh(data.exp, offset);
                    noteMint();
                } else {
                    // Config/verification problem: retry later without wedging the
                    // page. A request that needs a cookie surfaces a 403, which
                    // re-triggers a mint.
                    forcedPending = false;
                    backoff();
                }
                return data;
            });
        }).catch(function () {
            lastMintOk = false;
            forcedPending = false;
            backoff();
        }).then(function (v) {
            inFlight = null;
            retryMint = false;
            mayAsk = false;
            settleReadyOnce();
            return v;
        });
        return inFlight;
    }

    window.globeGateActive = function () { return enabled; };
    window.globeEnforcing = function () { return enforce; };

    function headerOf(res, name) {
        try {
            if (res && typeof res.getResponseHeader === 'function') return res.getResponseHeader(name);
            if (res && res.headers && typeof res.headers.get === 'function') return res.headers.get(name);
        } catch (e) {
            // No headers to read.
        }
        return null;
    }

    // Whether a refused response is the gate's: status 403 and, once the
    // server is known to mark its refusals, the marker header. A marked one
    // switches the page to that rule.
    window.globeGateRefusal = function (res) {
        if (!enabled || !res || res.status != 403) return false;
        const marked = headerOf(res, REFUSAL_HEADER) === REFUSAL_VALUE;
        if (marked) markerMode = true;
        return marked || !markerMode;
    };

    // `quiet`: the refused request was not one the visitor asked for (a live
    // poll), so the checkbox does not show for it. `refused` is what the
    // refusal held back: 'live' for the live poll, history otherwise.
    window.globeEnsureToken = function (force, quiet, refused) {
        if (!enabled) return Promise.resolve();
        const what = refused === 'live' ? 'live' : 'history';
        if (force && stuck && what === 'live' && stuckRefused !== 'live') {
            stuckRefused = 'live';
            showNotice();
        }
        if (force && lastMintAt && Date.now() - lastMintAt < RECENT_MINT_MS) {
            return Promise.resolve();
        }
        if (force) {
            if (stopped) return Promise.resolve();
            if (!forcedPending || what === 'live') pendingRefused = what;
            forcedPending = true;
            // The caller was refused, so the stored expiry describes a cookie
            // the server no longer accepts.
            writeStoredExp(0);
            if (!inFlight && refreshTimer) clearTimeout(refreshTimer);
        }
        const ask = !!force && !quiet;
        if (inFlight && ask && !mayAsk) {
            // A quiet mint is running: it may show the checkbox from now on,
            // and if it already gave up on one, a new mint asks.
            mayAsk = true;
            return inFlight.then(function () {
                if (lastMintOk || stopped) return;
                forcedPending = true;
                return doMint(true);
            });
        }
        return doMint(ask);
    };

    // navigator.cookieEnabled stays true when cookies are blocked for one site,
    // so also write a short-lived probe cookie and read it back. A browser that
    // drops it would drop the session cookie too. Over HTTPS the probe carries
    // the session cookie's SameSite=None; Secure; Partitioned attributes, so it
    // is kept or dropped the same way, including in another site's iframe.
    function cookiesWork() {
        if (typeof navigator !== 'undefined' && navigator.cookieEnabled === false) return false;
        const attrs = location.protocol === 'https:'
            ? '; Path=/; SameSite=None; Secure; Partitioned'
            : '; Path=/; SameSite=Lax';
        try {
            document.cookie = 'globe_cookie_probe=1; Max-Age=10' + attrs;
            const kept = document.cookie.indexOf('globe_cookie_probe=1') !== -1;
            document.cookie = 'globe_cookie_probe=; Max-Age=0' + attrs;
            return kept;
        } catch (e) {
            return true;
        }
    }

    function start() {
        computeEnabled();
        if (!enabled) { settleReadyOnce(); return; }
        document.addEventListener('visibilitychange', function () {
            if (!document.hidden) refreshIfDue();
        });
        window.addEventListener('focus', refreshIfDue);
        if (!cookiesWork()) {
            stopWithCard(COOKIE_HINT);
            return;
        }
        if (lazy) { settleReadyOnce(); return; }
        if (adoptStoredExp()) { settleReadyOnce(); return; }
        doMint();
    }

    // Safety net: nothing should wait on the gate indefinitely if start() never
    // runs or a mint never settles.
    setTimeout(settleReadyOnce, 10000);

    // Start at once rather than at DOMContentLoaded: the config-*.js globals this
    // reads are loaded immediately before this file, and the remaining scripts
    // would otherwise be parsed before the challenge even begins. document.body
    // exists here because this script sits at the end of the body; the listener
    // is the fallback for any placement where it does not.
    if (document.body) {
        start();
    } else {
        document.addEventListener('DOMContentLoaded', start);
    }
})();
