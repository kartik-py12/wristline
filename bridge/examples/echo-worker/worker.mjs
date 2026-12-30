#!/usr/bin/env node
// Example Wristline hub worker: the smallest app that follows docs/HUB-WORKER-API.md.
//
// Devices of the "echo" app send {"t":"echo.say","id","text"} and get {"t":"echo.said","id","text","n"}.
// `echo.shout` needs the extra scope echo.loud. No dependencies; plain Node 20+.
//
//   wristline apps add echo bridge/examples/echo-worker/worker.mjs
//   wristline pair --app echo
//
// Test hooks (environment): ECHO_CRASH_AFTER_REGISTER=1 exits right after registering,
// ECHO_NO_REGISTER=1 never registers, ECHO_UNHEALTHY=1 answers health with ok:false,
// ECHO_WRONG_ID=1 registers under another id, ECHO_GREEDY=1 also claims Wristline's session.* and
// permission.* types (the hub refuses: they are reserved for Wristline).
import readline from "node:readline";

let nextId = 1;
const pending = new Map();
let said = 0;

function write(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

function request(method, params) {
  const id = nextId++;
  write({ jsonrpc: "2.0", id, method, params });
  return new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
}

function notify(method, params) {
  write({ jsonrpc: "2.0", method, params });
}

const conns = new Map(); // conn -> {deviceId, proto}

const handlers = {
  "app.health": () => ({ ok: process.env.ECHO_UNHEALTHY !== "1", conns: conns.size }),
  "app.shutdown": () => {
    setTimeout(() => process.exit(0), 10);
    return { ok: true };
  },
  "app.connected": (p) => {
    conns.set(p.conn, { deviceId: p.deviceId, proto: p.proto });
    request("hub.send", { conn: p.conn, message: { t: "echo.hello", proto: p.proto, name: p.deviceName } }).catch(() => {});
  },
  "app.disconnected": (p) => conns.delete(p.conn),
  "app.devicePaired": (p) => console.error(`paired ${p.deviceName}`),
  "app.deviceRemoved": (p) => console.error(`removed ${p.deviceId}`),
  "app.message": async (p) => {
    const m = p.message;
    if (m.t === "echo.say" || m.t === "echo.shout") {
      said += 1;
      const text = m.t === "echo.shout" ? String(m.text ?? "").toUpperCase() : String(m.text ?? "");
      await request("hub.send", { conn: p.conn, message: { t: "echo.said", id: m.id, text, n: said } });
    } else if (m.t === "echo.everyone") {
      await request("hub.send", { broadcast: true, message: { t: "echo.said", text: String(m.text ?? ""), n: ++said } });
    } else if (m.t === "echo.forbidden") {
      // Tries to send a Wristline type: the hub refuses it.
      const r = await request("hub.send", { conn: p.conn, message: { t: "permission.request", requestId: "x" } }).then(
        () => "sent",
        (e) => e.code,
      );
      await request("hub.send", { conn: p.conn, message: { t: "echo.said", id: m.id, text: String(r) } });
    } else {
      await request("hub.send", { conn: p.conn, message: { t: "error", id: m.id, code: "unknown_type", message: `echo does not know ${m.t}` } });
    }
  },
};

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", async (line) => {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  if (typeof msg.method !== "string") {
    const p = pending.get(msg.id);
    if (!p) return;
    pending.delete(msg.id);
    if (msg.error) p.reject(Object.assign(new Error(msg.error.message), { code: msg.error.code }));
    else p.resolve(msg.result);
    return;
  }
  const h = handlers[msg.method];
  try {
    if (!h) throw Object.assign(new Error("Method not found"), { code: -32601 });
    const result = await h(msg.params ?? {});
    if (msg.id !== undefined && msg.id !== null) write({ jsonrpc: "2.0", id: msg.id, result: result ?? null });
  } catch (e) {
    if (msg.id !== undefined && msg.id !== null) write({ jsonrpc: "2.0", id: msg.id, error: { code: e.code ?? -32603, message: e.message } });
  }
});
rl.on("close", () => process.exit(0));

if (process.env.ECHO_NO_REGISTER !== "1") {
  const reg = await request("hub.register", {
    app: process.env.ECHO_WRONG_ID === "1" ? "not-echo" : "echo",
    version: "0.1.0",
    proto: [1, 2],
    inbound: ["echo.*", "stt.*", "tts.*", ...(process.env.ECHO_GREEDY === "1" ? ["permission.respond"] : [])],
    outbound: ["echo.*", "stt.*", "tts.*", ...(process.env.ECHO_GREEDY === "1" ? ["session.*", "permission.*"] : [])],
    scopes: { "echo.use": ["echo.say", "echo.said", "echo.hello", "echo.everyone", "echo.forbidden"], "echo.loud": ["echo.shout"], "voice.stt": ["stt.*", "tts.*"] },
    defaultScopes: ["echo.use"],
    routes: { default: ["lan"], optIn: ["relay"] },
    services: ["stt", "tts"],
    features: ["upper"],
  }).catch((e) => {
    console.error(`register refused: ${e.message}`);
    process.exit(2);
  });
  console.error(`registered with hub ${reg.hub.version}; ${reg.devices.length} device(s); relay ${reg.relay ? "on" : "off"}`);
  notify("hub.log", { level: "info", message: "echo worker ready" });
  if (process.env.ECHO_CRASH_AFTER_REGISTER === "1") process.exit(3);
}
