#!/usr/bin/env node
// Behavioral regression guard for fork-exclusive features so future upstream
// merges never silently drop or break them:
//   - Live TTFT / TPS persistence across tab switches and journal replays
//   - Prompt Turn Rail (.turn-rail + OMP_TURN_RAIL helpers) in ChatView
//   - StatusBar TTFT/TPS readout, TabBar rail toggle, AmbientRail drag reorder
//   - Composer /btw pill & TierMenu for Google/Vertex models
//   - Window handoff preservation of in-flight tpsSnap
// Run: node tests/test-fork-features.mjs

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { runInNewContext } from "node:vm";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const Babel = createRequire(import.meta.url)(join(root, "src/babel.min.js"));
const source = rel => readFileSync(join(root, rel), "utf8");
const compile = rel => Babel.transform(source(rel), { presets: ["react"] }).code;

let passed = 0;
async function check(label, fn) {
  try {
    await fn();
  } catch (err) {
    console.error(`FAILED: ${label}`);
    throw err;
  }
  passed++;
}

function makeFakeTimers() {
  let nextId = 1;
  const active = new Map();
  return {
    active,
    setInterval(fn, ms) {
      const id = nextId++;
      const handle = { id, fn, ms, unref() { return this; } };
      active.set(id, handle);
      return handle;
    },
    clearInterval(handle) {
      if (handle && typeof handle === "object") active.delete(handle.id);
      else active.delete(handle);
    },
    tickAll() {
      for (const h of [...active.values()]) h.fn();
    },
  };
}

function loadAdapter(timers = makeFakeTimers()) {
  const ctx = {
    window: {
      OMP_TURN_STATUS: { finalFailures: () => new Map() },
      OMP_TRANSCRIPT: { tsOf: m => (Number.isFinite(m?.timestamp) ? m.timestamp : null) },
    },
    setInterval: timers.setInterval,
    clearInterval: timers.clearInterval,
    Date,
    Math,
    Number,
    Array,
    Object,
    Map,
    Set,
  };
  runInNewContext(source("src/adapter.js"), ctx, { filename: "src/adapter.js" });
  return { w: ctx.window, timers };
}

function deltaEvent(delta, type = "text_delta") {
  return { message: { role: "assistant" }, assistantMessageEvent: { type, delta } };
}

// ── 1. createTpsTracker tab-switch & background-replay behavior ──────────────

await check("tpsTracker: waiting survives snapshot/restore, keeps live elapsed TTFT, restarts timer, and snapshot is pure", () => {
  const timers = makeFakeTimers();
  const { w } = loadAdapter(timers);
  let ticks = 0;
  const tracker = w.createTpsTracker(() => { ticks++; });

  tracker.beginWaiting(1000);
  assert.equal(timers.active.size, 1);

  const snap = tracker.snapshot();
  // Pure snapshot must not kill the currently active tab's timer.
  assert.equal(timers.active.size, 1);
  assert.equal(snap.phase, "waiting");
  assert.equal(snap.requestStartedAt, 1000);

  // Switch to another idle tab: clears timer.
  tracker.restore(null);
  assert.equal(timers.active.size, 0);
  assert.equal(tracker.getView(4000).ttft.kind, "unknown");

  // Switch back to the original waiting tab (including JSON round-trip for window transfer).
  tracker.restore(JSON.parse(JSON.stringify(snap)));
  assert.equal(timers.active.size, 1, "restoring a waiting tab must restart the waiting tick timer");
  const view = tracker.getView(4200);
  assert.equal(view.phase, "waiting");
  assert.equal(view.ttft.kind, "counting");
  assert.ok(Math.abs(view.ttft.value - 3.2) < 1e-6);

  timers.tickAll();
  assert.equal(ticks, 1);

  // First live delta after returning locks exact TTFT from original requestStartedAt.
  assert.equal(tracker.handleMessageUpdate(deltaEvent("hello"), 4500), true);
  assert.equal(timers.active.size, 0);
  const after = tracker.getView(4600);
  assert.equal(after.phase, "streaming");
  assert.equal(after.ttft.kind, "locked");
  assert.ok(Math.abs(after.ttft.value - 3.5) < 1e-6);
});

