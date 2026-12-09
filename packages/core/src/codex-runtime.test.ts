import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import manifest from "../../../vendor/codex/manifest.json" with { type: "json" };
import { CODEX_ENGINE_VERSION } from "./codex-engine-version.js";
import { codexAppServerArgs, codexChildEnv, codexFileSha256, CodexRuntimeUnavailableError, resolveBundledCodexRuntime, installProductWorkspaceSkills, installMaterialVideoSkill, installSocialResearchSkill } from "./codex-runtime.js";

test('采集 Skill 从包内装入独立引擎，更新正文和细则且保留其他文件', async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'research-skill-')));
  const resources = path.join(root, 'resources'), home = path.join(root, 'home');
  await fs.mkdir(path.join(resources, 'social-research/skill/references'), { recursive: true });
  await fs.mkdir(home);
  for (const file of ['SKILL.md', 'references/capabilities.md'])
    await fs.copyFile(path.resolve('skills/social-research', file), path.join(resources, 'social-research/skill', file));
  await installSocialResearchSkill(resources, home);
  const target = path.join(home, 'skills/social-research');
  assert.equal(await fs.readFile(path.join(target, 'SKILL.md'), 'utf8'), await fs.readFile('skills/social-research/SKILL.md', 'utf8'));
  await fs.writeFile(path.join(target, 'personal.md'), '保留');
  await fs.writeFile(path.join(resources, 'social-research/skill/references/capabilities.md'), '更新细则');
  await installSocialResearchSkill(resources, home);
  assert.equal(await fs.readFile(path.join(target, 'references/capabilities.md'), 'utf8'), '更新细则');
  assert.equal(await fs.readFile(path.join(target, 'personal.md'), 'utf8'), '保留');
});

const runtime = { source: "bundled" as const, platform: "darwin", arch: "arm64", executablePath: "/fixed/bin/codex",
  codexHome: "/app-data/codex", version: "0.160.0" };

test('素材视频技能从包内安装，保持相对工具路径且保留用户已有同名目录',async()=>{
  const root=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'material-skill-'))),resources=path.join(root,'resources'),home=path.join(root,'engine');
  const source=path.join(resources,'material-video/skills/ip-material-video');await fs.mkdir(source,{recursive:true});
  await fs.writeFile(path.join(source,'SKILL.md'),'synthetic skill');
  const sharedRelative='skills/ip-handdraw-video/references/common-production.md';
  const sharedFile=path.join(resources,'material-video',sharedRelative);
  const bundleFile=path.join(resources,'material-video/bundle.json');
  await fs.mkdir(path.dirname(sharedFile),{recursive:true});
  await fs.writeFile(sharedFile,'shared production guide');
  const entry={sha256:await codexFileSha256(sharedFile),bytes:(await fs.stat(sharedFile)).size};
  await fs.writeFile(bundleFile,JSON.stringify({version:1,files:{[sharedRelative]:entry}}));
  await installMaterialVideoSkill(resources,home);assert.equal(await fs.realpath(path.join(home,'skills/ip-material-video')),source);
  const installed=await fs.realpath(path.join(home,'skills/ip-material-video'));
  assert.equal(await fs.readFile(path.join(installed,'../ip-handdraw-video/references/common-production.md'),'utf8'),'shared production guide');
  const other=path.join(root,'other/skills/ip-material-video');await fs.mkdir(other,{recursive:true});await fs.writeFile(path.join(other,'SKILL.md'),'user-owned');
  await installMaterialVideoSkill(resources,path.join(root,'other'));assert.equal(await fs.readFile(path.join(other,'SKILL.md'),'utf8'),'user-owned');
  const otherRelative='skills/ip-handdraw-video/references/other.md';
  await fs.writeFile(path.join(resources,'material-video',otherRelative),'shared production guide');
  await fs.writeFile(bundleFile,JSON.stringify({version:1,files:{[sharedRelative]:entry,[otherRelative]:entry}}));
  await assert.rejects(installMaterialVideoSkill(resources,home),/资源路径无效/);
});

test("商品技能真实复制到独立引擎并保持参考文件，拒绝来源重定向", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "tuyan-product-skills-"));
  const resources = path.join(directory, "resources"), home = path.join(directory, "managed-home");
  for (const name of ["xiaohongshu-product-upload", "xiaohongshu-shop-ops", "baidu-netdisk"]) {
    const source = path.join(resources, "product-workspace", "skills", name);
    await fs.mkdir(path.join(source, "references"), { recursive: true });
    await fs.writeFile(path.join(source, "SKILL.md"), `name: ${name}`);
    await fs.writeFile(path.join(source, "references", "usage.md"), "reference");
  }
  await installProductWorkspaceSkills(resources, home);
  assert.equal(await fs.readFile(path.join(home, "skills/baidu-netdisk/references/usage.md"), "utf8"), "reference");
  assert.equal(await fs.readFile(path.join(home, "skills/xiaohongshu-shop-ops/SKILL.md"), "utf8"), "name: xiaohongshu-shop-ops");
  await fs.symlink(directory, path.join(resources, "product-workspace/skills/baidu-netdisk/escape"));
  await assert.rejects(installProductWorkspaceSkills(resources, home), /重定向/);
});

