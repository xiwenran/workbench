/** 复用原扫描边界：有子目录时按直属子目录分组，否则取根目录图片。 */
export function groupSelectedImages(files: File[], directory: boolean) {
  const valid = files.filter(file => {
    const parts = (file.webkitRelativePath || file.name).split("/");
    return parts.every(part => !part.startsWith(".") && !part.startsWith("~$")) && /\.(png|jpe?g|webp|bmp|tiff?)$/i.test(file.name);
  });
  const hasSubfolders = directory && files.some(file => {
    const parts = file.webkitRelativePath.split("/");
    return parts.length >= 3 && !parts[1]!.startsWith(".");
  });
  const groups = new Map<string, File[]>();
  for (const file of valid) {
    const parts = (file.webkitRelativePath || file.name).split("/");
    if (directory && (hasSubfolders ? parts.length !== 3 : parts.length !== 2)) continue;
    const name = directory ? (hasSubfolders ? parts[1]! : parts[0]!) : "图片批量";
    groups.set(name, [...(groups.get(name) ?? []), file]);
  }
  const sorted = [...groups.entries()].sort(([a], [b]) => a.localeCompare(b, "zh-CN", { numeric: true })).map(([name, images]) => ({ name, files: images.sort((a, b) => a.name.localeCompare(b.name, "zh-CN", { numeric: true })) }));
  return { groups: sorted, accepted: sorted.reduce((sum, group) => sum + group.files.length, 0), skipped: files.length - sorted.reduce((sum, group) => sum + group.files.length, 0) };
}