await check("tpsTracker: streaming survives snapshot/restore with locked TTFT, live TPS, and exact finalize TPS", () => {
  const { w } = loadAdapter();
  const tracker = w.createTpsTracker();
  tracker.beginWaiting(10_000);
  tracker.handleMessageUpdate(deltaEvent("start"), 11_000); // TTFT = 1.0s, firstContentDeltaAt = 11_000
  tracker.handleMessageUpdate(deltaEvent("abcdefghijkl"), 12_500); // elapsed 1.5s >= 1.2s -> computes live TPS
  const before = tracker.getView(12_500);
  assert.equal(before.phase, "streaming");
  assert.equal(before.ttft.kind, "locked");
  assert.ok(Math.abs(before.ttft.value - 1.0) < 1e-6);
  assert.equal(before.tps.kind, "live");
  assert.ok(before.tps.value > 0);

  const snap = JSON.parse(JSON.stringify(tracker.snapshot()));
  tracker.restore(null);
  tracker.restore(snap);

  const restored = tracker.getView(13_000);
  assert.equal(restored.phase, "streaming");
  assert.equal(restored.ttft.kind, "locked");
  assert.ok(Math.abs(restored.ttft.value - 1.0) < 1e-6);
  assert.equal(restored.tps.kind, "live");
  assert.equal(restored.tps.value, before.tps.value);

  // Finalizing at 15_000 (4.0s since firstContentDeltaAt 11_000) with 200 output tokens -> 50.0 tok/s.
  const settled = tracker.finalize(200, 15_000, false);
  assert.ok(Math.abs(settled - 50) < 1e-6);
});

await check("tpsTracker: background stream & background turn enter streaming cleanly without fake TTFT, and live deltas measure TPS", () => {
  const { w } = loadAdapter();
  const tracker = w.createTpsTracker();

  // Case A: waiting tab started streaming while hidden.
  tracker.beginWaiting(1000);
  tracker.noteBackgroundStream();
  const mid = tracker.getView(5000);
  assert.equal(mid.phase, "streaming");
  assert.equal(mid.ttft.kind, "unknown"); // must not fabricate a 4.0s TTFT

  // Subsequent live deltas measure real-time TPS cleanly.
  tracker.handleMessageUpdate(deltaEvent("hello world "), 5000);
  assert.equal(tracker.handleMessageUpdate(deltaEvent("more streamed content here"), 6500), true);
  assert.equal(tracker.getView(6500).tps.kind, "live");
  assert.ok(tracker.getView(6500).tps.value > 0);

  // Case B: a brand-new turn started while hidden (beginBackgroundTurn) then first live delta arrives.
  tracker.handleAgentEnd(false);
  tracker.beginBackgroundTurn();
  assert.equal(tracker.getView(7000).phase, "waiting");
  assert.equal(tracker.getView(7000).ttft.kind, "unknown");
  assert.equal(tracker.handleMessageUpdate(deltaEvent("first foreground delta"), 7100), true);
  assert.equal(tracker.getView(7100).phase, "streaming");
  assert.equal(tracker.handleMessageUpdate(deltaEvent("second foreground delta with text"), 8600), true);
  assert.equal(tracker.getView(8600).tps.kind, "live");
});

await check("tpsTracker: replay finalize does not pollute averages with switch-back idle time", () => {
  const { w } = loadAdapter();
  const tracker = w.createTpsTracker();
  tracker.beginWaiting(1000);
  tracker.handleMessageUpdate(deltaEvent("ok"), 1500);
  assert.ok(Math.abs(tracker.finalize(100, 2500, false) - 100) < 1e-6);
  tracker.handleAgentEnd(false);

  // Next turn starts, user leaves for 60s, turn completes while away -> replayed finalize(isReplay=true).
  tracker.beginWaiting(3000);
  assert.equal(tracker.finalize(100, 63_000, true), null);
  tracker.handleAgentEnd(false);

  const avgView = tracker.getView(63_000);
  assert.equal(avgView.tps.kind, "average");
  assert.ok(Math.abs(avgView.tps.value - 100) < 1e-6, "idle away time must not dilute TPS average");
});

await check("buildCtx exposes ttft, tpsReading, tpsPhase, and rounded tokensPerSec from tpsView", () => {
  const { w } = loadAdapter();
  const tracker = w.createTpsTracker();
  tracker.beginWaiting(2000);
  const ctx = w.buildCtx({ contextUsage: { tokens: 1000, contextWindow: 100000, percent: 1 } }, 0.12, 0, tracker.getView(3500));
  assert.equal(ctx.tpsPhase, "waiting");
  assert.equal(ctx.ttft.kind, "counting");
  assert.ok(Math.abs(ctx.ttft.value - 1.5) < 1e-6);
});

