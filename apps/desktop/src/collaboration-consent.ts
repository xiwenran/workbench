import { generateKeyPairSync, sign } from "node:crypto";
import type { CollaborationConfirmInput, CollaborationPreview, CollaborationConfirmResult } from "../../../packages/core/src/conversation-types.js";
import { collaborationConsentPayload, collaborationFields, collaborationId } from "../../../packages/core/src/conversation-collaboration-store.js";

/** 缓存的提交异常仍保留已尝试投递的事实，供 IPC 区分结果未知。 */
export class CollaborationSubmissionError extends Error {
  readonly status?: number;
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    if (cause && typeof cause === "object" && "status" in cause && typeof cause.status === "number") this.status = cause.status;
  }
}

/** 私钥仅驻留宿主进程；网页和模型只接触校验公钥。 */
export class DesktopCollaborationConsent {
  readonly #keys = generateKeyPairSync("ed25519");
  readonly publicKey = this.#keys.publicKey.export({ type: "spki", format: "pem" }).toString();
  readonly #operations = new Map<string, { payload: string; result: Promise<CollaborationConfirmResult | null> }>();

  confirm(threadId: string, input: CollaborationConfirmInput, hooks: {
    readPreview(): Promise<CollaborationPreview>;
    ask(preview: CollaborationPreview): Promise<boolean>;
    submit(input: CollaborationConfirmInput): Promise<CollaborationConfirmResult>;
  }): Promise<CollaborationConfirmResult | null> {
    if (typeof threadId !== "string" || !/^[a-zA-Z0-9_-]{1,256}$/.test(threadId)) throw new Error("会话标识无效");
    collaborationFields(input, ["operationId", "previewId", "expectedContractHash", "confirmed"]);
    for (const id of [input.operationId, input.previewId]) collaborationId(id);
    if (input.confirmed !== true || typeof input.expectedContractHash !== "string") throw new Error("确认参数无效");
    const payload = JSON.stringify([threadId, input]);
    const old = this.#operations.get(input.operationId);
    if (old) {
      if (old.payload !== payload) throw new Error("同一操作已绑定其他范围");
      return old.result;
    }
    const result = Promise.resolve().then(async () => {
      const preview = await hooks.readPreview();
      if (preview.previewId !== input.previewId || preview.controllerThreadId !== threadId || preview.contractHash !== input.expectedContractHash || preview.expiresAt <= Date.now() || preview.consumedBy) throw new Error("确认卡已变化，请重新核对");
      if (!await hooks.ask(preview)) return null;
      const expiresAt = Math.min(preview.expiresAt, Date.now() + 120000);
      if (expiresAt <= Date.now()) throw new Error("确认卡已过期");
      const signature = sign(null, collaborationConsentPayload(threadId, input, expiresAt), this.#keys.privateKey).toString("base64");
      try { return await hooks.submit({ ...input, consent: { expiresAt, signature } }); }
      catch (error) { throw new CollaborationSubmissionError(error); }
    });
    this.#operations.set(input.operationId, { payload, result });
    return result;
  }
}
