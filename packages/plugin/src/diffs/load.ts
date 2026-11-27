// Runs the embedded diff library the first time the Resolve conflict view needs it.
// Obsidian installs only main.js, manifest.json and styles.css, so the library ships inside
// main.js as a string. Keeping it a string means it costs nothing until the view opens.

declare const __YASE_DIFFS__: string;

export interface DiffsFileContents {
  name: string;
  contents: string;
  lang?: string;
}

export interface DiffsFileDiff {
  render(p: { oldFile: DiffsFileContents; newFile: DiffsFileContents; containerWrapper: HTMLElement }): unknown;
  cleanUp(): void;
}

export interface DiffsModule {
  FileDiff: new (options: Record<string, unknown>) => DiffsFileDiff;
  registerCustomTheme(name: string, loader: () => Promise<unknown>, type: "zed"): void;
}

let loaded: DiffsModule | null | undefined;
export const THEME = "yase-obsidian";

/** The library, or null if it is not embedded or fails to start. */
export function loadDiffs(source: string | undefined = typeof __YASE_DIFFS__ === "string" ? __YASE_DIFFS__ : undefined): DiffsModule | null {
  if (loaded !== undefined) return loaded;
  if (!source) return (loaded = null);
  try {
    const mod = new Function(`${source}\n;return YaseDiffs;`)() as DiffsModule;
    // Colours come from Obsidian's own CSS variables, so the view follows the theme.
    mod.registerCustomTheme(THEME, async () => ({
      name: THEME,
      appearance: document.body.classList.contains("theme-dark") ? "dark" : "light",
      style: { background: "#00000000", text: "#808080" },
    }), "zed");
    loaded = mod;
  } catch (e) {
    console.error("yase: the diff view could not start", e);
    loaded = null;
  }
  return loaded;
}

export function diffOptions(): Record<string, unknown> {
  return {
    theme: THEME,
    preferredHighlighter: "highlights",
    diffStyle: "split",
    overflow: "wrap",
    disableFileHeader: true,
    unsafeCSS: ":host{--diffs-font-family:var(--font-monospace);--diffs-bg:var(--background-primary);--diffs-fg:var(--text-normal);--diffs-addition-base:var(--color-green);--diffs-deletion-base:var(--color-red);}",
  };
}
