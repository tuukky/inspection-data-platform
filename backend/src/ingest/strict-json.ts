// 중복 멤버 이름을 거부하는 최소 RFC 8259 파서.
// 올바르고 중복 없는 입력에는 JSON.parse와 같은 값을 만든다.
export class JsonSyntaxError extends Error {}
export class JsonDuplicateKeyError extends Error {}

const WS = new Set([0x20, 0x09, 0x0a, 0x0d]);
const NUMBER = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
const MAX_DEPTH = 32;

export function parseStrictJson(text: string): unknown {
  let i = 0;
  const fail = (): never => {
    throw new JsonSyntaxError(`${i}번째 위치에서 잘못된 JSON`);
  };
  const ws = () => {
    while (i < text.length && WS.has(text.charCodeAt(i))) i++;
  };
  const str = (): string => {
    const start = i;
    i++; // 여는 따옴표
    while (i < text.length) {
      const c = text.charCodeAt(i);
      if (c === 0x22) {
        i++;
        return JSON.parse(text.slice(start, i)) as string; // 이스케이프 검증은 엔진에 맡김
      }
      if (c === 0x5c) i += 2;
      else if (c < 0x20) fail();
      else i++;
    }
    return fail();
  };
  const value = (depth: number): unknown => {
    if (depth > MAX_DEPTH) fail();
    ws();
    const c = text[i];
    if (c === "{") {
      i++;
      const obj: Record<string, unknown> = Object.create(null);
      const seen = new Set<string>();
      ws();
      if (text[i] === "}") {
        i++;
        return obj;
      }
      for (;;) {
        ws();
        if (text[i] !== '"') fail();
        let key: string;
        try {
          key = str();
        } catch {
          return fail();
        }
        if (seen.has(key)) throw new JsonDuplicateKeyError(`중복 키 "${key}"`);
        seen.add(key);
        ws();
        if (text[i] !== ":") fail();
        i++;
        obj[key] = value(depth + 1);
        ws();
        if (text[i] === ",") {
          i++;
          continue;
        }
        if (text[i] === "}") {
          i++;
          return obj; // null-prototype 객체: "__proto__" 멤버도 일반 자기 속성으로 남음
        }
        fail();
      }
    }
    if (c === "[") {
      i++;
      const arr: unknown[] = [];
      ws();
      if (text[i] === "]") {
        i++;
        return arr;
      }
      for (;;) {
        arr.push(value(depth + 1));
        ws();
        if (text[i] === ",") {
          i++;
          continue;
        }
        if (text[i] === "]") {
          i++;
          return arr;
        }
        fail();
      }
    }
    if (c === '"') {
      try {
        return str();
      } catch {
        return fail();
      }
    }
    if (text.startsWith("true", i)) return (i += 4), true;
    if (text.startsWith("false", i)) return (i += 5), false;
    if (text.startsWith("null", i)) return (i += 4), null;
    NUMBER.lastIndex = i;
    const m = NUMBER.exec(text);
    if (!m) return fail();
    i += m[0].length;
    return Number(m[0]);
  };
  const out = value(0);
  ws();
  if (i !== text.length) fail();
  return out;
}
