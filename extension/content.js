// Runs at document_start in every page. Records page errors from load; console capture and dialog
// handling only start when Claude asks (wrapping console would make DevTools show this file as the source).
if (typeof __foxglove === "undefined") {
  const logs = [];
  const fmt = (a) => {
    try {
      return typeof a === "string" ? a : a instanceof Error ? `${a.name}: ${a.message}` : JSON.stringify(a) ?? String(a);
    } catch {
      return String(a);
    }
  };
  const push = (level, text) => {
    logs.push({ t: Date.now(), level, text: String(text).slice(0, 2000) });
    if (logs.length > 500) logs.shift();
  };

  addEventListener("error", (e) =>
    push("error", e.message ? `${e.message} (${e.filename}:${e.lineno})` : `Failed to load <${e.target?.tagName?.toLowerCase()}> ${e.target?.src || e.target?.href || ""}`), true);
  addEventListener("unhandledrejection", (e) => push("error", `Unhandled rejection: ${fmt(e.reason)}`));

  let consoleOn = false;
  // Content-script globals persist per page, so later executeScript calls can reach this.
  window.__foxglove = {
    take(clear) {
      const copy = logs.slice();
      if (clear) logs.length = 0;
      return copy;
    },
    startConsole() {
      if (consoleOn) return;
      consoleOn = true;
      const c = window.wrappedJSObject.console;
      for (const level of ["log", "info", "warn", "error", "debug"]) {
        const orig = c[level];
        exportFunction(function (...args) {
          push(level, args.map(fmt).join(" "));
          return orig.apply(c, args);
        }, c, { defineAs: level });
      }
    },
    handleDialogs(accept, promptText) {
      const w = window.wrappedJSObject;
      exportFunction((msg) => push("dialog", `alert: ${msg}`), w, { defineAs: "alert" });
      exportFunction((msg) => (push("dialog", `confirm: ${msg} -> ${accept}`), accept), w, { defineAs: "confirm" });
      exportFunction((msg) => (push("dialog", `prompt: ${msg} -> ${accept ? promptText : null}`), accept ? promptText : null), w, { defineAs: "prompt" });
      return `Dialogs on this page will be answered automatically (accept=${accept}) until it navigates. See them with read_console.`;
    },
  };
}
