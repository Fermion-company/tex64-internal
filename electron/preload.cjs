const { contextBridge, ipcRenderer, webUtils } = require("electron");

// A window opened with File > New Window has its own storage; it starts from
// the settings of the window it was opened from (main hands them over once).
// The first window instead takes the preferences such windows changed before
// they closed, where its own change of that preference is not later
// (window-preferences.cjs; the times are stamped by preference-times.ts).
try {
  const timesKey = "tex64.preferences.writtenAt.v1";
  // (the lists a window's change is merged into entry by entry:
  // window-preferences.cjs ENTRY_PREFERENCE_KEYS)
  const entryKeys = ["tex64.custom-env-registry", "tex64.disabled-env-registry", "tex64.editor.formatSettings"];
  const values = Object.fromEntries(entryKeys.map((key) => [key, localStorage.getItem(key)]).filter(([, value]) => value !== null));
  const seed = ipcRenderer.sendSync("tex64:windowSettingsSeed", { times: localStorage.getItem(timesKey), values });
  if (Array.isArray(seed)) {
    for (const entry of seed) {
      if (Array.isArray(entry) && typeof entry[0] === "string" && typeof entry[1] === "string") {
        localStorage.setItem(entry[0], entry[1]);
      }
    }
  } else if (seed && Array.isArray(seed.apply) && seed.times && typeof seed.times === "object") {
    for (const [key, value] of seed.apply) {
      if (typeof key !== "string") continue;
      if (typeof value === "string") localStorage.setItem(key, value);
      else localStorage.removeItem(key);
    }
    localStorage.setItem(timesKey, JSON.stringify(seed.times));
  }
} catch {
  // Default settings.
}

let historyIdentity = {};
let historyToken = null;
let gitToken = null;
let postMessageHandler = (payload) => {
  ipcRenderer.send("tex64", payload?.type === "saveFile" ? {
    ...historyIdentity, ...payload, ...(historyToken ? { historyToken } : {}), ...(gitToken ? { gitToken } : {}),
  } : payload);
};

const messageHandlers = new Set();
const pendingMessages = [];
const MAX_PENDING_MESSAGES = 500;

const dispatchMessage = (message) => {
  if (["updateWorkspace", "history:state", "git:state", "workspace:operation"].includes(message?.type)) {
    const payload = message.payload || message;
    historyIdentity = { workspaceId: payload.workspaceId, workspaceGeneration: payload.workspaceGeneration };
  }
  if (messageHandlers.size === 0) {
    if (pendingMessages.length < MAX_PENDING_MESSAGES) {
      pendingMessages.push(message);
    }
    return;
  }
  messageHandlers.forEach((handler) => {
    try {
      handler(message);
    } catch (error) {
      console.error("tex64Bridge handler error:", error);
    }
  });
};

ipcRenderer.on("tex64:message", (_event, message) => {
  dispatchMessage(message);
});

// Set by the main process per window; "off" holds AI mode out of the UI.
const aiModeEnabled = !process.argv.includes("--tex64-ai-mode=off");

const bridgeApi = {
  aiModeEnabled,
  onMessage: (handler) => {
    if (typeof handler !== "function") {
      return () => {};
    }
    messageHandlers.add(handler);
    // Flush the pending queue to ALL currently registered handlers.
    if (pendingMessages.length > 0) {
      const backlog = pendingMessages.splice(0, pendingMessages.length);
      backlog.forEach((message) => {
        messageHandlers.forEach((h) => {
          try {
            h(message);
          } catch (error) {
            console.error("tex64Bridge handler error (backlog):", error);
          }
        });
      });
    }
    return () => {
      messageHandlers.delete(handler);
    };
  },
};

const captureApi = {
  listSources: async (options = {}) => {
    const size = options.thumbnailSize ?? { width: 1600, height: 900 };
    console.log("[tex64Capture] Invoking main process to get sources...");
    try {
      const sources = await ipcRenderer.invoke("tex64:capture:getSources", { thumbnailSize: size });
      console.log("[tex64Capture] Got sources from main process:", sources.length);
      return sources;
    } catch (error) {
      console.error("[tex64Capture] Error from main process:", error);
      throw error;
    }
  },
  checkPermission: async () => {
    try {
      return await ipcRenderer.invoke("tex64:capture:checkPermission");
    } catch {
      return "unknown";
    }
  },
  openPermissionSettings: async () => {
    try {
      return await ipcRenderer.invoke("tex64:capture:openPermissionSettings");
    } catch {
      return false;
    }
  },
  captureHighRes: async (sourceId) => {
    try {
      return await ipcRenderer.invoke("tex64:capture:captureHighRes", { sourceId });
    } catch (error) {
      console.error("[tex64Capture] Error capturing high-res:", error);
      return null;
    }
  },
};

