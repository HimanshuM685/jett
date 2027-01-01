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

/** An answer without the numbers of its `count` sources. Code and other lists of numbers stay. */
export function uncited(answer: string, count: number): string {
  const real = (list: string) => list.split(",").map(Number).every((n) => n >= 1 && n <= count);
  const drop = (text: string) => {
    let out = "", from = 0;
    for (const m of text.matchAll(/\[(\d+(?:, ?\d+)*)\](?!\()/g)) {
      if (!real(m[1])) continue;
      let end = m.index; // the spaces before it go too; in the pattern, a long run of them would take minutes
      while (end > from && text[end - 1] === " ") end--;
      out += text.slice(from, end);
      from = m.index + m[0].length;
    }
    return out + text.slice(from);
  };
  let out = "", from = 0;
  for (const m of answer.matchAll(CODE)) {
    out += drop(answer.slice(from, m.index)) + m[0];
    from = m.index + m[0].length;
  }
  return out + drop(answer.slice(from));
}
