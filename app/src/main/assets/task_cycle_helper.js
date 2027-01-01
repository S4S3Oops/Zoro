// ==UserScript==
// @name         Task Cycle Helper (PR.Social + IG v1.9.6-fix)
// @namespace    local.task.cycle.helper
// @version      1.9.6-fix
// @description  Verified clicks, step-state watchdog, safe Next->Start transition, stuck recovery
// @match        *://*.pr.social/*
// @match        *://*.instagram.com/*
// @grant        GM_setClipboard
// @grant        GM_getValue
// @grant        GM_setValue
// @run-at       document-start
// ==/UserScript==

(function () {
    "use strict";

    if (window.__taskCycleHelperLoaded) return;
    window.__taskCycleHelperLoaded = true;

    const STATE_KEY = "task_cycle_state_v1";
    const HANDOFF_KEY = "task_cycle_ig_handoff_v1";
    const ACTIVE_TASK_KEY = "task_cycle_active_task_v1";
    const IG_HUD_POS_KEY = "task_cycle_ig_hud_pos_v1";

    const CFG = {
        rowText: "follow on instagram",
        likeRowText: "like on instagram",
        startText: "start",
        tryAgainText: "try again",
        takenText: "all places are taken",
        noConnectionText: "no connection",
        rateLimitText: "a break to keep your accounts safe",
        noTasksText: "no tasks on instagram right now",
        tasksNavText: "tasks",
        inProgressText: "task in progress",
        inProgressModalText: "you have another task in progress",
        continueLabels: ["open that task", "continue"],
        checkLabels: ["check my like", "check like", "check my follow", "check follow", "verify"],
        cancelTaskText: "cancel task",
        confirmCancelText: "yes, cancel it",
        nextText: "next task",
        linkHost: "instagram.com",

        actionGapMs: 1200,
        verifyTimeoutMs: 3500,
        beforeCheckDelayMs: 1800,
        beforeNextDelayMs: 900,
        sheetWaitMs: 8000,
        linkWaitMs: 13000,
        tryAgainWaitMs: 4200,
        retryCooldownMs: 5000,
        rateLimitBufferMs: 15000,
        rateLimitFallbackMs: 600000,
        takenNextDelayMs: 1500,
        handoffMaxAgeMs: 180000,
        igFollowWaitMs: 24000,
        igLikeWaitMs: 24000,
        igConfirmWaitMs: 10000,
        igCloseDelayMs: 1800,
        igAutoClose: true,
        igUpperMaxY: 620,
        followPollMs: 38000,
        checkWaitMs: 22000,
        afterCycleWaitMs: 3500,
        maxTryAgainPerCycle: 2,
        maxRowClicksWithoutStart: 2,
        maxSameUrlRetries: 1,
        maxStuckSameStep: 3,

        breakAfterSuccess: 40,
        breakMinutes: 10
    };

    const isInstagram = location.hostname.toLowerCase().includes("instagram.com");
    const isPrSocial = location.hostname.toLowerCase().includes("pr.social");

    function gmGet(key, fallback) {
        try {
            if (window.AndroidBridge && typeof window.AndroidBridge.getValue === "function") {
                const raw = window.AndroidBridge.getValue(String(key));
                if (raw !== "") return raw;
            }
            if (typeof GM_getValue === "function") {
                const v = GM_getValue(key, null);
                if (v !== null && v !== undefined) return v;
            }
        } catch (_) {}
        return fallback;
    }

    function gmSet(key, val) {
        try {
            if (window.AndroidBridge && typeof window.AndroidBridge.setValue === "function") {
                window.AndroidBridge.setValue(String(key), String(val));
                return;
            }
            if (typeof GM_setValue === "function") GM_setValue(key, val);
        } catch (_) {}
    }

    function loadJson(key, fallback) {
        try {
            const raw = gmGet(key, "");
            if (raw) return JSON.parse(raw);
        } catch (_) {}
        return fallback;
    }

    function saveJson(key, obj) {
        gmSet(key, JSON.stringify(obj));
    }

    function loadState() {
        const st = loadJson(STATE_KEY, null);
        if (st) return st;
        try { return JSON.parse(sessionStorage.getItem(STATE_KEY) || "{}"); } catch (_) { return {}; }
    }

    function saveState(st) {
        const raw = JSON.stringify(st);
        gmSet(STATE_KEY, raw);
        try { sessionStorage.setItem(STATE_KEY, raw); } catch (_) {}
    }

    function loadHandoff() { return loadJson(HANDOFF_KEY, null); }
    function saveHandoff(obj) { saveJson(HANDOFF_KEY, obj); }
    function loadActiveTask() { return loadJson(ACTIVE_TASK_KEY, { url: "", count: 0, at: 0 }); }
    function saveActiveTask(obj) { saveJson(ACTIVE_TASK_KEY, obj); }

    const saved = loadState();
    let running = Boolean(saved.running);
    let successCount = Number(saved.successCount || 0);
    let streakCount = Number(saved.streakCount || 0);
    let breakAfterSuccess = Number.isFinite(Number(saved.breakAfterSuccess)) ? Number(saved.breakAfterSuccess) : CFG.breakAfterSuccess;
    let breakMinutes = Number.isFinite(Number(saved.breakMinutes)) ? Number(saved.breakMinutes) : CFG.breakMinutes;
    let logs = Array.isArray(saved.logs) ? saved.logs.slice(-250) : [];
    let infoMode = false;
    let lastInfo = null;
    let lastOpenedUrl = "";

    function persistNow() {
        saveState({ running, successCount, streakCount, breakAfterSuccess, breakMinutes, logs });
    }

    function pushSharedLog(msg) {
        const st = loadState();
        const list = Array.isArray(st.logs) ? st.logs.slice(-249) : [];
        const t = new Date().toTimeString().slice(0, 8);
        list.push(`[${t}] ${msg}`);
        logs = list;
        saveState({
            running,
            successCount: Math.max(successCount, Number(st.successCount || 0)),
            streakCount: Math.max(streakCount, Number(st.streakCount || 0)),
            breakAfterSuccess,
            breakMinutes,
            logs: list
        });
    }

    function normalizeUrl(u) {
        return String(u || "").split("?")[0].replace(/\/+$/, "").toLowerCase();
    }

    const origOpen = window.open;
    window.open = function (url, ...args) {
        if (url) lastOpenedUrl = String(url);
        return origOpen.apply(this, [url, ...args]);
    };

    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

    function isVisible(el, panelEl = null) {
        if (!el || (panelEl && panelEl.contains(el))) return false;
        const r = el.getBoundingClientRect();
        if (r.width < 2 || r.height < 2) return false;
        const cs = getComputedStyle(el);
        return cs.display !== "none" && cs.visibility !== "hidden" && parseFloat(cs.opacity) > 0;
    }

    function isDisabled(el) {
        if (!el) return true;
        const target = el.closest("button,a,[role='button']") || el;
        return Boolean(target.disabled || target.getAttribute("aria-disabled") === "true");
    }

    function realClick(el) {
        if (!el) return false;
        const target = el.closest("button,a,[role='button']") || el;
        if (isDisabled(target)) return false;
        try { target.scrollIntoView({ block: "center", inline: "nearest" }); } catch (_) {}
        try { target.focus({ preventScroll: true }); } catch (_) {}
        try { target.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true })); } catch (_) {}
        try { target.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true })); } catch (_) {}
        try { target.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, cancelable: true })); } catch (_) {}
        try { HTMLElement.prototype.click.call(target); } catch (_) { target.click(); }
        return true;
    }

    function clickElementAtCenter(el) {
        if (!el || isDisabled(el)) return false;
        const r = el.getBoundingClientRect();
        const cx = r.left + r.width / 2;
        const cy = r.top + r.height / 2;
        const topEl = document.elementFromPoint(cx, cy);
        if (topEl && (el.contains(topEl) || topEl === el) && !isDisabled(topEl)) {
            return realClick(topEl);
        }
        return realClick(el);
    }

    function findTextEl(needle, exact = false, panelEl = null) {
        const q = (needle || "").trim().toLowerCase();
        if (!q) return null;
        const els = Array.from(document.querySelectorAll("button,a,b,div,span,[role='button']"));
        for (const el of els) {
            if (!isVisible(el, panelEl)) continue;
            const txt = (el.innerText || el.textContent || "").trim().toLowerCase();
            const match = exact ? txt === q : (txt === q || (txt.length <= 60 && txt.includes(q)));
            if (match) {
                const target = el.closest("button,a,[role='button']") || el;
                if (!isDisabled(target)) return target;
            }
        }
        return null;
    }

    function findCheckButton(panelEl = null) {
        const btns = Array.from(document.querySelectorAll("button,[role='button']"))
            .filter((el) => isVisible(el, panelEl) && !isDisabled(el));
        for (const lbl of CFG.checkLabels) {
            const exact = btns.find((el) => (el.innerText || el.textContent || "").trim().toLowerCase() === lbl);
            if (exact) return exact;
        }
        for (const lbl of CFG.checkLabels) {
            const partial = btns.find((el) => {
                const t = (el.innerText || el.textContent || "").trim().toLowerCase();
                return t.length <= 45 && t.includes(lbl);
            });
            if (partial) return partial;
        }
        return null;
    }

    function hasPageText(needle, panelEl = null) {
        const q = (needle || "").trim().toLowerCase();
        if (!q) return false;
        const els = Array.from(document.querySelectorAll("p,b,h1,h2,h3,div,span"));
        for (const el of els) {
            if (!isVisible(el, panelEl)) continue;
            const txt = (el.innerText || el.textContent || "").trim().toLowerCase();
            if (txt.length <= 220 && txt.includes(q)) return true;
        }
        return false;
    }

    function getScreenFingerprint(panelEl = null) {
        const bodyTxt = ((document.body && (document.body.innerText || document.body.textContent)) || "")
            .replace(/\s+/g, " ")
            .trim()
            .slice(0, 420)
            .toLowerCase();
        const btns = Array.from(document.querySelectorAll("button,[role='button']"))
            .filter((el) => isVisible(el, panelEl))
            .map((el) => `${(el.innerText || "").trim().toLowerCase().slice(0, 24)}:${isDisabled(el) ? 1 : 0}`)
            .slice(0, 12)
            .join("|");
        return `${location.pathname}::${btns}::${bodyTxt}`;
    }

    function hasIgUnavailableError() {
        const txt = ((document.body && (document.body.innerText || document.body.textContent)) || "").toLowerCase();
        return (
            txt.includes("sorry, this page isn't available") ||
            txt.includes("page may have been removed") ||
            txt.includes("link you followed may be broken") ||
            txt.includes("esta página no está disponible") ||
            txt.includes("cette page n'est pas disponible") ||
            txt.includes("هذه الصفحة غير متوفرة")
        );
    }

    function getRateLimitWaitMs(panelEl = null) {
        const q = CFG.rateLimitText.toLowerCase();
        const els = Array.from(document.querySelectorAll("p,b,h1,h2,h3,div,span"));
        let matchedText = "";
        for (const el of els) {
            if (!isVisible(el, panelEl)) continue;
            const txt = (el.innerText || el.textContent || "").trim();
            const low = txt.toLowerCase();
            if (txt.length <= 320 && (low.includes(q) || low.includes("hourly limit reached"))) {
                if (txt.length >= matchedText.length) matchedText = txt;
            }
        }
        if (!matchedText) return 0;
        let totalMs = 0;
        const hrMatch = matchedText.match(/(\d+)\s*(?:hr|hrs|hour|hours)\b/i);
        const minMatch = matchedText.match(/(\d+)\s*(?:min|mins|minute|minutes)\b/i);
        const secMatch = matchedText.match(/(\d+)\s*(?:sec|secs|second|seconds)\b/i);
        if (hrMatch) totalMs += Number(hrMatch[1]) * 3600000;
        if (minMatch) totalMs += Number(minMatch[1]) * 60000;
        if (secMatch) totalMs += Number(secMatch[1]) * 1000;
        if (totalMs <= 0) totalMs = CFG.rateLimitFallbackMs;
        return totalMs + CFG.rateLimitBufferMs;
    }

    function findAnyLabel(labels, exact = false, panelEl = null) {
        for (const lbl of labels) {
            const el = findTextEl(lbl, exact, panelEl);
            if (el) return el;
        }
        return null;
    }

    function isBottomSheetOpen(panelEl = null) {
        const btns = Array.from(document.querySelectorAll("button,[role='button']"))
            .filter((el) => isVisible(el, panelEl));
        return btns.some((el) => {
            const t = (el.innerText || el.textContent || "").trim().toLowerCase();
            return t.startsWith("start") || t.includes("check my follow") || t.includes("check my like") || t.includes("next task");
        });
    }

    function findListRowButton(panelEl = null) {
        const btns = Array.from(document.querySelectorAll("button,[role='button']"))
            .filter((el) => isVisible(el, panelEl) && !isDisabled(el));
        return btns.find((el) => {
            const t = (el.innerText || el.textContent || "").trim().toLowerCase();
            const r = el.getBoundingClientRect();
            return (t.includes(CFG.rowText) || t.includes(CFG.likeRowText)) && t.includes("left") && r.height >= 48;
        }) || null;
    }

    function findLikeBtn() {
        const svgs = Array.from(document.querySelectorAll("svg[aria-label]"));
        for (const svg of svgs) {
            const label = (svg.getAttribute("aria-label") || "").trim().toLowerCase();
            if (label === "unlike") return { alreadyLiked: true, el: null };
            if (label === "like") {
                const btn = svg.closest("button,[role='button']") || svg;
                if (isVisible(btn)) return { alreadyLiked: false, el: btn };
            }
        }
        return { alreadyLiked: false, el: null };
    }

    function getIgFollowButton() {
        const candidates = Array.from(document.querySelectorAll("button,[role='button']"))
            .filter((el) => {
                if (!isVisible(el)) return false;
                const r = el.getBoundingClientRect();
                return r.top >= 0 && r.top <= CFG.igUpperMaxY;
            })
            .sort((a, b) => (a.tagName === "BUTTON" ? -1 : 1) - (b.tagName === "BUTTON" ? -1 : 1));
        for (const el of candidates) {
            const txt = (el.innerText || el.textContent || "").trim().toLowerCase();
            const aria = (el.getAttribute("aria-label") || "").trim().toLowerCase();
            if (txt.includes("following") || txt.includes("requested") || txt.includes("unfollow")) continue;
            if (aria.includes("following") || aria.includes("requested") || aria.includes("unfollow")) continue;
            if (txt === "follow" || txt === "follow back" || aria.startsWith("follow ")) return el;
        }
        return null;
    }

    function isIgConfirmed() {
        const candidates = Array.from(document.querySelectorAll("button,[role='button']"))
            .filter((el) => {
                if (!isVisible(el)) return false;
                const r = el.getBoundingClientRect();
                return r.top >= 0 && r.top <= CFG.igUpperMaxY;
            });
        return candidates.some((el) => {
            const txt = (el.innerText || el.textContent || "").trim().toLowerCase();
            const aria = (el.getAttribute("aria-label") || "").trim().toLowerCase();
            return txt.startsWith("following") || txt.startsWith("requested") || aria.includes("following") || aria.includes("requested");
        });
    }

    function initIgHud() {
        if (document.getElementById("tch-ig-hud")) return null;
        const box = document.createElement("div");
        box.id = "tch-ig-hud";
        const savedPos = loadJson(IG_HUD_POS_KEY, null);
        const startLeft = savedPos && Number.isFinite(Number(savedPos.left)) ? Number(savedPos.left) : 16;
        const startTop = savedPos && Number.isFinite(Number(savedPos.top))
            ? Number(savedPos.top)
            : Math.max(16, window.innerHeight - 135);

        box.style.cssText = [
            "position:fixed", `left:${startLeft}px`, `top:${startTop}px`, "z-index:2147483647",
            "background:#12161f", "color:#f8fafc", "border:1px solid #38bdf8",
            "border-radius:10px", "padding:8px 10px", "font-size:11px",
            "font-family:system-ui,-apple-system,sans-serif", "max-width:270px",
            "box-shadow:0 10px 24px rgba(0,0,0,0.5)", "touch-action:none"
        ].join(";");
        box.innerHTML = `
            <div id="tch-ig-hdr" style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:4px;cursor:grab;touch-action:none;">
                <strong style="color:#38bdf8;">IG Worker v1.9.6</strong>
                <span style="display:flex;gap:4px;">
                    <button id="tch-ig-back" style="background:#1e293b;color:#fff;border:1px solid #475569;border-radius:5px;padding:2px 6px;font-size:10px;">Back</button>
                    <button id="tch-ig-close" style="background:#7f1d1d;color:#fff;border:1px solid #ef4444;border-radius:5px;padding:2px 6px;font-size:10px;">Close</button>
                </span>
            </div>
            <div id="tch-ig-msg" style="color:#cbd5e1;word-break:break-word;">Scanning...</div>
        `;
        document.documentElement.appendChild(box);

        const hdr = box.querySelector("#tch-ig-hdr");
        let drag = false, sx = 0, sy = 0, ox = startLeft, oy = startTop;
        const onMove = (e) => {
            if (!drag) return;
            const maxX = Math.max(0, window.innerWidth - box.offsetWidth - 4);
            const maxY = Math.max(0, window.innerHeight - box.offsetHeight - 4);
            box.style.left = `${Math.min(maxX, Math.max(0, ox + (e.clientX - sx)))}px`;
            box.style.top = `${Math.min(maxY, Math.max(0, oy + (e.clientY - sy)))}px`;
        };
        const onUp = () => {
            if (!drag) return;
            drag = false;
            document.removeEventListener("pointermove", onMove, true);
            document.removeEventListener("pointerup", onUp, true);
            saveJson(IG_HUD_POS_KEY, { left: parseFloat(box.style.left) || 16, top: parseFloat(box.style.top) || 16 });
        };
        hdr.addEventListener("pointerdown", (e) => {
            if (e.target && e.target.closest("button")) return;
            drag = true;
            const r = box.getBoundingClientRect();
            sx = e.clientX; sy = e.clientY; ox = r.left; oy = r.top;
            document.addEventListener("pointermove", onMove, true);
            document.addEventListener("pointerup", onUp, true);
        });

        const msgEl = box.querySelector("#tch-ig-msg");
        box.querySelector("#tch-ig-back").addEventListener("click", () => { try { if (history.length > 1) history.back(); } catch (_) {} });
        box.querySelector("#tch-ig-close").addEventListener("click", () => { try { window.close(); } catch (_) {} });
        return (txt) => { msgEl.textContent = txt; };
    }

    async function runInstagramWorker() {
        const state = loadState();
        const handoff = loadHandoff();
        const nonce = handoff && handoff.nonce ? String(handoff.nonce) : "";
        const freshHandoff = handoff && (Date.now() - Number(handoff.at || 0) < CFG.handoffMaxAgeMs);
        if (!state.running && !freshHandoff) { initIgHud(); return; }

        const setHud = initIgHud();
        await sleep(900);

        if (hasIgUnavailableError()) {
            if (setHud) setHud("Page unavailable -> returning to cancel...");
            saveHandoff({ nonce, status: "page_unavailable", reason: "page_unavailable", consumed: false, at: Date.now(), url: location.href });
            pushSharedLog("IG error: page_unavailable -> returning to cancel");
            await sleep(CFG.igCloseDelayMs);
            if (!CFG.igAutoClose) return;
            try { window.close(); } catch (_) {}
            await sleep(600);
            try { if (history.length > 1) history.back(); } catch (_) {}
            return;
        }

        const isPostUrl = /instagram\.com\/(p|reel|reels|tv)\//i.test(location.href);
        if (isPostUrl) {
            const t0 = Date.now();
            let clickedLike = false, liked = false, reason = "no_like_btn";
            while (Date.now() - t0 < CFG.igLikeWaitMs) {
                if (hasIgUnavailableError()) {
                    saveHandoff({ nonce, status: "page_unavailable", reason: "page_unavailable", consumed: false, at: Date.now(), url: location.href });
                    pushSharedLog("IG like error: page_unavailable -> returning to cancel");
                    if (setHud) setHud("Page unavailable -> returning to cancel...");
                    await sleep(CFG.igCloseDelayMs);
                    try { window.close(); } catch (_) {}
                    await sleep(600);
                    try { if (history.length > 1) history.back(); } catch (_) {}
                    return;
                }
                const found = findLikeBtn();
                if (found.alreadyLiked) { liked = true; reason = clickedLike ? "like_confirmed" : "already_liked"; break; }
                if (found.el) {
                    realClick(found.el);
                    clickedLike = true; reason = "clicked_like";
                    if (setHud) setHud("Clicked Like, confirming...");
                    await sleep(1400);
                    if (findLikeBtn().alreadyLiked) { liked = true; reason = "like_confirmed"; break; }
                } else if (setHud) setHud("Waiting for Like button...");
                await sleep(800);
            }
            const status = liked ? "liked" : (clickedLike ? "clicked_unconfirmed" : "no_button");
            saveHandoff({ nonce, status, reason, consumed: false, at: Date.now(), url: location.href });
            pushSharedLog(`IG like result: ${status} (${reason})`);
            if (!liked) { if (setHud) setHud(`Not confirmed (${reason}).`); return; }
            if (setHud) setHud("Like confirmed -> returning...");
            await sleep(CFG.igCloseDelayMs);
            if (!CFG.igAutoClose) return;
            try { window.close(); } catch (_) {}
            await sleep(600);
            try { if (history.length > 1) history.back(); } catch (_) {}
            return;
        }

        const t0 = Date.now();
        let clickedFollow = false, confirmed = false, reason = "no_follow_btn";
        while (Date.now() - t0 < CFG.igFollowWaitMs) {
            if (hasIgUnavailableError()) {
                saveHandoff({ nonce, status: "page_unavailable", reason: "page_unavailable", consumed: false, at: Date.now(), url: location.href });
                pushSharedLog("IG follow error: page_unavailable -> returning to cancel");
                if (setHud) setHud("Page unavailable -> returning to cancel...");
                await sleep(CFG.igCloseDelayMs);
                try { window.close(); } catch (_) {}
                await sleep(600);
                try { if (history.length > 1) history.back(); } catch (_) {}
                return;
            }
            if (isIgConfirmed()) { confirmed = true; reason = "following"; break; }
            const bodyTxt = (document.body && document.body.innerText || "").toLowerCase();
            if (bodyTxt.includes("log in") && bodyTxt.includes("sign up") && !getIgFollowButton()) {
                reason = "login_wall";
                if (setHud) setHud("Login wall — stay open.");
                break;
            }
            const btn = getIgFollowButton();
            if (btn) {
                realClick(btn);
                clickedFollow = true; reason = "clicked_follow";
                if (setHud) setHud("Clicked Follow, confirming...");
                const c0 = Date.now();
                while (Date.now() - c0 < CFG.igConfirmWaitMs) {
                    if (isIgConfirmed()) { confirmed = true; reason = "following"; break; }
                    await sleep(650);
                }
                if (confirmed) break;
            } else if (setHud) setHud("Waiting for upper Follow button...");
            await sleep(900);
        }
        const status = confirmed ? "following" : (clickedFollow ? "clicked_unconfirmed" : "no_button");
        saveHandoff({ nonce, status, reason, consumed: false, at: Date.now(), url: location.href });
        pushSharedLog(`IG result: ${status} (${reason})`);
        if (!confirmed) { if (setHud) setHud(`Not confirmed (${reason}).`); return; }
        if (setHud) setHud("Following confirmed -> returning...");
        await sleep(CFG.igCloseDelayMs);
        if (!CFG.igAutoClose) return;
        try { window.close(); } catch (_) {}
        await sleep(600);
        try { if (history.length > 1) history.back(); } catch (_) {}
    }

    function initPrSocialUI() {
        if (document.getElementById("tch-root")) return;

        let menuOpen = false;
        let lastCheckedKey = "";
        let consecutiveRowClicks = 0;
        let lastStepSignature = "";
        let sameStepCount = 0;

        const style = document.createElement("style");
        style.id = "tch-style";
        style.textContent = `
            #tch-root { position: fixed; top: 72px; right: 14px; z-index: 2147483647; font-family: system-ui, -apple-system, sans-serif; font-size: 12px; }
            #tch-mini { display: flex; align-items: center; gap: 6px; touch-action: none; }
            .tch-fab { border: 1px solid #334155; border-radius: 999px; color: #f8fafc; padding: 8px 12px; font-weight: 700; font-size: 12px; cursor: grab; box-shadow: 0 8px 22px rgba(0,0,0,0.45); touch-action: none; }
            .tch-fab.idle { background: #15803d; border-color: #22c55e; }
            .tch-fab.stop { background: #991b1b; border-color: #ef4444; }
            .tch-fab.gear { background: #1e293b; border-color: #475569; padding: 8px 10px; }
            .tch-live-pill { background: #0f172a; color: #4ade80; border: 1px solid #22c55e; border-radius: 999px; padding: 6px 10px; font-weight: 800; font-size: 11px; box-shadow: 0 6px 18px rgba(0,0,0,0.45); white-space: nowrap; }
            #tch-panel { display: none; margin-top: 8px; width: 300px; background: #12161f; color: #eef2f7; border: 1px solid #2b3548; border-radius: 12px; box-shadow: 0 12px 30px rgba(0,0,0,0.55); overflow: hidden; }
            #tch-panel.open { display: block; }
            #tch-hdr { display: flex; align-items: center; justify-content: space-between; padding: 9px 12px; background: #1b2230; user-select: none; border-bottom: 1px solid #2b3548; touch-action: none; cursor: grab; }
            #tch-counters { display: flex; gap: 5px; align-items: center; }
            .tch-pill { background: #166534; color: #dcfce7; padding: 2px 7px; border-radius: 999px; font-weight: 700; font-size: 11px; }
            .tch-pill.streak { background: #1e3a8a; color: #dbeafe; }
            #tch-body { padding: 10px 12px; display: flex; flex-direction: column; gap: 8px; }
            .tch-row { display: flex; gap: 5px; flex-wrap: wrap; }
            .tch-btn { flex: 1; border: 1px solid #334155; background: #1e293b; color: #f8fafc; padding: 6px 7px; border-radius: 8px; font-weight: 600; font-size: 11px; cursor: pointer; }
            .tch-btn.primary { background: #15803d; border-color: #22c55e; }
            .tch-btn.stop { background: #991b1b; border-color: #ef4444; }
            .tch-btn.active { background: #1d4ed8; border-color: #60a5fa; }
            #tch-status { font-size: 11px; color: #94a3b8; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
            .tch-drawer { display: none; border-top: 1px solid #2b3548; background: #0b0e14; padding: 8px 10px; max-height: 230px; overflow: auto; }
            .tch-drawer.open { display: block; }
            .tch-mono { font-family: ui-monospace, Menlo, monospace; font-size: 11px; white-space: pre-wrap; word-break: break-word; }
            .tch-input { width: 68px; background: #111827; color: #f8fafc; border: 1px solid #334155; border-radius: 6px; padding: 4px 6px; font-size: 11px; }
            .tch-hover-outline { outline: 2px solid #38bdf8 !important; outline-offset: 1px !important; cursor: crosshair !important; }
            html.tch-pip #tch-panel.open { display: none !important; }
            html.tch-pip #tch-root { top: 6px !important; right: 6px !important; left: auto !important; transform: scale(0.82); transform-origin: top right; }
            html.tch-pip #tch-ig-hud { max-width: 170px !important; font-size: 9px !important; padding: 5px 6px !important; }
        `;
        if (!document.getElementById("tch-style")) document.documentElement.appendChild(style);

        const root = document.createElement("div");
        root.id = "tch-root";
        root.innerHTML = `
            <div id="tch-mini">
                <span id="tch-live" class="tch-live-pill">OK: ${successCount} · S: ${streakCount}/${breakAfterSuccess || "∞"}</span>
                <button id="tch-fab-run" class="tch-fab ${running ? "stop" : "idle"}">${running ? "Stop" : "Cycle"}</button>
                <button id="tch-fab-menu" class="tch-fab gear" title="Menu">☰</button>
            </div>
            <div id="tch-panel">
                <div id="tch-hdr">
                    <span style="font-weight:700;font-size:13px;">Cycle Popup</span>
                    <div id="tch-counters">
                        <span id="tch-count" class="tch-pill">OK: ${successCount}</span>
                        <span id="tch-streak" class="tch-pill streak">S: ${streakCount}/${breakAfterSuccess || "∞"}</span>
                    </div>
                </div>
                <div id="tch-body">
                    <div class="tch-row">
                        <button id="tch-toggle" class="tch-btn ${running ? "stop" : "primary"}">${running ? "Stop" : "Start"}</button>
                        <button id="tch-info" class="tch-btn">Info</button>
                        <button id="tch-log-btn" class="tch-btn">Log</button>
                        <button id="tch-brk-btn" class="tch-btn">Break</button>
                    </div>
                    <div id="tch-status">Ready</div>
                </div>
                <div id="tch-info-drawer" class="tch-drawer">
                    <div class="tch-row" style="margin-bottom:6px;">
                        <button id="tch-copy-info" class="tch-btn">Copy Info</button>
                        <button id="tch-clear-info" class="tch-btn">Clear</button>
                    </div>
                    <div id="tch-info-box" class="tch-mono">Info mode off.</div>
                </div>
                <div id="tch-log-drawer" class="tch-drawer">
                    <div class="tch-row" style="margin-bottom:6px;">
                        <button id="tch-copy-log" class="tch-btn">Copy Log</button>
                        <button id="tch-clear-log" class="tch-btn">Clear Log</button>
                    </div>
                    <div id="tch-log-list" class="tch-mono"></div>
                </div>
                <div id="tch-brk-drawer" class="tch-drawer">
                    <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;margin-bottom:6px;">
                        <span>Every N OK:</span>
                        <input id="tch-brk-n" class="tch-input" type="number" min="0" value="${breakAfterSuccess}" />
                        <span>Break (min):</span>
                        <input id="tch-brk-m" class="tch-input" type="number" min="0" value="${breakMinutes}" />
                    </div>
                    <div class="tch-row">
                        <button id="tch-brk-save" class="tch-btn primary">Save Break</button>
                        <button id="tch-brk-reset" class="tch-btn">Reset S</button>
                    </div>
                </div>
            </div>
        `;
        document.documentElement.appendChild(root);

        const $ = (s) => root.querySelector(s);
        const panel = $("#tch-panel"), liveEl = $("#tch-live");
        const fabRun = $("#tch-fab-run"), fabMenu = $("#tch-fab-menu");
        const toggleBtn = $("#tch-toggle"), infoBtn = $("#tch-info"), logBtn = $("#tch-log-btn"), brkBtn = $("#tch-brk-btn");
        const statusEl = $("#tch-status"), countEl = $("#tch-count"), streakEl = $("#tch-streak");
        const infoDrawer = $("#tch-info-drawer"), logDrawer = $("#tch-log-drawer"), brkDrawer = $("#tch-brk-drawer");
        const infoBox = $("#tch-info-box"), logList = $("#tch-log-list");

        function syncRunButtons() {
            fabRun.textContent = running ? "Stop" : "Cycle";
            fabRun.classList.toggle("stop", running);
            fabRun.classList.toggle("idle", !running);
            toggleBtn.textContent = running ? "Stop" : "Start";
            toggleBtn.classList.toggle("stop", running);
            toggleBtn.classList.toggle("primary", !running);
        }
        function setMenuOpen(open) { menuOpen = open; panel.classList.toggle("open", menuOpen); }
        function updateCounterUI() {
            const cap = breakAfterSuccess > 0 ? breakAfterSuccess : "∞";
            liveEl.textContent = `OK: ${successCount} · S: ${streakCount}/${cap}`;
            countEl.textContent = `OK: ${successCount}`;
            streakEl.textContent = `S: ${streakCount}/${cap}`;
        }
        function syncFromStorage() {
            const st = loadState();
            if (Array.isArray(st.logs)) {
                logs = st.logs.slice(-250);
                logList.textContent = logs.join("\n");
                logList.scrollTop = logList.scrollHeight;
            }
            if (Number.isFinite(Number(st.successCount))) successCount = Number(st.successCount);
            if (Number.isFinite(Number(st.streakCount))) streakCount = Number(st.streakCount);
            updateCounterUI();
        }
        function nowTime() { return new Date().toTimeString().slice(0, 8); }
        function addLog(msg) {
            const line = `[${nowTime()}] ${msg}`;
            logs.push(line);
            if (logs.length > 250) logs.shift();
            logList.textContent = logs.join("\n");
            logList.scrollTop = logList.scrollHeight;
            statusEl.textContent = msg;
            persistNow();
        }
        syncFromStorage();

        document.addEventListener("visibilitychange", () => {
            if (document.visibilityState === "visible") syncFromStorage();
        });

        async function waitWhileHidden(labelPrefix = "") {
            if (!document.hidden) return;
            addLog(`${labelPrefix}Backgrounded -> waiting...`);
            while (running && document.hidden) await sleep(1200);
            if (running) addLog(`${labelPrefix}Visible -> resuming`);
        }

        function copyText(text, label) {
            try { if (typeof GM_setClipboard === "function") { GM_setClipboard(text); addLog(`${label} copied`); return; } } catch (_) {}
            if (navigator.clipboard && navigator.clipboard.writeText) {
                navigator.clipboard.writeText(text).then(() => addLog(`${label} copied`), () => {});
            }
        }

        function attachDrag(handle, onTap) {
            let drag = false, moved = false, sx = 0, sy = 0, ox = 0, oy = 0;
            const onMove = (e) => {
                if (!drag) return;
                const dx = e.clientX - sx, dy = e.clientY - sy;
                if (Math.hypot(dx, dy) > 6) moved = true;
                const maxX = Math.max(0, window.innerWidth - root.offsetWidth - 4);
                const maxY = Math.max(0, window.innerHeight - root.offsetHeight - 4);
                root.style.left = `${Math.min(maxX, Math.max(0, ox + dx))}px`;
                root.style.top = `${Math.min(maxY, Math.max(0, oy + dy))}px`;
            };
            const onUp = () => {
                if (!drag) return;
                drag = false;
                document.removeEventListener("pointermove", onMove, true);
                document.removeEventListener("pointerup", onUp, true);
                if (!moved && typeof onTap === "function") onTap();
            };
            handle.addEventListener("pointerdown", (e) => {
                drag = true; moved = false;
                const r = root.getBoundingClientRect();
                sx = e.clientX; sy = e.clientY; ox = r.left; oy = r.top;
                root.style.right = "auto"; root.style.left = `${ox}px`; root.style.top = `${oy}px`;
                document.addEventListener("pointermove", onMove, true);
                document.addEventListener("pointerup", onUp, true);
            });
        }
        attachDrag(fabRun, () => toggleRun());
        attachDrag(fabMenu, () => setMenuOpen(!menuOpen));
        attachDrag($("#tch-hdr"), null);

        let hoveredEl = null;
        document.addEventListener("mouseover", (e) => {
            if (!infoMode || root.contains(e.target)) return;
            if (hoveredEl) hoveredEl.classList.remove("tch-hover-outline");
            hoveredEl = e.target;
            hoveredEl.classList.add("tch-hover-outline");
        }, true);
        document.addEventListener("click", (e) => {
            if (!infoMode || root.contains(e.target)) return;
            e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation();
            const el = e.target;
            const r = el.getBoundingClientRect();
            lastInfo = { tag: el.tagName.toLowerCase(), text: (el.innerText || el.textContent || "").trim().slice(0, 120), href: el.getAttribute("href") || "", rect: { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) } };
            infoBox.textContent = JSON.stringify(lastInfo, null, 2);
            infoDrawer.classList.add("open");
        }, true);

        infoBtn.addEventListener("click", () => { infoMode = !infoMode; infoBtn.classList.toggle("active", infoMode); infoDrawer.classList.toggle("open", infoMode); });
        logBtn.addEventListener("click", () => { syncFromStorage(); logDrawer.classList.toggle("open"); });
        brkBtn.addEventListener("click", () => brkDrawer.classList.toggle("open"));
        $("#tch-brk-save").addEventListener("click", () => {
            breakAfterSuccess = Math.max(0, Number($("#tch-brk-n").value || 0));
            breakMinutes = Math.max(0, Number($("#tch-brk-m").value || 0));
            updateCounterUI(); persistNow();
            addLog(`Break rule: every ${breakAfterSuccess || "OFF"} OK -> ${breakMinutes}m`);
        });
        $("#tch-brk-reset").addEventListener("click", () => { streakCount = 0; updateCounterUI(); persistNow(); addLog("Streak S reset to 0"); });
        $("#tch-copy-info").addEventListener("click", () => lastInfo && copyText(JSON.stringify(lastInfo, null, 2), "Info"));
        $("#tch-clear-info").addEventListener("click", () => { lastInfo = null; infoBox.textContent = "Cleared."; });
        $("#tch-copy-log").addEventListener("click", () => copyText(logs.join("\n"), "Log"));
        $("#tch-clear-log").addEventListener("click", () => { logs = []; logList.textContent = ""; persistNow(); });

        function findStartButton() {
            const btns = Array.from(document.querySelectorAll("button,[role='button']")).filter((el) => isVisible(el, root) && !isDisabled(el));
            return btns.find((el) => {
                const t = (el.innerText || "").trim().toLowerCase();
                return t === "start" || t.startsWith("start ");
            }) || null;
        }

        function findIgLink() {
            const anchor = Array.from(document.querySelectorAll("a[href]")).find((a) => isVisible(a, root) && a.href.toLowerCase().includes(CFG.linkHost));
            if (anchor) return anchor;
            const hostEl = Array.from(document.querySelectorAll("div,span,p,a,button")).find((el) => {
                if (!isVisible(el, root)) return false;
                const txt = (el.innerText || el.textContent || "").trim().toLowerCase();
                return txt.startsWith("www.instagram.com/") || txt.startsWith("instagram.com/");
            });
            if (hostEl) {
                const row = hostEl.closest("div,section,article") || hostEl.parentElement;
                if (row) {
                    const actionBtn = Array.from(row.querySelectorAll("button,a,[role='button']")).find((el) => isVisible(el, root) && !isDisabled(el) && el.getBoundingClientRect().width <= 80);
                    if (actionBtn) return actionBtn;
                }
                return hostEl;
            }
            return null;
        }

        function extractTargetUrlFromPage() {
            const anchor = Array.from(document.querySelectorAll("a[href]")).find((a) => isVisible(a, root) && a.href.toLowerCase().includes("instagram.com/"));
            if (anchor) return anchor.href;
            const els = Array.from(document.querySelectorAll("div,span,p,a"));
            for (const el of els) {
                if (!isVisible(el, root)) continue;
                const txt = (el.innerText || el.textContent || "").trim();
                const m = txt.match(/(?:https?:\/\/)?(?:www\.)?instagram\.com\/(?:[A-Za-z0-9._-]+\/?(?:[A-Za-z0-9._/-]*))/i);
                if (m) return m[0].startsWith("http") ? m[0] : `https://${m[0]}`;
            }
            return lastOpenedUrl || "";
        }

        async function waitForScreenChange(beforeFp, timeoutMs = CFG.verifyTimeoutMs) {
            const t0 = Date.now();
            while (running && Date.now() - t0 < timeoutMs) {
                if (getScreenFingerprint(root) !== beforeFp) return true;
                await sleep(250);
            }
            return false;
        }

        async function clickVerified(label, timeoutMs = 4000, customFinder = null, gapMs = CFG.actionGapMs, requireChange = true) {
            const t0 = Date.now();
            while (running && Date.now() - t0 < timeoutMs) {
                const el = customFinder ? customFinder() : findTextEl(label, false, root);
                if (el && !isDisabled(el)) {
                    const beforeFp = getScreenFingerprint(root);
                    const fired = clickElementAtCenter(el);
                    if (!fired) { await sleep(350); continue; }
                    const changed = requireChange ? await waitForScreenChange(beforeFp, CFG.verifyTimeoutMs) : true;
                    if (changed || !requireChange) {
                        addLog(`Click OK: ${label}`);
                        if (gapMs > 0) await sleep(gapMs);
                        return true;
                    }
                    addLog(`Retry click (no UI change): ${label}`);
                }
                await sleep(450);
            }
            addLog(`Miss click: ${label}`);
            return false;
        }

        async function recordStuckStep(stepName) {
            const sig = `${stepName}|${getScreenFingerprint(root).slice(0, 140)}`;
            if (sig === lastStepSignature) {
                sameStepCount += 1;
            } else {
                lastStepSignature = sig;
                sameStepCount = 1;
            }
            if (sameStepCount >= CFG.maxStuckSameStep) {
                sameStepCount = 0;
                lastStepSignature = "";
                addLog(`STUCK at ${stepName} -> auto recover`);
                if (findTextEl(CFG.cancelTaskText, false, root)) {
                    await cancelCurrentTaskAndMoveNext("Rec: ");
                    return true;
                }
                const moved = await clickVerified(CFG.nextText, 3000, null, 600, true);
                if (!moved) {
                    await handleNoTasksRefresh();
                }
                return true;
            }
            return false;
        }

        async function cancelCurrentTaskAndMoveNext(labelPrefix = "") {
            addLog(`${labelPrefix}Error -> Cancel task`);
            const canceled = await clickVerified("Cancel task", 4500, () => findTextEl(CFG.cancelTaskText, false, root), 700, true);
            if (canceled) {
                await clickVerified("Yes, cancel it", 4500, () => findTextEl(CFG.confirmCancelText, false, root), 700, true);
            }
            saveActiveTask({ url: "", count: 0, at: 0 });
            await clickVerified(CFG.nextText, 4000, null, 500, true);
        }

        async function clickCheckButton(timeoutMs) {
            const t0 = Date.now();
            while (running && Date.now() - t0 < timeoutMs) {
                const el = findCheckButton(root);
                if (el) {
                    const label = (el.innerText || el.textContent || "Check").trim();
                    const ok = await clickVerified(label, 2500, () => findCheckButton(root), 900, true);
                    if (ok) return true;
                }
                await sleep(500);
            }
            return false;
        }

        function makeNonce() {
            return `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        }

        async function finishCheckAndNext(dedupKey, labelPrefix = "") {
            await sleep(CFG.beforeCheckDelayMs);
            const checked = await clickCheckButton(CFG.checkWaitMs);
            if (!checked) {
                addLog(`${labelPrefix}HOLD: Check not verified`);
                await sleep(3000);
                return false;
            }
            await sleep(CFG.beforeNextDelayMs);
            const movedNext = await clickVerified(CFG.nextText, 6000, null, 500, true);
            lastCheckedKey = dedupKey;
            successCount += 1;
            streakCount += 1;
            consecutiveRowClicks = 0;
            sameStepCount = 0;
            saveActiveTask({ url: "", count: 0, at: 0 });
            updateCounterUI();
            persistNow();
            addLog(`${labelPrefix}OK #${successCount} (S:${streakCount})${movedNext ? " -> Next" : ""}`);
            return true;
        }

        async function openIgTarget(igLink, nonce, labelPrefix = "") {
            const targetUrl = extractTargetUrlFromPage() || (igLink && igLink.href) || "";
            saveHandoff({ nonce, status: "pending", consumed: false, at: Date.now(), url: targetUrl });
            if (igLink) {
                const beforeFp = getScreenFingerprint(root);
                clickElementAtCenter(igLink);
                await waitForScreenChange(beforeFp, 2200);
                await sleep(900);
            }
            const afterUrl = extractTargetUrlFromPage() || targetUrl;
            if (!lastOpenedUrl && afterUrl && window.AndroidBridge && typeof window.AndroidBridge.openIg === "function") {
                try {
                    window.AndroidBridge.openIg(afterUrl);
                    lastOpenedUrl = afterUrl;
                    addLog(`${labelPrefix}Fallback openIg: ${afterUrl}`);
                    return afterUrl;
                } catch (_) {}
            }
            addLog(`${labelPrefix}Opened IG: ${afterUrl || "link"}`);
            return afterUrl;
        }

        async function waitForIgReturnAndConfirm(nonce, targetUrl, labelPrefix = "") {
            const retStart = Date.now();
            let handoffResult = null;
            const normTarget = normalizeUrl(targetUrl);

            while (running && Date.now() - retStart < CFG.followPollMs) {
                if (document.hidden) { await sleep(1000); continue; }
                const h = loadHandoff();
                const normH = h && h.url ? normalizeUrl(h.url) : "";
                const matched = h && !h.consumed && h.status && h.status !== "pending" &&
                    (h.nonce === nonce || (normTarget && normH && normH === normTarget));
                if (matched) { handoffResult = h; break; }
                await sleep(900);
            }

            syncFromStorage();
            if (!running) return false;

            const status = handoffResult ? handoffResult.status : "timeout";
            const reason = handoffResult && handoffResult.reason ? ` (${handoffResult.reason})` : "";
            addLog(`${labelPrefix}IG handoff: ${status}${reason}`);

            if (handoffResult) saveHandoff({ ...handoffResult, consumed: true });

            if (status === "page_unavailable") {
                await cancelCurrentTaskAndMoveNext(labelPrefix);
                return false;
            }
            if (status !== "following" && status !== "liked") {
                addLog(`${labelPrefix}Unconfirmed (${status}) -> Next`);
                saveActiveTask({ url: "", count: 0, at: 0 });
                await clickVerified(CFG.nextText, 4500, null, 500, true);
                return false;
            }

            const dedupKey = `${nonce}|${normTarget}`;
            if (lastCheckedKey === dedupKey) {
                addLog(`${labelPrefix}Already checked -> Next`);
                await clickVerified(CFG.nextText, 5000, null, 500, true);
                return false;
            }
            return finishCheckAndNext(dedupKey, labelPrefix);
        }

        async function maybeTakeBreak() {
            if (!running || breakAfterSuccess <= 0 || breakMinutes <= 0 || streakCount < breakAfterSuccess) return;
            const endAt = Date.now() + Math.round(breakMinutes * 60 * 1000);
            addLog(`Break ${breakMinutes}m after ${streakCount} OK...`);
            while (running && Date.now() < endAt) {
                const remSec = Math.ceil((endAt - Date.now()) / 1000);
                statusEl.textContent = `Break left: ${Math.floor(remSec / 60)}m ${remSec % 60}s`;
                await sleep(5000);
            }
            streakCount = 0; updateCounterUI(); persistNow();
            if (running) addLog("Break over -> resuming");
        }

        async function handleRateLimitBreak() {
            const waitMs = getRateLimitWaitMs(root);
            if (!waitMs) return false;
            const endAt = Date.now() + waitMs;
            addLog(`Hourly limit ~${Math.ceil(waitMs / 60000)}m -> waiting...`);
            while (running && Date.now() < endAt) {
                const remSec = Math.ceil((endAt - Date.now()) / 1000);
                statusEl.textContent = `Limit wait: ${Math.floor(remSec / 60)}m ${remSec % 60}s`;
                if (!getRateLimitWaitMs(root) && remSec <= 15) break;
                await sleep(5000);
            }
            if (running) { addLog("Limit wait over -> refresh"); await handleNoTasksRefresh(); }
            return true;
        }

        async function handleNoConnection() {
            if (!hasPageText(CFG.noConnectionText, root)) return false;
            addLog("No connection -> Try again");
            const retried = await clickVerified("Try again", 3500, () => findTextEl(CFG.tryAgainText, false, root), CFG.tryAgainWaitMs, true);
            if (!retried) { await handleNoTasksRefresh(); await sleep(CFG.retryCooldownMs); }
            return true;
        }

        async function handleNoTasksRefresh() {
            if (!hasPageText(CFG.noTasksText, root)) return false;
            addLog("No tasks -> Tasks refresh");
            const clicked = await clickVerified("Tasks", 3500, () => {
                const els = Array.from(document.querySelectorAll("a,button,[role='button']"));
                return els.find((el) => isVisible(el, root) && (el.innerText || "").trim().toLowerCase() === CFG.tasksNavText) || null;
            }, 2200, true);
            if (!clicked) await sleep(CFG.retryCooldownMs);
            return true;
        }

        async function handleInProgressCardOrModal() {
            const hasModal = hasPageText(CFG.inProgressModalText, root);
            const hasCard = hasPageText(CFG.inProgressText, root) && findAnyLabel(CFG.continueLabels, false, root);
            if (!hasModal && !hasCard) return false;

            lastOpenedUrl = "";
            await clickVerified("Continue", 3500, () => findAnyLabel(CFG.continueLabels, false, root), 800, true);

            let igLink = null;
            const scanStart = Date.now();
            while (running && Date.now() - scanStart < 7000) {
                if (await handleRateLimitBreak() || await handleNoConnection()) return true;
                if (findCheckButton(root)) {
                    const h = loadHandoff();
                    const active = loadActiveTask();
                    const normH = h && h.url ? normalizeUrl(h.url) : "";
                    const normA = active && active.url ? normalizeUrl(active.url) : "";
                    if (h && !h.consumed && (h.status === "following" || h.status === "liked") && (!normA || !normH || normA === normH)) {
                        saveHandoff({ ...h, consumed: true });
                        await finishCheckAndNext(`reload|${normH || normA}`, "Rec: ");
                        return true;
                    }
                    if (h && !h.consumed && h.status === "page_unavailable") {
                        saveHandoff({ ...h, consumed: true });
                        await cancelCurrentTaskAndMoveNext("Rec: ");
                        return true;
                    }
                }
                igLink = findIgLink();
                if (igLink || lastOpenedUrl) break;
                await sleep(450);
            }
            if (!running) return true;

            const targetUrl = extractTargetUrlFromPage() || (igLink && igLink.href) || "";
            if (!targetUrl && !igLink) {
                await clickVerified(CFG.nextText, 4000, null, 500, true);
                return true;
            }

            const normUrl = normalizeUrl(targetUrl);
            const active = loadActiveTask();
            const isSame = active.url && normalizeUrl(active.url) === normUrl && (Date.now() - Number(active.at || 0) < 300000);
            const retryCount = isSame ? Number(active.count || 0) + 1 : 1;
            saveActiveTask({ url: targetUrl, count: retryCount, at: Date.now() });

            if (retryCount > CFG.maxSameUrlRetries) {
                addLog(`Rec: same URL loop -> Next`);
                saveActiveTask({ url: "", count: 0, at: 0 });
                await clickVerified(CFG.nextText, 4500, null, 500, true);
                return true;
            }

            const nonce = makeNonce();
            const openedUrl = await openIgTarget(igLink, nonce, `Rec #${retryCount}: `);
            await waitForIgReturnAndConfirm(nonce, openedUrl || targetUrl, "Rec: ");
            return true;
        }

        async function runCycle() {
            if (!running) return;
            await waitWhileHidden("");
            if (!running) return;
            lastOpenedUrl = "";

            if (await handleRateLimitBreak() || await handleNoConnection() || await handleNoTasksRefresh() || await handleInProgressCardOrModal()) return;

            if (hasPageText(CFG.takenText, root)) {
                addLog("Taken banner -> Next task (verified)");
                const moved = await clickVerified(CFG.nextText, 5000, null, CFG.takenNextDelayMs, true);
                if (!moved) await recordStuckStep("TAKEN_NEXT");
                return;
            }

            let startBtn = findStartButton();
            if (!startBtn) {
                if (isBottomSheetOpen(root) && !findListRowButton(root)) {
                    await recordStuckStep("SHEET_WAIT");
                    await sleep(1200);
                    return;
                }
                if (consecutiveRowClicks >= CFG.maxRowClicksWithoutStart) {
                    consecutiveRowClicks = 0;
                    await handleNoTasksRefresh();
                    return;
                }
                const openedSheet = await clickVerified("Task row", 3500, () => findListRowButton(root), 600, true);
                if (!openedSheet) {
                    await recordStuckStep("ROW_NOT_FOUND");
                    await sleep(CFG.retryCooldownMs);
                    return;
                }
                consecutiveRowClicks += 1;
                const tSheet = Date.now();
                while (running && Date.now() - tSheet < CFG.sheetWaitMs) {
                    if (await handleRateLimitBreak() || await handleNoConnection() || await handleInProgressCardOrModal()) return;
                    startBtn = findStartButton();
                    if (startBtn) break;
                    await sleep(450);
                }
            }
            if (!running || !startBtn) { await recordStuckStep("NO_START"); return; }

            consecutiveRowClicks = 0;
            const nonce = makeNonce();
            saveHandoff({ nonce, status: "pending", consumed: false, at: Date.now() });
            const started = await clickVerified("Start", 3500, findStartButton, CFG.actionGapMs, true);
            if (!started) { await recordStuckStep("START_CLICK"); return; }

            let igLink = null, taken = false, tryAgainCount = 0;
            const scanStart = Date.now();
            while (running && Date.now() - scanStart < CFG.linkWaitMs) {
                if (await handleRateLimitBreak() || await handleNoConnection() || await handleInProgressCardOrModal()) return;
                if (findTextEl(CFG.takenText, false, root)) { taken = true; break; }

                const retryBtn = findTextEl(CFG.tryAgainText, false, root);
                if (retryBtn && tryAgainCount < CFG.maxTryAgainPerCycle) {
                    tryAgainCount += 1;
                    await clickVerified(`Try again #${tryAgainCount}`, 3000, () => findTextEl(CFG.tryAgainText, false, root), CFG.tryAgainWaitMs, true);
                    const reStart = findStartButton();
                    if (reStart) {
                        saveHandoff({ nonce, status: "pending", consumed: false, at: Date.now() });
                        await clickVerified("Start (after Try again)", 3000, findStartButton, CFG.actionGapMs, true);
                    }
                    continue;
                }

                igLink = findIgLink();
                if (igLink || lastOpenedUrl) break;
                await sleep(500);
            }
            if (!running) return;

            if (taken) {
                addLog("All places are taken -> Next task");
                const moved = await clickVerified(CFG.nextText, 5000, null, CFG.takenNextDelayMs, true);
                if (!moved) await recordStuckStep("TAKEN_AFTER_START");
                return;
            }

            const targetUrl = extractTargetUrlFromPage() || (igLink && igLink.href) || "";
            if (!targetUrl && !igLink) {
                await clickVerified(CFG.nextText, 4000, null, 500, true);
                return;
            }

            saveActiveTask({ url: targetUrl, count: 1, at: Date.now() });
            const openedUrl = await openIgTarget(igLink, nonce, "");
            const ok = await waitForIgReturnAndConfirm(nonce, openedUrl || targetUrl, "");
            if (!ok || !running) return;

            await maybeTakeBreak();
            if (!running) return;

            addLog(`Waiting ${CFG.afterCycleWaitMs / 1000}s...`);
            await sleep(CFG.afterCycleWaitMs);
        }

        let loopActive = false;
        async function runner() {
            if (loopActive) return;
            loopActive = true;
            try {
                while (running) {
                    try { await runCycle(); }
                    catch (e) { if (running) addLog(`ERR: ${e && e.message ? e.message : e}`); await sleep(CFG.retryCooldownMs); }
                }
            } finally { loopActive = false; }
        }

        function toggleRun() {
            running = !running;
            persistNow(); syncRunButtons();
            if (running) {
                if (infoMode) { infoMode = false; infoBtn.classList.remove("active"); }
                setMenuOpen(false);
                sameStepCount = 0; lastStepSignature = "";
                addLog("Cycle started");
                runner();
            } else addLog("Cycle stopped");
        }

        toggleBtn.addEventListener("click", toggleRun);
        addLog("Ready (v1.9.6-fix verified clicks + watchdog).");
        if (running) { addLog("Resuming cycle..."); runner(); }
    }

    function boot() {
        if (isInstagram) runInstagramWorker();
        else if (isPrSocial) initPrSocialUI();
    }

    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot, { once: true });
    else boot();

    setInterval(() => {
        if (isPrSocial && !document.getElementById("tch-root")) initPrSocialUI();
        if (isInstagram && !document.getElementById("tch-ig-hud")) runInstagramWorker();
    }, 1500);
})();