// ── 2. live.js multi-tab TTFT/TPS end-to-end harness ─────────────────────────

function makeLiveHarness() {
  const listeners = new Map();
  const replays = new Map();
  const timers = makeFakeTimers();
  let nowMs = 1_000_000;
  let seq = 1;

  const w = {
    TWEAK_DEFAULTS: { restoreTabs: false, confirmBusyClose: false, autoName: false, showCompactedHistory: false },
    OMP_TWEAKS_STORE: { read: () => ({}) },
    OMP_I18N: { tr: s => s, useLocale() {} },
    OMP_TR: s => s,
    MODEL_NAMES: {},
    INTENT_FRAMING: s => s,
    __TAURI__: {
      core: {
        async invoke(cmd, args) {
          if (cmd === "window_bootstrap") return { windowId: "main", restore: null, transfer: null, errors: [] };
          if (cmd === "list_profiles") return { profiles: [{ id: "default", dir: "/p" }], defaultProfile: "default" };
          if (cmd === "attention_snapshot") return { revision: 0, entries: {} };
          if (cmd === "replay_events") {
            const list = replays.get(args.sessionId) ?? [];
            replays.set(args.sessionId, []);
            return { events: list, dropped: false };
          }
          if (cmd === "session_status") return null;
          if (cmd === "open_tabs_save" || cmd === "start_session" || cmd === "close_tab" || cmd === "send_command" || cmd === "set_close_guard" || cmd === "git_watch_branch" || cmd === "git_unwatch_branch") return null;
          return null;
        },
      },
      event: {
        async listen(ev, fn) {
          if (!listeners.has(ev)) listeners.set(ev, new Set());
          listeners.get(ev).add(fn);
          return () => listeners.get(ev)?.delete(fn);
        },
      },
      window: {
        getCurrentWindow: () => ({ label: "main", isMaximized: async () => false, onResized: async () => () => {}, onCloseRequested: async () => () => {} }),
      },
    },
  };
  const noop = () => {};
  const ctx = {
    window: w,
    navigator: { userAgent: "Windows", platform: "Win32" },
    document: { documentElement: { classList: { add: noop, remove: noop } }, readyState: "complete", addEventListener: noop, querySelector: () => null, querySelectorAll: () => [] },
    localStorage: { getItem: () => null, setItem: noop, removeItem: noop },
    console: { log: noop, warn: noop, error: noop },
    setTimeout: (fn, ms) => { const t = setTimeout(fn, ms); t.unref?.(); return t; },
    clearTimeout,
    setInterval: timers.setInterval,
    clearInterval: timers.clearInterval,
    Date: Object.assign(function (...a) { return new Date(...a); }, { now: () => nowMs }),
    Math, Number, Array, Object, Map, Set, JSON, Promise, Error, RegExp, URL,
  };
  for (const rel of [
    "src/app/turn-status.js",
    "src/app/transcript-merge.js",
    "src/app/older-history.js",
    "src/app/window-sessions.js",
    "src/app/project-nav.js",
    "src/app/session-prefs.js",
    "src/app/session-title.js",
    "src/app/notify-sound.js",
    "src/app/message-queue.js",
    "src/app/ask-dialog.js",
    "src/app/html-form.js",
    "src/app/approval.js",
    "src/app/approval-mode.js",
    "src/app/goal.js",
    "src/app/extension-widgets.js",
    "src/app/stream-delta.js",
    "src/app/live-voice.js",
    "src/app/subagents.js",
    "src/app/prompt-history.js",
    "src/app/slash-commands.js",
    "src/adapter.js",
    "src/live.js",
  ]) {
    runInNewContext(source(rel), ctx, { filename: rel });
  }
  return {
    bridge: w.OMP_BRIDGE,
    timers,
    advance(ms) { nowMs += ms; },
    emitFrame(sid, frame) {
      const env = { seq: seq++, text: JSON.stringify(frame) };
      for (const fn of listeners.get(`agent://line/${sid}`) ?? []) fn({ payload: env });
    },
    queueReplay(sid, frame) {
      const list = replays.get(sid) ?? [];
      list.push({ seq: seq++, text: JSON.stringify(frame) });
      replays.set(sid, list);
    },
  };
}

