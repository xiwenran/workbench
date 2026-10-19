import test from "node:test";
import assert from "node:assert/strict";
import { CLOUD_PUBLISHER_RELEASE, getCloudPublisherInstallation } from "./cloud-publisher-install.js";

const candidate = "https://github.com/xiwenran/zhifa-downloads/releases/download/linux-agent-preview-20261019";

test("私有阶段只能预览，不生成可直接使用的云端安装入口", () => {
  const value = getCloudPublisherInstallation(null);
  assert.equal(value.ready, false);
  assert.match(value.instructions, /下载入口尚未开放/);
  assert.doesNotMatch(value.instructions, /\/xiwenran\/bjfb|\/Users\//);
});

test("公开入口的安装说明固定版本和校验值，默认只启动服务", () => {
  // 只测试说明生成，不表示候选地址已经发布或可下载。
  const value = getCloudPublisherInstallation(candidate);
  assert.equal(value.ready, true);
  assert.ok(value.instructions.includes(candidate + "/cloud-install.md"));
  assert.ok(value.instructions.includes(candidate + "/install-linux.sh"));
  assert.ok(value.instructions.includes(CLOUD_PUBLISHER_RELEASE.commit));
  for (const item of Object.values(CLOUD_PUBLISHER_RELEASE.packages)) {
    assert.ok(value.instructions.includes(candidate + "/" + item.filename));
    assert.ok(value.instructions.includes(item.sha256));
  }
  assert.match(value.instructions, /先只启动服务/);
  assert.match(value.instructions, /等待我确认后再启用发布/);
  assert.match(value.instructions, /不需要源码仓库权限/);
  assert.doesNotMatch(value.instructions, /git clone|npm install|docker run|Bearer /);
});

test("安装说明拒绝非固定发行地址和带凭据的URL", () => {
  const credentials = new URL(candidate); credentials.username = "sample-user"; credentials.password = "sample-password";
  for (const base of [candidate.replace("https:", "http:"), credentials.href, candidate + "?token=sample", "https://untrusted.invalid/download", candidate + "/../other"]) {
    assert.throws(() => getCloudPublisherInstallation(base), /下载地址/);
  }
});
