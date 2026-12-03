#!/usr/bin/env node
// Regression script for the model picker's recently used group (issue #11)
// and provider-aware selected state. MRU keys are `provider/modelId`;
// models sharing an ID through another provider are separate choices.
// Run: node tests/test-recent-models.mjs

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const ctx = vm.createContext({ console });
ctx.window = ctx;
vm.runInContext(readFileSync(join(root, "src", "adapter.js"), "utf8"), ctx, { filename: "adapter.js" });
const { pickRecentModels } = ctx;
const pickerCode = createRequire(import.meta.url)(join(root, "src/babel.min.js"))
  .transform(readFileSync(join(root, "src/design/composer.jsx"), "utf8"), { presets: ["react"] }).code;

let passed = 0;
async function check(label, fn) {
  try { await fn(); passed++; }
  catch (err) { console.error(`FAIL ${label}\n${err.message}`); process.exitCode = 1; }
}

const model = (provider, id) => ({ provider, id, name: `${provider}: ${id}` });
const available = [
  model("anthropic", "claude-haiku-4-5"),
  model("anthropic", "claude-opus-4-6"),
  model("anthropic", "claude-sonnet-4-6"),
  model("openai", "gpt-5.2"),
  model("openrouter", "claude-sonnet-4-6"),
];
// Array.from: adapter.js runs in its own vm realm, and deepStrictEqual
// rejects an array whose prototype is that realm's Array.prototype.
const keys = (list) => Array.from(list, (m) => `${m.provider}/${m.id}`);

async function picker(current, recentKeys = [], initialView = "models") {
  const slots = [];
  let i = 0, picked = null, closed = false;
  const window = {
    Icon: "Icon", OMP_MENTIONS: {}, OMP_IMAGES: {}, OMP_SESSION_UI: {}, OMP_QUEUE: {},
    OMP_SLASH: { matchesQuery: () => true, isDesktop: () => true },
    OMP_DATA: {
      models: available,
      commands: [{ name: "model", group: "Agent", hint: "Switch model" }],
      microcopy: { paletteTip: "" },
    },
    OMP_BRIDGE: { recentModels: async () => recentKeys },
    modelKey: ctx.modelKey, pickRecentModels,
    addEventListener() {}, removeEventListener() {},
  };
  const React = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useState(init) {
      const k = i++;
      if (!(k in slots)) slots[k] = init;
      return [slots[k], value => { slots[k] = typeof value === "function" ? value(slots[k]) : value; }];
    },
    useRef(init) { const k = i++; return (slots[k] ??= { current: init }); },
    useEffect(fn, deps) {
      const k = i++;
      if (!slots[k] || deps.some((value, n) => !Object.is(value, slots[k][n]))) {
        slots[k] = deps;
        fn();
      }
    },
  };
  vm.runInNewContext(pickerCode, { window, React, OMP_TR: s => s, setTimeout: fn => fn() });
  const render = (selected = current) => {
    i = 0;
    return window.CommandBridge({
      open: true, initialView, profileId: "test",
      currentModelKey: ctx.modelKey(selected),
      onPickModel: m => { picked = m; }, onClose: () => { closed = true; },
    });
  };
  render();
  render();
  await Promise.resolve();
  return { render, picked: () => picked, closed: () => closed };
}

function findAll(tree, match, out = []) {
  if (Array.isArray(tree)) { for (const node of tree) findAll(node, match, out); return out; }
  if (!tree || typeof tree !== "object") return out;
  if (match(tree)) out.push(tree);
  findAll(tree.children, match, out);
  return out;
}
const textOf = tree => Array.isArray(tree) ? tree.map(textOf).join("")
  : tree && typeof tree === "object" ? textOf(tree.children)
    : typeof tree === "string" ? tree : "";
const selectedRows = tree => findAll(tree, node => node.props?.className === "bridge-row active");

await check("follows the MRU order, not the available list's order", () => {
  const picked = pickRecentModels(available, ["openai/gpt-5.2", "anthropic/claude-haiku-4-5"], 5);
  assert.deepEqual(keys(picked), ["openai/gpt-5.2", "anthropic/claude-haiku-4-5"]);
});

await check("the provider is part of the key: the same id elsewhere is another model", () => {
  const picked = pickRecentModels(available, ["openrouter/claude-sonnet-4-6"], 5);
  assert.deepEqual(keys(picked), ["openrouter/claude-sonnet-4-6"]);
  assert.equal(picked[0], available[4]);
});

await check("models no longer available are skipped and the next ones fill the limit", () => {
  const picked = pickRecentModels(
    available,
    ["anthropic/claude-sonnet-4-5", "openai/gpt-5.2", "litellm/gone", "anthropic/claude-opus-4-6", "anthropic/claude-haiku-4-5"],
    2,
  );
  assert.deepEqual(keys(picked), ["openai/gpt-5.2", "anthropic/claude-opus-4-6"]);
});

await check("a filtered model list keeps only its own recent models", () => {
  const filtered = available.filter((m) => m.id.includes("claude"));
  const picked = pickRecentModels(filtered, ["openai/gpt-5.2", "anthropic/claude-opus-4-6"], 5);
  assert.deepEqual(keys(picked), ["anthropic/claude-opus-4-6"]);
});

await check("no usage history yet means no recent group", () => {
  assert.equal(pickRecentModels(available, [], 5).length, 0);
});

await check("same-ID models from other providers have no selected styling or checkmark", async () => {
  const p = await picker(available[4]);
  for (const current of [available[4], available[2]]) {
    const tree = p.render(current);
    assert.equal(selectedRows(tree).length, 1);
    const selected = selectedRows(tree)[0];
    assert.ok(textOf(selected).includes(current.name));
    assert.equal(findAll(selected, node => node.props?.name === "check").length, 1);
    assert.equal(findAll(tree, node => node.props?.name === "check").length, 1);
    assert.equal(findAll(selected, node => node.props?.style?.color === "var(--accent)").length, 1);
  }
});

await check("recent and full lists only mark the same provider/model pair, and picking keeps the provider", async () => {
  const p = await picker(available[4], [ctx.modelKey(available[2]), ctx.modelKey(available[4])]);
  const tree = p.render();
  assert.equal(selectedRows(tree).length, 2);
  assert.ok(selectedRows(tree).every(row => textOf(row).includes(available[4].name)));
  assert.equal(findAll(tree, node => node.props?.name === "check").length, 2);
  const other = findAll(tree, node => node.type === "button" && textOf(node).includes(available[2].name));
  assert.equal(other.length, 2);
  assert.ok(other.every(row => row.props.className === "bridge-row "));
  other[0].props.onClick();
  assert.equal(p.picked(), available[2]);
  assert.equal(p.closed(), true);
});

await check("filtering to another provider's same-ID model never shows it as selected", async () => {
  const p = await picker(available[4]);
  const input = findAll(p.render(), node => node.type === "input")[0];
  input.props.onChange({ target: { value: available[2].name } });
  const tree = p.render();
  assert.ok(textOf(tree).includes(available[2].name));
  assert.equal(selectedRows(tree).length, 0);
  assert.equal(findAll(tree, node => node.props?.name === "check").length, 0);
});

await check("the command palette names the current provider's model, not the first same-ID entry", async () => {
  const p = await picker(available[4], [], "commands");
  assert.ok(textOf(p.render()).includes(available[4].name));
  assert.ok(!textOf(p.render()).includes(available[2].name));
});

console.log(`recent-models: ${passed} checks passed`);
