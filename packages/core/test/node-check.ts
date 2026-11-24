// Fails if packages/core uses Node-only APIs. Core must run inside Obsidian mobile.
import { Glob } from "bun";

const banned: [RegExp, string][] = [
  [/from\s+["'](node:|fs|path|crypto|os|buffer|child_process|stream)["']/, "Node module import"],
  [/require\(/, "require()"],
  [/\bBuffer\b/, "Buffer"],
  [/\bprocess\./, "process"],
  [/\b__dirname\b|\b__filename\b/, "__dirname"],
  [/\bBun\./, "Bun API"],
];

export async function findViolations(root = "packages/core/src"): Promise<string[]> {
  const out: string[] = [];
  for await (const file of new Glob("**/*.ts").scan(root)) {
    const lines = (await Bun.file(`${root}/${file}`).text()).split("\n");
    lines.forEach((line, i) => {
      if (line.trim().startsWith("//")) return;
      for (const [re, what] of banned) if (re.test(line)) out.push(`${root}/${file}:${i + 1}: ${what}`);
    });
  }
  return out;
}

