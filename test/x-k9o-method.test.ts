import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const spec = Bun.YAML.parse(readFileSync(new URL("../openapi.yaml", import.meta.url), "utf8")) as {
  paths: Record<string, Record<string, { operationId?: string; "x-k9o-method"?: unknown }>>;
};

const HTTP = ["get", "put", "post", "delete", "options", "head", "patch", "trace"];
const FORBIDDEN = ["then", "constructor", "prototype", "toString", "valueOf", "hasOwnProperty", "__proto__", "toJSON"];
const NAME = /^[a-z][A-Za-z0-9]*\.[a-z][A-Za-z0-9]*$/;

const ops = Object.entries(spec.paths).flatMap(([path, item]) =>
  Object.entries(item)
    .filter(([m]) => HTTP.includes(m))
    .map(([method, op]) => ({ id: `${method.toUpperCase()} ${path}`, op })),
);

describe("openapi.yaml declares x-k9o-method for every operation", () => {
  test("there are operations to check", () => {
    expect(ops.length).toBeGreaterThan(0);
  });
  test("every operation declares a name of the form group.verb", () => {
    for (const { id, op } of ops) {
      const name = op["x-k9o-method"];
      expect(typeof name, id).toBe("string");
      expect(name as string, id).toMatch(NAME);
    }
  });
  test("no group or verb is a JavaScript reserved name", () => {
    for (const { id, op } of ops) {
      const [group, verb] = String(op["x-k9o-method"]).split(".");
      expect(FORBIDDEN, id).not.toContain(group);
      expect(FORBIDDEN, id).not.toContain(verb);
    }
  });
  test("names are unique", () => {
    const names = ops.map((o) => o.op["x-k9o-method"]);
    expect(new Set(names).size).toBe(names.length);
  });
});
