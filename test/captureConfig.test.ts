import { describe, it, expect } from "vitest";
import { resolveCaptureBodies } from "../src/lib/captureConfig.js";

describe("resolveCaptureBodies", () => {
  it.each([
    [undefined, undefined, true],
    [{}, {}, true],
    [{ bodies: true }, undefined, true],
    [{ bodies: false }, undefined, false],
    [undefined, { bodies: false }, false],
    [{ bodies: false }, { bodies: true }, false],
    [{ bodies: true }, { bodies: false }, false],
    [{ bodies: "false" }, undefined, false],
    [null, undefined, false],
    ["off", undefined, false],
  ])("settings %j + options %j -> bodies %j", (settings, options, expected) => {
    expect(resolveCaptureBodies(settings, options).bodies).toBe(expected);
  });

  it("warns on a malformed value and not on a literal false", () => {
    expect(resolveCaptureBodies({ bodies: "false" }, undefined).warnings).toHaveLength(1);
    expect(resolveCaptureBodies({ bodies: false }, undefined).warnings).toHaveLength(0);
  });
});
