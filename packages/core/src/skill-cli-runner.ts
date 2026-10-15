export function shellQuote(value: string) {
  // null byte 在 POSIX shell 中会截断参数，需过滤
  const safe = value.replaceAll("\x00", "");
  return `'${safe.replaceAll("'", `'\\''`)}'`;
}
export function joinCommand(command: string, args: string[]) {
  return [command, ...args].map(shellQuote).join(" ");
}
