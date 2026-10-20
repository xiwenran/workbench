import type { CodexModelOption } from './codex-account-types.js';

// /v3/config also returns IDE completion, navigation and media engines.
// Keep the live chat catalog extensible rather than freezing a model allowlist.
const auxiliary = /^(?:enhance|completion|nes|codewise)(?:[-_.]|$)|(?:^|[-_.])(?:image|seedance|video|embedding|rerank)(?:[-_.]|$)/i;
export function workbuddyModels(raw: unknown[]): CodexModelOption[] {
  const entries = raw.filter((m): m is Record<string, unknown> => !!m && typeof m === 'object' && !Array.isArray(m));
  const hasDefault = entries.some(m => m.id === 'default-model');
  const seen = new Set<string>();
  const result: CodexModelOption[] = [];
  for (const m of entries) {
    if (typeof m.id !== 'string' || !/^[a-zA-Z0-9._:-]{1,160}$/.test(m.id) || auxiliary.test(m.id) || seen.has(m.id) || hasDefault && m.id === 'auto') continue;
    seen.add(m.id);
    const name = typeof m.name === 'string' && m.name.trim() ? m.name.trim() : m.id;
    const match = typeof m.credits === 'string' ? /x\s*([0-9]+(?:\.[0-9]+)?)/i.exec(m.credits) : null;
    const rate = match ? Number(match[1]) : NaN;
    result.push({id:m.id,model:m.id,displayName:Number.isFinite(rate)?`${name} · ${rate.toFixed(2)}x`:name,
      isDefault:result.length===0,defaultReasoningEffort:'none',supportedReasoningEfforts:['none'],inputModalities:['text']});
  }
  return result;
}
