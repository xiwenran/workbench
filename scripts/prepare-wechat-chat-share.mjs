import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';

export const wechatSharePath = work => path.join(work, 'wechat-share/ShareWorkbench.appex');
export const wechatShareEntitlements = work => path.join(work, 'wechat-share/Share.entitlements');
async function inventory(root) {
  const files = {};
  async function walk(directory) {
    for (const name of (await fs.readdir(directory)).sort()) {
      const file = path.join(directory, name), stat = await fs.lstat(file);
      if (stat.isDirectory()) await walk(file);
      else if (stat.isFile() && !stat.isSymbolicLink()) files[path.relative(root, file).split(path.sep).join('/')] = createHash('sha256').update(await fs.readFile(file)).digest('hex');
      else throw new Error('微信分享组件包含非普通文件');
    }
  }
  await walk(root); return files;
}
export async function prepareWechatChatShare({ sourceRoot, work, bundleId, revision, platform }) {
  if (platform !== 'darwin') return null;
  const buildRoot = path.join(work, 'wechat-share-build'); await fs.mkdir(buildRoot, { recursive: true });
  const host = execFileSync('/bin/bash', [path.join(sourceRoot, 'apps/wechat-share/build.sh'), 'workbench', bundleId, buildRoot, revision], { encoding: 'utf8' }).trim().split('\n').at(-1);
  const destination = wechatSharePath(work);
  await fs.mkdir(path.dirname(destination), { recursive: true });
  await fs.cp(path.join(host, 'Contents/PlugIns/WechatChatShare.appex'), destination, { recursive: true, force: false, errorOnExist: true });
  const entitlementData = await fs.readFile(path.join(sourceRoot, 'apps/wechat-share/Share.entitlements'));
  await fs.writeFile(wechatShareEntitlements(work), entitlementData, { flag: 'wx' });
  return { bundleId, files: await inventory(destination), entitlementsSha256: createHash('sha256').update(entitlementData).digest('hex') };
}
export async function verifyWechatChatShare(directory, expected, entitlements) {
  if (!expected || !/^com\.xili\.contentworkbench(?:\.(candidate|development))?$/.test(expected.bundleId) || !expected.files) throw new Error('缺少微信分享组件冻结记录');
  const actual = await inventory(directory);
  if (JSON.stringify(actual) !== JSON.stringify(expected.files)) throw new Error('微信分享组件与构建冻结记录不一致');
  if (!entitlements || createHash('sha256').update(await fs.readFile(entitlements)).digest('hex') !== expected.entitlementsSha256) throw new Error('微信分享组件权限文件与冻结记录不一致');
}
