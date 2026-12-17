import { describe, it, expect } from "vitest";
import { errorResult, jsonResult, textResult } from "./result.js";

describe("result helpers", () => {
  it("textResult wraps text with no isError key", () => {
    const result = textResult("hello");
    expect(result).toEqual({ content: [{ type: "text", text: "hello" }] });
    expect("isError" in result).toBe(false);
  });

  it("jsonResult pretty-prints with two spaces, as the tools always have", () => {
    expect(jsonResult({ a: 1, b: [2] })).toEqual({
      content: [{ type: "text", text: '{\n  "a": 1,\n  "b": [\n    2\n  ]\n}' }],
    });
  });

  it("errorResult sets isError", () => {
    expect(errorResult("nope")).toEqual({
      content: [{ type: "text", text: "nope" }],
      isError: true,
    });
  });
});
