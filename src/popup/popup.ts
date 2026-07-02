import { fireAndForget } from "../lib/async";
import type { StatusResponse } from "../lib/messages";
import { loadSettings, saveSettings } from "../lib/settings";

function element<T extends HTMLElement>(id: string): T {
  const found = document.getElementById(id);
  if (!found) {
    throw new Error(`missing element #${id}`);
  }
  return found as T;
}

const dot = element<HTMLSpanElement>("dot");
const statusLine = element<HTMLParagraphElement>("status-line");
const enabledInput = element<HTMLInputElement>("enabled");
const blockInput = element<HTMLInputElement>("block");
const count = element<HTMLElement>("count");

async function refreshStatus(): Promise<void> {
  const response = (await chrome.runtime
    .sendMessage({ target: "background", kind: "status" })
    .catch(() => null)) as StatusResponse | null;

  if (!response?.ok) {
    dot.dataset.state = "error";
    statusLine.textContent = "Couldn't reach the model host.";
    return;
  }

  count.textContent = String(response.protectedCount);
  switch (response.model) {
    case "ready":
      dot.dataset.state = "ready";
      statusLine.textContent = `Model ready · ${
        response.device === "webgpu" ? "WebGPU" : "WASM"
      }`;
      break;
    case "loading":
      dot.dataset.state = "loading";
      statusLine.textContent = "Downloading and loading the model…";
      break;
    case "error":
      dot.dataset.state = "error";
      statusLine.textContent =
        "Model failed to load. Structured PII heuristics still apply.";
      break;
    default:
      dot.dataset.state = "loading";
      statusLine.textContent = "Model not loaded yet.";
  }
}

async function init(): Promise<void> {
  const settings = await loadSettings();
  enabledInput.checked = settings.enabled;
  blockInput.checked = settings.blockOnFailure;

  const persist = () => {
    fireAndForget(
      saveSettings({
        enabled: enabledInput.checked,
        blockOnFailure: blockInput.checked,
      })
    );
  };
  enabledInput.addEventListener("change", persist);
  blockInput.addEventListener("change", persist);

  await refreshStatus();
  setInterval(() => {
    fireAndForget(refreshStatus());
  }, 1500);
}

fireAndForget(init());
