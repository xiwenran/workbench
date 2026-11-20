import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

const slots = ["batch-input", "batch-output", "office-input", "office-output"] as const;
export type RongjingDirectorySlot = typeof slots[number];

export function rongjingDirectorySlot(value: unknown): RongjingDirectorySlot {
  const slot = slots.find(candidate => candidate === value);
  if (!slot) throw new Error("导入导出路径类型无效");
  return slot;
}

function validDirectory(value: unknown): value is string {
  return typeof value === "string" && value.length <= 4096 && !value.includes("\0") && path.isAbsolute(value);
}

export class RongjingDirectories {
  private readonly file: string;
  private saving: Promise<void> = Promise.resolve();

  constructor(private readonly dataRoot: string) {
    this.file = path.join(dataRoot, "rongjing-directories.json");
  }

  private async read(): Promise<Partial<Record<RongjingDirectorySlot, string>>> {
    try {
      const info = await fs.lstat(this.file);
      if (!info.isFile() || info.size > 65536) throw new Error("记录文件无效");
      const values = JSON.parse(await fs.readFile(this.file, "utf8"));
      if (!values || typeof values !== "object" || Array.isArray(values)) throw new Error("记录格式无效");
      return Object.fromEntries(slots.filter(slot => validDirectory(values[slot])).map(slot => [slot, values[slot]]));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
      throw new Error("无法读取上次使用的文件夹");
    }
  }

  async get(slot: RongjingDirectorySlot): Promise<string | undefined> {
    await this.saving;
    return (await this.read())[slot];
  }

  remember(slot: RongjingDirectorySlot, directory: string): Promise<void> {
    const action = this.saving.then(async () => {
      if (!validDirectory(directory)) throw new Error("所选文件夹路径无效");
      const values = await this.read();
      const temporary = `${this.file}.${randomUUID()}.tmp`;
      await fs.mkdir(this.dataRoot, { recursive: true });
      const file = await fs.open(temporary, "wx", 0o600);
      try {
        try { await file.writeFile(JSON.stringify({ ...values, [slot]: directory })); }
        finally { await file.close(); }
        await fs.rename(temporary, this.file);
      } catch (error) {
        await fs.rm(temporary, { force: true });
        throw error;
      }
    });
    this.saving = action.catch(() => {});
    return action;
  }
}
