import { afterEach, expect, test } from "bun:test";
import {
  clearEnrichHealthLog,
  enrichHealthEvents,
  recordEnrichFailure,
} from "./healthLog";

afterEach(() => clearEnrichHealthLog());

test("an unparseable response is classified invalid", () => {
  recordEnrichFailure(
    "dns",
    "api",
    new Error("invalid JSON response from server"),
  );
  expect(enrichHealthEvents("dns").at(-1)?.kind).toBe("invalid");
});