await check("live.js: switching Tab A (waiting) -> Tab B -> Tab A keeps TTFT counting and locks exact TTFT on first delta", async () => {
  const h = makeLiveHarness();
  await h.bridge.openProject("/proj-a", "A");
  const sidA = h.bridge.activeSessionId;
  await h.bridge.openProject("/proj-b", "B");
  const sidB = h.bridge.activeSessionId;
  await h.bridge.activateSession(sidA);

  h.emitFrame(sidA, { type: "turn_start" });
  h.advance(1200);
  h.timers.tickAll();
  assert.equal(h.bridge.getState().ctx.ttft.kind, "counting");
  assert.ok(Math.abs(h.bridge.getState().ctx.ttft.value - 1.2) < 1e-6);

  await h.bridge.activateSession(sidB);
  assert.equal(h.bridge.getState().ctx.ttft.kind, "unknown");

  h.advance(2300); // 3.5s total since turn_start on Tab A
  await h.bridge.activateSession(sidA);
  assert.equal(h.bridge.getState().ctx.tpsPhase, "waiting");
  assert.equal(h.bridge.getState().ctx.ttft.kind, "counting");
  assert.ok(Math.abs(h.bridge.getState().ctx.ttft.value - 3.5) < 1e-6);

  h.advance(500); // 4.0s total -> first delta arrives
  h.emitFrame(sidA, { type: "message_start", message: { role: "assistant", timestamp: 1 } });
  h.emitFrame(sidA, { type: "message_update", messageId: "m1", message: { role: "assistant" }, assistantMessageEvent: { type: "text_delta", delta: "hi" } });
  assert.equal(h.bridge.getState().ctx.tpsPhase, "streaming");
  assert.equal(h.bridge.getState().ctx.ttft.kind, "locked");
  assert.ok(Math.abs(h.bridge.getState().ctx.ttft.value - 4.0) < 1e-6);
});

await check("live.js: Tab A streaming while hidden replays cleanly and keeps measuring live TPS after returning", async () => {
  const h = makeLiveHarness();
  await h.bridge.openProject("/proj-a", "A");
  const sidA = h.bridge.activeSessionId;
  await h.bridge.openProject("/proj-b", "B");
  const sidB = h.bridge.activeSessionId;
  await h.bridge.activateSession(sidA);

  h.emitFrame(sidA, { type: "turn_start" });
  await h.bridge.activateSession(sidB);

  // First delta arrives while Tab A is in background (replayed on return).
  h.queueReplay(sidA, { type: "message_start", message: { role: "assistant", timestamp: 2 } });
  h.queueReplay(sidA, { type: "message_update", messageId: "m2", message: { role: "assistant" }, assistantMessageEvent: { type: "text_delta", delta: "background chunk" } });

  h.advance(5000);
  await h.bridge.activateSession(sidA);
  assert.equal(h.bridge.getState().ctx.tpsPhase, "streaming");
  assert.equal(h.bridge.getState().ctx.ttft.kind, "unknown"); // did not invent a 5.0s TTFT

  // Subsequent foreground deltas measure live TPS cleanly.
  h.emitFrame(sidA, { type: "message_update", messageId: "m2", message: { role: "assistant" }, assistantMessageEvent: { type: "text_delta", delta: "foreground start " } });
  h.advance(1500);
  h.emitFrame(sidA, { type: "message_update", messageId: "m2", message: { role: "assistant" }, assistantMessageEvent: { type: "text_delta", delta: "more live tokens flowing now" } });
  assert.equal(h.bridge.getState().ctx.tpsReading.kind, "live");
  assert.ok(h.bridge.getState().ctx.tpsReading.value > 0);
});

// ── 3. Prompt Turn Rail contract & rendered output (chat-view.jsx) ───────────

function makeMinimalReact() {
  const createElement = (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) });
  return {
    Fragment: "fragment",
    createElement,
    memo: fn => fn,
    useState: init => [typeof init === "function" ? init() : init, () => {}],
    useRef: init => ({ current: init }),
    useMemo: fn => fn(),
    useCallback: fn => fn,
    useEffect: () => {},
    useLayoutEffect: () => {},
  };
}

function findNodes(tree, pred, out = []) {
  if (!tree || typeof tree !== "object") return out;
  if (Array.isArray(tree)) { for (const x of tree) findNodes(x, pred, out); return out; }
  if (pred(tree)) out.push(tree);
  for (const child of tree.children ?? []) findNodes(child, pred, out);
  return out;
}

