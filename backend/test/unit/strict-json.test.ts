import { JsonDuplicateKeyError, JsonSyntaxError, parseStrictJson } from "../../src/ingest/strict-json.js";

describe("parseStrictJson", () => {
  it.each([
    '{"a":1,"b":[1,-2,3.5e2,true,false,null],"c":{"d":"\\u00e9\\n"}}',
    "[]",
    "{}",
    '"x"',
    "0",
    "-0",
    ' { "a" : [ 1 , 2 ] } ',
  ])("%s는 JSON.parse와 같은 결과", (s) => {
    expect(JSON.stringify(parseStrictJson(s))).toBe(JSON.stringify(JSON.parse(s)));
  });

  it.each(['{"a":1,"a":2}', '{"a":{"b":1,"b":1}}', '[{"x":1,"x":1}]'])("중복 키 거부 %s", (s) => {
    expect(() => parseStrictJson(s)).toThrow(JsonDuplicateKeyError);
  });

  it.each(["", " ", "{", '{"a":1,}', "[1,]", "01", "1.", "+1", "NaN", "{'a':1}", '{"a":1} x', '"\u0001"', '"\\x"', "﻿{}"])(
    "rejects invalid JSON %j",
    (s) => {
      expect(() => parseStrictJson(s)).toThrow(JsonSyntaxError);
    },
  );

  it("__proto__를 자기 키로 두고 프로토타입은 건드리지 않음", () => {
    const v = parseStrictJson('{"__proto__":{"polluted":true}}') as Record<string, unknown>;
    expect(Object.keys(v)).toEqual(["__proto__"]);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it("너무 깊은 중첩은 거부", () => {
    expect(() => parseStrictJson("[".repeat(100) + "]".repeat(100))).toThrow(JsonSyntaxError);
  });
});
