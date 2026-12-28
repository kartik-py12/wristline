import assert from "node:assert/strict";
import crypto from "node:crypto";
import test from "node:test";
import { WebSocket } from "ws";
import { CLOSE, Relay, roomFor, type RelayOptions } from "../src/relay.js";

const KEY = crypto.randomBytes(32).toString("hex");
const ROOM = roomFor(KEY);

async function startRelay(opts: RelayOptions = {}): Promise<{ relay: Relay; url: string }> {
  const relay = new Relay(opts);
  const port = await relay.listen(0, "127.0.0.1");
  return { relay, url: `ws://127.0.0.1:${port}` };
}

type Msg = { data: Buffer; binary: boolean };
const inbox = new WeakMap<WebSocket, { queue: Msg[]; waiters: Array<(m: Msg) => void> }>();

/** Opens a socket and starts queueing its messages at once, so none is missed before a listener is added. */
function open(url: string, headers: Record<string, string> = {}): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers });
    const box = { queue: [] as Msg[], waiters: [] as Array<(m: Msg) => void> };
    inbox.set(ws, box);
    ws.on("message", (data, binary) => {
      const m = { data: data as Buffer, binary };
      const w = box.waiters.shift();
      if (w) w(m);
      else box.queue.push(m);
    });
    ws.once("open", () => resolve(ws));
    ws.once("error", reject);
    ws.once("unexpected-response", (_req, res) => reject(new Error(`HTTP ${res.statusCode}`)));
  });
}

function nextMessage(ws: WebSocket): Promise<Msg> {
  const box = inbox.get(ws)!;
  const m = box.queue.shift();
  return m ? Promise.resolve(m) : new Promise((resolve) => box.waiters.push(resolve));
}

function closed(ws: WebSocket): Promise<{ code: number; reason: string }> {
  return new Promise((resolve) => ws.once("close", (code, reason) => resolve({ code, reason: reason.toString() })));
}

/** A fake Mac: registers keys and accepts every incoming watch with the right key. */
async function fakeMac(url: string, keys = [KEY]): Promise<{ control: WebSocket; accepted: Promise<WebSocket>[]; next: () => Promise<WebSocket> }> {
  const control = await open(`${url}/v1/host`);
  const ok = nextMessage(control);
  control.send(JSON.stringify({ t: "host", keys }));
  assert.deepEqual(JSON.parse((await ok).data.toString()), { t: "ok", rooms: keys.length });
  const accepted: Promise<WebSocket>[] = [];
  const waiters: Array<(ws: Promise<WebSocket>) => void> = [];
  control.on("message", (data) => {
    const m = JSON.parse(data.toString());
    if (m.t !== "incoming") return;
    const key = keys.find((k) => roomFor(k) === m.room)!;
    const p = open(`${url}/v1/accept/${m.conn}`, { authorization: `Bearer ${key}` });
    accepted.push(p);
    waiters.shift()?.(p);
  });
  const next = () => (accepted.length ? accepted.shift()! : new Promise<WebSocket>((r) => waiters.push((p) => p.then(r))));
  return { control, accepted, next };
}

test("relay: watch and Mac are spliced; frames keep their text/binary type both ways, including ones sent before the Mac accepted", async () => {
  const { relay, url } = await startRelay();
  const mac = await fakeMac(url);
  const watch = await open(`${url}/v1/join/${ROOM}`);
  watch.send('{"t":"hello"}'); // sent before the Mac has accepted: must be buffered
  const macSide = await mac.next();
  const hello = await nextMessage(macSide);
  assert.equal(hello.data.toString(), '{"t":"hello"}');
  assert.equal(hello.binary, false);

  const fromMac = nextMessage(watch);
  macSide.send(Buffer.from([1, 2, 3]), { binary: true });
  const got = await fromMac;
  assert.equal(got.binary, true);
  assert.deepEqual([...got.data], [1, 2, 3]);

  const fromWatch = nextMessage(macSide);
  watch.send(Buffer.from([9, 9]), { binary: true });
  assert.deepEqual([...(await fromWatch).data], [9, 9]);

  // closing one side closes the other with the same code
  const c = closed(macSide);
  watch.close(1000, "bye");
  assert.equal((await c).code, 1000);
  mac.control.close();
  await relay.close();
});

test("relay: a watch whose Mac isn't connected is told so (4404)", async () => {
  const { relay, url } = await startRelay();
  const watch = await open(`${url}/v1/join/${ROOM}`);
  const c = await closed(watch);
  assert.equal(c.code, CLOSE.MAC_OFFLINE);
  assert.match(c.reason, /not connected/);
  await relay.close();
});

