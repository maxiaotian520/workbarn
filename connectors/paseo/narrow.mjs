/**
 * A phone shows a wide table only a piece at a time. Tables of three or more columns become a list: one entry per row,
 * named by its first cell, with the other cells and their column names below it.
 */
const RULE = /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)+\|?\s*$/;
const FENCE = /^\s*(```|~~~)/;
const MIN_COLUMNS = 3;

const cells = (line) =>
  line
    .trim()
    .replace(/^\||(?<!\\)\|$/g, '')
    .split(/(?<!\\)\|/)
    .map((cell) => cell.trim().replaceAll('\\|', '|'));

function entry(names, row) {
  const [first, ...rest] = row;
  const facts = rest.flatMap((cell, index) => {
    if (!cell || /^[-–—]+$/.test(cell)) return [];
    return names[index + 1] ? `${names[index + 1]}：${cell}` : cell;
  });
  const name = first && !/^\*\*.*\*\*$/.test(first) ? `**${first}**` : first;
  return [`- ${name || '·'}`, ...facts.map((fact) => `  - ${fact}`)];
}

/** `done`: nothing more follows. Until then a table at the very end is held back, because its next rows are coming. */
export function narrow(text, done = true) {
  // Blank lines at the end wait as well: a table there would replace them.
  const give = (value) => (done ? value : value.trimEnd());
  if (!text.includes('|')) return give(text);
  const lines = text.split('\n');
  const out = [];
  let fence = '';
  for (let at = 0; at < lines.length; at += 1) {
    const line = lines[at];
    const mark = FENCE.exec(line)?.[1];
    if (mark && (!fence || fence === mark)) fence = fence ? '' : mark;
    const isRow = !fence && !mark && line.includes('|');
    // The line below may still turn this one into a table's head.
    if (isRow && !done && at >= lines.length - 2 && line.trimStart().startsWith('|') && !RULE.test(lines[at + 1] ?? ''))
      if (at === lines.length - 1 || /^[\s|:-]*$/.test(lines[at + 1])) return give(out.join('\n'));
    if (!isRow || !RULE.test(lines[at + 1] ?? '')) {
      out.push(line);
      continue;
    }
    let end = at + 2;
    while (end < lines.length && lines[end].includes('|') && lines[end].trim()) end += 1;
    // The last line is not complete yet and may be one more row.
    if (!done && end >= lines.length - 1) return give(out.join('\n'));
    const names = cells(line);
    if (names.length < MIN_COLUMNS) out.push(...lines.slice(at, end));
    else {
      if (out.length && out.at(-1).trim()) out.push('');
      out.push(...lines.slice(at + 2, end).flatMap((row) => entry(names, cells(row))));
      if (end < lines.length && lines[end].trim()) out.push('');
    }
    at = end - 1;
  }
  return give(out.join('\n'));
}
