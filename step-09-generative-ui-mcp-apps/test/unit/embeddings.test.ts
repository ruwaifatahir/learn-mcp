import { describe, expect, it } from "vitest";
import { DIMENSIONS, checkVectors, splitRules, testVector } from "../../src/embeddings";

// The pieces the Worker and the scripts share (src/embeddings.ts).

describe("splitRules", () => {
  it("makes one passage per numbered rule, at its line in the document", () => {
    const { title, rules } = splitRules("# Returns\r\n\r\nOwner: Ops\r\n\r\n1. First rule.\r\n2. Second rule.\r\nNot a rule.\r\n10. Tenth rule.");
    expect(title).toBe("Returns");
    expect(rules).toEqual([
      { line: 5, content: "1. First rule." },
      { line: 6, content: "2. Second rule." },
      { line: 8, content: "10. Tenth rule." },
    ]);
  });

  it("finds no rules in text without numbered lines", () => {
    expect(splitRules("Some notes.\n- a bullet").rules).toEqual([]);
  });
});

describe("testVector", () => {
  it("gives the same 1,024 numbers for the same text, scaled to length 1", () => {
    const a = testVector("Discounts above 10% need approval");
    expect(a).toHaveLength(DIMENSIONS);
    expect(testVector("Discounts above 10% need approval")).toEqual(a);
    expect(Math.hypot(...a)).toBeCloseTo(1, 10);
  });

  it("treats the words in its list as the same word", () => {
    const cosine = (x: number[], y: number[]) => x.reduce((sum, n, i) => sum + n * y[i]!, 0);
    expect(cosine(testVector("PO"), testVector("purchase order"))).toBeCloseTo(1, 10);
    expect(cosine(testVector("refund"), testVector("returns"))).toBeCloseTo(1, 10);
    expect(cosine(testVector("refund"), testVector("weather"))).toBe(0);
  });

  it("gives all zeros for text with no words it counts", () => {
    expect(testVector("the and of").every((n) => n === 0)).toBe(true);
  });
});

describe("checkVectors", () => {
  it("passes one vector of 1,024 numbers per text", () => {
    const vectors = [new Array(DIMENSIONS).fill(0.1)];
    expect(checkVectors(vectors, 1)).toBe(vectors);
  });

  it("fails loudly on the wrong count, the wrong length or a non-number", () => {
    expect(() => checkVectors([], 1)).toThrow("Expected 1 embeddings, got 0");
    expect(() => checkVectors(undefined, 1)).toThrow("got none");
    expect(() => checkVectors([new Array(768).fill(0)], 1)).toThrow("exactly 1024 numbers; got one with 768");
    expect(() => checkVectors([[...new Array(DIMENSIONS - 1).fill(0), Number.NaN]], 1)).toThrow("exactly 1024");
  });
});
