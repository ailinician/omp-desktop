/* ═════════════════════════════════════════════════════════════════════
   composer.jsx — input area + slash palette + ⌘K command bridge
   ═════════════════════════════════════════════════════════════════════ */

const { Icon, MarkdownContent, CopyButton } = window;
const { parseMentionQuery, applyMention } = window.OMP_MENTIONS;
const { prepareImage, carriesFiles, dropHoverAfter, imageFilesFromTransfer, imageFilesFromClipboardAsync, toDataUrl, MAX_ATTACHMENTS } = window.OMP_IMAGES;
const { isDesktop, slashMenu, midPromptSlashToken, skillMenu, matchesQuery, insertText: slashInsertText } = window.OMP_SLASH;
const {
  entryOf: draftEntryOf, updateEntry: updateDraftEntry, pruneEntries: pruneDrafts, DRAFT_IDLE, recallInDraft,
  normalizePaste, shouldCollapsePaste, collapsePaste, pastesIn, expandPastes, inlinePaste,
} = window.OMP_SESSION_UI;
const { restoredDraft: restoredQueueDraft } = window.OMP_QUEUE;
// The footer's send/newline chord labels per `submitKey` tweak
// (constants.js isSubmitKey decides what actually sends).
const _CMP_IS_MAC = window.OMP_KEYMAP?.detectMac?.() ?? false;
const _CMP_SEND_HINTS = {
  "enter":      { send: _CMP_IS_MAC ? "↵" : "Enter", newline: _CMP_IS_MAC ? "⇧↵" : "Shift+Enter" },
  "ctrl+enter": { send: _CMP_IS_MAC ? "⌘↵" : "Ctrl+Enter", newline: _CMP_IS_MAC ? "↵" : "Enter" },
};
// The files panel's marks as composer chips (app/file-comments.js).
const _CMP_fileIcon = (mark) => (mark.kind === "explain" ? "sparkle" : "edit");
const _CMP_filePath = (mark) => window.OMP_FILE_COMMENTS.location(mark);

// Thin wrappers around the shared `OMP_KEYMAP.hintFor`/`hintKeyFor` (display
// logic lives there so toolbar.jsx's ⌘K/history hints can reuse it too,
// instead of each file re-deriving chord display independently). The guard
// here is the one thing that can't move: "registry not loaded yet"
// (`window.OMP_KEYMAP` absent — first render before keymap.js runs, should
// never happen in normal script order but guarded anyway) keeps showing
// `fallback`, distinct from "loaded but unbound" (the user cleared the
// binding), which `OMP_KEYMAP.hintFor`/`hintKeyFor` already report as `""`.
function hintFor(actionId, fallback) {
  return window.OMP_KEYMAP ? window.OMP_KEYMAP.hintFor(actionId) : fallback;
}
function hintKeyFor(actionId, fallback) {
  return window.OMP_KEYMAP ? window.OMP_KEYMAP.hintKeyFor(actionId) : fallback;
}

