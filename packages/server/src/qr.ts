// Terminal QR codes. Kept apart so the server only loads the QR library when it prints an invite.

import qrcode from "qrcode-generator";

/** ANSI QR code: black modules on a white background, two rows per text line. */
export function terminalQr(text: string): string {
  const q = qrcode(0, "M");
  q.addData(text);
  q.make();
  const n = q.getModuleCount();
  const dark = (r: number, c: number) => r >= 0 && c >= 0 && r < n && c < n && q.isDark(r, c);
  const lines: string[] = [];
  for (let r = -2; r < n + 2; r += 2) {
    let line = "\x1b[47m\x1b[30m";
    for (let c = -2; c < n + 2; c++) line += dark(r, c) ? (dark(r + 1, c) ? "█" : "▀") : dark(r + 1, c) ? "▄" : " ";
    lines.push(line + "\x1b[0m");
  }
  return lines.join("\n");
}