const mathOcrApi = {
  run: async (payload) => ipcRenderer.invoke("tex64:math-ocr:run", payload),
};

const texizeApi = {
  snippet: async (payload) => ipcRenderer.invoke("tex64:texize:snippet", payload),
  status: async () => ipcRenderer.invoke("tex64:texize:status"),
};
const onPreviewMessage = (type, handler) => {
  const listener = (_event, message) => { if (message?.type === type) handler(message.payload); };
  ipcRenderer.on("tex64:message", listener);
  return () => ipcRenderer.removeListener("tex64:message", listener);
};
const tdomApi = {
  start: async (engine) => ipcRenderer.invoke("tex64:tdom:start", engine),
  stop: async () => ipcRenderer.invoke("tex64:tdom:stop"),
  push: async (payload) => ipcRenderer.invoke("tex64:tdom:push", payload),
  edit: (payload) => ipcRenderer.invoke("tex64:tdom:edit", payload),
  focus: async (payload) => ipcRenderer.invoke("tex64:tdom:focus", payload),
  setWindowPreview: async (payload) => ipcRenderer.invoke("tex64:tdom:set-window-preview", payload),
  fallbackMath: (payload) => ipcRenderer.invoke("tex64:tdom:fallback-math", payload),
  onOpeningPaper: handler => onPreviewMessage("preview:openingPaper", handler),
  keptPaper: (payload) => ipcRenderer.invoke("tex64:tdom:kept-paper", payload),
  onInputsChanged: handler => onPreviewMessage("preview:inputsChanged", handler),
  onEngineExited: handler => onPreviewMessage("preview:engineExited", handler),
  inFront: (payload) => ipcRenderer.invoke("tex64:tdom:in-front", payload),
  supersedePdf: (id) => ipcRenderer.invoke("tex64:tdom:supersede-pdf", id),
  commandAvailable: (command) => ipcRenderer.invoke("tex64:tdom:command-available", command),
  compilePdf: (payload) => ipcRenderer.invoke("tex64:tdom:compile-pdf", payload),
  setUnbuiltWindow: (target) => ipcRenderer.invoke("tex64:tdom:set-unbuilt-window", target),
  showWindowPdf: (generation) => ipcRenderer.invoke("tex64:tdom:show-window-pdf", generation),
  replyWindowAnchor: async (payload) => ipcRenderer.invoke("tex64:tdom:reply-window-anchor", payload),
};
const aiApi = {
  complete: async (payload) => ipcRenderer.invoke("tex64:ai:complete", payload),
  quiesce: async () => ipcRenderer.invoke("tex64:agent:quiesce"),
};

const filesApi = {
  readText: async (payload) => ipcRenderer.invoke("tex64:files:read-text", payload),
  writeBase64: async (payload) => ipcRenderer.invoke("tex64:files:write-base64", payload),
};

const aiWebApi = {
  getConfig: async () => ipcRenderer.invoke("tex64:aiWeb:getConfig"),
  openExternal: async (url) => ipcRenderer.invoke("tex64:aiWeb:openExternal", { url }),
};

// LSP bridge: the renderer-side client speaks JSON-RPC through this; main relays
// it to/from texlab over stdio. `send` is one-way (the client matches replies by
// id itself); inbound messages and lifecycle status arrive via the listeners.
const lspMessageHandlers = new Set();
const lspStatusHandlers = new Set();

ipcRenderer.on("tex64:lsp:message", (_event, message) => {
  lspMessageHandlers.forEach((handler) => {
    try {
      handler(message);
    } catch (error) {
      console.error("tex64Lsp message handler error:", error);
    }
  });
});

ipcRenderer.on("tex64:lsp:status", (_event, status) => {
  lspStatusHandlers.forEach((handler) => {
    try {
      handler(status);
    } catch (error) {
      console.error("tex64Lsp status handler error:", error);
    }
  });
});

const spellApi = {
  check: async (words, locale = "en") => {
    try {
      return await ipcRenderer.invoke("tex64:spell:check", { words, locale });
    } catch {
      return [];
    }
  },
  suggest: async (word, locale = "en") => {
    try {
      return await ipcRenderer.invoke("tex64:spell:suggest", { word, locale });
    } catch {
      return [];
    }
  },
  add: async (word, locale = "en") => {
    try {
      return await ipcRenderer.invoke("tex64:spell:add", { word, locale });
    } catch {
      return false;
    }
  },
};

