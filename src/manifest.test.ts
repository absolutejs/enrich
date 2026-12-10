import { describe, expect, test } from "bun:test";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { manifest } from "./manifest";

describe("manifest schemas", () => {
  test("settings are a typebox 1.x object schema", () => {
    expect(Type.IsObject(manifest.settings)).toBe(true);
  });

  test("setting defaults apply through Value.Default", () => {
    expect(Value.Default(manifest.settings, {})).toEqual({
      port: 25,
      skipSmtp: true,
    });
  });

  test("every tool input is a typebox 1.x object or union schema", () => {
    const tools = Object.entries(manifest.tools ?? {});
    expect(tools.length).toBeGreaterThan(0);
    for (const [name, tool] of tools) {
      const recognised = Type.IsObject(tool.input) || Type.IsUnion(tool.input);
      expect({ name, recognised }).toEqual({ name, recognised: true });
    }
  });
});