test("子进程仅继承系统环境，清除旧身份、路由和服务 token", () => {
  const parent = { PATH: "/usr/bin", HOME: "/home/user", HTTPS_PROXY: "http://proxy:1234", SYSTEMROOT: "C:\\Windows",
    OPENAI_API_KEY: "old", OPENAI_BASE_URL: "http://third-party", OPENAI_MODEL: "old", CODEX_HOME: "/old",
    CODEX_MANAGED_PACKAGE_ROOT: "/old-package", CODEX_API_KEY: "old", CHATGPT_ACCESS_TOKEN: "old",
    TUYAN_SESSION_TOKEN: "old", CONTENT_WORKBENCH_SESSION_TOKEN: "old", ELECTRON_RUN_AS_NODE: "1", NODE_OPTIONS: "--import custom-loader" };
  assert.deepEqual(codexChildEnv(runtime, parent), { PATH: "/fixed/codex-path:/usr/bin", HOME: "/home/user", HTTPS_PROXY: "http://proxy:1234",
    SYSTEMROOT: "C:\\Windows", CODEX_HOME: "/app-data/codex", SHELL: "/bin/sh" });
  assert.equal(parent.CODEX_HOME, "/old");
  assert.ok(codexAppServerArgs.includes('cli_auth_credentials_store="file"'));
  assert.ok(codexAppServerArgs.every((argument) => !argument.startsWith("forced_login_method=")));
  assert.ok(codexAppServerArgs.includes("features.remote_plugin=false"));
  assert.ok(codexAppServerArgs.includes('model_provider="openai"'));
  assert.deepEqual(codexAppServerArgs.slice(-3), ["app-server", "--listen", "stdio://"]);
});

test("仅macOS内置引擎固定系统shell，父环境及Windows保持原值", () => {
  const inherited = { SHELL: "/bin/zsh", PATH: "/usr/bin", HOME: "/home/user", TERM: "dumb", CODEX_HOME: "/old" };
  const mac = codexChildEnv(runtime, inherited);
  assert.equal(mac.SHELL, "/bin/sh"); assert.equal(mac.HOME, inherited.HOME); assert.equal(mac.TERM, inherited.TERM);
  assert.equal(mac.PATH, "/fixed/codex-path:/usr/bin"); assert.equal(mac.CODEX_HOME, runtime.codexHome);
  assert.deepEqual(inherited, { SHELL: "/bin/zsh", PATH: "/usr/bin", HOME: "/home/user", TERM: "dumb", CODEX_HOME: "/old" });
  const windows = codexChildEnv({ ...runtime, platform: "win32", arch: "x64" }, inherited);
  assert.equal(windows.SHELL, "/bin/zsh"); assert.equal(windows.HOME, inherited.HOME); assert.equal(windows.TERM, inherited.TERM);
  assert.equal(windows.PATH, "/fixed/codex-path;/usr/bin"); assert.equal(windows.CODEX_HOME, runtime.codexHome);
});

test("macOS固定系统shell实际执行无写标记命令", { skip: process.platform !== "darwin" }, async () => {
  const env = codexChildEnv(runtime, { SHELL: "/bin/zsh", PATH: "/usr/bin:/bin", HOME: os.homedir() });
  const { stdout, stderr } = await promisify(execFile)(env.SHELL!, ["-lc", "printf '%s' 'TUYAN_RUNTIME_SYSTEM_SHELL_OK'"], {
    cwd: os.tmpdir(), env, timeout: 3000
  });
  assert.equal(stdout, "TUYAN_RUNTIME_SYSTEM_SHELL_OK"); assert.equal(stderr, "");
});

test("固定发布清单含两平台官方完整资源与所有Windows辅助程序", () => {
  assert.equal(manifest.version, CODEX_ENGINE_VERSION);
  assert.deepEqual(Object.keys(manifest.targets).sort(), ["darwin-arm64", "win32-x64"]);
  const windows = manifest.targets["win32-x64"];
  for (const file of ["bin/codex.exe", "bin/codex-code-mode-host.exe", "codex-resources/codex-command-runner.exe",
    "codex-resources/codex-windows-sandbox-setup.exe", "codex-path/rg.exe", "codex-resources/voice/NOTICE.md"]) {
    assert.match(windows.files[file as keyof typeof windows.files], /^[a-f0-9]{64}$/);
  }
});

test("不支持的平台和缺资源返回Unavailable，已有系统CLI也不回退", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "tuyan-runtime-test-"));
  await assert.rejects(resolveBundledCodexRuntime({ resourceRoot: directory, codexHome: path.join(directory, "home"), platform: "linux", arch: "x64" }), CodexRuntimeUnavailableError);
  await assert.rejects(resolveBundledCodexRuntime({ resourceRoot: directory, codexHome: path.join(directory, "home"), platform: "darwin", arch: "arm64" }), (error: unknown) =>
    error instanceof CodexRuntimeUnavailableError && error.code === "CODEX_RUNTIME_UNAVAILABLE");
  await assert.rejects(fs.access(path.join(directory, "home")));
});

test("损坏的固定入口拒绝执行，不读取home中的身份文件", async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "tuyan-runtime-corrupt-"));
  await fs.mkdir(path.join(directory, "vendor/codex/darwin-arm64/bin"), { recursive: true });
  await fs.writeFile(path.join(directory, "vendor/codex/darwin-arm64/bin/codex"), "invalid");
  await assert.rejects(resolveBundledCodexRuntime({ resourceRoot: directory, codexHome: path.join(directory, "home"), platform: "darwin", arch: "arm64" }), CodexRuntimeUnavailableError);
});
