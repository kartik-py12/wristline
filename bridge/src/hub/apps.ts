/**
 * Apps on the hub, and the scope check every message goes through.
 *
 * Every paired device belongs to exactly one app and holds a set of that app's scopes. A message
 * type reaches a device (outbound) or the hub (inbound) only if:
 *   - it is a core hub message every authenticated device may use (ping, ack, error, ...), or
 *   - the device's app declares the type in that direction, AND one of the device's scopes lists a
 *     pattern that matches the type.
 *
 * Patterns are exact types ("permission.respond") or prefixes ending in "*" ("stt.*", "notes.ask*").
 * The built-in Wristline app is defined here; other apps register the same shape (docs/HUB-WORKER-API.md).
 */
import type { PairedDevice } from "../state.js";

export type Route = "lan" | "relay";

export interface AppDefinition {
  /** Lower-case id, e.g. "wristline". Never sent in plaintext or in mDNS. */
  id: string;
  /** App protocol versions this side speaks, inclusive [min, max]. */
  proto: [number, number];
  /** Message type patterns devices may send to the hub for this app. */
  inbound: string[];
  /** Message type patterns the hub may send to this app's devices. */
  outbound: string[];
  /** scope name -> message type patterns it allows (both directions). */
  scopes: Record<string, string[]>;
  /** Scopes granted when the user pairs a device for this app. Defaults to every scope. */
  defaultScopes?: string[];
  /** Routes a device of this app may use: `default` always, `optIn` once the owner turns it on. */
  routes: { default: Route[]; optIn: Route[] };
  /** Shared hub services this app uses: "stt" and "tts", the hub's Deepgram proxy. */
  services?: string[];
  /** Feature flags this side of the app supports (negotiated in hub.welcome). */
  features?: string[];
}

/** Core messages any authenticated device may send, whatever its app or scopes. */
export const CORE_INBOUND: ReadonlySet<string> = new Set(["ping", "device.unpair", "hub.hello"]);
/** Core messages the hub may send to any authenticated device. */
export const CORE_OUTBOUND: ReadonlySet<string> = new Set(["pong", "ack", "error", "paired", "device.unpaired", "hub.welcome"]);
/** The relay address announcement: core, but only for devices whose app may use the relay. */
export const RELAY_INFO = "relay";

export const WRISTLINE_APP_ID = "wristline";

/** Scopes of the built-in Wristline app (PROTOCOL.md section 4 lists every type). */
export const WRISTLINE_SCOPES: Record<string, string[]> = {
  "sessions.read": [
    "sessions.list",
    "sessions",
    "session.subscribe",
    "session.unsubscribe",
    "session.snapshot",
    "session.event",
    "session.updated",
    "session.removed",
    "session.insight",
    "session.history",
    "projects.list",
    "projects",
  ],
  "sessions.control": ["prompt.send", "session.interrupt", "session.create"],
  "permissions.answer": ["permission.respond", "permission.request", "permission.resolved"],
  "accounts.read": ["accounts.list", "accounts", "accounts.updated", "account.alert"],
  "accounts.switch": ["account.switch"],
  "voice.stt": ["stt.*"],
};

export const WRISTLINE_APP: AppDefinition = {
  id: WRISTLINE_APP_ID,
  proto: [1, 1],
  inbound: [
    "sessions.list",
    "session.subscribe",
    "session.unsubscribe",
    "session.insight",
    "session.history",
    "projects.list",
    "session.create",
    "prompt.send",
    "session.interrupt",
    "permission.respond",
    "accounts.list",
    "account.switch",
    "stt.start",
    "stt.audio",
    "stt.stop",
  ],
  outbound: [
    "sessions",
    "session.snapshot",
    "session.event",
    "session.updated",
    "session.removed",
    "session.insight",
    "session.history",
    "projects",
    "permission.request",
    "permission.resolved",
    "accounts",
    "accounts.updated",
    "account.alert",
    "stt.result",
    "stt.end",
  ],
  scopes: WRISTLINE_SCOPES,
  routes: { default: ["lan", "relay"], optIn: [] },
  services: ["stt"],
  features: [],
};

/** Every Wristline scope: what a watch paired before scopes existed keeps. */
export const WRISTLINE_DEFAULT_SCOPES: readonly string[] = Object.keys(WRISTLINE_SCOPES);

/** True if [type] matches [pattern]: exact, or a prefix when the pattern ends in "*". */
export function typeMatches(pattern: string, type: string): boolean {
  return pattern.endsWith("*") ? type.startsWith(pattern.slice(0, -1)) : pattern === type;
}

export function matchesAny(patterns: readonly string[], type: string): boolean {
  return patterns.some((p) => typeMatches(p, type));
}

