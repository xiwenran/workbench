import { PublishingSafetyStop } from './publishing-safety.js';

export const publishingDiagnosticCodes = ['request-shape-unrecognized','request-query-present','request-body-unavailable','request-json-invalid','request-content-mismatch','response-http-unexpected','response-shape-unrecognized','response-read-failed','request-loading-failed','receipt-timeout',
  'response-request-id-invalid','response-body-unavailable','response-body-too-large','response-encoding-invalid','response-json-invalid','response-business-failed','response-success-unconfirmed','response-note-id-missing','response-note-id-invalid','response-note-id-conflict'] as const;
export type PublishingDiagnosticCode = typeof publishingDiagnosticCodes[number];
export interface PublishingDiagnostic { code: PublishingDiagnosticCode; at: string }
/** 只接收固定原因码；请求地址、正文、请求头和令牌均不进入记录。 */
export function normalizePublishingDiagnostic(code: unknown): PublishingDiagnostic {
  if (!publishingDiagnosticCodes.includes(code as PublishingDiagnosticCode)) throw new Error('发布诊断原因码无效');
  return { code: code as PublishingDiagnosticCode, at: new Date().toISOString() };
}

export const publishingSubmissionCodes = {
  validated: 'validation-passed',
  'pointer-intent': 'pointer-dispatch-intent',
  'pointer-released': 'pointer-release-completed',
  'create-request-observed': 'create-request-seen',
  'create-receipt-observed': 'create-receipt-seen'
} as const;
export type PublishingSubmissionStage = keyof typeof publishingSubmissionCodes;
export type PublishingSubmissionProgress = { [S in PublishingSubmissionStage]: { stage: S; code: typeof publishingSubmissionCodes[S]; at?: string } }[PublishingSubmissionStage];
export interface PublishingSubmissionLogEntry { stage: PublishingSubmissionStage; code: typeof publishingSubmissionCodes[PublishingSubmissionStage]; at: string }
export type PublishingSubmissionFailureCode = 'preflight-failed' | 'target-unavailable' | 'validation-failed' | 'progress-invalid' | 'progress-save-failed' | 'submission-unconfirmed'
  | 'source-changed' | 'safety-challenge' | 'safety-restricted' | 'safety-login' | 'safety-identity' | 'safety-page-changed' | 'safety-content-rejected';
const messages: Record<PublishingSubmissionFailureCode, string> = {
  'preflight-failed': '提交前检查未完成，尚未发送鼠标输入，请人工核对后再确认',
  'target-unavailable': '提交目标不可用，尚未发送鼠标输入，请人工核对',
  'validation-failed': '浏览器最终预览与任务的账号、内容或图片顺序不一致，或预览无法读取，已停止',
  'progress-invalid': '提交阶段记录不符合约定，已停止，请只核验原结果',
  'progress-save-failed': '提交阶段记录未能持久保存，已停止，请人工核验原结果',
  'submission-unconfirmed': '提交未取得可靠结果，请只执行核验，勿重复发布',
  'source-changed': '原笔记目录无法读取或图片已变化，本篇尚未发送',
  'safety-challenge': '页面要求安全验证，已停止，不自动重试',
  'safety-restricted': '页面提示账号受限，已停止发布',
  'safety-login': '登录已失效，请人工核对',
  'safety-identity': '账号身份不一致，已停止发布',
  'safety-page-changed': '页面结构或发布内容发生变化，已停止',
  'safety-content-rejected': '平台拒绝当前内容，已停止发布'
};
export interface PublishingSubmissionFailure { stage: PublishingSubmissionStage | 'not-started'; code: PublishingSubmissionFailureCode; at: string; noPointerInput: boolean }
export const MAX_SUBMISSION_LOG_ENTRIES = 64;
/** Only a controlled adapter may throw this before sending any mouse input. */
export class PublishingBeforeClickError extends Error {
  readonly code: PublishingSubmissionFailureCode;
  constructor(code: PublishingSubmissionFailureCode = 'preflight-failed') {
    const safe = Object.hasOwn(messages, code) ? code : 'preflight-failed';
    super(messages[safe]); this.code = safe;
  }
}
export function submissionFailureCode(error: unknown): PublishingSubmissionFailureCode {
  if (error instanceof PublishingBeforeClickError && Object.hasOwn(messages, error.code)) return error.code;
  if (error instanceof PublishingSafetyStop) {
    const code = `safety-${error.code}`;
    if (Object.hasOwn(messages, code)) return code as PublishingSubmissionFailureCode;
  }
  return 'submission-unconfirmed';
}
export function submissionFailureMessage(code: PublishingSubmissionFailureCode) { return messages[code]; }
export function normalizeSubmissionProgress(raw: unknown, stages: ReadonlySet<PublishingSubmissionStage>, channel: 'bitbrowser' | 'yixiaoer'): PublishingSubmissionLogEntry {
  const fail = (): never => { throw new PublishingBeforeClickError('progress-invalid'); };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return fail();
  const event = raw as Record<string, unknown>;
  if (Object.keys(event).some(key => !['stage', 'code', 'at'].includes(key)) || typeof event.stage !== 'string' || !Object.hasOwn(publishingSubmissionCodes, event.stage)) return fail();
  const stage = event.stage as PublishingSubmissionStage;
  if (event.code !== publishingSubmissionCodes[stage] || stages.has(stage) || event.at !== undefined && (typeof event.at !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(event.at) || !Number.isFinite(Date.parse(event.at)))) return fail();
  if (stage !== 'validated' && !stages.has('validated')) return fail();
  if (stage === 'pointer-released' && !stages.has('pointer-intent')) return fail();
  if (stage === 'create-request-observed' && channel === 'bitbrowser' && !stages.has('pointer-intent')) return fail();
  if (stage === 'create-receipt-observed' && !stages.has('create-request-observed')) return fail();
  return { stage, code: publishingSubmissionCodes[stage], at: new Date().toISOString() };
}
