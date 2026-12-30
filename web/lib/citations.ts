// Blocks between ``` or ~~~ (the last may be cut off), and `code` in a line.
const CODE = /(`{3,}|~{3,})[\s\S]*?(?:\1|$)|(`{1,2})[^`\n]+\2/g;

/**
 * The numbers of the sources an answer names, of `count` it was given. Models write [1][2] or [1, 2].
 * Code is skipped, and so is a list with any number that isn't a source, like the range [0, 1].
 */
export function cited(answer: string, count: number): Set<number> {
  const groups = [...answer.replace(CODE, " ").matchAll(/\[(\d+(?:, ?\d+)*)\]/g)].map((m) => m[1].split(",").map(Number));
  return new Set(groups.filter((g) => g.every((n) => n >= 1 && n <= count)).flat());
}