const ID_RE = /^[a-z][a-z0-9-]{1,31}$/;
const TYPE_PATTERN_RE = /^[a-z][a-zA-Z0-9]*(\.[a-zA-Z0-9]+)*(\.?\*)?$/;
const SCOPE_RE = /^[a-z][a-zA-Z0-9]*(\.[a-zA-Z0-9]+)*$/;
/** Types and namespaces an app can never claim: they belong to the hub core. */
const RESERVED_TYPES = ["ping", "pong", "ack", "error", "paired", "relay", "revoke", "revoked", "hello", "confirm"];
const RESERVED_PREFIXES = ["hub.", "device."];

/** True if pattern [p] could match an exact [types] entry or anything under one of [prefixes]. */
function overlaps(p: string, types: readonly string[], prefixes: readonly string[]): boolean {
  if (types.some((t) => typeMatches(p, t))) return true;
  const stem = p.endsWith("*") ? p.slice(0, -1) : p;
  return prefixes.some((r) => stem.startsWith(r) || (p.endsWith("*") && r.startsWith(stem)));
}

function reservedPattern(p: string): boolean {
  return overlaps(p, RESERVED_TYPES, RESERVED_PREFIXES);
}

/**
 * Wristline's namespaces: the first segment of every Wristline message type ("session", "sessions",
 * "permission", ...), as a bare type and as a prefix. Only the built-in app may use them, so a type in
 * them always means Wristline and can only ever reach Wristline devices. Shared hub services ("stt")
 * are left out: any app that lists the service may use their types.
 */
const WRISTLINE_NAMESPACES: readonly string[] = [
  ...new Set(
    [...WRISTLINE_APP.inbound, ...WRISTLINE_APP.outbound]
      .map((t) => t.split(".")[0].replace(/\*$/, ""))
      .filter((seg) => !(WRISTLINE_APP.services ?? []).includes(seg)),
  ),
];
const WRISTLINE_PREFIXES: readonly string[] = WRISTLINE_NAMESPACES.map((n) => `${n}.`);

function wristlinePattern(p: string): boolean {
  return overlaps(p, WRISTLINE_NAMESPACES, WRISTLINE_PREFIXES);
}

/** Why [p] can't appear in [def]'s patterns, or null. */
function patternProblem(p: string, appId: string): string | null {
  if (reservedPattern(p)) return `${p} is reserved for the hub`;
  if (appId !== WRISTLINE_APP_ID && wristlinePattern(p)) return `${p} is reserved for Wristline`;
  return null;
}

/** Returns null if [def] is a valid app definition, otherwise a reason. */
export function validateAppDefinition(def: unknown): string | null {
  if (!def || typeof def !== "object") return "app definition must be an object";
  const d = def as Partial<AppDefinition>;
  if (typeof d.id !== "string" || !ID_RE.test(d.id)) return "app id must be 2-32 chars: a-z, 0-9, -";
  if (!Array.isArray(d.proto) || d.proto.length !== 2 || !d.proto.every((n) => Number.isInteger(n) && n >= 1) || d.proto[0] > d.proto[1])
    return "proto must be [min, max] with 1 <= min <= max";
  for (const key of ["inbound", "outbound"] as const) {
    const list = d[key];
    if (!Array.isArray(list) || list.length > 200) return `${key} must be a list of message type patterns`;
    for (const p of list) {
      if (typeof p !== "string" || !TYPE_PATTERN_RE.test(p) || p === "*") return `${key}: bad pattern ${String(p).slice(0, 40)}`;
      const why = patternProblem(p, d.id);
      if (why) return `${key}: ${why}`;
    }
  }
  if (!d.scopes || typeof d.scopes !== "object" || Array.isArray(d.scopes)) return "scopes must map scope names to patterns";
  const scopeNames = Object.keys(d.scopes);
  if (!scopeNames.length || scopeNames.length > 50) return "an app needs 1-50 scopes";
  for (const s of scopeNames) {
    if (!SCOPE_RE.test(s)) return `bad scope name ${s.slice(0, 40)}`;
    const pats = d.scopes[s];
    if (!Array.isArray(pats) || !pats.length) return `scope ${s} needs at least one pattern`;
    for (const p of pats) {
      if (typeof p !== "string" || !TYPE_PATTERN_RE.test(p) || p === "*") return `scope ${s}: bad pattern ${String(p).slice(0, 40)}`;
      if (d.id !== WRISTLINE_APP_ID && wristlinePattern(p)) return `scope ${s}: ${p} is reserved for Wristline`;
    }
  }
  if (d.defaultScopes !== undefined) {
    if (!Array.isArray(d.defaultScopes) || d.defaultScopes.some((s) => typeof s !== "string" || !scopeNames.includes(s)))
      return "defaultScopes must name scopes the app defines";
  }
  const r = d.routes;
  const okRoutes = (x: unknown) => Array.isArray(x) && x.every((v) => v === "lan" || v === "relay");
  if (!r || !okRoutes(r.default) || !okRoutes(r.optIn)) return 'routes must be {default: ("lan"|"relay")[], optIn: [...]}';
  if (d.services !== undefined && (!Array.isArray(d.services) || d.services.some((s) => s !== "stt" && s !== "tts")))
    return 'services may only list "stt" and "tts"';
  if (d.features !== undefined && (!Array.isArray(d.features) || d.features.some((f) => typeof f !== "string" || f.length > 40)))
    return "features must be short strings";
  return null;
}