const lspApi = {
  send: (message) => ipcRenderer.send("tex64:lsp:send", message),
  onMessage: (handler) => {
    if (typeof handler !== "function") {
      return () => {};
    }
    lspMessageHandlers.add(handler);
    return () => {
      lspMessageHandlers.delete(handler);
    };
  },
  onStatus: (handler) => {
    if (typeof handler !== "function") {
      return () => {};
    }
    lspStatusHandlers.add(handler);
    return () => {
      lspStatusHandlers.delete(handler);
    };
  },
  getStatus: async () => {
    try {
      return await ipcRenderer.invoke("tex64:lsp:status");
    } catch {
      return { available: false, running: false };
    }
  },
};

// Integrated terminal bridge: `create` opens a pty session and returns its id;
// keystrokes/resize/kill are fire-and-forget by id; output and exit arrive on
// the dedicated listener channels.
const terminalDataHandlers = new Set();
const terminalExitHandlers = new Set();

ipcRenderer.on("tex64:terminal:data", (_event, message) => {
  terminalDataHandlers.forEach((handler) => {
    try {
      handler(message);
    } catch (error) {
      console.error("tex64Terminal data handler error:", error);
    }
  });
});

ipcRenderer.on("tex64:terminal:exit", (_event, message) => {
  terminalExitHandlers.forEach((handler) => {
    try {
      handler(message);
    } catch (error) {
      console.error("tex64Terminal exit handler error:", error);
    }
  });
});

const terminalApi = {
  openWindow: () => ipcRenderer.invoke("tex64:terminal:window"),
  create: async (options = {}) => {
    try {
      return await ipcRenderer.invoke("tex64:terminal:create", options);
    } catch (error) {
      return { error: error && error.message ? error.message : "terminal create failed" };
    }
  },
  write: (id, data) => ipcRenderer.send("tex64:terminal:write", { id, data }),
  resize: (id, cols, rows) => ipcRenderer.send("tex64:terminal:resize", { id, cols, rows }),
  kill: (id) => ipcRenderer.send("tex64:terminal:kill", { id }),
  setFocused: (focused) => ipcRenderer.send("tex64:terminal:focus", focused === true),
  onData: (handler) => {
    if (typeof handler !== "function") {
      return () => {};
    }
    terminalDataHandlers.add(handler);
    return () => {
      terminalDataHandlers.delete(handler);
    };
  },
  onExit: (handler) => {
    if (typeof handler !== "function") {
      return () => {};
    }
    terminalExitHandlers.add(handler);
    return () => {
      terminalExitHandlers.delete(handler);
    };
  },
};

// In-app billing: hosted Stripe Checkout opens in a hardened child window.
const billingApi = {
  checkout: async (plan) => {
    try {
      return await ipcRenderer.invoke("tex64:billing:checkout", { plan });
    } catch (error) {
      return { error: error && error.message ? error.message : "checkout failed" };
    }
  },
  openPortal: async () => {
    try {
      return await ipcRenderer.invoke("tex64:billing:portal");
    } catch (error) {
      return { error: error && error.message ? error.message : "portal failed" };
    }
  },
  onPortalClosed: (handler) => {
    if (typeof handler !== "function") {
      return () => {};
    }
    const listener = () => {
      try {
        handler();
      } catch (error) {
        console.error("tex64Billing portal handler error:", error);
      }
    };
    ipcRenderer.on("tex64:billing:portal-closed", listener);
    return () => {
      ipcRenderer.removeListener("tex64:billing:portal-closed", listener);
    };
  },
};

Object.defineProperty(bridgeApi, "postMessage", {
  get: () => postMessageHandler,
  set: (next) => {
    if (typeof next === "function") {
      postMessageHandler = next;
    }
  },
  enumerable: true,
});

