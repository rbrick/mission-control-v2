(() => {
  const action = (name) => window.location.assign(`https://discovery-window.invalid/${name}`);
  const CONTROLS = __WINDOW_CONTROLS__;

  // What the app's Settings page sees of the desktop shell. The state arrives from Rust once each
  // page loads (and after every change), then a "discovery-desktop" event tells the page.
  window.discoveryDesktop = {
    state: null,
    setAutoUpdate: (on) => action(on ? "updates/auto-on" : "updates/auto-off"),
    checkForUpdates: () => action("updates/check"),
  };
  window.__discoveryDesktopState = (state) => {
    window.discoveryDesktop.state = state;
    window.dispatchEvent(new CustomEvent("discovery-desktop", { detail: state }));
  };

  const BUTTON_HTML = {
    minimize: `<button data-action="minimize" aria-label="Minimize" title="Minimize">
          <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 8h10"/></svg>
        </button>`,
    maximize: `<button data-action="maximize" aria-label="Maximize or restore" title="Maximize or restore">
          <svg viewBox="0 0 16 16" aria-hidden="true"><rect x="3.5" y="3.5" width="9" height="9" rx=".5"/></svg>
        </button>`,
    close: `<button data-action="close" aria-label="Close" title="Close">
          <svg viewBox="0 0 16 16" aria-hidden="true"><path d="m4 4 8 8m0-8-8 8"/></svg>
        </button>`,
    connection: `<button data-action="connection" aria-label="Connection and phone links" title="Connection and phone links">
          <svg viewBox="0 0 16 16" aria-hidden="true"><path d="m6 10 4-4m-3-1 2-2a3 3 0 0 1 4 4l-2 2m-2 2-2 2a3 3 0 0 1-4-4l2-2"/></svg>
        </button>`,
  };

  function mount() {
    const layout = document.createElement("style");
    layout.textContent =
      "html body { box-sizing: border-box; border: 1px solid #27272a; border-top: 36px solid transparent; }";
    document.head.append(layout);

    const leftControls = (CONTROLS.left || []).map((name) => BUTTON_HTML[name] || "").join("");
    const rightControls = (CONTROLS.right || []).map((name) => BUTTON_HTML[name] || "").join("");
    const controlsOnLeft = (CONTROLS.left || []).length > 0 && (CONTROLS.right || []).length === 0;

    const chrome = document.createElement("div");
    chrome.style.cssText = "position:fixed;top:0;left:0;right:0;height:0;z-index:2147483647;pointer-events:none";
    const shadow = chrome.attachShadow({ mode: "closed" });
    shadow.innerHTML = `
      <style>
        :host { font: 500 12px system-ui, sans-serif; color: #e4e4e7; }
        header { position: fixed; top: 0; left: 0; right: 0; height: 36px; box-sizing: border-box;
          background: #111114; border: 1px solid #27272a;
          display: flex; align-items: stretch; user-select: none; pointer-events: auto; }
        .drag { display: flex; align-items: center; gap: 8px; flex: 1; min-width: 0; padding-inline: 12px; }
        .logo svg { display: block; width: 20px; height: 20px; stroke: none; }
        button { appearance: none; padding: 0; border: 0; background: none; color: inherit;
          width: 42px; display: grid; place-items: center; cursor: pointer; }
        button:hover { background: #27272a; }
        button:focus-visible { outline: 2px solid #818cf8; outline-offset: -3px; }
        button[data-action=close]:hover { background: #be123c; color: white; }
        svg { width: 14px; height: 14px; fill: none; stroke: currentColor;
          stroke-width: 1.5; stroke-linecap: round; stroke-linejoin: round; }
        .resize { position: fixed; pointer-events: auto; touch-action: none; }
        .n, .s { height: 4px; left: 8px; right: 8px; cursor: ns-resize; }
        .e, .w { width: 4px; top: 8px; bottom: 8px; cursor: ew-resize; }
        .n, .ne, .nw { top: 0; }
        .s, .se, .sw { bottom: 0; }
        .e, .ne, .se { right: 0; }
        .w, .nw, .sw { left: 0; }
        .ne, .nw, .se, .sw { width: 8px; height: 8px; }
        .ne, .sw { cursor: nesw-resize; }
        .nw, .se { cursor: nwse-resize; }
      </style>
      <header aria-label="Discovery window">
        ${leftControls}
        <div class="drag"><span class="logo" aria-hidden="true">__TELESCOPE_MARK__</span>Discovery</div>
        ${controlsOnLeft ? BUTTON_HTML.connection : BUTTON_HTML.connection + rightControls}
      </header>`;
    // Size the mark with attributes too, so it stays small even if a CSP blocks the styles above.
    const mark = shadow.querySelector(".logo svg");
    if (mark) {
      mark.setAttribute("width", "20");
      mark.setAttribute("height", "20");
    }
    shadow.querySelector(".drag").addEventListener("mousedown", (event) => {
      if (event.button !== 0) return;
      event.preventDefault();
      action(event.detail === 2 ? "maximize" : "drag");
    });
    for (const button of shadow.querySelectorAll("button")) {
      button.addEventListener("click", () => action(button.dataset.action));
    }
    for (const direction of ["n", "ne", "e", "se", "s", "sw", "w", "nw"]) {
      const grip = document.createElement("div");
      grip.className = `resize ${direction}`;
      grip.addEventListener("mousedown", (event) => {
        if (event.button !== 0) return;
        event.preventDefault();
        action(`resize-${direction}`);
      });
      shadow.append(grip);
    }
    document.body.prepend(chrome);
  }

  document.addEventListener("keydown", (event) => {
    if (event.key === "F12") {
      event.preventDefault();
      action("devtools");
      return;
    }
    const key = event.key.toLowerCase();
    if (event.metaKey && event.altKey && !event.ctrlKey && !event.shiftKey && key === "i") {
      event.preventDefault();
      action("devtools");
      return;
    }
    if ((!event.metaKey && !event.ctrlKey) || event.altKey) return;
    if (event.shiftKey && key === "i") {
      event.preventDefault();
      action("devtools");
    } else if (event.shiftKey && key === "l") {
      event.preventDefault();
      action("connection");
    } else if (!event.shiftKey && key === "r") {
      event.preventDefault();
      action("reload");
    } else if (!event.shiftKey && key === "q") {
      event.preventDefault();
      action("quit");
    }
  });
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", mount, { once: true });
  else mount();
})();
