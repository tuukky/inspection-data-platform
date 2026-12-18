import { createHash } from "node:crypto";

export const PROTOCOL_VERSION = 1;
export const KEY_ORDER = ["type", "version", "messageId", "assetCode", "observedAt", "sampleRateHz", "samples"] as const;

export type ErrorCode =
  | "AUTH_FAILED"
  | "INVALID_FRAME"
  | "INVALID_INPUT"
  | "FRAME_TOO_LARGE"
  | "ID_CONFLICT"
  | "TEMPORARY_FAILURE";

export interface Hello {
  deviceId: string;
  key: string;
}

export interface InspectionFrame {
  type: "inspection";
  version: 1;
  messageId: string; // 소문자 정규 UUID
  assetCode: string;
  observedAt: string; // YYYY-MM-DDTHH:mm:ss.SSSZ
  sampleRateHz: number;
  samples: number[];
}

export type Validation<T> = { ok: true; value: T } | { ok: false; messageId: string | null };

const UUID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const ASSET = /^[A-Z0-9-]{1,40}$/;
const UTC_MS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const DEVICE_ID = /^[a-z0-9-]{1,40}$/;

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const hasExactly = (o: Record<string, unknown>, keys: readonly string[]) => {
  const own = Object.keys(o);
  return own.length === keys.length && keys.every((k) => Object.prototype.hasOwnProperty.call(o, k));
};

const isInt = (v: unknown, min: number, max: number): v is number =>
  typeof v === "number" && Number.isInteger(v) && v >= min && v <= max;

export function validateHello(v: unknown): Hello | null {
  if (!isPlainObject(v) || !hasExactly(v, ["type", "version", "deviceId", "key"])) return null;
  if (v.type !== "hello" || v.version !== PROTOCOL_VERSION) return null;
  if (typeof v.deviceId !== "string" || !DEVICE_ID.test(v.deviceId)) return null;
  if (typeof v.key !== "string" || v.key.length < 16 || v.key.length > 256) return null;
  return { deviceId: v.deviceId, key: v.key };
}

/** 해석 → toISOString 후에도 그대로인 UTC 밀리초 문자열. */
export function isCanonicalUtcMillis(s: string): boolean {
  if (!UTC_MS.test(s)) return false;
  const t = Date.parse(s);
  return Number.isFinite(t) && new Date(t).toISOString() === s;
}

export function validateInspection(v: unknown): Validation<InspectionFrame> {
  const messageId =
    isPlainObject(v) && typeof v.messageId === "string" && UUID.test(v.messageId) ? v.messageId.toLowerCase() : null;
  const bad = { ok: false as const, messageId };
  if (!isPlainObject(v) || !hasExactly(v, KEY_ORDER)) return bad;
  if (v.type !== "inspection" || v.version !== PROTOCOL_VERSION || messageId === null) return bad;
  if (typeof v.assetCode !== "string" || !ASSET.test(v.assetCode)) return bad;
  if (typeof v.observedAt !== "string" || !isCanonicalUtcMillis(v.observedAt)) return bad;
  if (!isInt(v.sampleRateHz, 1, 100_000)) return bad;
  const s = v.samples;
  if (!Array.isArray(s) || s.length < 8 || s.length > 2048 || !s.every((x) => isInt(x, -32768, 32767))) return bad;
  return {
    ok: true,
    value: {
      type: "inspection",
      version: 1,
      messageId,
      assetCode: v.assetCode,
      observedAt: v.observedAt,
      sampleRateHz: v.sampleRateHz,
      samples: (s as number[]).map((x) => (Object.is(x, -0) ? 0 : x)),
    },
  };
}

/** 고정 키 순서·공백 없는 JSON의 SHA-256 (서버에서만 계산). */
export function payloadHash(f: InspectionFrame): string {
  const ordered = {
    type: f.type,
    version: f.version,
    messageId: f.messageId,
    assetCode: f.assetCode,
    observedAt: f.observedAt,
    sampleRateHz: f.sampleRateHz,
    samples: f.samples,
  };
  return createHash("sha256").update(JSON.stringify(ordered), "utf8").digest("hex");
}

export const frameType = (v: unknown): string | null =>
  isPlainObject(v) && typeof v.type === "string" ? v.type : null;

export function errorFrame(code: ErrorCode, messageId: string | null) {
  return { type: "error", code, messageId, retryable: code === "TEMPORARY_FAILURE" };
}

export function ackFrame(messageId: string, inspectionId: string, status: "ACCEPTED" | "DUPLICATE") {
  return { type: "ack", messageId, inspectionId, status };
}
