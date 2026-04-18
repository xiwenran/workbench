import type { WorkbenchApi } from "../shared/contracts.js";

declare global {
  interface Window {
    contentWorkbench: WorkbenchApi;
    workbenchApi: WorkbenchApi;
  }
}

export {};
