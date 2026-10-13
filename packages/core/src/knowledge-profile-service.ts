import { randomUUID } from "node:crypto";
import { KnowledgeLibrary, type KnowledgeAppendTarget, type KnowledgeConnection } from "./knowledge-library.js";
import { maintenanceBackup, maintenanceChange, maintenanceConfirmation, maintenanceConnection, maintenanceFail, maintenanceFields, maintenanceHash, maintenanceId, maintenanceJournal, maintenanceLock, maintenancePreview, maintenanceReplace, maintenanceStructure, maintenanceUnchanged, maintenanceVersion, MAINTENANCE_TTL, KnowledgeMaintenanceError, type MaintenancePreview, type MaintenanceResult, type MaintenanceSection } from "./knowledge-maintenance-io.js";

export const PROFILE_PATHS = ["关于我/项目总览.md", "关于我/任务看板.md"] as const;
export interface ProfileRow { id: string; values: string[] }
export interface ProfileTable { id: string; headers: string[]; rows: ProfileRow[] }
export interface ProfileTask { id: string; content: string; sectionId: string; checked: boolean }
export interface ProfileInspection { inspectId: string; expiresAt: number; tables: ProfileTable[]; tasks: ProfileTask[]; sections: { id: string; title: string }[]; unavailable: string[] }
export type ProfilePreviewInput = { inspectId: string; operation: "table_update" | "table_add"; tableId: string; rowId?: string; cellValues: string[] } | { inspectId: string; operation: "task_move"; itemId: string; sectionId: string; checked?: boolean };
interface Row extends ProfileRow { start: number; end: number; raw: string; segments: string[] }
interface Table extends ProfileTable { rows: Row[]; end: number; ending: string; leading: boolean; trailing: boolean }
interface Task extends ProfileTask { start: number; end: number }
interface Inspection { public: ProfileInspection; connection: KnowledgeConnection; originals: KnowledgeAppendTarget[]; version: string; tables: Table[]; tasks: Task[]; sections: MaintenanceSection[] }
interface Binding { inspection: Inspection; preview: MaintenancePreview; original: KnowledgeAppendTarget; bytes: Buffer }

function cells(line: string) {
  // 复杂转义、行内代码管道和 HTML 不作猜测；结构未知时保留原文并报告不可用。
  if (line.includes("\\|") || line.includes("`") || /<\/?[a-z]/i.test(line)) return null;
  const trimmed = line.trim(); const leading = trimmed.startsWith("|"), trailing = trimmed.endsWith("|");
  if (!trimmed.includes("|")) return null;
  const segments = line.split("|");
  return { segments, leading, trailing, values: segments.slice(leading ? 1 : 0, trailing ? -1 : undefined).map(value => value.trim()) };
}
function parseOverview(original: KnowledgeAppendTarget): { tables: Table[]; unavailable: string[] } {
  const structure = maintenanceStructure(original.content), tables: Table[] = [], unavailable: string[] = [];
  for (const token of structure.tokens.filter(token => token.type === "table_open" && token.level === 0 && token.map && token.map[0] > structure.frontmatter)) {
    const [start, end] = token.map!; const header = cells(structure.lines[start]!.text);
    if (!header || header.values.length > 20 || !header.values.length || header.values.some(value => !value || value.length > 100) || new Set(header.values).size !== header.values.length) { unavailable.push("表格列名缺失、重复或结构不支持"); continue; }
    const rows: Row[] = []; let valid = true;
    for (let line = start + 2; line < end; line++) {
      const source = structure.lines[line]!, parsed = cells(source.text);
      if (!parsed || parsed.values.length !== header.values.length || parsed.leading !== header.leading || parsed.trailing !== header.trailing) { valid = false; break; }
      rows.push({ id: maintenanceHash(`${maintenanceHash(original.bytes)}:row:${line}:${source.text}`), values: parsed.values, start: source.start, end: source.end, raw: source.text, segments: parsed.segments });
    }
    if (!valid || new Set(rows.map(row => JSON.stringify(row.values))).size !== rows.length) { unavailable.push("表格行重复或结构不能唯一定位"); continue; }
    const final = structure.lines[end - 1]!;
    tables.push({ id: maintenanceHash(`${maintenanceHash(original.bytes)}:table:${start}:${header.values.join("|")}`), headers: header.values, rows, end: final.end, ending: original.content.slice(final.start + final.text.length, final.end) || (original.content.includes("\r\n") ? "\r\n" : "\n"), leading: header.leading, trailing: header.trailing });
  }
  const counts = new Map<string, number>(); for (const table of tables) { const key = JSON.stringify(table.headers); counts.set(key, (counts.get(key) ?? 0) + 1); }
  const unique = tables.filter(table => counts.get(JSON.stringify(table.headers)) === 1);
  if (unique.length !== tables.length) unavailable.push("相同表头存在多张表，不能唯一定位");
  if (!unique.length && !unavailable.length) unavailable.push("项目总览没有可唯一定位的标准 Markdown 表格");
  return { tables: unique, unavailable };
}
function parseTasks(original: KnowledgeAppendTarget) {
  const structure = maintenanceStructure(original.content), tasks: Task[] = [];
  for (const token of structure.tokens.filter(token => token.type === "list_item_open" && token.level === 1 && token.map && token.map[0] > structure.frontmatter)) {
    const [start, end] = token.map!, line = structure.lines[start]!, match = /^ {0,3}[-*+] \[([ xX])\]\s+\S/.exec(line.text);
    if (!match) continue;
    const section = structure.sections.filter(section => line.start >= section.start && line.start < section.end).sort((a, b) => b.line - a.line)[0];
    if (!section) continue;
    const finish = structure.lines[end - 1]?.end ?? original.content.length, content = original.content.slice(line.start, finish);
    tasks.push({ id: maintenanceHash(`${maintenanceHash(original.bytes)}:task:${start}:${content}`), content, start: line.start, end: finish, sectionId: section.id, checked: match[1]!.toLowerCase() === "x" });
  }
  const unique = tasks.filter(task => tasks.filter(other => other.content.trim() === task.content.trim()).length === 1);
  const unavailable = tasks.length !== unique.length ? ["看板存在重复任务块，重复条目不可选"] : [];
  if (!unique.length) unavailable.push("任务看板没有可唯一定位的标准 Markdown 任务块与现存章节，任务移动不可用");
  return { tasks: unique, sections: structure.sections, unavailable };
}

