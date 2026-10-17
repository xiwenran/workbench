declare module "tuyan:zhifa-preparation" {
  export function orderAttachmentsForDownload<T extends { name: string }>(images: T[]): T[];
}
