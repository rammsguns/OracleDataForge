/** Rewrite JSON whitespace while keeping number literals, escaped strings, and key order verbatim. */
export function formatJsonText(source: string, pretty: boolean): string {
  JSON.parse(source);
  const tokens = source.match(/"(?:\\[\s\S]|[^"\\])*"|[{}\[\],:]|[^\s{}\[\],:]+/g) ?? [];
  if (!pretty) return tokens.join("");

  const output: string[] = [];
  let depth = 0;
  const newline = () => output.push("\n", "  ".repeat(depth));
  tokens.forEach((token, index) => {
    if (token === "{" || token === "[") {
      output.push(token);
      depth++;
      if (tokens[index + 1] !== "}" && tokens[index + 1] !== "]") newline();
    } else if (token === "}" || token === "]") {
      depth--;
      if (tokens[index - 1] !== "{" && tokens[index - 1] !== "[") newline();
      output.push(token);
    } else if (token === ",") {
      output.push(token);
      newline();
    } else {
      output.push(token === ":" ? ": " : token);
    }
  });
  return output.join("");
}

export function alignTextOn(
  text: string,
  separator: string,
  columnWidth: (prefix: string) => number,
): string {
  if (!separator || /[\r\n]/.test(separator)) return text;
  let width = 0;
  let matches = 0;
  const lines = text.split("\n").map(line => {
    const index = line.indexOf(separator);
    if (index === -1) return { line };
    const prefix = line.slice(0, index).replace(/[ \t]+$/, "");
    const column = columnWidth(prefix);
    width = Math.max(width, column);
    matches++;
    return { line, prefix, column, suffix: line.slice(index) };
  });
  if (matches < 2) return text;
  return lines.map(({ line, prefix, column, suffix }) =>
    prefix === undefined ? line : prefix + " ".repeat(width - column + 1) + suffix,
  ).join("\n");
}