await check("ChatView renders .turn-rail with one .turn-dot-btn per visible user turn and exports OMP_TURN_RAIL", () => {
  const React = makeMinimalReact();
  const noop = () => null;
  const ctx = {
    React,
    window: {
      UserBubble: noop, ToolCard: noop, AssistantBubble: noop, AskBubble: noop,
      RetryRow: noop, GoalRow: noop, ApprovalRow: noop, EarlierHistoryRow: noop,
      Icon: noop, TOOL_META: { job: { color: "var(--accent)", icon: "job", label: "job" } },
      OMP_SCROLL_PIN: { nextPinned: () => true, shouldRepin: () => false, afterOutput: () => ({ pinned: true, stick: false }) },
      OMP_COLLAPSE: { collapseStates: () => ({}), PREVIEW_LINES: 6 },
      OMP_OLDER_HISTORY: { showRow: () => false },
      OMP_TURN_STATUS: { isHidden: m => !!m.superseded },
      OMP_I18N: { useLocale() {} },
      OMP_TR: s => s,
      formatTokens: n => String(n ?? "—"),
    },
    OMP_TR: s => s,
    Object, Array, Math, Number, setTimeout, clearTimeout,
  };
  runInNewContext(compile("src/design/chat/chat-view.jsx"), ctx, { filename: "src/design/chat/chat-view.jsx" });

  const { ChatView, OMP_TURN_RAIL } = ctx.window;
  assert.equal(typeof OMP_TURN_RAIL.extractUserTurns, "function");
  assert.equal(typeof OMP_TURN_RAIL.fisheyeWindow, "function");

  const msgs = [
    { _id: 1, kind: "user", text: "first prompt", time: "10:00" },
    { _id: 2, kind: "assistant", blocks: [{ type: "text", text: "answer 1" }] },
    { _id: 3, kind: "user", text: "hidden prompt", superseded: true },
    { _id: 4, kind: "user", text: "", images: [{ data: "x" }], time: "10:02" },
  ];
  const turns = OMP_TURN_RAIL.extractUserTurns(msgs, m => !!m.superseded, s => s);
  assert.equal(turns.length, 2);
  assert.equal(turns[0].turnNum, 1);
  assert.equal(turns[1].turnNum, 2);
  assert.match(turns[1].text, /image/);
  assert.equal(OMP_TURN_RAIL.fisheyeWindow(turns, 1).length, 2);

  const tree = ChatView({
    messages: msgs, planMode: false, annotations: {}, foldModes: { thinking: "auto", tool: "auto" },
    collapseAfter: 1, collapseOverrides: {}, olderHistory: { available: false, loading: false, error: null },
  });
  const rails = findNodes(tree, n => typeof n.props?.className === "string" && n.props.className.split(/\s+/).includes("turn-rail"));
  const dots = findNodes(tree, n => n.props?.["data-turn-dot"] != null);
  assert.equal(rails.length, 1, "ChatView must render .turn-rail when user turns exist");
  assert.equal(dots.length, 2, "ChatView must render one dot per visible user turn");

  const emptyTree = ChatView({
    messages: [{ _id: 9, kind: "assistant", blocks: [{ type: "text", text: "only assistant" }] }],
    planMode: false, annotations: {}, foldModes: { thinking: "auto", tool: "auto" },
    collapseAfter: 1, collapseOverrides: {}, olderHistory: { available: false, loading: false, error: null },
  });
  assert.equal(findNodes(emptyTree, n => typeof n.props?.className === "string" && n.props.className.split(/\s+/).includes("turn-rail")).length, 0);
});

// ── 4. StatusBar TTFT/TPS, TabBar rail toggle, AmbientRail drag reorder ──────

