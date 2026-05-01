import buildInfo from "./build-info.json" with { type: "json" };

// __APP_VERSION__ 由 vite.config.ts 在构建时注入
declare const __APP_VERSION__: string;

const version = typeof __APP_VERSION__ !== "undefined" ? __APP_VERSION__ : "dev";
const commit = buildInfo.commit && buildInfo.commit !== "dev" ? buildInfo.commit : "";

export const APP_VERSION = commit ? `v${version} (${commit})` : `v${version} dev`;
export const APP_BUILD_TIME = buildInfo.buildTime || "";
