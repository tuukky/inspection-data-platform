import { readFileSync } from "node:fs";
import { findUp } from "../../src/common/find-up.js";

export function fixture(name: "normal" | "spike" | "conflict"): {
  frame: Record<string, unknown>;
  expected: Record<string, unknown>;
} {
  const file = findUp([`fixtures/${name}.json`]);
  if (!file) throw new Error(`테스트 데이터 누락: ${name}`);
  return JSON.parse(readFileSync(file, "utf8"));
}
