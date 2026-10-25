export interface LarkCloudSource {
  kind: "feishu_document";
  originalUrl: string; finalUrl: string; documentId: string; wikiNodeId?: string;
  retrievedAt: string; accountId: string; title: string | null; body: string; sha256: string;
  missingFields: string[]; trust: "external_reference";
}
export interface LarkDocumentRequest {
  id: string; fingerprint: string; threadId: string; cwd: string; projectId?: string;
  accountId: string; operation: "create" | "append"; targetUrl: string;
  sourcePath: string; sourceSha256: string; title: string; markdown: string;
  before?: LarkCloudSource; createdAt: string;
  state: "preview" | "inflight" | "unknown" | "verified" | "readback_matched" | "superseded";
  resultUrl?: string; resultDocumentId?: string; readback?: LarkCloudSource;
}
export interface LarkDocumentMessage {
  kind: "source" | "preview" | "result";
  message: string; source?: LarkCloudSource; request?: LarkDocumentRequest;
}
