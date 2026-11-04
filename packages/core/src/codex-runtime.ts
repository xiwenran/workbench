import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import manifest from "../../../vendor/codex/manifest.json" with { type: "json" };
import { stopOwnedProcess } from "./owned-process.js";

export interface CodexRuntimeDescription {
  source: "bundled";
  platform: string;
  arch: string;
  executablePath: string;
  codexHome: string;
  version: string;
}

export class CodexRuntimeUnavailableError extends Error {
  readonly code = "CODEX_RUNTIME_UNAVAILABLE";
  constructor(message: string, options?: ErrorOptions) { super(message, options); this.name = "CodexRuntimeUnavailableError"; }
}

export async function codexFileSha256(file: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

/** 商品技能仅复制到工作台自己的引擎目录，不修改用户全局技能。 */
export async function installProductWorkspaceSkills(resourceRoot: string, codexHome: string): Promise<void> {
  const root = await fs.realpath(resourceRoot);
  const assertTree = async (directory: string): Promise<void> => {
    const info = await fs.lstat(directory);
    if (info.isSymbolicLink()) throw new Error("商品技能资源不能包含重定向");
    if (info.isDirectory()) for (const entry of await fs.readdir(directory)) await assertTree(path.join(directory, entry));
  };
  const pairs = ["xiaohongshu-product-upload", "baidu-netdisk"].map(name => ({
    name, source: path.join(root, "product-workspace", "skills", name), destination: path.join(codexHome, "skills", name)
  }));
  for (const pair of pairs) {
    if (await fs.realpath(pair.source) !== pair.source) throw new Error("商品技能资源路径无效");
    await fs.access(path.join(pair.source, "SKILL.md"));
    await assertTree(pair.source);
    try { await assertTree(pair.destination); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
  await fs.mkdir(path.join(codexHome, "skills"), { recursive: true, mode: 0o700 });
  for (const pair of pairs) await fs.cp(pair.source, pair.destination, { recursive: true, force: true });
}

export async function installMobileDouyinSkill(resourceRoot: string, codexHome: string): Promise<void> {
  const root=await fs.realpath(resourceRoot);const source=path.join(root,'mobile-douyin');
  try { await fs.access(source); } catch(error) { if((error as NodeJS.ErrnoException).code==='ENOENT')return;throw error; }
  const check=async(directory:string):Promise<void>=>{
    const info=await fs.lstat(directory);
    if(info.isSymbolicLink())throw new Error('手机抖音技能资源不能重定向。');
    if(info.isDirectory())for(const entry of await fs.readdir(directory))await check(path.join(directory,entry));
  };
  if(await fs.realpath(source)!==source)throw new Error('手机抖音技能路径无效。');
  await fs.access(path.join(source,'SKILL.md'));await check(source);
  const target=path.join(codexHome,'skills/mobile-douyin');
  try { await check(target); } catch(error) { if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error; }
  await fs.mkdir(path.dirname(target),{recursive:true,mode:0o700});
  await fs.cp(source,target,{recursive:true,force:true,filter:file=>path.basename(file)!=='__pycache__'&&!file.endsWith('.pyc')});
}

/** 包内技能链接到工作台自己的引擎，保留用户已有同名技能。 */
export async function installMaterialVideoSkill(resourceRoot: string, codexHome: string): Promise<void> {
  const root=await fs.realpath(resourceRoot),source=path.join(root,'material-video/skills/ip-material-video');
  try { await fs.access(source); } catch(error) { if((error as NodeJS.ErrnoException).code==='ENOENT')return;throw error; }
  if(await fs.realpath(source)!==source)throw new Error('素材视频技能来源不能重定向。');
  await fs.access(path.join(source,'SKILL.md'));
  const bundle=JSON.parse(await fs.readFile(path.join(root,'material-video/bundle.json'),'utf8'));
  if(bundle.version!==1||!bundle.files||typeof bundle.files!=='object')throw new Error('素材视频资源清单无效。');
  for(const [relative,entry] of Object.entries(bundle.files) as Array<[string,{sha256:string;bytes:number}]>){
    const permitted = relative === 'skills/ip-handdraw-video/references/common-production.md' || relative === 'scripts/video/production-output.mjs' ||
      /^(tools\/material-video\/|skills\/ip-material-video\/)/.test(relative);
    if(!permitted||relative.includes('\\')||relative.split('/').some(p=>!p||p==='.'||p==='..'))throw new Error('素材视频资源路径无效。');
    const file=path.join(root,'material-video',relative);
    if(await fs.realpath(file)!==file||!(await fs.lstat(file)).isFile()||(await fs.stat(file)).size!==entry.bytes||await codexFileSha256(file)!==entry.sha256)throw new Error('素材视频资源校验失败。');
  }
  const parent=path.join(codexHome,'skills');await fs.mkdir(parent,{recursive:true,mode:0o700});
  if((await fs.lstat(parent)).isSymbolicLink())throw new Error('工作台技能目录不能重定向。');
  const target=path.join(parent,'ip-material-video');
  try { await fs.lstat(target); return; } catch(error) { if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error; }
  await fs.symlink(source,target,process.platform==='win32'?'junction':'dir');
}

/** 采集说明随主程序更新，运行组件另行准备；只写工作台独立引擎目录。 */
export async function installSocialResearchSkill(resourceRoot: string, codexHome: string): Promise<void> {
  const root = await fs.realpath(resourceRoot), source = path.join(root, 'social-research/skill');
  try { await fs.access(source); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
  const home = await fs.realpath(codexHome);
  for (const relative of ['skills', 'skills/social-research', 'skills/social-research/references']) {
    const directory = path.join(home, relative);
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    if (await fs.realpath(directory) !== directory) throw new Error('采集技能目录不能重定向');
  }
  for (const relative of ['SKILL.md', 'references/capabilities.md']) {
    const from = path.join(source, relative), to = path.join(home, 'skills/social-research', relative);
    if (await fs.realpath(from) !== from || !(await fs.lstat(from)).isFile()) throw new Error('采集技能来源无效');
    try {
      if (!(await fs.lstat(to)).isFile() || await fs.realpath(to) !== to) throw new Error('采集技能目标无效');
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    await fs.copyFile(from, to);
  }
}

/** 固定资源是唯一入口；缺文件或损坏时由调用端报告不可用。 */
export async function resolveBundledCodexRuntime(options: {
  resourceRoot: string; codexHome: string; platform?: string; arch?: string;
}): Promise<CodexRuntimeDescription> {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const entry = (manifest.targets as Record<string, { executable: string; files: Record<string, string> }>)[`${platform}-${arch}`];
  if (!entry) throw new CodexRuntimeUnavailableError(`此构建未包含 ${platform}/${arch} 的 ChatGPT 引擎。`);
  if (!path.isAbsolute(options.resourceRoot) || !path.isAbsolute(options.codexHome)) {
    throw new CodexRuntimeUnavailableError("ChatGPT 引擎资源与独立数据目录必须使用绝对路径。");
  }
  const directory = path.join(options.resourceRoot, "vendor/codex", `${platform}-${arch}`);
  try {
    const realDirectory = await fs.realpath(directory);
    if (realDirectory !== path.join(await fs.realpath(options.resourceRoot), "vendor/codex", `${platform}-${arch}`)) {
      throw new Error("引擎资源目录不能重定向到安装资源之外。");
    }
    for (const [relative, expected] of Object.entries(entry.files)) {
      const file = path.join(directory, relative);
      const stat = await fs.lstat(file);
      const real = await fs.realpath(file);
      if (!stat.isFile() || !real.startsWith(realDirectory + path.sep) || await codexFileSha256(file) !== expected) {
        throw new Error(`资源校验失败：${relative}`);
      }
    }
    if (platform !== "win32") await fs.access(path.join(directory, entry.executable), constants.X_OK);
    await fs.mkdir(options.codexHome, { recursive: true, mode: 0o700 });
    const bundledSkill = path.join(options.resourceRoot, "animation-effects");
    const skillHome = path.join(options.codexHome, "skills", "animation-effects");
    const source = await fs.realpath(bundledSkill);
    if (source !== path.join(await fs.realpath(options.resourceRoot), "animation-effects")) throw new Error("动画效果资源目录不能重定向");
    await fs.access(path.join(source, "SKILL.md"));
    await fs.access(path.join(source, "api", "v1", "catalog.json"));
    await fs.mkdir(path.dirname(skillHome), { recursive: true, mode: 0o700 });
    try {
      if (!(await fs.lstat(skillHome)).isDirectory()) throw new Error("动画效果技能目录不可写");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    await fs.cp(source, skillHome, { recursive: true, force: true });
    await installProductWorkspaceSkills(options.resourceRoot, options.codexHome);
    await installMobileDouyinSkill(options.resourceRoot, options.codexHome);
    await installMaterialVideoSkill(options.resourceRoot, options.codexHome);
    await installSocialResearchSkill(options.resourceRoot, options.codexHome);
  } catch (error) {
    throw new CodexRuntimeUnavailableError("内置 ChatGPT 引擎缺失、损坏或不可执行，请重新准备桌面资源。", { cause: error });
  }
  return Object.freeze({ source: "bundled", platform, arch, executablePath: path.join(directory, entry.executable),
    codexHome: options.codexHome, version: manifest.version });
}

/** 保留系统路径和代理；身份、模型路由与工作台认证不向引擎传递。 */
export function codexChildEnv(runtime: CodexRuntimeDescription, inherited: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(inherited)) {
    if (/^(CODEX_|OPENAI_|DEEPSEEK_|CHATGPT_|AZURE_OPENAI_|WORKBUDDY_|TUYAN_|CONTENT_WORKBENCH_)/i.test(key) ||
      /SESSION.*TOKEN|TOKEN.*SESSION/i.test(key) || /^(ELECTRON_RUN_AS_NODE|NODE_OPTIONS)$/i.test(key)) continue;
    env[key] = value;
  }
  env.CODEX_HOME = runtime.codexHome;
  // 无环境的原生 Hook 会以 SHELL -lc 启动；macOS GUI 下用户 zsh 登录初始化可能阻塞。
  if (runtime.source === "bundled" && runtime.platform === "darwin") env.SHELL = "/bin/sh";
  const pathKey = Object.keys(env).find((key) => key.toUpperCase() === "PATH") ?? "PATH";
  const delimiter = runtime.platform === "win32" ? ";" : ":";
  env[pathKey] = path.join(path.dirname(path.dirname(runtime.executablePath)), "codex-path") +
    (env[pathKey] ? delimiter + env[pathKey] : "");
  return env;
}

export const codexAppServerArgs = ["-c", 'model_provider="openai"', "-c", 'cli_auth_credentials_store="file"',
  "-c", 'forced_login_method="chatgpt"', "-c", "features.remote_plugin=false", "app-server", "--listen", "stdio://"];

export function spawnBundledCodexAppServer(runtime: CodexRuntimeDescription, options: {
  workbuddy?:{id:string;baseUrl:string;apiKey:string;catalogPath:string}; cwd?: string; env?: NodeJS.ProcessEnv; deepseekApiKey?: string; deepseekCatalogPath?: string;
} = {}): ChildProcessWithoutNullStreams {
  const wb=options.workbuddy;
  if(wb && (wb.id!=='workbuddy'||!/^http:\/\/127\.0\.0\.1:\d+\/v1$/.test(wb.baseUrl)||!path.isAbsolute(wb.catalogPath)))throw new Error('WorkBuddy 本机连接配置无效。');
  const args=wb?['-c','model_provider="workbuddy"','-c',`model_catalog_json=${JSON.stringify(wb.catalogPath)}`,
    '-c','model_providers.workbuddy.name="WorkBuddy"','-c',`model_providers.workbuddy.base_url=${JSON.stringify(wb.baseUrl)}`,
    '-c','model_providers.workbuddy.wire_api="responses"','-c','model_providers.workbuddy.env_key="WORKBUDDY_PROXY_KEY"',
    '-c','model_providers.workbuddy.requires_openai_auth=false','-c','model_providers.workbuddy.supports_websockets=false',
    '-c','web_search="disabled"','-c','shell_environment_policy.set.WORKBUDDY_PROXY_KEY=""','-c','features.remote_plugin=false','app-server','--listen','stdio://'] : options.deepseekCatalogPath ? ['-c','model_provider="deepseek"','-c',`model_catalog_json=${JSON.stringify(options.deepseekCatalogPath)}`,
    '-c','model_providers.deepseek.name="DeepSeek"','-c','model_providers.deepseek.base_url="https://api.deepseek.com/"','-c','model_providers.deepseek.wire_api="responses"',
    '-c','model_providers.deepseek.env_key="DEEPSEEK_API_KEY"','-c','model_providers.deepseek.requires_openai_auth=false','-c','model_providers.deepseek.supports_websockets=false',
    '-c','web_search="disabled"','-c','shell_environment_policy.set.DEEPSEEK_API_KEY=""','-c','features.remote_plugin=false','app-server','--listen','stdio://'] : codexAppServerArgs;
  return spawn(runtime.executablePath, args, { cwd: options.cwd,
    env: { ...codexChildEnv(runtime, options.env ?? process.env), ...(options.deepseekApiKey ? { DEEPSEEK_API_KEY: options.deepseekApiKey } : {}), ...(wb ? { WORKBUDDY_PROXY_KEY:wb.apiKey } : {}) }, stdio: ["pipe", "pipe", "pipe"],
    detached: process.platform !== "win32", windowsHide: true });
}

export const stopBundledCodexChild = stopOwnedProcess;
