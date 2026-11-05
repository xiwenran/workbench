export interface CodexModelPreference { model: string; effort: string }
export interface CodexAccountIdentity { type: string; email: string | null; planType: string | null }
export interface CodexModelOption {
  id: string; model: string; displayName: string; isDefault: boolean;
  defaultReasoningEffort: string | null; supportedReasoningEfforts: string[];
  inputModalities?: string[];
  serviceTiers?: Array<{ id: string; name: string; description?: string }>;
  defaultServiceTier?: string | null;
}
export interface CodexRateLimitWindow { usedPercent: number | null; windowDurationMins: number | null; resetsAt: number | null }
export interface CodexRateLimitBucket { limitId: string; limitName: string | null; primary: CodexRateLimitWindow | null; secondary: CodexRateLimitWindow | null }
export interface CodexAccountEngine { managed: true; available: boolean; source: 'bundled'; runtimeVersion: string | null; platform: string | null; arch: string | null }
export interface CodexAccountStatus {
  engine: CodexAccountEngine;
  state: 'unavailable' | 'disconnected' | 'signed-out' | 'logging-in' | 'ready' | 'unsupported-account';
  account: CodexAccountIdentity | null; requiresOpenaiAuth: boolean | null;
  models: CodexModelOption[]; preference: CodexModelPreference | null;
  rateLimits: CodexRateLimitBucket[]; imageGeneration: 'unverified' | 'available' | 'failed';
  retainedLogins?: Array<'chatgpt' | 'apiKey'>;
  error?: string;
}