export type Gate = { ok: true } | { ok: false; code: "forbidden" | "unknown_type" | "unknown_app"; message: string };

type DeviceLike = Pick<PairedDevice, "app" | "scopes"> | null | undefined;

/**
 * The registry of apps the hub knows. The built-in Wristline app is always present.
 * All scope decisions go through [checkInbound] and [checkOutbound].
 */
export class AppRegistry {
  private apps = new Map<string, AppDefinition>();
  /** Apps whose owner turned on an opt-in route (e.g. the relay for a LAN-only app). */
  private optedIn = new Map<string, Set<Route>>();

  constructor(extra: AppDefinition[] = []) {
    this.apps.set(WRISTLINE_APP.id, WRISTLINE_APP);
    for (const d of extra) this.register(d);
  }

  register(def: AppDefinition): void {
    const bad = validateAppDefinition(def);
    if (bad) throw new Error(`app ${String((def as { id?: unknown })?.id)}: ${bad}`);
    if (def.id === WRISTLINE_APP_ID && def !== WRISTLINE_APP) throw new Error("the wristline app is built in");
    this.apps.set(def.id, def);
  }

  unregister(id: string): void {
    if (id !== WRISTLINE_APP_ID) this.apps.delete(id);
  }

  get(id: string | undefined | null): AppDefinition | undefined {
    return id ? this.apps.get(id) : undefined;
  }

  list(): AppDefinition[] {
    return [...this.apps.values()];
  }

  /** Routes devices of [appId] may use right now: the app's defaults plus what the owner opted into. */
  routes(appId: string): Route[] {
    const app = this.apps.get(appId);
    if (!app) return [];
    const on = this.optedIn.get(appId) ?? new Set<Route>();
    return (["lan", "relay"] as Route[]).filter((r) => app.routes.default.includes(r) || (app.routes.optIn.includes(r) && on.has(r)));
  }

  routeAllowed(appId: string, route: Route): boolean {
    return this.routes(appId).includes(route);
  }

  relayAllowed(appId: string): boolean {
    return this.routeAllowed(appId, "relay");
  }

  /** Owner opts an app into (or out of) one of its optIn routes. Returns false if the app has no such option. */
  setOptIn(appId: string, route: Route, on: boolean): boolean {
    const app = this.apps.get(appId);
    if (!app || !app.routes.optIn.includes(route)) return false;
    const set = this.optedIn.get(appId) ?? new Set<Route>();
    if (on) set.add(route);
    else set.delete(route);
    this.optedIn.set(appId, set);
    return true;
  }

  /** The scopes a new device for [appId] gets, or null if the app is unknown. */
  defaultScopes(appId: string): string[] | null {
    const app = this.apps.get(appId);
    if (!app) return null;
    return [...(app.defaultScopes ?? Object.keys(app.scopes))];
  }

  /** May [device] send a message of [type] to the hub? */
  checkInbound(device: DeviceLike, type: string): Gate {
    if (CORE_INBOUND.has(type)) return { ok: true };
    return this.check(device, type, "inbound");
  }

  /** May the hub send a message of [type] to [device]? (Before pairing completes, only core types.) */
  checkOutbound(device: DeviceLike, type: string): Gate {
    if (CORE_OUTBOUND.has(type)) return { ok: true };
    if (type === RELAY_INFO) {
      return device && this.relayAllowed(device.app) ? { ok: true } : { ok: false, code: "forbidden", message: "This app does not use the relay" };
    }
    return this.check(device, type, "outbound");
  }

  /** Does [device] hold a scope that covers [type]? (Ignores direction lists; for picking audiences.) */
  holds(device: DeviceLike, type: string): boolean {
    const app = device ? this.apps.get(device.app) : undefined;
    if (!app || !device) return false;
    return device.scopes.some((s) => matchesAny(app.scopes[s] ?? [], type));
  }

  private check(device: DeviceLike, type: string, dir: "inbound" | "outbound"): Gate {
    if (!device) return { ok: false, code: "forbidden", message: "Not authenticated" };
    const app = this.apps.get(device.app);
    if (!app) return { ok: false, code: "unknown_app", message: "This device's app is not running on this Mac" };
    if (!matchesAny(app[dir], type)) return { ok: false, code: "unknown_type", message: `Unknown message type ${type.slice(0, 40)}` };
    if (!this.holds(device, type)) return { ok: false, code: "forbidden", message: `This device is not allowed to use ${type.slice(0, 40)}` };
    return { ok: true };
  }
}