// ── Service-tier popover menu (mirrors ThinkingMenu) ─────────────────
const _TIER_OPTS = [
  { id: "auto",        icon: "bolt",  color: "var(--fg-3)", label: "tier · auto",      rate: "1.0x",      hint: "default service tier; discounts require a provider receipt" },
  { id: "slow-once",   icon: "clock", color: "#34D399",     label: "tier · slow 1x",   rate: "0.5x · 1x", hint: "Flex half-price for this turn only, auto-resets after reply" },
  { id: "slow-locked", icon: "clock", color: "#2DD4BF",     label: "tier · slow lock", rate: "0.5x",      hint: "keep Flex half-price across turns, resets on app restart", locked: true },
  { id: "fast-once",   icon: "bolt",  color: "#38BDF8",     label: "tier · 1x",        rate: "1.8x · 1x", hint: "priority lane for this turn only, auto-resets after reply" },
  { id: "fast-locked", icon: "bolt",  color: "#F5B942",     label: "tier · lock",      rate: "1.8x",      hint: "keep priority across turns, resets on app restart", locked: true },
];
const _LockSvg = ({ color }) => (
  <svg className="ui-icon" style={{ "--icon-size": "0.625rem" }} viewBox="0 0 16 16" fill="none" stroke={color} strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round">
    <rect x="3.5" y="7.5" width="9" height="6.5" rx="1.5" />
    <path d="M5.5 7.5V5.5a2.5 2.5 0 0 1 5 0v2" />
  </svg>
);
function TierMenu({ model, tier = "auto", tariff = null, isStreaming = false, onSet }) {
  const [open, setOpen] = React.useState(false);
  const rootRef = React.useRef(null);
  const popRef = React.useRef(null);
  const triggerRef = React.useRef(null);
  const close = (refocus = true) => { setOpen(false); if (refocus) triggerRef.current?.focus(); };
  window.usePopoverDismiss(open, rootRef, () => close(false), close);
  const onPopKey = e => window.menuKeyNav(e, popRef.current, '[role="menuitemradio"]', close);
  const cur = _TIER_OPTS.find(o => o.id === tier) || _TIER_OPTS[0];
  const isZh = OMP_TR("tier · auto") === "常规";
  const receiptLine = tariff ? (isZh ? tariff.titleZh : tariff.titleEn) : null;
  const pick = (id) => { close(true); if (id !== tier) onSet?.(id); };
  return (
    <div className="thinking-menu" ref={rootRef}>
      <button
        ref={triggerRef}
        className={`composer-pill tier-pill tier-${tier}${isStreaming && tier !== "auto" ? " streaming" : ""}`}
        aria-haspopup="menu"
        aria-expanded={open}
        title={receiptLine || OMP_TR("service tier (/fast · /slow)")}
        onClick={() => (open ? close() : setOpen(true))}>
        <Icon name={cur.icon} size={11} color={cur.color} dotColor="transparent" />
        <span className="tier-pill-label">{OMP_TR(cur.label)}</span>
        {cur.locked && <_LockSvg color={cur.color} />}
        <Icon name="chev" size={10} color="var(--fg-4)" dotColor="transparent" />
      </button>
      {open && (
        <div ref={popRef} className="thinking-pop tier-pop" role="menu" aria-label={OMP_TR("service tier")} onKeyDown={onPopKey}>
          <div className="thinking-pop-head mono" role="none">{OMP_TR("tier ·")} {model?.name}</div>
          {_TIER_OPTS.map(opt => {
            const active = opt.id === tier;
            return (
              <button
                key={opt.id}
                className={`thinking-item tier-item${active ? " active" : ""}`}
                role="menuitemradio"
                aria-checked={active}
                onClick={() => pick(opt.id)}>
                <span className="thinking-item-mark">
                  {active && <Icon name="check" size={10} color={opt.id === "auto" ? "var(--accent)" : opt.color} dotColor="transparent" />}
                </span>
                <Icon name={opt.icon} size={11} color={opt.color} dotColor="transparent" />
                <span className="tier-item-name">
                  {OMP_TR(opt.label)}
                  {opt.locked && <> <_LockSvg color={opt.color} /></>}
                </span>
                <span className="tier-item-rate mono" style={{ color: opt.id === "auto" ? "var(--fg-4)" : opt.color }}>{model?.provider === "google" && opt.id.startsWith("fast-") ? opt.rate.replace("1.8x", "2x") : opt.rate}</span>
                <span className="thinking-item-hint">{OMP_TR(opt.hint)}</span>
              </button>
            );
          })}
          {receiptLine && (
            <div className="thinking-pop-foot tier-pop-receipt" role="none">
              {receiptLine.split("\n").map((line, i) => <div key={i}>{line}</div>)}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// ── The composer (input + plan/steer modes + send) ────────────────────
// `submitKey` ("enter" | "ctrl+enter") and `pasteCollapseLines` come from the
// tweaks (Settings › Composer); the defaults match TWEAK_DEFAULTS.
function Composer({ sessionId, sessionIds, draftStateRef, windowTransfer, onTransferApplied, onSend, onPick, planMode, onTogglePlan, planBlocked = "", goalMode = false, goalTint = false, onToggleGoal, goalBlocked = "", goalStrip = null, btwOpen = false, btwRunning = false, btwCount = 0, onToggleBtw, onOpenCmd, onOpenModel, currentModel, thinking, onLoadThinkingLevels, onSetThinking, serviceTier = "auto", tierTariff = null, onSetServiceTier, isStreaming, backgroundWork = false, restartNote = false, onAbort, onApprove, annotationCount = 0, microcopy, onFollowUp, draftInsert, promptHistory = [], promptInsert, queue, queueSending, onRemoveQueued, onPromoteQueued, onSendQueuedNow, browserChips = [], onRemoveBrowserChip, onBrowserChipClick, fileChips = [], onRemoveFileChip, onFileChipClick, submitKey = "enter", pasteCollapseLines = 5, liveVoice, liveError, onLiveAction, codexLogin = null, voiceSpectrum = null, dictation, dictationError, onDictationAction, dictationCompleted, onAckDictation }) {
  // Drafts are per tab (issue #28). The composer stays mounted across tab
  // switches and keeps one draft per session id (app/session-ui.js
  // DRAFT_IDLE): text, pending image attachments (sent alongside the next
  // message), collapsed pastes, the prompt-history recall position, and the
  // count of image preparations still in flight — sendWith blocks while
  // that is nonzero, so a fast Enter can't race ahead of a paste/pick and
  // ship the image on the *next* message.
  // Everything below reads and writes the active tab's entry, except an
  // image preparation landing after a switch: it goes back to the tab it
  // was started in.
  const [drafts, setDrafts] = React.useState({});
  if (draftStateRef) draftStateRef.current = drafts;
  const restoredTransfer = React.useRef(null);
  React.useLayoutEffect(() => {
    if (!windowTransfer || restoredTransfer.current === windowTransfer.token) return;
    restoredTransfer.current = windowTransfer.token;
    setDrafts(map => ({ ...map, [windowTransfer.sessionId]: windowTransfer.extra.draft ?? DRAFT_IDLE }));
    onTransferApplied(windowTransfer.token);
  }, [windowTransfer, onTransferApplied]);
  const draft = draftEntryOf(drafts, sessionId, DRAFT_IDLE);
  const { text, attachments, pendingImages } = draft;
  // What the draft can send. A goal needs its objective as text; a steer
  // (mid-turn) can be images, browser annotation chips or file marks alone
  // — app-live merges the chips and marks into the message; a plain send
  // can also be plan annotations alone.
  const hasText = !!text.trim();
  const steerable = goalMode ? hasText : hasText || attachments.length > 0 || browserChips.length > 0 || fileChips.length > 0;
  const sendable = steerable || (!goalMode && planMode && annotationCount > 0);
  const updateDraft = (id, fn) => setDrafts(m => updateDraftEntry(m, id, DRAFT_IDLE, fn));
  // Any text edit ends a prompt-history recall; only the recall step itself
  // (onKey) writes `historyNav` alongside the text.
  const setText = (next) => updateDraft(sessionId, d => ({ ...d, text: next, historyNav: null }));
  // Open tab ids, also read when an image preparation lands: a tab closed
  // meanwhile must not get its entry back.
  const sessionIdsRef = React.useRef(sessionIds);
  sessionIdsRef.current = sessionIds;
  const updateOpenDraft = (id, fn) => setDrafts(m => (sessionIdsRef.current?.includes(id)
    ? updateDraftEntry(m, id, DRAFT_IDLE, fn)
    : m));
  const sessionIdRef = React.useRef(sessionId);
  sessionIdRef.current = sessionId;
  React.useEffect(() => { setDrafts(m => pruneDrafts(m, sessionIds)); }, [sessionIds]);
  const consumedDictations = React.useRef(new Set());
  // A capture stopped with "send on stop" (Settings › Composer): its tab's
  // draft is sent, as Enter would, once it holds the dictated text — and
  // only while that tab is shown.
  const sendDictated = React.useRef(null);
  React.useEffect(() => {
    const items = (dictationCompleted ?? []).filter(item => !consumedDictations.current.has(item.captureId));
    if (!items.length) return;
    for (const item of items) consumedDictations.current.add(item.captureId);
    setDrafts(m => items.reduce((draftMap, item) => window.OMP_SESSION_UI.appendDictation(draftMap, sessionIdsRef.current ?? [], item), m));
    const toSend = items.findLast(item => item.send && item.sessionId === sessionIdRef.current);
    if (toSend) sendDictated.current = { sessionId: toSend.sessionId, text: toSend.text };
    onAckDictation(items.map(item => item.captureId));
  }, [dictationCompleted]);
  React.useEffect(() => {
    const pending = sendDictated.current;
    if (!pending) return;
    if (pending.sessionId !== sessionId) { sendDictated.current = null; return; }
    if (!draft.text.endsWith(pending.text)) return; // the append has not rendered yet
    sendDictated.current = null;
    send();
  }, [drafts, sessionId]);
  const [activeIdx, setActiveIdx] = React.useState(0);
  const taRef   = React.useRef(null);
  // Prompt-history recall (issues #16, #55, Arrow Up/Down): the recall
  // position lives in the tab's draft entry (`historyNav`, an index into the
  // tab's history, null = not recalling), so each tab keeps its own recall.
  // onKey steps it via recallInDraft.
  const listRef = React.useRef(null);
  const attachCounterRef = React.useRef(0);
  const fileInputRef     = React.useRef(null);
  // Image drop from the OS file manager (#50): the element the drag is over
  // (`dropHoverAfter`) lives in a ref, so crossing children re-renders only
  // when the highlight itself flips.
  const [dropActive, setDropActive] = React.useState(false);
  const dropHoverRef = React.useRef(null);

  const cmds = window.OMP_DATA?.commands || [];

  // ── @-mention file-path autocomplete ─────────────────────────────────
  // Caret tracked separately from `text`: the mention token depends on
  // *where* the cursor sits, not just the text content — arrow-key/mouse
  // moves into an existing @token must re-derive it without an edit.
  const [caret, setCaret]                       = React.useState(0);
  const [mentionItems, setMentionItems]         = React.useState([]);
  const [mentionActiveIdx, setMentionActiveIdx] = React.useState(0);
  const [mentionDismissedKey, setMentionDismissedKey] = React.useState(null);
  const [slashDismissedKey, setSlashDismissedKey]     = React.useState(null);
  const mentionListRef = React.useRef(null);
  const mentionReqRef  = React.useRef(0);

  const mentionRange = React.useMemo(() => (text.includes("@") ? parseMentionQuery(text, caret) : null), [text, caret]);
  const mentionKey    = mentionRange ? `${mentionRange.start}:${mentionRange.query}` : null;
  const showMention   = mentionRange !== null && mentionItems.length > 0 && mentionDismissedKey !== mentionKey;

  // A tab switch swaps the draft under the textarea: the caret, the slash
  // selection and the mention list (fetched from the other tab's project)
  // all described the previous tab. A layout effect, so nothing flashes
  // against the new draft; setting the textarea's value has already put
  // the native caret at its end. The mention fetch below re-runs on the
  // switch for the same reason.
  React.useLayoutEffect(() => {
    setCaret(text.length);
    setActiveIdx(0);
    setMentionItems([]);
    setMentionDismissedKey(null);
    setSlashDismissedKey(null);
  }, [sessionId]);

  // Debounced fetch — keyed on the query text, not the caret, so moving
  // the caret within an unchanged token never re-fires it, and on the tab,
  // whose project the list comes from. A monotonic request id drops a
  // response that lands after a newer query fired.
  React.useEffect(() => {
    // No active token — also forget any Escape-dismissal recorded for a
    // token that no longer exists, and invalidate any request already in
    // flight for it, so neither can resurrect stale items for an unrelated
    // later "@src" at the same offset (e.g. next message, or after fully
    // clearing the draft). A dismissal survives a same-offset backspace-
    // then-retype of the identical query, by design — Escape means "not
    // this exact text", and re-arriving at exactly that text should still
    // honor it until the query actually differs.
    if (!mentionRange) {
      mentionReqRef.current++;
      setMentionItems([]);
      setMentionDismissedKey(null);
      return;
    }
    const myReq = ++mentionReqRef.current;
    const timer = setTimeout(async () => {
      const items = await window.OMP_BRIDGE.listFiles(mentionRange.query, 30);
      if (mentionReqRef.current === myReq) { setMentionItems(items); setMentionActiveIdx(0); }
    }, 60);
    return () => clearTimeout(timer);
  }, [mentionRange?.query, mentionRange !== null, sessionId]);

  // Derive slash state inline — no useEffect, no stale flicker. Suppressed
  // while the mention menu is showing: both can't render in the same
  // absolutely-positioned spot (e.g. "/plan add @src/foo.js"). Once
  // arguments are typed after a non-desktop (RPC) command, slashMenu
  // returns [] — that command runs inside omp, not here, so the popup
  // gets out of the way and Enter sends the literal text as a prompt.
  //
  // Mid-prompt (#30): a `/token` ending at the caret after other prompt
  // text lists matching skills, by omp's own editor rules (see
  // slash-commands.js). It wins over the leading-command popup, as in omp
  // ("/plan do /sk"); when no skill matches, the leading popup applies as
  // before. Escape dismisses only that token, like the @ list — never the
  // draft, which here is the user's prose.
  const slashRange = React.useMemo(() => (text.includes("/") ? midPromptSlashToken(text, caret) : null), [text, caret]);
  const slashKey   = slashRange ? `${slashRange.start}:${slashRange.query}` : null;
  React.useEffect(() => { if (!slashRange) setSlashDismissedKey(null); }, [slashRange === null]);
  const skillHits  = slashRange && slashDismissedKey !== slashKey ? skillMenu(cmds, slashRange.query) : [];
  const midSlash   = skillHits.length > 0;
  const filtered   = midSlash ? skillHits : (text.startsWith("/") ? slashMenu(cmds, text) : []);
  const showSlash  = filtered.length > 0 && !showMention;

  // Keep activeIdx in bounds; auto-select when single result
  const clampedIdx = showSlash ? Math.min(activeIdx, filtered.length - 1) : 0;

  // Keep the active slash / mention row in view.
  window.useActiveRowIntoView(listRef, clampedIdx, showSlash);
  window.useActiveRowIntoView(mentionListRef, mentionActiveIdx, showMention);

  // Grow with the text up to the CSS max-height, then scroll: hidden
  // overflow past it would leave the rest of a long draft unreachable.
  const prevLenRef   = React.useRef(0);
  const composingRef = React.useRef(false);
  React.useLayoutEffect(() => {
    const ta = taRef.current;
    if (!ta) return;
    const len = text.length;
    const shrunk = len < prevLenRef.current;
    prevLenRef.current = len;
    if (!len) { ta.style.height = "22px"; ta.style.overflowY = "hidden"; return; }
    if (composingRef.current) return;
    const ch = ta.clientHeight;
    if (!shrunk && ch <= 26 && len < 48 && !text.includes("\n")) return;
    if (shrunk && ch > 26) { ta.style.height = "auto"; ta.style.overflowY = "hidden"; }
    const full = ta.scrollHeight;
    if (full !== ta.clientHeight) {
      ta.style.height = `${Math.min(full, 180)}px`;
      ta.style.overflowY = full > 180 ? "auto" : "hidden";
    }
  }, [text]);

  // Restore focus when the agent finishes streaming and the textarea
  // re-enables — unless the user is typing somewhere else by then (an
  // inline tab rename, #32, commits on blur; the ⌘K input): taking focus
  // from it would commit a half-typed name or drop the keystrokes.
  const focusTextarea = () => {
    const el = document.activeElement;
    if (el && window.OMP_KEYMAP?.isTypingTarget(el)) return null;
    const ta = taRef.current;
    if (ta) ta.focus();
    return ta;
  };

  React.useEffect(() => {
    if (isStreaming) return;
    requestAnimationFrame(focusTextarea);
  }, [isStreaming]);
  // Shared by the inline `/` popup's non-desktop pick and the ⌘K bridge's
  // draftInsert below — both replace the composer's text with a command
  // token and put the caret at its end, ready for arguments.
  const replaceDraft = (next) => {
    setText(next);
    setCaret(next.length);
    setActiveIdx(0);
    requestAnimationFrame(() => {
      const ta = taRef.current;
      if (!ta) return;
      ta.focus();
      ta.selectionStart = ta.selectionEnd = next.length;
    });
  };

  // CommandBridge (⌘K) hands a non-desktop pick here the same way — see
  // its `onInsertDraft` prop. Keyed on `nonce` (not `text`) so picking the
  // same command twice in a row still re-fires the effect. Unlike the
  // inline popup (only ever visible while `text` already starts with the
  // command being replaced), ⌘K has no textarea of its own — the composer
  // may be holding an unrelated typed draft when it's opened. A non-empty,
  // non-slash draft is kept as the inserted command's argument instead of
  // silently discarded; `text` is deliberately read directly (not depended
  // on) so this only fires on a new pick, using whatever draft is current
  // at that moment.
  React.useEffect(() => {
    if (!draftInsert) return;
    const trimmed = text.trim();
    const next = trimmed && !trimmed.startsWith("/") ? draftInsert.text + trimmed : draftInsert.text;
    replaceDraft(next);
  }, [draftInsert?.nonce]);

  // Prompt-history picker (Ctrl+Up modal) hands a pick here the same way
  // ⌘K's draftInsert does — keyed on `nonce` so picking the same prompt
  // twice in a row still re-fires. Unlike draftInsert, this
  // *replaces* the draft (the modal's contract is "put this message
  // directly in the prompt box"), never appends an existing one. `images`
  // (a goal start omp refused) go back in as attachments. An `append`
  // insert (a rail widget click) goes *after* the current draft instead —
  // never in front of it and never replacing it, a `/command` draft
  // included (OMP_WIDGETS.appendToDraft). An insert from before this
  // composer mounted (it unmounts while no tab is open) is not replayed
  // into the next tab's draft.
  const seenInsertRef = React.useRef(promptInsert?.sessionId ? null : promptInsert?.nonce);
  React.useEffect(() => {
    const step = window.OMP_WIDGETS.consumePromptInsert(promptInsert, seenInsertRef.current, sessionIds);
    if (step.kind === "none") return;
    seenInsertRef.current = step.nonce;
    // A widget insert for a freshly opened tab (`sessionId`, insert target
    // new-tab) goes into that tab's own draft, appended like any widget insert.
    if (step.kind === "targeted") {
      const target = step.sessionId;
      const prevText = draftEntryOf(drafts, target, DRAFT_IDLE).text;
      const nextText = window.OMP_WIDGETS.appendToDraft(prevText, promptInsert.text);
      updateOpenDraft(target, d => ({ ...d, text: window.OMP_WIDGETS.appendToDraft(d.text, promptInsert.text), historyNav: null }));
      if (sessionIdRef.current === target) setCaret(nextText.length);
      requestAnimationFrame(() => {
        if (sessionIdRef.current !== target) return;
        const ta = focusTextarea();
        if (ta) ta.selectionStart = ta.selectionEnd = ta.value.length;
      });
      return;
    }
    replaceDraft(promptInsert.quote ? (text.trim() ? `${text.replace(/\s+$/, "")}\n\n${promptInsert.text}` : promptInsert.text) : promptInsert.append ? window.OMP_WIDGETS.appendToDraft(text, promptInsert.text) : promptInsert.text);
    const images = promptInsert.images ?? [];
    if (images.length === 0) return;
    const back = images.map(image => ({ id: `att-${++attachCounterRef.current}`, name: "", image, src: toDataUrl(image) }));
    updateDraft(sessionId, d => ({ ...d, attachments: [...d.attachments, ...back].slice(0, MAX_ATTACHMENTS) }));
  }, [promptInsert?.nonce, sessionIds]);

  const execCmd = (cmd) => {
    // A mid-prompt skill pick replaces only its `/token` with
    // `/skill:name `; the prose around it stays, and omp passes it to the
    // skill as arguments on send.
    if (midSlash) {
      spliceDraft(slashRange, slashInsertText(cmd));
      setActiveIdx(0);
      return;
    }
    // A non-desktop (RPC) command has no handler in app-live.jsx's
    // handleCommand — it runs inside omp. Insert `/name ` and leave focus
    // in the composer instead of firing it immediately: the user adds
    // arguments (or none) and Enter sends it as a normal prompt, same as
    // typing the whole thing by hand. Guards against a one-click accident
    // on a destructive command like `/delete`.
    if (!isDesktop(cmd)) {
      replaceDraft(slashInsertText(cmd));
      return;
    }
    // Text typed after a desktop command goes to its handler: `/goal
    // <objective>` puts the objective back into the composer in goal mode.
    const args = expandPastes(/^\/\S*\s+([\s\S]*)$/.exec(text)?.[1]?.trim() ?? "", draft.pastes);
    if (onPick?.(cmd, args) === false) return;
    updateDraft(sessionId, d => ({ ...d, text: "", pastes: DRAFT_IDLE.pastes, pasteCounter: 0 }));
    setActiveIdx(0);
    setMentionDismissedKey(null);
  };

  // Replace `range` (an @mention or mid-prompt `/token`) with `insert` and
  // put the caret right after it.
  const spliceDraft = (range, insert) => {
    const { text: nextText, caret: nextCaret } = applyMention(text, range, insert);
    setText(nextText);
    setCaret(nextCaret);
    requestAnimationFrame(() => {
      const ta = taRef.current;
      if (!ta) return;
      ta.selectionStart = ta.selectionEnd = nextCaret;
      ta.focus();
    });
  };

  // The '@' itself is part of `insertText`, not just a display trigger:
  // the sent message keeps "@path/to/file" as a recognizable in-text file
  // reference (same convention as Claude Code's own @file mentions).
  // A directory pick's trailing '/' (no space) keeps the token "open" so
  // parseMentionQuery still matches it next render, re-querying one level
  // deeper — dropping the '@' here would silently break that, since the
  // token detector has nothing left to anchor on.
  //
  // A name containing whitespace or an embedded '@' can never stay
  // "open": parseMentionQuery stops its backward scan at the first space,
  // and separately rejects a query containing '@' (and an '@' preceded by
  // an ordinary character fails the token's own precursor check) — so
  // either character in the middle of the inserted path would make the
  // token permanently unrecoverable (drill-down silently dead for that
  // one directory, e.g. a Next.js parallel-route dir like `app/@modal`).
  // Closing normally instead still reaches nested entries — the backend
  // fuzzy-matches a full relative path in one query, so a fresh
  // "@dir with space/sub" from scratch works; drill-down is a
  // convenience, not a requirement.
  const pickMention = (item) => {
    if (!item || !mentionRange) return;
    const canStayOpen = item.isDir && !/[\s@]/.test(item.path);
    spliceDraft(mentionRange, canStayOpen ? `@${item.path}/` : `@${item.path} `);
  };

  // The long pastes still collapsed in the draft, for the chip strip.
  const collapsed = React.useMemo(() => pastesIn(text, draft.pastes), [text, draft.pastes]);

  // Applies a paste edit from session-ui.js and puts the caret where it
  // says, once the new text has rendered.
  const applyPasteEdit = (r) => {
    updateDraft(sessionId, d => ({ ...d, ...r.patch }));
    setCaret(r.caret);
    requestAnimationFrame(() => {
      const ta = taRef.current;
      if (!ta) return;
      ta.focus();
      ta.selectionStart = ta.selectionEnd = r.caret;
    });
  };

  // A chip's "expand": the paste becomes editable text again.
  const expandPaste = (id) => {
    const r = inlinePaste(draft, id);
    if (r) applyPasteEdit(r);
  };

  // Route a completed draft through the full send pipeline. `dispatcher` is
  // either `onSend` (normal) or `onFollowUp` (follow-up); both get the same
  // paste-expansion, state-reset and focus-restore treatment. The slash-popup
  // shortcut only applies to a plain send — a follow-up must always send the
  // literal draft (plan §7: Ctrl+Q/Ctrl+Enter sends a follow-up even while a
  // '/' command is being typed), never silently reroute into executing the
  // highlighted palette command instead. A dispatcher that returns `false`
  // refused the message (the tab's omp is restarting): the draft stays.
  const sendWith = (dispatcher, { followUp = false } = {}) => {
    if (showSlash && !followUp) { execCmd(filtered[clampedIdx]); return; }
    if (pendingImages > 0) return; // a paste/pick is still preparing — its image would ship on the *next* message instead
    // A follow-up (`onFollowUp` dispatcher) requires non-empty text.
    if (!(followUp ? hasText : sendable)) return;
    const images = attachments.map(a => a.image);
    if (dispatcher(expandPastes(text.trim(), draft.pastes), images) === false) return;
    // Back to an empty draft: text, attachments and collapsed pastes all
    // went out with this message, and the reset ends any prompt-history
    // recall. The in-flight image count is kept: an async-clipboard paste
    // can have queued its increment after the render this send read, and
    // its decrement still lands later.
    updateDraft(sessionId, d => (d.pendingImages ? { ...DRAFT_IDLE, pendingImages: d.pendingImages } : DRAFT_IDLE));
    setMentionDismissedKey(null);
    setSlashDismissedKey(null);
    requestAnimationFrame(() => taRef.current?.focus());
  };

  // ✎ on a queued message (QueueStrip): omp removes it first, and only a
  // confirmed removal puts its text back — into the tab it was queued
  // from, ahead of anything typed there since. omp's queue does not hand
  // back attached images.
  const editQueued = async (row) => {
    const target = sessionId;
    const removed = await onRemoveQueued(row.text, row.kind);
    if (removed) {
      updateOpenDraft(target, d => ({ ...d, text: restoredQueueDraft(row.text, d.text), historyNav: null }));
      if (sessionIdRef.current === target) requestAnimationFrame(() => taRef.current?.focus());
    }
    return removed;
  };
  const send = () => sendWith(onSend);

  // Pick, downscale/re-encode and queue image files as pending attachments.
  // Silently drops files that fail to decode, and drops any that would push
  // the batch over MAX_ATTACHMENTS, rather than blocking the rest: keep what
  // fits, drop the rest of this paste/pick/drop silently (the user can always
  // attach the dropped ones separately).
  const addFiles = async (fileList) => {
    // The tab this paste/pick/drop belongs to: preparation is async, and the
    // result must not land in whichever tab is active by then.
    const target = sessionId;
    const files = Array.from(fileList || []).filter(f => f.type.startsWith("image/"));
    const room  = MAX_ATTACHMENTS - attachments.length;
    if (files.length === 0 || room <= 0) return;
    const slice = files.slice(0, room);
    // Counted only while the tab is open: a paste resolved through the
    // async clipboard path may land after its tab closed.
    updateOpenDraft(target, d => ({ ...d, pendingImages: d.pendingImages + slice.length }));
    let ok = [];
    try {
      const prepared = await Promise.all(slice.map(async (file) => {
        try {
          const image = await prepareImage(file);
          return { id: `att-${++attachCounterRef.current}`, name: file.name, image, src: toDataUrl(image) };
        } catch {
          return null; // undecodable file — drop, don't block the rest of the batch
        }
      }));
      ok = prepared.filter(Boolean);
    } finally {
      // Cap against the latest entry, not the `attachments` this call closed
      // over — a concurrent addFiles (fast double-paste) may have already
      // appended by the time this resolves. A tab closed meanwhile is left
      // without an entry rather than given one back.
      updateOpenDraft(target, d => ({
        ...d,
        attachments: ok.length > 0 ? [...d.attachments, ...ok].slice(0, MAX_ATTACHMENTS) : d.attachments,
        pendingImages: d.pendingImages - slice.length,
      }));
    }
  };
  const removeAttachment = (attId) =>
    updateDraft(sessionId, d => ({ ...d, attachments: d.attachments.filter(a => a.id !== attId) }));

  // Image files dropped from the OS file manager (#50) go the paste/pick
  // way (`addFiles`: same preparation, limits and tab); non-images are
  // ignored. One handler for all four drag events (dragleave is not
  // cancelable, so its preventDefault is a no-op).
  const onFileDrag = (e) => {
    if (!carriesFiles(e.dataTransfer)) return;
    // On dragover, accepting the drop is what makes the drop event fire at all.
    e.preventDefault();
    if (e.type === "dragover") {
      e.dataTransfer.dropEffect = "copy";
      return;
    }
    dropHoverRef.current = dropHoverAfter(dropHoverRef.current, e.type, e.target);
    setDropActive(dropHoverRef.current !== null);
    if (e.type === "drop") {
      addFiles(imageFilesFromTransfer(e.dataTransfer));
      taRef.current?.focus();
    }
  };

  // Collapse long pastes (session-ui.js shouldCollapsePaste) into a token
  // so the textarea stays navigable; the chip strip above shows and
  // expands them. An image on the clipboard is attached in every case; it
  // only short-circuits the text handling below when there's no
  // accompanying text to preserve.
  const onPaste = (e) => {
    const imageFiles = imageFilesFromTransfer(e.clipboardData);
    const raw = normalizePaste(e.clipboardData?.getData("text/plain") ?? "");
    if (imageFiles.length > 0) {
      addFiles(imageFiles);
      // Some sources (spreadsheet cells, rich-text apps) put a rendered
      // bitmap on the clipboard *alongside* real text — attach the image
      // but keep going into the text handling below instead of discarding
      // it. Only an image with no accompanying text short-circuits here.
      if (!raw) { e.preventDefault(); return; }
    } else {
      // WebKitGTK never puts image/* into the synchronous paste event's
      // DataTransfer (only text/*), so the extraction above always comes
      // back empty there for an image paste — fall back to the async
      // Clipboard API, which does see it. Fire-and-forget: there is no
      // synchronous default action to block when the sync DataTransfer
      // carried no image, and on engines where the sync path already
      // works this resolves to zero files and is a no-op.
      imageFilesFromClipboardAsync().then((files) => { if (files.length > 0) addFiles(files); });
    }
    if (!shouldCollapsePaste(raw, pasteCollapseLines)) return; // short — let browser handle normally
    e.preventDefault();
    const ta    = taRef.current;
    const start = ta ? ta.selectionStart : text.length;
    const end   = ta ? ta.selectionEnd   : text.length;
    applyPasteEdit(collapsePaste(draft, raw, start, end));
  };

  const onKey = (e) => {
    if (showMention) {
      if (e.key === "ArrowDown") { e.preventDefault(); setMentionActiveIdx(i => (i + 1) % mentionItems.length); return; }
      if (e.key === "ArrowUp")   { e.preventDefault(); setMentionActiveIdx(i => (i - 1 + mentionItems.length) % mentionItems.length); return; }
      if (e.key === "Escape")    { e.preventDefault(); setMentionDismissedKey(mentionKey); return; }
      if (e.key === "Tab" || (isSubmitEnter(e) && !e.shiftKey)) { e.preventDefault(); pickMention(mentionItems[mentionActiveIdx]); return; }
    }
    if (showSlash) {
      if (e.key === "ArrowDown")  { e.preventDefault(); setActiveIdx(i => Math.min(i + 1, filtered.length - 1)); return; }
      if (e.key === "ArrowUp")    { e.preventDefault(); setActiveIdx(i => Math.max(i - 1, 0)); return; }
      if (e.key === "Escape")     { e.preventDefault(); if (midSlash) setSlashDismissedKey(slashKey); else setText(""); return; }
      if (e.key === "Tab")        { e.preventDefault(); setActiveIdx(i => (i + 1) % filtered.length); return; }
      // A plain Enter runs the highlighted command whatever the send chord:
      // it picks from the popup, it does not send a message.
      if (isSubmitEnter(e) && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) { e.preventDefault(); send(); return; }
    }
    // Prompt-history recall (issues #16, #55) — only when neither popup owns
    // the arrows and no modifier is held (a modified arrow is a different
    // chord, e.g. the Ctrl+Up picker handled globally by use-keymap.jsx, and
    // Shift+Up/Down is the native select-to-start/end gesture). Up starts a
    // recall only from an empty composer (recallInDraft); during one, Up on
    // the first line / Down on the last line steps it, so a multi-line entry
    // still moves the caret line by line. Anything else is a caret move.
    if (!showMention && !showSlash && !e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey &&
        (e.key === "ArrowUp" || e.key === "ArrowDown")) {
      const dir = e.key === "ArrowUp" ? -1 : 1;
      const ta = taRef.current;
      const start = ta ? ta.selectionStart : text.length;
      const end   = ta ? ta.selectionEnd   : text.length;
      const H = window.OMP_PROMPT_HISTORY;
      const eligible = dir < 0 ? H.caretOnFirstLine(text, start, end) : H.caretOnLastLine(text, start, end);
      // recallInDraft (app/session-ui.js) refuses a typed draft and drops a
      // recall position the text has drifted from (an edit, a lowered
      // Settings history limit) instead of trusting a stale index.
      const next = eligible ? recallInDraft(draft, promptHistory, dir, H.step) : null;
      if (next) {
        e.preventDefault();
        updateDraft(sessionId, d => ({ ...d, text: next.text, historyNav: next.historyNav }));
        requestAnimationFrame(() => {
          const el = taRef.current;
          if (!el) return;
          el.selectionStart = el.selectionEnd = next.text.length;
        });
        return;
      }
    }
    // isSubmitKey (app/constants.js) owns the IME-composition guard and the
    // `submitKey` chord. With "ctrl+enter" the send check runs first, as
    // `ctrl+enter` is also a default followUp chord; with "enter" followUp
    // goes first, since isSubmitKey's Enter would match `ctrl+enter` too.
    const sendChord = isSubmitKey(e, submitKey);
    if (sendChord && submitKey === "ctrl+enter") { e.preventDefault(); send(); return; }
    if (window.OMP_KEYMAP?.matches(e.nativeEvent ?? e, "app.message.followUp")) {
      e.preventDefault();
      if (onFollowUp) sendWith(onFollowUp, { followUp: true });
      return;
    }
    if (sendChord) { e.preventDefault(); send(); return; }
  };

  // Live keymap hints — computed once per render, reused across the
  // placeholder, title, kbd chips and footer so they can never disagree.
  const bridgeHint    = hintFor("desktop.commands.open", "⌘K");
  const bridgeKeyHint = hintKeyFor("desktop.commands.open", "K");
  const abortHint = hintFor("app.interrupt", "⎋");
  const cycleThinkingHint = hintFor("app.thinking.cycle", "⇧Tab");
  const sendHints = _CMP_SEND_HINTS[submitKey] ?? _CMP_SEND_HINTS.enter;

  const isFastTier = serviceTier === "fast-once" || serviceTier === "fast-locked";
  const tierClass = serviceTier === "slow-once" ? " tier-slow" : serviceTier === "slow-locked" ? " tier-slow-lock" : serviceTier === "fast-once" ? " tier-fast" : serviceTier === "fast-locked" ? " tier-lock" : "";
  return (
    <div className={`composer${planMode ? " plan-on" : ""}${goalTint ? " goal-on" : ""}${goalMode ? " goal-draft" : ""}${tierClass}${dropActive ? " drop-on" : ""}`}
      onDragEnter={onFileDrag} onDragOver={onFileDrag} onDragLeave={onFileDrag} onDrop={onFileDrag}>
      {planMode && (
        <div className="plan-strip">
          <Icon name="plan" size={12} color="var(--amber)" />
          <span style={{ color: "var(--amber)" }}>{OMP_TR("plan mode")}</span>
          <span style={{ color: "var(--fg-3)" }}>{OMP_TR("· I'll draft before I write")}</span>
          <button className="btn ghost" onClick={onTogglePlan} style={{ marginLeft: "auto", height: 22 }}>{OMP_TR("exit")}</button>
        </div>
      )}
      {/* Goal mode (goal-strip.jsx): built by app-live.jsx, keyed by tab. */}
      {goalStrip}
      <LiveVoicePanel voice={liveVoice} error={liveError} onAction={onLiveAction} dictationActive={!!dictation?.active} codexLogin={codexLogin} />
      <DictationPanel dictation={dictation} error={dictationError} onAction={onDictationAction} />

      {showSlash && (
        <div className="slash-pop" ref={listRef}>
          {filtered.map((c, i) => (
            <button key={c.name}
              className={`slash-row${i === clampedIdx ? " active" : ""}`}
              onMouseEnter={() => setActiveIdx(i)}
              onMouseDown={(e) => { e.preventDefault(); execCmd(c); }}>
              <span className="slash-glyph">{c.icon}</span>
              <span className="slash-name mono" style={{ color: "var(--accent)" }}>/{c.name}</span>
              <span className="slash-hint" style={{ color: "var(--fg-3)" }} title={isDesktop(c) ? OMP_TR(c.hint) : c.hint}>{isDesktop(c) ? OMP_TR(c.hint) : c.hint}</span>
              <span className="chip muted" style={{ marginLeft: "auto", flex: "none" }}>{OMP_TR(c.group)}</span>
            </button>
          ))}
        </div>
      )}

      {showMention && (
        <MentionMenu
          items={mentionItems}
          activeIndex={mentionActiveIdx}
          onPick={pickMention}
          onHover={setMentionActiveIdx}
          listRef={mentionListRef}
        />
      )}

      {/* Keyed by tab, like the paste strip: a pending action or notice
          belongs to the tab it was taken in. */}
      <QueueStrip key={`queue-${sessionId}`} queue={queue} sending={queueSending}
        canSendNow={isStreaming}
        onSendNow={row => onSendQueuedNow(row.text, row.kind)}
        onRemove={row => onRemoveQueued(row.text, row.kind)}
        onPromote={row => onPromoteQueued(row.text)}
        onEdit={editQueued} />

      <BrowserChips
        chips={browserChips}
        dropped={window.OMP_BROWSER.droppedScreenshots(attachments.length, browserChips)}
        onRemove={onRemoveBrowserChip}
        onChipClick={onBrowserChipClick} />

      <BrowserChips
        chips={fileChips}
        onRemove={onRemoveFileChip}
        onChipClick={onFileChipClick}
        iconOf={_CMP_fileIcon}
        labelOf={mark => window.OMP_FILE_COMMENTS.chipLabel(mark, OMP_TR("explain"))}
        titleOf={_CMP_filePath}
        removeLabel={OMP_TR("remove comment")} />

      {attachments.length > 0 && (
        <div className="attach-strip">
          {attachments.map(a => (
            <div className="attach-chip" key={a.id}>
              <img className="attach-thumb" src={a.src} alt={a.name || "attached image"} />
              <button className="attach-remove" title={OMP_TR("remove")} onClick={() => removeAttachment(a.id)}>
                <Icon name="close" size={9} />
              </button>
            </div>
          ))}
        </div>
      )}

      {/* Keyed by tab: an open preview is that tab's, not the next one's. */}
      <PasteStrip key={sessionId} pastes={collapsed} onExpand={expandPaste} />

      {voiceSpectrum && <VoiceSpectrum source={voiceSpectrum} />}

      <div className="composer-row">
        <button className="btn icon ghost" title={OMP_TR("attach image")} onClick={() => fileInputRef.current?.click()}>
          <Icon name="image" size={13} />
        </button>
        <input
          ref={fileInputRef}
          type="file"
          accept="image/*"
          multiple
          style={{ display: "none" }}
          onChange={(e) => { addFiles(e.target.files); e.target.value = ""; }}
        />
        <VoiceModeButton key={sessionId} live={liveVoice} dictation={dictation} codexLogin={codexLogin} onLiveAction={onLiveAction} onDictationAction={onDictationAction} />
        <div className="composer-input">
          <textarea
            ref={taRef}
            rows="1"
            placeholder={
              goalMode && !isStreaming
                ? OMP_TR("describe the goal — the agent works toward it until it calls it done…")
                : planMode && !isStreaming
                ? (microcopy?.planTip ? OMP_TR(microcopy.planTip) : OMP_TR("describe what to build, or give feedback on the plan…"))
                : isStreaming
                  ? (microcopy?.streamingTip ? OMP_TR(microcopy.streamingTip) : undefined)
                  : (microcopy?.paletteTip ? OMP_TR(microcopy.paletteTip) : `${OMP_TR("what should we ship?")}  ·  ${OMP_TR("/ for commands")}${bridgeHint ? `  ·  ${bridgeHint} ${OMP_TR("for the bridge")}` : ""}`)
            }
            value={text}
            onCompositionStart={() => { composingRef.current = true; }}
            onCompositionEnd={(e) => {
              composingRef.current = false;
              const ta = e.currentTarget;
              if (ta.value.length >= 48 || ta.value.includes("\n") || ta.clientHeight > 26) {
                const full = ta.scrollHeight;
                if (full !== ta.clientHeight) {
                  ta.style.height = `${Math.min(full, 180)}px`;
                  ta.style.overflowY = full > 180 ? "auto" : "hidden";
                }
              }
            }}
            onChange={(e) => { const v = e.target.value; setText(v); if (v.includes("@") || v.includes("/")) setCaret(e.target.selectionStart); }}
            onSelect={(e) => { if (text.includes("@") || text.includes("/")) setCaret(e.target.selectionStart); }}
            onKeyDown={onKey}
            onPaste={onPaste}
            className="selectable"
            role={showMention ? "combobox" : undefined}
            aria-expanded={showMention ? true : undefined}
            aria-controls={showMention ? "mention-menu" : undefined}
            aria-activedescendant={showMention ? `mention-row-${mentionActiveIdx}` : undefined}
          />
        </div>
        <button className="btn outlined" title={bridgeHint ? `${OMP_TR("open command bridge")} (${bridgeHint})` : OMP_TR("open command bridge")} onClick={onOpenCmd}>
          <Icon name="command" size={11} />
          {bridgeKeyHint && <span className="kbd" style={{ marginLeft: 2 }}>{bridgeKeyHint}</span>}
        </button>
        {isStreaming ? (
          <>
            {steerable && (
              <button className={`btn outlined${goalMode ? " goal-resume" : ""}`} onClick={send} disabled={pendingImages > 0}
                style={goalMode ? undefined : { color: "var(--amber)", borderColor: "color-mix(in oklab, var(--amber) 40%, var(--line))" }}>
                <Icon name={goalMode ? "goal" : "arrow"} size={10} color={goalMode ? "var(--lilac)" : "var(--amber)"} /> {goalMode ? OMP_TR("start goal") : OMP_TR("steer")}
              </button>
            )}
            <button className="btn danger" onClick={onAbort}>
              <Icon name="stop" size={10} /> {OMP_TR("abort")} {abortHint && <span className="kbd">{abortHint}</span>}
            </button>
          </>
        ) : (
          <>
            {planMode && (
              <button className="btn outlined" onClick={onApprove}
                style={{ color: "var(--amber)", borderColor: "color-mix(in oklab, var(--amber) 40%, var(--line))" }}>
                <Icon name="play" size={10} color="var(--amber)" /> {OMP_TR("approve")}
              </button>
            )}
            <button className={`btn primary${goalMode ? " goal-start" : ""}${isFastTier && !goalMode && !planMode ? " fast-send" : ""}`} onClick={send}
              disabled={!sendable || pendingImages > 0}>
              {isFastTier && !goalMode && !planMode && <><Icon name="bolt" size={11} color="currentColor" dotColor="transparent" />{" "}</>}
              {goalMode
                ? OMP_TR("start goal")
                : planMode
                ? `${OMP_TR("send feedback")}${annotationCount > 0 ? ` · ${window.OMP_I18N.plural(annotationCount, "{n} comment", "{n} comments", { n: annotationCount })}` : ""}`
                : OMP_TR("send")}
              {" "}<Icon name="arrow" size={11} />
            </button>
          </>
        )}
      </div>

      <div className="composer-foot">
        <button className="composer-pill" onClick={onOpenModel}>
          <span className="dot live" />
          <span style={{ color: "var(--fg-2)" }}>{currentModel?.name}</span>
          <Icon name="chev" size={10} color="var(--fg-4)" />
        </button>
        <ThinkingMenu key={sessionId} model={currentModel} level={thinking}
          cycleHint={cycleThinkingHint} onLoad={onLoadThinkingLevels} onSet={onSetThinking} />
        <TierMenu key={`tier-${sessionId}`} model={currentModel} tier={serviceTier} tariff={tierTariff}
          isStreaming={isStreaming} onSet={onSetServiceTier} />
        <button className={`composer-pill ${planMode ? "on" : ""}`} onClick={onTogglePlan}
          disabled={!!planBlocked && !planMode} title={planBlocked && !planMode ? OMP_TR(planBlocked) : undefined}>
          <Icon name="plan" size={11} color={planMode ? "var(--amber)" : "var(--fg-3)"} />
          <span style={{ color: planMode ? "var(--amber)" : "var(--fg-2)" }}>{OMP_TR("plan mode")}</span>
        </button>
        <button className={`composer-pill goal-pill${goalMode ? " on" : ""}`} onClick={onToggleGoal}
          disabled={!!goalBlocked && !goalMode}
          title={goalBlocked && !goalMode ? OMP_TR(goalBlocked) : OMP_TR("goal mode: your next message becomes a goal the agent works toward")}>
          <Icon name="goal" size={11} color={goalMode ? "var(--lilac)" : "var(--fg-3)"} />
          <span style={{ color: goalMode ? "var(--lilac)" : "var(--fg-2)" }}>{OMP_TR("goal")}</span>
        </button>
        <button className={`composer-pill btw-pill${btwOpen || btwRunning ? " on" : ""}`} onClick={onToggleBtw}
          title={OMP_TR("side question (/btw) — asks without touching the main context")}>
          {btwRunning
            ? <span className="dot live" />
            : <Icon name="sparkle" size={11} color={btwOpen ? "var(--cyan)" : "var(--fg-3)"} />}
          <span style={{ color: btwOpen || btwRunning ? "var(--cyan)" : "var(--fg-2)" }}>{OMP_TR("btw")}</span>
          {btwCount > 0 && <span className="mono" style={{ color: "var(--fg-4)", fontSize: 10 }}>{btwCount}</span>}
        </button>
        <div style={{ flex: 1 }} />
        {restartNote && (
          // A submit refused while this tab's omp restarted (app-live
          // `handleSend`): the draft above is still there to send again.
          <span className="composer-bg-note" role="status" style={{ color: "var(--amber)" }}>
            {OMP_TR("omp is restarting in this tab · your message was not sent; send it again once it is back")}
          </span>
        )}
        {backgroundWork && (
          <span className="composer-bg-note" title={OMP_TR("omp reports background work (an async bash, task or eval job) whose result will wake the agent")}>
            <TabRunDot state="background" />
            {OMP_TR("background job running · the agent resumes when it finishes")}
          </span>
        )}
        <span className="mono" style={{ color: "var(--fg-4)", fontSize: "var(--d-text-xs)" }}>
          {[
            ...(isStreaming && steerable
              ? [goalMode ? `${sendHints.send} ${OMP_TR("start goal")}` : `${sendHints.send} ${OMP_TR("steer")}`]
              : [goalMode ? `${sendHints.send} ${OMP_TR("start goal")}` : `${sendHints.send} ${OMP_TR("send")}`, `${sendHints.newline} ${OMP_TR("newline")}`]),
            // Dropped entirely when unbound rather than showing a keyless
            // "abort" segment that advertises a shortcut that isn't there.
            ...(abortHint ? [`${abortHint} ${OMP_TR("abort")}`] : []),
          ].join(" · ")}
        </span>
      </div>
    </div>
  );
}

// ── ⌘K Command bridge — two views: commands → model picker ────────────
//
//  commands view  — lists all slash-commands; /model drills into picker
//  models view    — filterable model list, the profile's most recently used
//                   models (omp's own MRU, #11) first; Esc returns to commands
//

// Recently used models pinned above the full list (#11).
const RECENT_MODEL_LIMIT = 5;

const modelProviderStorageKey = profileId => `omp-desktop:model-providers:${profileId || "default"}`;
function readModelProviderFolds(profileId) {
  try {
    return JSON.parse(window.localStorage.getItem(modelProviderStorageKey(profileId)) || "{}") || {};
  } catch { return {}; }
}

function CommandBridge({ open, onClose, onPick, onPickModel, currentModelKey, profileId, onPickLogin, onInsertDraft, loginProviders, initialView = "commands" }) {
  const [q, setQ]       = React.useState("");
  const [view, setView] = React.useState("commands");
  const inputRef = React.useRef(null);
  // omp's MRU is per profile (each has its own agent.db), so the list is
  // fetched *for* `profileId` and tagged with it, and only shown while that
  // is still the active tab's profile — a tab switch or a profile respawn
  // never shows another profile's order, not even until the refetch lands.
  // Refetched on every entry into the models view and on a profile change
  // while open: omp records a switch the moment it happens (here, in
  // another tab, or in its terminal UI). A response for a profile left
  // meanwhile is dropped (`live`).
  const [recent, setRecent] = React.useState({ profileId: null, keys: [] });
  const recentKeys = recent.profileId === profileId ? recent.keys : [];
  const [folds, setFolds] = React.useState({ profileId: null, values: {} });
  const providerFolds = folds.profileId === profileId ? folds.values : {};

  React.useEffect(() => {
    if (!open || view !== "models") return undefined;
    const load = () => setFolds({ profileId, values: readModelProviderFolds(profileId) });
    const changed = event => { if (event.key === modelProviderStorageKey(profileId)) load(); };
    load();
    window.addEventListener("storage", changed);
    return () => window.removeEventListener("storage", changed);
  }, [open, view, profileId]);

  React.useEffect(() => {
    if (open) {
      setQ("");
      setView(initialView);
      setTimeout(() => inputRef.current?.focus(), 30);
    }
  }, [open]);

  React.useEffect(() => {
    if (!open || view !== "models") return undefined;
    let live = true;
    window.OMP_BRIDGE?.recentModels?.(profileId).then((keys) => {
      if (live && Array.isArray(keys)) setRecent({ profileId, keys });
    });
    return () => { live = false; };
  }, [open, view, profileId]);

  React.useEffect(() => {
    const onKey = (e) => {
      if (e.key !== "Escape" || !open) return;
      if (view === "models") { if (initialView === "models") onClose(); else { setView("commands"); setQ(""); } }
      else if (view === "login") { if (initialView === "login") onClose(); else { setView("commands"); setQ(""); } }
      else onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose, view]);

  if (!open) return null;

  const fil    = (s) => s.toLowerCase().includes(q.toLowerCase());
  const models = window.OMP_DATA.models;

  // ── Model picker view ──────────────────────────────────────────────
  if (view === "models") {
    const query = q.trim().toLowerCase();
    const modelHits = query ? models.filter(m => m.name.toLowerCase().includes(query) || m.id.toLowerCase().includes(query) || m.provider.toLowerCase().includes(query)) : models;
    const groups = window.groupModelsByProvider(modelHits);
    const currentProvider = models.find(m => window.modelKey(m) === currentModelKey)?.provider;
    const toggleProvider = (provider, expanded) => {
      const values = { ...providerFolds, ...readModelProviderFolds(profileId), [provider]: !expanded };
      setFolds({ profileId, values });
      try { window.localStorage.setItem(modelProviderStorageKey(profileId), JSON.stringify(values)); } catch {}
    };
    const recentHits = window.pickRecentModels(modelHits, recentKeys, RECENT_MODEL_LIMIT);
    const modelRow = (m, group) => {
      const key = window.modelKey(m);
      const active = key === currentModelKey;
      return (
        <button key={`${group}:${key}`}
          className={`bridge-row ${active ? "active" : ""}`}
          onClick={() => { onPickModel(m); onClose(); }}>
          <span className="bridge-glyph">
            {active
              ? <Icon name="check" size={10} color="var(--accent)" />
              : <Icon name="bolt"  size={10} color="var(--cyan)" />}
          </span>
          <span className="bridge-model-info">
            <span style={{ color: active ? "var(--accent)" : "var(--fg)" }}>{m.name}</span>
            <span className="mono bridge-model-meta">{m.id}{m.note ? ` · ${m.note}` : ""}</span>
          </span>
          <span className="chip muted bridge-model-provider">{m.provider}</span>
          <span className="chip muted">{m.latency}{OMP_TR("ms")}</span>
        </button>
      );
    };
    return (
      <div className="bridge-scrim" onClick={onClose}>
        <div className="bridge slide-in" onClick={(e) => e.stopPropagation()}>
          <div className="bridge-input-row">
            <button className="btn icon ghost" title={OMP_TR("back")}
              onClick={() => { setView("commands"); setQ(""); }}
              style={{ marginRight: 4 }}>
              <Icon name="chevR" size={12} color="var(--fg-3)"
                style={{ transform: "rotate(180deg)", display: "block" }} />
            </button>
            <input ref={inputRef} className="bridge-input mono"
              placeholder={OMP_TR("filter models or providers…")} value={q}
              onChange={(e) => setQ(e.target.value)} />
            <span className="kbd">{OMP_TR("esc")}</span>
          </div>
          <div className="bridge-body">
            {recentHits.length > 0 && (
              <div className="bridge-group">
                <div className="bridge-group-head mono">{OMP_TR("recently used")}</div>
                {recentHits.map((m) => modelRow(m, "recent"))}
              </div>
            )}
            <div className="bridge-group">
              <div className="bridge-group-head mono" style={{ display: "flex", alignItems: "center", gap: 8 }}>
                {OMP_TR("by provider")}
                <span style={{ color: "var(--fg-4)" }}>
                  {OMP_TR("tauri:")}{window.__TAURI__ ? "✓" : "✗"}
                  {OMP_TR("· connected:")}{window.OMP_BRIDGE?.isConnected ? "✓" : "✗"}
                  {OMP_TR("· models:")}{window.OMP_DATA.models.length}
                </span>
                <button className="btn ghost" style={{ marginLeft: "auto", height: 18, fontSize: "var(--d-text-xs)", padding: "0 6px" }}
                  onClick={() => window.OMP_BRIDGE?.refreshModels()}>
                  {OMP_TR("refresh")}
                </button>
              </div>
              {groups.map(group => {
                const expanded = !!query || (Object.hasOwn(providerFolds, group.provider) ? providerFolds[group.provider] === true : group.provider === currentProvider);
                return (
                  <div key={group.provider} className="bridge-provider">
                    <button type="button" className="bridge-row bridge-provider-head"
                      data-provider={group.provider} aria-expanded={expanded} disabled={!!query}
                      onClick={() => toggleProvider(group.provider, expanded)}>
                      <Icon name={expanded ? "chev" : "chevR"} size={11} color="var(--fg-3)" dotColor="transparent" />
                      <span className="mono bridge-provider-name">{group.provider}</span>
                      {group.provider === currentProvider && <span className="bridge-provider-current">{OMP_TR("current provider")}</span>}
                      <span className="chip muted">{group.models.length}</span>
                    </button>
                    {expanded && group.models.map(m => modelRow(m, "all"))}
                  </div>
                );
              })}
              {modelHits.length === 0 && <div className="bridge-empty">{OMP_TR("no models found")}</div>}
            </div>
          </div>
          <div className="bridge-foot mono">
            <span className="kbd">↑↓</span> {OMP_TR("navigate")}
            <span className="kbd">↵</span> {OMP_TR("switch")}
            <span className="kbd">{OMP_TR("esc")}</span> {OMP_TR("back")}
          </div>
        </div>
      </div>
    );
  }

  // ── Login view ───────────────────────────────────────────────────────────
  if (view === "login") {
    return (
      <div className="bridge-scrim" onClick={onClose}>
        <div className="bridge slide-in" onClick={(e) => e.stopPropagation()}>
          <div className="bridge-input-row">
            <button className="btn icon ghost" title={OMP_TR("back")}
              onClick={() => { setView("commands"); setQ(""); }}
              style={{ marginRight: 4 }}>
              <Icon name="chevR" size={12} color="var(--fg-3)"
                style={{ transform: "rotate(180deg)", display: "block" }} />
            </button>
            <span className="bridge-input mono" style={{ cursor: "default", lineHeight: "normal" }}>
              {OMP_TR("login")}
            </span>
            <span className="kbd">{OMP_TR("esc")}</span>
          </div>
          <div className="bridge-body">
            <div className="bridge-group">
              <div className="bridge-group-head mono">{OMP_TR("select provider")}</div>
              {loginProviders === null && (
                <div className="bridge-empty" style={{ padding: "16px 32px" }}>{OMP_TR("loading providers…")}</div>
              )}
              {loginProviders !== null && loginProviders.length === 0 && (
                <div className="bridge-empty">{OMP_TR("no providers available")}</div>
              )}
              {loginProviders !== null && loginProviders.map((p) => (
                <button key={p.id}
                  className={`bridge-row ${p.authenticated ? "active" : ""}`}
                  onClick={() => { if (p.available) { onPickLogin(p); onClose(); } }}>
                  <span className="bridge-glyph">
                    {p.authenticated
                      ? <Icon name="check" size={10} color="var(--accent)" />
                      : <Icon name="bolt"  size={10} color={p.available ? "var(--cyan)" : "var(--fg-5)"} />}
                  </span>
                  <span style={{ color: p.authenticated ? "var(--accent)" : p.available ? "var(--fg)" : "var(--fg-4)" }}>
                    {p.name}
                  </span>
                  <span className="mono" style={{ color: "var(--fg-4)" }}>{p.id}</span>
                  <span className="chip muted" style={{ marginLeft: "auto" }}>
                    {p.authenticated ? OMP_TR("logged in") : p.available ? OMP_TR("available") : OMP_TR("unavailable")}
                  </span>
                </button>
              ))}
            </div>
          </div>
          <div className="bridge-foot mono">
            <span className="kbd">↵</span> {OMP_TR("authenticate")}
            <span className="kbd">{OMP_TR("esc")}</span> {OMP_TR("back")}
          </div>
        </div>
      </div>
    );
  }

  // ── Commands view ──────────────────────────────────────────────────
  const cmds    = window.OMP_DATA.commands;
  const cmdHits = cmds.filter((c) => matchesQuery(c, q));
  const groups  = {};
  cmdHits.forEach((c) => { (groups[c.group] = groups[c.group] || []).push(c); });
  const activeModelName = models.find((m) => window.modelKey(m) === currentModelKey)?.name ?? "–";

  return (
    <div className="bridge-scrim" onClick={onClose}>
      <div className="bridge slide-in" onClick={(e) => e.stopPropagation()}>
        <div className="bridge-input-row">
          <Icon name="command" size={14} color="var(--accent)" />
          <input ref={inputRef} className="bridge-input mono"
            placeholder={OMP_TR("cross the bridge — type to filter…")} value={q}
            onChange={(e) => setQ(e.target.value)} />
          <span className="kbd">{OMP_TR("esc")}</span>
        </div>
        <div className="bridge-body">
          {Object.entries(groups).map(([g, list]) => (
            <div key={g} className="bridge-group">
              <div className="bridge-group-head mono">{OMP_TR(g).toLowerCase()}</div>
              {list.map((c) => {
                const isModel = c.name === "model";
                const isLogin = c.name === "login";
                const drillsIn = isModel || isLogin;
                return (
                  <button key={c.name} className="bridge-row"
                    onClick={() => {
                      if (isModel) { setQ(""); setView("models"); }
                      else if (isLogin) { setQ(""); setView("login"); }
                      else if (isDesktop(c)) { onPick(c); onClose(); }
                      else { onInsertDraft(slashInsertText(c)); onClose(); }
                    }}>
                    <span className="bridge-glyph">{c.icon}</span>
                    <span className="bridge-cmd-name mono" style={{ color: "var(--accent)" }}>/{c.name}</span>
                    <span className="bridge-cmd-hint" style={{ color: "var(--fg-3)" }} title={isDesktop(c) ? OMP_TR(c.hint) : c.hint}>{isDesktop(c) ? OMP_TR(c.hint) : c.hint}</span>
                    {isModel && (
                      <span className="mono" style={{ color: "var(--fg-4)", marginLeft: "auto" }}>
                        {activeModelName}
                      </span>
                    )}
                    <Icon name={drillsIn ? "chevR" : "arrow"} size={11} color="var(--fg-4)"
                      style={{ marginLeft: drillsIn ? 8 : "auto" }} />
                  </button>
                );
              })}
            </div>
          ))}
          {cmdHits.length === 0 && (
            <div className="bridge-empty">{OMP_TR("no luck — try `plan`, `branch`, `model`…")}</div>
          )}
        </div>
        <div className="bridge-foot mono">
          <span className="kbd">↑↓</span> {OMP_TR("navigate")}
          <span className="kbd">↵</span> {OMP_TR("run")}
          <span className="kbd">{OMP_TR("esc")}</span> {OMP_TR("close")}
          <span style={{ marginLeft: "auto", color: "var(--fg-4)" }}>{OMP_TR(window.OMP_DATA.microcopy.paletteTip)}</span>
        </div>
      </div>
    </div>
  );
}

// ── BTW Side-Question Popover (/btw) ──────────────────────────────────
function _btwTurns(record) {
  if (!record) return [];
  const root = {
    question: record.question,
    answer: record.answer ?? "",
    status: record.status,
    error: record.error,
    createdAt: record.createdAt,
  };
  return [root, ...(Array.isArray(record.followUps) ? record.followUps : [])];
}

function _btwLatestTurn(record) {
  const turns = _btwTurns(record);
  return turns[turns.length - 1] ?? null;
}

function BtwPopover({ sessionId, open, records = [], initialQuestion = "", initialNonce = 0, submitKey = "enter", onClose, onInsert }) {
  const [selectedId, setSelectedId] = window.OMP_WINDOW_SESSIONS.useDraftState(sessionId, "btw-selected", null);
  const [draft, setDraft] = window.OMP_WINDOW_SESSIONS.useDraftState(sessionId, "btw-draft", "");
  const [error, setError] = React.useState(null);
  const [sending, setSending] = React.useState(false);
  const inputRef = React.useRef(null);
  const scrollRef = React.useRef(null);
  const lastNonceRef = React.useRef(0);

  const runningRec = records.find(r => (_btwLatestTurn(r)?.status ?? r.status) === "running") ?? null;
  const activeRec = selectedId === "__new__"
    ? null
    : (records.find(r => r.id === selectedId) ?? runningRec ?? records[0] ?? null);
  const turns = _btwTurns(activeRec);
  const latestTurn = turns[turns.length - 1] ?? null;
  const isRunning = Boolean(runningRec) || sending;

  React.useEffect(() => {
    if (!open) return;
    setError(null);
    window.OMP_BRIDGE?.refreshBtwHistory?.();
    setTimeout(() => inputRef.current?.focus(), 30);
  }, [open]);

  React.useEffect(() => {
    if (!open || !initialNonce || initialNonce === lastNonceRef.current) return;
    lastNonceRef.current = initialNonce;
    const q = String(initialQuestion ?? "").trim();
    if (!q) return;
    setSelectedId("__new__");
    setError(null);
    setSending(true);
    window.OMP_BRIDGE?.askBtw?.(q, null).then(res => {
      setSending(false);
      if (res?.ok && res.record?.id) {
        setSelectedId(res.record.id);
      } else if (res && !res.ok) {
        setError(res.error);
        setDraft(q);
      }
    });
  }, [open, initialNonce, initialQuestion]);

  React.useEffect(() => {
    if (!open || !scrollRef.current) return;
    const el = scrollRef.current;
    el.scrollTop = el.scrollHeight;
  }, [open, activeRec?.id, turns.length, latestTurn?.answer?.length, latestTurn?.status]);

  const submit = async () => {
    const q = draft.trim();
    if (!q || isRunning) return;
    const targetId = activeRec ? activeRec.id : null;
    setDraft("");
    setError(null);
    setSending(true);
    const res = await window.OMP_BRIDGE?.askBtw?.(q, targetId);
    setSending(false);
    if (res?.ok && res.record?.id) {
      setSelectedId(res.record.id);
    } else if (res && !res.ok) {
      setError(res.error);
      setDraft(q);
    }
    setTimeout(() => inputRef.current?.focus(), 20);
  };

  const cancel = () => {
    window.OMP_BRIDGE?.cancelBtw?.(runningRec?.id);
  };

  const onKeyDown = (e) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      if (runningRec) cancel();
      else onClose?.();
      return;
    }
    if (isSubmitKey(e, submitKey)) {
      e.preventDefault();
      e.stopPropagation();
      submit();
    }
  };

  if (!open) return null;

  return (
    <div className="btw-pop slide-in" onClick={e => e.stopPropagation()}>
      <div className="btw-head">
        <span className="btw-badge mono">/btw</span>
        <span className="btw-title">{OMP_TR("Side Questions (/btw)")}</span>
        {runningRec && (
          <span className="chip mono" style={{ color: "var(--cyan)", borderColor: "color-mix(in oklab, var(--cyan) 35%, var(--line))" }}>
            <span className="dot live" /> {OMP_TR("Answering…")}
          </span>
        )}
        <div style={{ flex: 1 }} />
        <button className={`btn ghost${selectedId === "__new__" || !activeRec ? " active" : ""}`}
          style={{ height: 22, padding: "0 8px", fontSize: "var(--d-text-xs)" }}
          onClick={() => { setSelectedId("__new__"); setError(null); inputRef.current?.focus(); }}>
          <Icon name="plus" size={10} /> {OMP_TR("New question")}
        </button>
        <button className="btn ghost icon" onClick={onClose} title={`${OMP_TR("close")} (Esc)`}>
          <Icon name="close" size={11} />
        </button>
      </div>

      {records.length > 0 && (
        <div className="btw-topics">
          {records.slice(0, 12).map(r => {
            const st = _btwLatestTurn(r)?.status ?? r.status;
            const isSel = activeRec?.id === r.id;
            const count = 1 + (r.followUps?.length ?? 0);
            return (
              <button key={r.id}
                className={`btw-topic-chip${isSel ? " active" : ""}${st === "running" ? " live" : ""}`}
                onClick={() => { setSelectedId(r.id); setError(null); inputRef.current?.focus(); }}
                title={r.question}>
                {st === "running" && <span className="dot live" />}
                <span className="btw-topic-text">{r.question}</span>
                {count > 1 && <span className="mono" style={{ opacity: 0.6, fontSize: 10 }}>×{count}</span>}
              </button>
            );
          })}
        </div>
      )}

      <div className="btw-body" ref={scrollRef}>
        {!activeRec ? (
          <div className="btw-empty">
            <div style={{ color: "var(--fg-2)", fontWeight: 500, marginBottom: 4 }}>
              {OMP_TR("Ask a quick side question using the current context — never enters the main conversation.")}
            </div>
            <div style={{ color: "var(--fg-4)", fontSize: "var(--d-text-xs)" }}>
              {OMP_TR("Type below to ask while the agent works, or anytime.")}
            </div>
          </div>
        ) : (
          turns.map((turn, idx) => (
            <div key={idx} className="btw-turn">
              <div className="btw-q selectable">
                <span className="btw-q-mark mono">Q{turns.length > 1 ? idx + 1 : ""}</span>
                <span className="btw-q-text">{turn.question}</span>
              </div>
              <div className="btw-a">
                {turn.answer ? (
                  <MarkdownContent text={turn.answer} streaming={turn.status === "running"} />
                ) : turn.status === "running" ? (
                  <div className="mono shimmer-text" style={{ fontSize: "var(--d-text-xs)", padding: "4px 0" }}>
                    {OMP_TR("Answering…")}
                  </div>
                ) : null}
                {turn.status === "error" && (
                  <div className="btw-err mono">{turn.error || OMP_TR("Error")}</div>
                )}
                {turn.status === "cancelled" && (
                  <div className="btw-status-tag mono">{OMP_TR("Cancelled")}</div>
                )}
                {turn.status === "interrupted" && (
                  <div className="btw-status-tag mono">{OMP_TR("Interrupted")}</div>
                )}
                {turn.answer && turn.status !== "running" && (
                  <div className="btw-actions">
                    <CopyButton text={turn.answer} label={OMP_TR("Copy answer")} />
                    <button className="btn ghost" style={{ height: 20, padding: "0 6px", fontSize: "var(--d-text-xs)" }}
                      onClick={() => onInsert?.(`> ${turn.question}\n\n${turn.answer}`)}
                      title={OMP_TR("Insert into composer")}>
                      <Icon name="arrow" size={9} /> {OMP_TR("Insert into composer")}
                    </button>
                  </div>
                )}
              </div>
            </div>
          ))
        )}
      </div>

      {error && <div className="btw-err-bar mono">{error}</div>}

      <div className="btw-foot">
        <textarea
          ref={inputRef}
          rows={1}
          className="btw-input selectable"
          placeholder={activeRec ? OMP_TR("Ask a follow-up in this topic…") : OMP_TR("Ask a new side question…")}
          value={draft}
          onChange={e => setDraft(e.target.value)}
          onKeyDown={onKeyDown}
        />
        {runningRec ? (
          <button className="btn danger" style={{ height: 26, padding: "0 10px" }} onClick={cancel}>
            <Icon name="stop" size={10} /> {OMP_TR("Cancel")}
          </button>
        ) : (
          <button className="btn primary" style={{ height: 26, padding: "0 10px" }}
            disabled={!draft.trim() || isRunning} onClick={submit}>
            {activeRec ? OMP_TR("Follow-up") : OMP_TR("ask")} <Icon name="arrow" size={10} />
          </button>
        )}
      </div>
    </div>
  );
}

Object.assign(window, { Composer, CommandBridge, BtwPopover });
