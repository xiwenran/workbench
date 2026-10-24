import type { MaintenancePreview, MaintenanceResult } from "@core/knowledge-maintenance-io.js";
import type { PublicationInspection, PublicationPreviewInput } from "@core/knowledge-publication-service.js";
import type { ProfileInspection, ProfilePreviewInput } from "@core/knowledge-profile-service.js";
export type { MaintenancePreview, MaintenanceResult, PublicationInspection, ProfileInspection };
export class KnowledgeMaintenanceApiError extends Error {
  constructor(message: string, readonly code?: string, readonly result?: MaintenanceResult, readonly missingPaths?: string[]) { super(message); }
}
async function request<T>(flow: "publication" | "profile", operation: "inspect" | "preview" | "confirm", input: unknown): Promise<T> {
  const response = await fetch(`/api/knowledge/maintenance/${flow}/${operation}`, { method: "POST", credentials: "same-origin", cache: "no-store", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input) });
  if (!response.ok) {
    const value = await response.json().catch(() => null) as { error?: string; code?: string; result?: MaintenanceResult; missingPaths?: string[] } | null;
    throw new KnowledgeMaintenanceApiError(value?.error ?? "知识维护未完成，请核对本次操作", value?.code, value?.result, value?.missingPaths);
  }
  return await response.json() as T;
}
type Confirmation = { previewId: string; expectedPreviewHash: string; confirmed: true };
export const knowledgeMaintenanceApi = {
  publicationInspect: () => request<PublicationInspection>("publication", "inspect", {}),
  publicationPreview: (input: PublicationPreviewInput) => request<MaintenancePreview>("publication", "preview", input),
  publicationConfirm: (input: Confirmation) => request<MaintenanceResult>("publication", "confirm", input),
  profileInspect: (path?: string) => request<ProfileInspection>("profile", "inspect", path === undefined ? {} : { path }),
  profilePreview: (input: ProfilePreviewInput) => request<MaintenancePreview>("profile", "preview", input),
  profileConfirm: (input: Confirmation) => request<MaintenanceResult>("profile", "confirm", input)
};