/** 固定两页的结构化维护；不开放整页替换或未存在布局。 */
export class KnowledgeProfileService {
  private inspections = new Map<string, Inspection>(); private previews = new Map<string, Binding>();
  constructor(private library: KnowledgeLibrary, private appDataDir: string, private version = maintenanceVersion, private now = Date.now) {}
  async inspectBound(expected: KnowledgeConnection): Promise<ProfileInspection> { return this.inspect({}, expected); }
  async inspect(value: unknown = {}, expected?: KnowledgeConnection): Promise<ProfileInspection> {
    if (Object.keys(maintenanceFields(value, [])).length) return maintenanceFail("读取不接受自定义范围");
    if (expected) await this.library.assertConnection(expected);
    const connection = await maintenanceConnection(this.library, PROFILE_PATHS); const version = await this.version();
    if (expected) await this.library.assertConnection(expected);
    const originals: KnowledgeAppendTarget[] = [];
    for (const target of PROFILE_PATHS) originals.push(await this.library.snapshotAppendTarget(target, connection));
    const overview = parseOverview(originals[0]!), board = parseTasks(originals[1]!);
    await maintenanceUnchanged(this.library, connection, originals);
    if (version !== await this.version()) return maintenanceFail("记录流程来源已变化", "MAINTENANCE_VERSION_CHANGED", 409);
    this.prune(); if (this.inspections.size >= 32) return maintenanceFail("待审阅结构过多，请稍后重试", "MAINTENANCE_CAPACITY", 409);
    const publicValue: ProfileInspection = { inspectId: randomUUID(), expiresAt: this.now() + MAINTENANCE_TTL, tables: overview.tables.map(table => ({ id: table.id, headers: table.headers, rows: table.rows.map(row => ({ id: row.id, values: row.values })) })), tasks: board.tasks.map(task => ({ id: task.id, content: task.content, sectionId: task.sectionId, checked: task.checked })), sections: board.sections.map(section => ({ id: section.id, title: section.title })), unavailable: [...overview.unavailable, ...board.unavailable] };
    this.inspections.set(publicValue.inspectId, { public: publicValue, connection, originals, version, tables: overview.tables, tasks: board.tasks, sections: board.sections }); return publicValue;
  }
  private prune() { for (const [id, value] of this.inspections) if (value.public.expiresAt <= this.now()) this.inspections.delete(id); for (const [id, value] of this.previews) if (value.preview.expiresAt <= this.now()) this.previews.delete(id); }
  private async frozen(inspection: Inspection) {
    await maintenanceUnchanged(this.library, inspection.connection, inspection.originals);
    if (inspection.public.expiresAt <= this.now() || await this.version() !== inspection.version) return maintenanceFail("读取结果过期或流程来源已变化，请重新读取", "MAINTENANCE_VERSION_CHANGED", 409);
  }
  async preview(value: unknown): Promise<MaintenancePreview> {
    const body = maintenanceFields(value, ["inspectId", "operation", "tableId", "rowId", "cellValues", "itemId", "sectionId", "checked"]), inspectId = maintenanceId(body.inspectId);
    const inspection = this.inspections.get(inspectId); if (!inspection) return maintenanceFail("结构读取不存在或已过期", "MAINTENANCE_INSPECTION_UNAVAILABLE", 409);
    await this.frozen(inspection); let original: KnowledgeAppendTarget, after: string, action: string, section: string | undefined;
    if (body.operation === "table_update" || body.operation === "table_add") {
      if (body.itemId !== undefined || body.sectionId !== undefined || body.checked !== undefined) return maintenanceFail("表格请求含不适用字段");
      const table = inspection.tables.find(table => table.id === maintenanceId(body.tableId)); if (!table) return maintenanceFail("表格对象未知或无法唯一定位");
      if (!Array.isArray(body.cellValues) || body.cellValues.length !== table.headers.length || body.cellValues.some(value => typeof value !== "string" || value.length > 1000 || /[\x00-\x1f\x7f|]/.test(value))) return maintenanceFail("单元格需为绑定原列数的单行文字，每格最多 1000 字符");
      const values = body.cellValues as string[]; original = inspection.originals[0]!;
      if (body.operation === "table_update") {
        const row = table.rows.find(row => row.id === maintenanceId(body.rowId)); if (!row) return maintenanceFail("表格行对象未知或重复");
        const segments = [...row.segments]; const shift = table.leading ? 1 : 0;
        values.forEach((value, index) => { if (value !== row.values[index]) { const old = segments[index + shift]!; segments[index + shift] = (old.match(/^\s*/)?.[0] ?? "") + value + (old.match(/\s*$/)?.[0] ?? ""); } });
        after = original.content.slice(0, row.start) + segments.join("|") + original.content.slice(row.start + row.raw.length); action = "更新明确选中的项目行";
      } else {
        if (body.rowId !== undefined) return maintenanceFail("新增表格行不接受既有行引用");
        if (table.rows.some(row => JSON.stringify(row.values) === JSON.stringify(values))) return maintenanceFail("表格已有相同内容行", "MAINTENANCE_DUPLICATE");
        const row = (table.leading ? "|" : "") + values.map(value => " " + value + " ").join("|") + (table.trailing ? "|" : "");
        const prefix = table.end && !/[\r\n]$/.test(original.content.slice(0, table.end)) ? table.ending : "";
        after = original.content.slice(0, table.end) + prefix + row + table.ending + original.content.slice(table.end); action = "向明确选中的现存表格新增一行";
      }
    } else if (body.operation === "task_move") {
      if (body.tableId !== undefined || body.rowId !== undefined || body.cellValues !== undefined || (body.checked !== undefined && typeof body.checked !== "boolean")) return maintenanceFail("任务移动请求含不适用字段");
      const task = inspection.tasks.find(task => task.id === maintenanceId(body.itemId)), target = inspection.sections.find(section => section.id === maintenanceId(body.sectionId));
      if (!task || !target || target.id === task.sectionId || target.start <= task.start && task.end <= target.end) return maintenanceFail("请选择唯一任务块和其它现存章节");
      original = inspection.originals[1]!; let block = task.content;
      if (typeof body.checked === "boolean") block = block.replace(/^([ ]{0,3}[-*+] \[)[ xX](\])/, `$1${body.checked ? "x" : " "}$2`);
      const without = original.content.slice(0, task.start) + original.content.slice(task.end);
      const insertAt = target.end > task.end ? target.end - (task.end - task.start) : target.end;
      const ending = original.content.includes("\r\n") ? "\r\n" : "\n";
      const prefix = insertAt > 0 && !/[\r\n]$/.test(without.slice(0, insertAt)) ? ending : "";
      const suffix = /[\r\n]$/.test(block) ? "" : ending;
      after = without.slice(0, insertAt) + prefix + block + suffix + without.slice(insertAt); action = "移动完整任务块"; section = target.title;
    } else return maintenanceFail("不支持的个人资料维护类型");
    if (after === original.content) return maintenanceFail("本次没有内容变化", "MAINTENANCE_NO_CHANGE");
    const preview = maintenancePreview([maintenanceChange(original.path, original.content, after, action, { section })], inspection.version, this.now());
    this.prune(); if (this.previews.size >= 32) return maintenanceFail("待确认预览过多", "MAINTENANCE_CAPACITY", 409);
    await this.frozen(inspection); this.previews.set(preview.previewId, { inspection, preview, original, bytes: Buffer.from(after, "utf8") }); return preview;
  }
  async previewBound(value: unknown, expected: KnowledgeConnection): Promise<MaintenancePreview> {
    await this.library.assertConnection(expected);
    const body = maintenanceFields(value, ["inspectId", "operation", "tableId", "rowId", "cellValues", "itemId", "sectionId", "checked"]);
    const inspection = this.inspections.get(maintenanceId(body.inspectId));
    if (!inspection || JSON.stringify(inspection.connection) !== JSON.stringify(expected)) return maintenanceFail("维护结构不属于本会话连接", "MAINTENANCE_BINDING_CHANGED", 409);
    const preview = await this.preview(value); await this.library.assertConnection(expected); return preview;
  }
  async getPreviewBound(previewId: string, previewHash: string, expected: KnowledgeConnection): Promise<MaintenancePreview> {
    await this.library.assertConnection(expected);
    const binding = this.previews.get(previewId);
    if (!binding || binding.preview.previewHash !== previewHash || JSON.stringify(binding.inspection.connection) !== JSON.stringify(expected)) return maintenanceFail("维护建议已失效，请返回会话修订", "PREVIEW_UNAVAILABLE", 409);
    await this.frozen(binding.inspection); return structuredClone(binding.preview);
  }
  async confirm(value: unknown): Promise<MaintenanceResult> {
    const input = maintenanceConfirmation(value), binding = this.previews.get(input.previewId);
    if (!binding) return maintenanceFail("预览不存在或已消费", "PREVIEW_UNAVAILABLE", 409);
    this.previews.delete(input.previewId);
    if (binding.preview.previewHash !== input.expectedPreviewHash || binding.preview.expiresAt <= this.now()) return maintenanceFail("预览不匹配或已过期", "PREVIEW_CHANGED", 409);
    const release = maintenanceLock(binding.inspection.originals.map(original => original.target));
    let journal: Awaited<ReturnType<typeof maintenanceBackup>> | undefined, attempted = false;
    try {
      const guard = () => this.frozen(binding.inspection); await guard();
      journal = await maintenanceBackup(this.appDataDir, [binding.original]); await guard();
      await maintenanceReplace(this.library, binding.inspection.connection, binding.original, binding.bytes, guard, () => { attempted = true; });
      await maintenanceUnchanged(this.library, binding.inspection.connection, binding.inspection.originals.filter(original => original !== binding.original));
      if (await this.version() !== binding.inspection.version) return maintenanceFail("写入后来源版本变化，结果待核对", "MAINTENANCE_VERSION_CHANGED", 409);
      journal.result.status = "saved"; journal.result.changed = [binding.original.path]; journal.result.unchanged = [];
      await maintenanceJournal(journal); return journal.result;
    } catch (error) {
      if (!journal) throw error;
      journal.result.status = attempted ? "partial" : "not_written"; journal.result.unverified = attempted ? [binding.original.path] : []; journal.result.unchanged = attempted ? [] : [binding.original.path]; journal.result.error = error instanceof Error ? error.message : "更新失败";
      try { await maintenanceJournal(journal); } catch (journalError) { journal.result.error += `；操作记录更新失败：${journalError instanceof Error ? journalError.message : "存储错误"}`; }
      throw new KnowledgeMaintenanceError("个人资料维护未完成；请核对原文备份与操作记录，本次不会自动重试或回滚", error instanceof KnowledgeMaintenanceError ? error.code : "MAINTENANCE_WRITE_FAILED", 500, journal.result);
    } finally { release(); }
  }
}
