import youtubePins from './youtube-runtime-pins.json' with { type: 'json' };

/** 已验证资源候选的清单摘要；未登记平台保持不可用。 */
export const RESEARCH_RUNTIME_PINS: Record<string, string> = {
  'darwin-arm64': '2c6cfd11970a1c667106c46d3fa4243d8e8749b7c3c02fe975bdc1795ae67d44'
};
export const YOUTUBE_TOOL_SHA256 = '1fa6733c37ea6fb51c99ad8fe785e7b7e5f3246c9b980230329d4fb72ed8d4d6';
export const YOUTUBE_LICENSE_SHA256 = {
  LICENSE: '7e12e5df4bae12cb21581ba157ced20e1986a0508dd10d0e8a4ab9a4cf94e85c',
  'THIRD_PARTY_LICENSES.txt': '472aefe951c7db35e1657c1d13fd337140511ed6f2b329205105ad441c5a02b7'
};
export const RESEARCH_YOUTUBE_PINS: Record<string, string> = youtubePins;
