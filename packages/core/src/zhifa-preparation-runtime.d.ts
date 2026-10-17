declare module "tuyan:zhifa-preparation" {
  export function orderAttachmentsForDownload<T extends { name: string }>(images: T[]): T[];
}
declare module "tuyan:zhifa-planning" {
  export const constraints: unknown;
  export function validateImportSchedule(input: unknown, constraints: unknown): import("./zhifa-planning.js").ScheduleValidation;
}
