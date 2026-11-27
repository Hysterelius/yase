// Stand-in for @pierre/highlights in the Resolve conflict view: every line is one plain token.
// It keeps the WebAssembly highlighter and Shiki out of main.js. Colours come from Obsidian's CSS.
export function isSupportedLanguage() {
  return false;
}
export function codeToTokens(input) {
  const text = typeof input === "string" ? input : new TextDecoder().decode(input);
  const lines = text.split(/\r?\n/);
  let offset = 0;
  const tokens = lines.map((line) => {
    const t = [{ content: line, offset }];
    offset += line.length + 1;
    return t;
  });
  return { tokens, fg: "var(--text-normal)", bg: "var(--background-primary)" };
}
export class LiveTokenizer {
  constructor() {
    throw new Error("live highlighting is not available");
  }
}
export const tokenNames = [];
export function init() {}
export function createHighlighter() {
  return { codeToTokens };
}
export function codeToHtml() {
  throw new Error("not available");
}