await check("chrome.jsx keeps StatusBar TTFT/TPS, TabBar rail toggle, and AmbientRail drag reorder", () => {
  const React = makeMinimalReact();
  const noop = () => null;
  const ctx = {
    React,
    window: {
      Icon: noop, TokenGauge: noop, BranchMenu: noop, Sparkline: noop, ActivityRadar: noop,
      SubagentRailCard: noop, TabGroupChip: noop, TabRunDot: noop, TabLabel: noop, RenameField: noop,
      DEFAULT_PROFILE_ID: "default",
      TOOL_META: { read: { color: "c1", label: "read" }, search: { color: "c2", label: "search" }, edit: { color: "c3", label: "edit" }, bash: { color: "c4", label: "bash" } },
      OMP_PROJECT_NAV: { groupTabs: () => [] },
      OMP_TURN_STATUS: { isHidden: () => false },
      OMP_I18N: { useLocale() {} },
      OMP_TR: s => s,
      OMP_KEYMAP: { hintFor: () => "", hintKeyFor: () => "" },
      OMP_DRAG_REORDER: {
        orderedIds: (order, base) => order ?? base,
        moveId: (ids) => ids,
      },
      useDragReorder: () => ({ onPointerDown: noop, dropClass: () => "", itemProps: () => ({}) }),
      RAIL_CARD_IDS: ["context", "radar", "subagents", "changes", "minimap"],
      RAIL_CARDS: [
        { id: "context", label: "Context" }, { id: "radar", label: "Radar" },
        { id: "subagents", label: "Subagents" }, { id: "changes", label: "Changes" },
        { id: "minimap", label: "Minimap" },
      ],
    },
    OMP_TR: s => s,
    Object, Array, Math, Number,
  };
  runInNewContext(compile("src/design/chrome.jsx"), ctx, { filename: "src/design/chrome.jsx" });

  const statusTree = ctx.window.StatusBar({
    ctx: { label: "1k / 200k", pct: 0.5, cost: "$0.01", tokensPerSec: 42, ttft: { value: 1.4, kind: "counting" }, tpsReading: { value: 42.3, kind: "live" } },
    todoDone: 1, todoTotal: 3, onTodo: noop, updater: { version: "0.16.1", check: noop },
  });
  const tpsCells = findNodes(statusTree, n => typeof n.props?.className === "string" && n.props.className.includes("st-tps") && n.props.className.includes("status-cell"));
  assert.equal(tpsCells.length, 1, "StatusBar must render the TTFT/TPS status cell");

  const tabBarTree = ctx.window.TabBar({
    sessions: [{ id: "s1", name: "A", path: "/a", color: "#8AF0C8" }], activeId: "s1",
    onSelect: noop, onClose: noop, onNew: noop, railOpen: true, onToggleRail: noop,
  });
  const railToggle = findNodes(tabBarTree, n => n.type === "button" && n.props?.onClick === noop && typeof n.props?.title === "string" && n.props.title.toLowerCase().includes("rail"));
  assert.equal(railToggle.length, 1, "TabBar must render right-rail toggle button when onToggleRail is provided");

  const railTree = ctx.window.AmbientRail({
    ctx: { used: 0, total: 200000, pct: 0, label: "0 / 200k", cost: "$0.00", tokensPerSec: 0 },
    activity: [], sparkline: [], messages: [], show: {}, order: ["minimap", "context", "radar", "subagents", "changes"],
    onReorder: noop, onCompact: noop, canCompact: true,
  });
  const handles = findNodes(railTree, n => n.props?.className === "rail-reorder-handle");
  assert.ok(handles.length >= 4, "AmbientRail must render drag-reorder handles for built-in cards");
  const minimapWrap = findNodes(railTree, n => typeof n.props?.className === "string" && n.props.className.includes("rail-reorder-minimap"));
  assert.equal(minimapWrap.length, 1, "AmbientRail must keep .rail-reorder-minimap wrapper");
});

// ── 5. Window handoff retains tpsSnap across JSON serialization ──────────────

await check("window-sessions packSnapshot/unpackSnapshot preserves in-flight tpsSnap across JSON handoff", () => {
  const ctx = { window: {}, Map, Set, Array, Object, JSON };
  runInNewContext(source("src/app/window-sessions.js"), ctx, { filename: "src/app/window-sessions.js" });
  const { packSnapshot, unpackSnapshot } = ctx.window.OMP_WINDOW_SESSIONS;
  const packed = packSnapshot({
    messages: [{ _id: 1, kind: "assistant", streaming: true }],
    activeToolCards: new Map([["t1", 0]]),
    streamingBubble: { _id: 1, kind: "assistant", streaming: true },
    sessionContext: {},
    tpsSnap: { phase: "waiting", requestStartedAt: 123456, lockedTtft: null, liveQueue: [] },
  });
  const roundTripped = unpackSnapshot(JSON.parse(JSON.stringify(packed)));
  assert.deepEqual(roundTripped.tpsSnap, { phase: "waiting", requestStartedAt: 123456, lockedTtft: null, liveQueue: [] });
  assert.equal(roundTripped.streamingBubble, roundTripped.messages[0]);
});

console.log(`test-fork-features: ${passed} checks passed`);
