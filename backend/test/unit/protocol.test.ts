import { isCanonicalUtcMillis, payloadHash, validateHello, validateInspection } from "../../src/ingest/protocol.js";
import { parseStrictJson } from "../../src/ingest/strict-json.js";
import { fixture } from "../support/fixtures.js";

const base = () => ({ ...fixture("spike").frame });

describe("payloadHash", () => {
  it.each(["spike", "normal", "conflict"] as const)("fixtures/%s.json과 일치", (name) => {
    const fx = fixture(name);
    const v = validateInspection(fx.frame);
    expect(v.ok && payloadHash(v.value)).toBe(fx.expected.payloadHash);
  });

  it("spike.json 값과 같음", () => {
    const v = validateInspection(base());
    expect(v.ok && payloadHash(v.value)).toBe("a6935b6f1e0fb5ec8d9475cd4468cd26cff3871f7aba3d329c605ac234560744");
  });

  it("키 순서는 무시하고 UUID 대소문자는 정규화 (T17)", () => {
    const f = base();
    const reordered = parseStrictJson(
      JSON.stringify({ samples: f.samples, type: f.type, observedAt: f.observedAt, version: 1, sampleRateHz: 1000,
        assetCode: f.assetCode, messageId: String(f.messageId).toUpperCase() }),
    );
    const a = validateInspection(base());
    const b = validateInspection(reordered);
    expect(a.ok && b.ok && payloadHash(a.value) === payloadHash(b.value)).toBe(true);
  });
});

describe("validateInspection", () => {
  const bad = (patch: Record<string, unknown>, drop?: string) => {
    const f: Record<string, unknown> = { ...base(), ...patch };
    if (drop) delete f[drop];
    return validateInspection(f);
  };

  it("고정 입력을 받아들임", () => expect(validateInspection(base()).ok).toBe(true));

  it.each([
    [{ samples: [] }], [{ samples: [0, 0, 0, 0, 0, 0, 0] }], [{ samples: Array(2049).fill(0) }],
    [{ samples: [0, 0, 0, 0, 0, 0, 0, 32768] }], [{ samples: [0, 0, 0, 0, 0, 0, 0, 1.5] }],
    [{ samples: [0, 0, 0, 0, 0, 0, 0, "1"] }], [{ sampleRateHz: 0 }], [{ sampleRateHz: 100001 }],
    [{ sampleRateHz: "1000" }], [{ version: 2 }], [{ version: "1" }], [{ type: "hello" }],
    [{ assetCode: "pump-01" }], [{ assetCode: "A".repeat(41) }], [{ assetCode: "" }],
    [{ observedAt: "2026-12-16T06:00:00Z" }], [{ observedAt: "2026-02-30T06:00:00.000Z" }],
    [{ observedAt: "2026-12-16T06:00:00.000+09:00" }], [{ observedAt: "2026-12-16T24:00:00.000Z" }],
    [{ messageId: "not-a-uuid" }], [{ extra: 1 }],
  ])("%j 거부", (patch) => expect(bad(patch).ok).toBe(false));

  it("빠진 필드는 거부", () => expect(bad({}, "assetCode").ok).toBe(false));

  it("거부할 때 읽을 수 있는 messageId를 알려 줌", () => {
    const r = bad({ samples: [] });
    expect(r.ok).toBe(false);
    expect(!r.ok && r.messageId).toBe("11111111-1111-4111-8111-111111111111");
  });

  it("-0 샘플을 0으로 정규화", () => {
    const r = validateInspection({ ...base(), samples: [-0, 0, 0, 0, 0, 0, 0, 0] });
    expect(r.ok && Object.is(r.value.samples[0], 0)).toBe(true);
  });
});

describe("validateHello", () => {
  const hello = { type: "hello", version: 1, deviceId: "dev-a1", key: "k".repeat(64) };
  it("올바른 hello를 받아들임", () => expect(validateHello(hello)).toEqual({ deviceId: "dev-a1", key: "k".repeat(64) }));
  it.each([{ version: 2 }, { extra: true }, { deviceId: "DEV" }, { key: "short" }, { type: "inspection" }])(
    "%j 거부",
    (patch) => expect(validateHello({ ...hello, ...patch })).toBeNull(),
  );
});

describe("isCanonicalUtcMillis", () => {
  it("윤일은 받고 존재하지 않는 날짜는 거부", () => {
    expect(isCanonicalUtcMillis("2028-02-29T00:00:00.000Z")).toBe(true);
    expect(isCanonicalUtcMillis("2027-02-29T00:00:00.000Z")).toBe(false);
  });
});