test("relay: an accept with the wrong key or an unknown id is refused before upgrading", async () => {
  const { relay, url } = await startRelay();
  const control = await open(`${url}/v1/host`);
  control.send(JSON.stringify({ t: "host", keys: [KEY] }));
  await nextMessage(control); // ok
  const incoming = nextMessage(control);
  const watch = await open(`${url}/v1/join/${ROOM}`);
  const m = JSON.parse((await incoming).data.toString());
  assert.equal(m.t, "incoming");
  assert.equal(m.room, ROOM);

  await assert.rejects(open(`${url}/v1/accept/${m.conn}`, { authorization: `Bearer ${crypto.randomBytes(32).toString("hex")}` }), /HTTP 403/);
  await assert.rejects(open(`${url}/v1/accept/${m.conn}`), /HTTP 404/); // no key
  await assert.rejects(open(`${url}/v1/accept/${"0".repeat(32)}`, { authorization: `Bearer ${KEY}` }), /HTTP 404/);

  // the right key still works afterwards, and only once
  const mac = await open(`${url}/v1/accept/${m.conn}`, { authorization: `Bearer ${KEY}` });
  await assert.rejects(open(`${url}/v1/accept/${m.conn}`, { authorization: `Bearer ${KEY}` }), /HTTP 404/);
  mac.close();
  watch.close();
  control.close();
  await relay.close();
});

test("relay: a Mac that never accepts lets the watch go after the timeout (4408)", async () => {
  const { relay, url } = await startRelay({ joinTimeoutMs: 200 });
  const control = await open(`${url}/v1/host`);
  control.send(JSON.stringify({ t: "host", keys: [KEY] }));
  await nextMessage(control);
  const watch = await open(`${url}/v1/join/${ROOM}`);
  assert.equal((await closed(watch)).code, CLOSE.MAC_TIMEOUT);
  control.close();
  await relay.close();
});

test("relay: too much data before the Mac answers closes the watch (1009)", async () => {
  const { relay, url } = await startRelay({ maxBufferBytes: 100, joinTimeoutMs: 5_000 });
  const control = await open(`${url}/v1/host`);
  control.send(JSON.stringify({ t: "host", keys: [KEY] }));
  await nextMessage(control);
  const watch = await open(`${url}/v1/join/${ROOM}`);
  const c = closed(watch);
  watch.send(Buffer.alloc(200), { binary: true });
  assert.equal((await c).code, CLOSE.OVERFLOW);
  control.close();
  await relay.close();
});

test("relay: host must send valid keys; the newest host for a room wins; leaving frees the room", async () => {
  const { relay, url } = await startRelay();
  const bad = await open(`${url}/v1/host`);
  const badClosed = closed(bad);
  bad.send(JSON.stringify({ t: "host", keys: ["nothex"] }));
  assert.equal((await badClosed).code, 1008);

  const first = await fakeMac(url);
  const second = await fakeMac(url);
  const watch = await open(`${url}/v1/join/${ROOM}`);
  const macSide = await second.next(); // the newer Mac got it
  assert.equal(first.accepted.length, 0);
  macSide.close();
  watch.close();

  // the older socket closing must not unregister the room the newer one serves
  first.control.close();
  await new Promise((r) => setTimeout(r, 50));
  const watch2 = await open(`${url}/v1/join/${ROOM}`);
  const mac2 = await second.next();
  mac2.close();
  watch2.close();

  second.control.close();
  await new Promise((r) => setTimeout(r, 50));
  const watch3 = await open(`${url}/v1/join/${ROOM}`);
  assert.equal((await closed(watch3)).code, CLOSE.MAC_OFFLINE);
  await relay.close();
});

test("relay: joins are rate-limited per client and odd paths are refused", async () => {
  const { relay, url } = await startRelay({ joinsPerMinute: 2 });
  for (let i = 0; i < 2; i++) {
    const w = await open(`${url}/v1/join/${ROOM}`);
    await closed(w);
  }
  await assert.rejects(open(`${url}/v1/join/${ROOM}`), /HTTP 429/);
  await assert.rejects(open(`${url}/v1/join/short`), /HTTP 404/);
  await assert.rejects(open(`${url}/v2/host`), /HTTP 404/);
  const res = await fetch(`${url.replace("ws:", "http:")}/healthz`);
  assert.equal(res.status, 200);
  assert.match(await res.text(), /wristline relay ok/);
  await relay.close();
});
