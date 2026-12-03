#!/usr/bin/env node
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

function helpers() {
  const window = {};
  runInNewContext(readFileSync(new URL("../src/app/window-sessions.js", import.meta.url), "utf8"), { window });
  return window.OMP_WINDOW_SESSIONS;
}
function windowTweaks(id, storage) {
  let values, changed;
  const defaults = { sidebar: true, layout: "rail", sidebarWidth: 0, splitWidth: 0, railWidth: 0, treeWidth: 0, filesWidth: 0, browserWidth: 0, theme: "aurora" };
  const window = {
    TWEAK_DEFAULTS: defaults,
    __TAURI__: { window: { getCurrentWindow: () => ({ label: id }) } },
    addEventListener: (_, listener) => { changed = listener; },
    removeEventListener: () => {}, dispatchEvent: () => {},
  };
  const React = {
    useState: initial => { values = initial(); return [values, next => { values = typeof next === "function" ? next(values) : next; }]; },
    useEffect: effect => effect(), useCallback: callback => callback,
  };
  runInNewContext(readFileSync(new URL("../src/design/tweaks/use-tweaks.js", import.meta.url), "utf8"), {
    window, React, CustomEvent: function () {},
    localStorage: { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value) },
  });
  const [, set] = window.useTweaks(defaults);
  return { set, sync: () => changed({ key: "omp-desktop:tweaks" }), read: () => window.OMP_TWEAKS_STORE.read(), view: () => values };
}
const plain = value => JSON.parse(JSON.stringify(value));
let passed = 0;
function check(name, fn) { fn(); passed++; console.log(`ok ${passed} - ${name}`); }

check("a JSON handoff keeps an updated streaming bubble attached even when a question follows", () => {
  const H = helpers();
  const streamingBubble = { _id: 2, kind: "assistant", streaming: true, blocks: [{ type: "text", text: "partial" }] };
  const messages = [{ _id: 1, kind: "user", text: "work" }, { ...streamingBubble, blocks: [{ ...streamingBubble.blocks[0] }] }, { _id: 3, kind: "ask", text: "approval pending" }];
  const snapshot = { messages, streamingBubble, activeToolCards: new Map([["tool-1", 1]]), sessionContext: {}, lastSeq: 42 };
  const restored = H.unpackSnapshot(plain(H.packSnapshot(snapshot)));
  assert.equal(restored.streamingBubble, restored.messages[1]);
  assert.equal(restored.activeToolCards.get("tool-1"), 1);
  restored.streamingBubble.blocks[0].text += " continues";
  assert.equal(restored.messages[1].blocks[0].text, "partial continues");
  assert.equal(restored.lastSeq, 42);
  assert.equal(restored.messages[2].text, "approval pending");
});
check("a background tab with no cached transcript has no invented streaming state", () => {
  const H = helpers();
  assert.equal(H.packSnapshot(null), null);
  assert.equal(H.unpackSnapshot(null), null);
  const snapshot = H.unpackSnapshot(plain(H.packSnapshot({ messages: [], streamingBubble: null, activeToolCards: new Map() })));
  assert.equal(snapshot.streamingBubble, null);
  assert.equal(snapshot.activeToolCards.size, 0);
});
check("same request IDs in different conversations never share unfinished answers", () => {
  const H = helpers();
  const store = new Map(); H.registerDraftStore("forms", store);
  store.set(H.draftKey("a", "q1"), { text: "alpha answer", selected: [1] });
  store.set(H.draftKey("b", "q1"), { text: "beta answer", selected: [2] });
  const target = helpers(), restored = new Map(); target.registerDraftStore("forms", restored);
  target.restoreDrafts("a", plain(H.captureDrafts("a")));
  assert.deepEqual(plain(restored.get(target.draftKey("a", "q1"))), { text: "alpha answer", selected: [1] });
  assert.equal(restored.has(target.draftKey("b", "q1")), false);
  H.forgetDrafts("a");
  assert.equal(store.get(H.draftKey("b", "q1")).text, "beta answer");
});
check("drafts arriving before a deferred renderer loads are restored when its store registers", () => {
  const H = helpers();
  H.restoreDrafts("a", { forms: [["q1", { text: "keep typed text" }]] });
  const renderer = new Map(); H.registerDraftStore("forms", renderer);
  assert.equal(renderer.get(H.draftKey("a", "q1")).text, "keep typed text");
});
check("handoff data retains unsent attachments and collapsed-paste identity without changing the source", () => {
  const draft = { text: "review [[paste:1]]", attachments: [{ id: "image1", image: { mimeType: "image/png", data: "example" } }], pendingImages: 0,
    pastes: { "1": { text: "original large paste" } }, historyNav: null };
  const H = helpers(), store = new Map(); H.registerDraftStore("composer", store);
  store.set(H.draftKey("a", "draft"), draft);
  const target = helpers(), targetStore = new Map(); target.registerDraftStore("composer", targetStore);
  target.restoreDrafts("a", plain(H.captureDrafts("a")));
  const copied = targetStore.get(target.draftKey("a", "draft"));
  assert.deepEqual(plain(copied), draft);
  copied.attachments[0].image.data = "target changed";
  assert.equal(draft.attachments[0].image.data, "example");
});
check("window layouts restore independently while shared setting updates preserve the legacy main layout", () => {
  const storage = new Map([["omp-desktop:tweaks", JSON.stringify({ sidebar: false, layout: "focus", sidebarWidth: 310, theme: "phosphor" })]]);
  const main = windowTweaks("main", storage), other = windowTweaks("omp-window-1", storage);
  other.set({ sidebar: true, layout: "rail", sidebarWidth: 245 });
  main.sync();
  assert.equal(main.view().sidebar, false);
  assert.equal(main.view().layout, "focus");
  assert.equal(main.view().sidebarWidth, 310);
  main.set("theme", "daylight");
  other.sync();
  assert.equal(other.view().theme, "daylight");
  assert.equal(other.view().sidebar, true);
  assert.equal(other.view().sidebarWidth, 245);
  assert.equal(windowTweaks("main", storage).read().sidebarWidth, 310);
  assert.equal(windowTweaks("omp-window-1", storage).read().sidebarWidth, 245);
});
console.log(`window-sessions: ${passed} checks passed`);
