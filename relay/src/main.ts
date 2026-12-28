#!/usr/bin/env node
/**
 * Runs the Wristline relay. Put it behind TLS (most hosts do this for you) and point the bridge at
 * it with `wristline relay set wss://your-relay.example`.
 *
 *   PORT=8080 HOST=0.0.0.0 TRUST_PROXY=1 node dist/src/main.js
 */
import { Relay } from "./relay.js";

const port = Number.parseInt(process.env.PORT ?? "8080", 10);
const host = process.env.HOST ?? "0.0.0.0";
const relay = new Relay({
  trustProxy: process.env.TRUST_PROXY === "1",
  log: (m) => console.log(`${new Date().toISOString()} ${m}`),
});

relay.listen(port, host).then(
  (p) => console.log(`wristline relay listening on ${host}:${p}`),
  (e) => {
    console.error(`could not listen on ${host}:${port}: ${(e as Error).message}`);
    process.exit(1);
  },
);

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.once(sig, () => {
    void relay.close().then(() => process.exit(0));
  });
}
