// In-memory handoff between application windows; none of this is persisted.
(function () {
  const stores = new Map();
  const imported = new Map();
  const controls = new Map();
  const draftKey = (sessionId, id) => `${sessionId ?? ""}\0${id}`;

  function registerDraftStore(name, store) {
    stores.set(name, store);
    for (const [sessionId, data] of imported) {
      for (const [id, value] of data[name] ?? []) store.set(draftKey(sessionId, id), value);
    }
  }
  registerDraftStore("controls", controls);

  function captureDrafts(sessionId) {
    const prefix = `${sessionId}\0`;
    const data = {};
    for (const [name, store] of stores) {
      const entries = [];
      for (const [key, value] of store) if (key.startsWith(prefix)) entries.push([key.slice(prefix.length), value]);
      if (entries.length) data[name] = entries;
    }
    return data;
  }

  function restoreDrafts(sessionId, data) {
    imported.set(sessionId, data);
    for (const [name, store] of stores) {
      for (const [id, value] of data[name] ?? []) store.set(draftKey(sessionId, id), value);
    }
  }

  function forgetDrafts(sessionId) {
    const prefix = `${sessionId}\0`;
    imported.delete(sessionId);
    for (const store of stores.values()) for (const key of store.keys()) if (key.startsWith(prefix)) store.delete(key);
  }

  function useDraftState(sessionId, id, initial) {
    const key = draftKey(sessionId, id);
    const [value, setValue] = React.useState(() => controls.has(key) ? controls.get(key) : (typeof initial === "function" ? initial() : initial));
    return [value, next => setValue(previous => {
      const result = typeof next === "function" ? next(previous) : next;
      controls.set(key, result);
      return result;
    })];
  }

  // JSON cannot retain Maps; stream updates replace the rendered bubble with a copy.
  function packSnapshot(snapshot) {
    if (!snapshot) return null;
    const { activeToolCards, streamingBubble, sessionContext, ...fields } = snapshot;
    return { ...fields, activeToolCards: [...activeToolCards], streamingBubbleIndex: streamingBubble ? snapshot.messages.findLastIndex(m => m.streaming === true) : -1 };
  }
  function unpackSnapshot(snapshot) {
    if (!snapshot) return null;
    const { activeToolCards, streamingBubbleIndex, ...fields } = snapshot;
    return { ...fields, activeToolCards: new Map(activeToolCards), streamingBubble: fields.messages[streamingBubbleIndex] ?? null, sessionContext: {} };
  }

  window.OMP_WINDOW_SESSIONS = Object.freeze({ packSnapshot, unpackSnapshot, draftKey, registerDraftStore, captureDrafts, restoreDrafts, forgetDrafts, useDraftState });
})();
