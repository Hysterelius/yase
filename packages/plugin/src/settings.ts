// The four settings. Three live in data.json. The passphrase never does: it unlocks the master
// key, and the master key goes to Obsidian secret storage.

export interface Settings {
  serverUrl: string;
  deviceToken: string;
  /** Minutes between syncs. 0 turns the interval off. */
  intervalMinutes: number;
}

export const DEFAULT_SETTINGS: Settings = { serverUrl: "", deviceToken: "", intervalMinutes: 5 };

/** Keep only the known keys with the right types. Anything else in data.json is dropped. */
export function cleanSettings(raw: unknown): Settings {
  const r = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
  const url = typeof r.serverUrl === "string" ? r.serverUrl.trim() : "";
  const token = typeof r.deviceToken === "string" ? r.deviceToken.trim() : "";
  const n = typeof r.intervalMinutes === "number" ? r.intervalMinutes : Number(r.intervalMinutes);
  return {
    serverUrl: url.replace(/\/+$/, ""),
    deviceToken: token,
    intervalMinutes: Number.isFinite(n) && n >= 0 ? Math.min(Math.round(n), 24 * 60) : DEFAULT_SETTINGS.intervalMinutes,
  };
}

/** The server URL must be http(s). Plain http only for localhost and private networks is the user's call. */
export function serverUrlProblem(url: string): string | null {
  if (!url) return "Enter the server URL.";
  try {
    const u = new URL(url);
    if (u.protocol !== "https:" && u.protocol !== "http:") return "The server URL must start with https://";
    return null;
  } catch {
    return "That is not a valid URL.";
  }
}

export const isConfigured = (s: Settings) => s.serverUrl !== "" && s.deviceToken !== "" && serverUrlProblem(s.serverUrl) === null;
