import { mkdir, rename } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export async function stageWechatShare({ sourceRoot, work, bundle, bundleId, revision }) {
  const { prepareWechatChatShare, verifyWechatChatShare, wechatSharePath, wechatShareEntitlements } =
    await import(pathToFileURL(path.join(sourceRoot, 'scripts/prepare-wechat-chat-share.mjs')).href);
  const prepared = await prepareWechatChatShare({ sourceRoot, work, bundleId, revision, platform: 'darwin' });
  if (!prepared || prepared.bundleId !== bundleId) throw new Error('微信分享组件目标与工作台安装标识不符');

  const plugins = path.join(bundle, 'Contents', 'PlugIns');
  await mkdir(plugins, { recursive: true });
  const extension = path.join(plugins, 'ShareWorkbench.appex');
  await rename(wechatSharePath(work), extension);
  await verifyWechatChatShare(extension, prepared, wechatShareEntitlements(work));
  return prepared;
}
