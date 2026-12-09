const invoke = window.__TAURI__.core.invoke;
const $ = (id) => document.getElementById(id);

function showError(message) {
  $("error").textContent = message || "";
  $("error").hidden = !message;
}

async function render() {
  const state = await invoke("launcher_state");
  showError(state.error);
  const hosting = state.connection.mode === "host" && !state.starting && state.appUrl;
  $("starting").hidden = !state.starting;
  $("hosting").hidden = !hosting;
  $("choose").hidden = state.starting;
  $("title").textContent = hosting ? "Change where it runs" : "Where does Mission Control run?";
  $("links").replaceChildren(
    ...state.links.map((link) => {
      const row = document.createElement("div");
      row.className = "link";
      row.innerHTML = '<span class="label"></span><code></code><button>Copy</button>';
      row.querySelector(".label").textContent = link.label;
      row.querySelector("code").textContent = link.url;
      row.querySelector("button").onclick = async (e) => {
        await navigator.clipboard.writeText(link.url);
        e.target.textContent = "Copied";
      };
      return row;
    }),
  );
  if (state.links.length === 0 && hosting) {
    $("links").textContent = "No network address found; only this computer can open it.";
  }
  if (state.starting) setTimeout(render, 500);
}

$("host").onclick = async () => {
  showError("");
  $("host").disabled = true;
  const poll = setInterval(render, 400);
  try {
    await invoke("host_here");
  } finally {
    clearInterval(poll);
    $("host").disabled = false;
    render();
  }
};
$("connect").onclick = async () => {
  showError("");
  try {
    await invoke("connect_to", { link: $("link").value });
  } catch (e) {
    showError(String(e));
  }
};
$("link").onkeydown = (e) => {
  if (e.key === "Enter") $("connect").click();
};
$("open").onclick = () => invoke("open_app").catch((e) => showError(String(e)));
render();
