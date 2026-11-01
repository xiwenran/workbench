import { storageError } from '../../../packages/core/src/provider-storage-error.js';

export interface MigrationTarget {
  id: string;
  label: string;
  status(): Promise<string>;
  migrate(): Promise<string>;
}
export interface MigrationSummary { pending: Array<{ id: string; label: string }> }
export interface MigrationResult { cancelled: boolean; migrated: string[]; skipped: string[]; failed: Array<{ label: string; error: string }> }

/** Only the native host owns target selection. No credential value crosses this interface. */
export class CredentialMigration {
  #busy = false;
  constructor(private targets: MigrationTarget[]) {}
  async status(): Promise<MigrationSummary> {
    const pending: MigrationSummary['pending'] = [];
    for (const target of this.targets) if (['legacy-plaintext', 'legacy-encrypted'].includes(await target.status())) pending.push({ id: target.id, label: target.label });
    return { pending };
  }
  async confirm(ask: (summary: MigrationSummary) => Promise<boolean>): Promise<MigrationResult> {
    if (this.#busy) throw new Error('凭据迁移正在处理，请等待本次结果。');
    this.#busy = true;
    try {
      const summary = await this.status();
      const result: MigrationResult = { cancelled: false, migrated: [], skipped: [], failed: [] };
      if (!summary.pending.length) return result;
      if (!await ask(summary)) return { ...result, cancelled: true };
      for (const item of summary.pending) {
        const target = this.targets.find(target => target.id === item.id)!;
        try {
          // A new login while the dialog was open supersedes the old migration.
          if (!['legacy-plaintext', 'legacy-encrypted'].includes(await target.status())) { result.skipped.push(item.label); continue; }
          const state = await target.migrate();
          if (!['local', 'session'].includes(state)) throw new Error('未完成迁移');
          result.migrated.push(item.label);
        } catch (error) { result.failed.push({ label: item.label, error: storageError(error).message }); }
      }
      return result;
    } finally { this.#busy = false; }
  }
}
