/** What the web's code expects of a browser and a host's sandbox refuses.
 *  Imported before anything else. */
import { openLink } from "./host";

function memoryStorage(): Storage {
  const items = new Map<string, string>();
  return {
    get length() {
      return items.size;
    },
    clear: () => items.clear(),
    getItem: (key) => items.get(key) ?? null,
    key: (index) => [...items.keys()][index] ?? null,
    removeItem: (key) => void items.delete(key),
    setItem: (key, value) => void items.set(key, String(value)),
  };
}

for (const name of ["localStorage", "sessionStorage"] as const) {
  try {
    void window[name].length;
  } catch {
    // A page with no origin may not touch storage.
    Object.defineProperty(window, name, { value: memoryStorage() });
  }
}

window.open = (url) => {
  if (url) openLink(String(url));
  return null;
};

const { clipboard } = navigator;
Object.defineProperty(navigator, "clipboard", {
  value: {
    writeText: async (text: string) => {
      try {
        await clipboard.writeText(text);
      } catch {
        copyWithCommand(text);
      }
    },
  },
});

/** The clipboard API needs a permission that not every host grants. */
function copyWithCommand(text: string): void {
  const onCopy = (event: ClipboardEvent) => {
    event.stopPropagation();
    event.preventDefault();
    event.clipboardData?.setData("text/plain", text);
  };
  document.addEventListener("copy", onCopy, { capture: true, once: true });
  document.execCommand("copy");
}
