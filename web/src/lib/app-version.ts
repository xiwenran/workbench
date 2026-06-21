// 网页版不需要 build-info.json，版本由 package.json 注入
declare const __APP_VERSION__: string;

const version = typeof __APP_VERSION__ !== "undefined" ? __APP_VERSION__ : "dev";

export const APP_VERSION = `v${version}`;
export const APP_BUILD_TIME = "";
