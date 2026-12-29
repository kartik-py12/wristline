/**
 * One-way revoke tokens (PROTOCOL.md section 2a).
 *
 * When the user unpairs on the device and the Mac can't be told right away, the device deletes its
 * deviceSecret at once and keeps only this token. The token can delete the device's record on the
 * hub later (over the LAN or the relay) but can't authenticate as the device, because the hub
 * recomputes it from the secret and nothing derives the secret from it.
 *
 *   revokeKey = HKDF-SHA256(ikm = deviceSecret, salt = "wristline revoke v1", info = "revoke", L = 32)
 *   token     = HMAC-SHA256(revokeKey, deviceId as ASCII), sent as base64
 */
import { hkdf, hmac, safeEqual } from "../crypto.js";
import type { PairedDevice } from "../state.js";

const REVOKE_SALT = Buffer.from("wristline revoke v1", "ascii");

export function revokeToken(dev: Pick<PairedDevice, "deviceId" | "deviceSecret">): Buffer {
  const key = hkdf(Buffer.from(dev.deviceSecret, "base64"), REVOKE_SALT, "revoke");
  return hmac(key, Buffer.from(dev.deviceId, "ascii"));
}

/** Constant-time check of a presented token against the record. */
export function checkRevokeToken(dev: Pick<PairedDevice, "deviceId" | "deviceSecret">, presented: Buffer): boolean {
  return safeEqual(revokeToken(dev), presented);
}

/** Devices not seen for this long are flagged by `wristline devices` and at `wristline start`. */
export const STALE_AFTER_MS = 90 * 24 * 3600_000;

/** True if the device hasn't connected for 90 days (counting from pairing if it never connected). */
export function isStale(dev: Pick<PairedDevice, "lastSeenAt" | "pairedAt">, now = Date.now()): boolean {
  const ref = dev.lastSeenAt ?? dev.pairedAt;
  return !!ref && now - ref > STALE_AFTER_MS;
}

