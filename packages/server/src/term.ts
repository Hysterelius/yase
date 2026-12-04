// Terminal output helpers, shared by the admin CLI and the yase CLI.

/** Strip control and bidi-override characters from text a client sent, so it can't move the cursor or reorder a terminal line. */
export function safeText(s: string): string {
  return s.replace(/[\u0000-\u0008\u000a-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "?");
}

export function setupLink(server: string, invite: string): string {
  return `obsidian://yase-setup?server=${encodeURIComponent(server)}&invite=${invite}`;
}