contextBridge.exposeInMainWorld("tex64Bridge", bridgeApi);
contextBridge.exposeInMainWorld("tex64Capture", captureApi);
contextBridge.exposeInMainWorld("tex64MathOcr", mathOcrApi);
contextBridge.exposeInMainWorld("tex64Texize", texizeApi);
contextBridge.exposeInMainWorld("tex64Tdom", tdomApi);
contextBridge.exposeInMainWorld("tex64Ai", aiApi);
contextBridge.exposeInMainWorld("tex64Files", filesApi);
contextBridge.exposeInMainWorld("tex64AiWeb", aiWebApi);
contextBridge.exposeInMainWorld("tex64Lsp", lspApi);
contextBridge.exposeInMainWorld("tex64Spell", spellApi);
contextBridge.exposeInMainWorld("tex64Terminal", terminalApi);
contextBridge.exposeInMainWorld("tex64Billing", billingApi);

contextBridge.exposeInMainWorld("tex64History", {
  getIdentity: () => ({ ...historyIdentity }),
  call: async (action, payload = {}) => {
    const result = await ipcRenderer.invoke("tex64:history", action, { ...payload, ...historyIdentity, token: historyToken });
    if (result.ok && result.token) historyToken = result.token;
    if (result.ok && ["release", "ack"].includes(action)) historyToken = null;
    return result;
  },
  onChange: (handler) => {
    const listener = (_event, message) => {
      if (["updateWorkspace", "history:state", "git:state", "workspace:operation"].includes(message?.type)) handler(message);
    };
    ipcRenderer.on("tex64:message", listener);
    return () => ipcRenderer.removeListener("tex64:message", listener);
  },
});

contextBridge.exposeInMainWorld("tex64Prism", {
  call: (action, payload = {}) => ipcRenderer.invoke("tex64:prism", action, payload),
  // A dropped File's path on disk; Electron exposes it only here.
  pathForFile: (file) => {
    try { return webUtils.getPathForFile(file); } catch { return ""; }
  },
  onChange: (handler) => {
    const listener = (_event, message) => {
      if (message?.type === "prism:progress") handler(message.payload);
    };
    ipcRenderer.on("tex64:message", listener);
    return () => ipcRenderer.removeListener("tex64:message", listener);
  },
});

// Collaboration: actions go through invoke; Y.Doc sync / awareness bytes are
// one-way frames in both directions (the renderer and main each hold a Y.Doc).
const collabHandlers = new Set();
ipcRenderer.on("tex64:collab:message", (_event, message) => {
  collabHandlers.forEach((handler) => {
    try {
      handler(message);
    } catch (error) {
      console.error("tex64Collab handler error:", error);
    }
  });
});
contextBridge.exposeInMainWorld("tex64Collab", {
  call: (action, payload = {}) => ipcRenderer.invoke("tex64:collab", action, payload),
  onMessage: (handler) => {
    if (typeof handler !== "function") return () => {};
    collabHandlers.add(handler);
    return () => collabHandlers.delete(handler);
  },
  send: (docId, bytes, meta = {}) => ipcRenderer.send("tex64:collab:send", { docId, bytes, kind: meta.kind || "sync", sessionId: meta.sessionId, epoch: meta.epoch }),
});

contextBridge.exposeInMainWorld("tex64Snippets", {
  call: (action, payload = {}) => ipcRenderer.invoke("tex64:snippets", action, payload),
});

contextBridge.exposeInMainWorld("tex64WordCount", {
  count: (request = {}) => ipcRenderer.invoke("tex64:wordCount", request),
  documentFor: (path) => ipcRenderer.invoke("tex64:documentFor", { path }),
  buildTargetChoices: (path, remembered) => ipcRenderer.invoke("tex64:build:targetChoices", { path, remembered }),
});

contextBridge.exposeInMainWorld("tex64Zotero", {
  call: (action, payload = {}) => ipcRenderer.invoke("tex64:zotero", action, payload),
});

contextBridge.exposeInMainWorld("tex64Arxiv", {
  call: (action, payload = {}) => ipcRenderer.invoke("tex64:arxiv", action, payload),
});

contextBridge.exposeInMainWorld("tex64Git", {
  getIdentity: () => ({ ...historyIdentity }),
  call: async (action, payload = {}) => {
    const result = await ipcRenderer.invoke("tex64:git", action, { ...payload, ...historyIdentity, token: gitToken });
    if (result.ok && result.token) gitToken = result.token;
    if (result.ok && ["release", "ack"].includes(action)) gitToken = null;
    return result;
  },
  onChange: (handler) => {
    const listener = (_event, message) => {
      if (["updateWorkspace", "history:state", "git:state", "workspace:operation", "saveResult", "file:externalChange"].includes(message?.type)) handler(message);
    };
    ipcRenderer.on("tex64:message", listener);
    return () => ipcRenderer.removeListener("tex64:message", listener);
  },
});
