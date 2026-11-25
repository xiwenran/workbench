const prefix = "本轮商品参考模板：";

function cleanNames(names: string[]): string[] {
  return [...new Set(names.map(name => name.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, 120)).filter(Boolean))].slice(0, 32);
}

export function productTemplateHint(names: string[]): string {
  return `\n${prefix}${JSON.stringify(cleanNames(names))}`;
}

export function splitProductTemplateHint(value: string): { body: string; names: string[] } {
  const match = /(^|\r?\n)本轮商品参考模板：(\[[^\r\n]*\])(?=\r?\n|$)/.exec(value);
  if (!match || match[2]!.length > 8192) return { body: value, names: [] };
  try {
    const names: unknown = JSON.parse(match[2]!);
    if (!Array.isArray(names) || !names.length || !names.every(name => typeof name === "string")) return { body: value, names: [] };
    return { body: (value.slice(0, match.index) + value.slice(match.index + match[0].length)).trimEnd(), names: cleanNames(names) };
  } catch {
    return { body: value, names: [] };
  }
}
