/**
 * App protocol negotiation inside the encrypted channel (PROTOCOL.md section 4c).
 *
 * The handshake stays v1 and says nothing about apps. After auth (or pairing), a client may send
 *   {"t":"hub.hello","id","apps":{"<appId>":[min,max]},"features":["..."],"client":{"name","version"}}
 * and the hub answers
 *   {"t":"hub.welcome","id","hub":{"version","features"},"app","proto","features","scopes","policy":{"routes"}}
 * with the highest app protocol version both sides speak. Wristline watches that never send
 * hub.hello are Wristline protocol 1, as before.
 */
import type { AppDefinition, Route } from "./apps.js";

/** Version of the hub core messages (hub.*, device.*, revoke). Additive changes only. */
export const HUB_VERSION = 1;
/** What this hub core supports, announced in hub.welcome. */
export const HUB_FEATURES: readonly string[] = ["scopes", "revoke", "qr-pair", "negotiation"];

export interface Negotiated {
  app: string;
  proto: number;
  features: string[];
  client: { name: string; version: string } | null;
}

export type HelloResult =
  | { ok: true; negotiated: Negotiated; welcome: Record<string, unknown> }
  | { ok: false; code: "bad_request" | "wrong_app" | "version_mismatch"; message: string; detail?: Record<string, unknown>; close: boolean; forget: boolean };

function range(v: unknown): [number, number] | null {
  if (!Array.isArray(v) || v.length !== 2) return null;
  const [a, b] = v;
  if (!Number.isInteger(a) || !Number.isInteger(b) || a < 1 || b < a || b > 1_000_000) return null;
  return [a, b];
}

const clean = (v: unknown, max: number): string => (typeof v === "string" ? v.replace(/[\u0000-\u001f]/g, "").slice(0, max) : "");

/**
 * Decides the answer to a hub.hello from a device of [def] (its record's app) holding [scopes].
 * Pure: the caller sends, closes, or forgets the device.
 */
export function negotiate(def: AppDefinition, scopes: string[], routes: Route[], msg: Record<string, unknown>): HelloResult {
  const apps = msg.apps;
  if (!apps || typeof apps !== "object" || Array.isArray(apps) || !Object.keys(apps).length || Object.keys(apps).length > 16) {
    return { ok: false, code: "bad_request", message: "hub.hello needs apps: {appId: [min, max]}", close: false, forget: false };
  }
  const offered = (apps as Record<string, unknown>)[def.id];
  if (offered === undefined) {
    // The credential was issued to another app: someone moved it. Forget it (PROTOCOL.md 4c).
    return { ok: false, code: "wrong_app", message: "This device was paired for a different app. Pair again.", close: true, forget: true };
  }
  const client = range(offered);
  if (!client) return { ok: false, code: "bad_request", message: `apps.${def.id} must be [min, max]`, close: false, forget: false };
  const [hubMin, hubMax] = def.proto;
  const proto = Math.min(client[1], hubMax);
  if (proto < Math.max(client[0], hubMin)) {
    const older = client[1] < hubMin;
    return {
      ok: false,
      code: "version_mismatch",
      message: older ? "This app is too old for this Mac. Update the app." : "This Mac's hub is too old for this app. Update Wristline on the Mac.",
      detail: { app: def.id, hub: def.proto, client },
      close: true,
      forget: false,
    };
  }
  const wanted = Array.isArray(msg.features) ? msg.features.filter((f): f is string => typeof f === "string").slice(0, 64) : [];
  const features = (def.features ?? []).filter((f) => wanted.includes(f));
  const c = msg.client && typeof msg.client === "object" ? (msg.client as Record<string, unknown>) : null;
  const negotiated: Negotiated = {
    app: def.id,
    proto,
    features,
    client: c ? { name: clean(c.name, 60), version: clean(c.version, 30) } : null,
  };
  return {
    ok: true,
    negotiated,
    welcome: {
      t: "hub.welcome",
      hub: { version: HUB_VERSION, features: [...HUB_FEATURES] },
      app: def.id,
      proto,
      features,
      scopes: [...scopes],
      policy: { routes },
    },
  };
}

/** Wristline watches that never send hub.hello. */
export function implicitWristline(): Negotiated {
  return { app: "wristline", proto: 1, features: [], client: null };
}
