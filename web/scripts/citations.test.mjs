// Which sources an answer names.
import assert from "node:assert/strict";
import { test } from "node:test";
import { cited } from "../lib/citations.ts";

test("only real citations count", () => {
  for (const [answer, want] of [
    ["It opened in 2014 [1][3], and again later [2, 4].", [1, 2, 3, 4]],
    ["Two spellings [1,2].", [1, 2]],
    ["Softmax returns values in [0, 1].", []],
    ["Nine isn't there [9], nor is this list [1, 9].", []],
    ["Use `nums = [1, 2]` or ``[3]``.", []],
    ["```py\nnums = [1, 2, 3]\n```\nSee [4].", [4]],
    ["~~~\n[1]\n~~~\nSee [2].", [2]],
    ["Cut off:\n```py\nnums = [1, 2", []],
    ["A stray ` before [1] is fine.", [1]],
    ["No sources.", []],
  ]) assert.deepEqual([...cited(answer, 8)].sort(), want, answer);
});
