/**
 * QR pairing for devices with a camera (PROTOCOL.md section 2b).
 *
 * `wristline pair --app <id>` (or `--qr`) shows a QR code holding a 128-bit one-time secret. The
 * client uses its ASCII text as the pairing secret S in the unchanged v1 handshake, in place of
 * the 8-digit code, so the hub can check the confirm by itself and offline guessing is out of
 * reach. The QR never names the app: the client already knows which app it is.
 *
 *   wristline://pair?v=1&id=<bridgeId>&addr=<host:port>[,<host:port>...]&s=<secret>&exp=<unix seconds>
 *
 * secret = base64url(16 random bytes), 22 characters, no padding.
 */
import crypto from "node:crypto";
import os from "node:os";

export const QR_SECRET_BYTES = 16;

export function newQrSecret(): string {
  return crypto.randomBytes(QR_SECRET_BYTES).toString("base64url");
}

/** True if [s] looks like a QR secret (22 base64url chars). */
export function isQrSecret(s: unknown): s is string {
  return typeof s === "string" && /^[A-Za-z0-9_-]{22}$/.test(s);
}

/** Non-internal IPv4 addresses of this Mac (LAN first), as host:port. */
export function lanAddresses(port: number, ifaces = os.networkInterfaces()): string[] {
  const out: string[] = [];
  for (const list of Object.values(ifaces)) {
    for (const a of list ?? []) {
      if (a.family !== "IPv4" || a.internal) continue;
      out.push(`${a.address}:${port}`);
    }
  }
  const rank = (hp: string) => (/^(192\.168|10\.|172\.(1[6-9]|2\d|3[01]))/.test(hp) ? 0 : /^100\./.test(hp) ? 1 : 2);
  return out.sort((x, y) => rank(x) - rank(y)).slice(0, 4);
}

export function pairingUri(o: { bridgeId: string; addrs: string[]; secret: string; expiresAt: number }): string {
  const q = new URLSearchParams({ v: "1", id: o.bridgeId, addr: o.addrs.join(","), s: o.secret, exp: String(Math.floor(o.expiresAt / 1000)) });
  return `wristline://pair?${q.toString()}`;
}

/** Renders [text] as a terminal QR code if the optional `uqr` package is installed, else null. */
export async function renderQr(text: string): Promise<string | null> {
  try {
    const mod: { renderUnicodeCompact: (t: string, o?: Record<string, unknown>) => string } = await import("uqr" as string);
    return mod.renderUnicodeCompact(text, { border: 2 });
  } catch {
    return null;
  }
}
