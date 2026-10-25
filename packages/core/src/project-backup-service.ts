import fs from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { createShellExecutor, type ShellInvocation, type ProcessResult } from "./system-shell.js";
import { GitHubRepositoryError, type GitHubRepositoryService } from "./github-repository-service.js";

export interface BackupFile { path: string; bytes: number; sha256: string }
interface BackupTarget { repositoryId:number; repository:string; visibility:"public" | "private" | "internal"; head:string; branch:string }
export interface BackupPreview { repositoryId:number; visibility:"public" | "private" | "internal"; id: string; projectId: string; projectName: string; repository: string; head: string; branch: string; prefix: string; digest: string; files: BackupFile[]; totalBytes: number; excluded: string[]; blocked: string[]; requestEstimate: { newBlobs:number; reusedBlobs:number; writes:number; readbacks:number }; budget: { maxFiles:number; maxTotalBytes:number; maxFileBytes:number } }
export interface BackupReceipt { id: string; repository: string; prefix: string; commit?: string; tree?:string; state: "uploading" | "complete" | "unknown" | "failed" | "restored" | "restoring" | "partial"; message: string; restoredPath?: string }
interface Options { repositories: Pick<GitHubRepositoryService, "getMappings">; restoreRoot: () => Promise<string>; protectedRoots?: () => Promise<string[]>; registerRestored: (directory: { cwd: string; name: string }) => Promise<unknown>; executable?: string; execute?: (input: ShellInvocation) => Promise<ProcessResult> }
const sha = (value: Buffer | string) => createHash("sha256").update(value).digest("hex");
const BUDGET = { maxFiles: 5000, maxTotalBytes: 512*1024*1024, maxFileBytes: 50*1024*1024 };
const blobSha = (data: Buffer) => createHash("sha1").update(`blob ${data.length}\0`).update(data).digest("hex");
const HASH = /^[0-9a-f]{40}$/;
const excluded = /^(?:\.env(?:\..*)?|\.git|\.codex|\.claude|\.ssh|\.npmrc|\.pypirc|\.netrc|id_rsa|id_ed25519|keys?|\.tmp|tmp|logs|sessions?|node_modules|cache|\.cache|\.DS_Store|.*(?:credentials|secrets).*|.*\.(?:key|pem|p12|pfx|jks|keystore))$/i;
const unsupportedBinaryName = /\.(?:exe|com|app|msi|dll|dylib|so)$/i;
const unsupportedBinary = (data:Buffer) => data.subarray(0,2).toString("hex")==="4d5a" || ["7f454c46","feedface","feedfacf","cefaedfe","cffaedfe","cafebabe","bebafeca","cafebabf","bfbafeca"].includes(data.subarray(0,4).toString("hex"));
const safePath = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length < 1024 && !/[\\:\x00-\x1f\x7f]/.test(value) && value.split("/").every(p => p && p !== "." && p !== ".." && !/[. ]$/.test(p) && !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(p));
const secret = (data: Buffer) => /(?:-----BEGIN (?:[A-Z ]+)?PRIVATE KEY-----|\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|AKIA[A-Z0-9]{16})|\bBearer\s+[A-Za-z0-9_.-]{16,}|(?:api[_-]?key|password|secret|(?:access|auth|refresh)[_-]?token|token)["']?\s*[=:]\s*["']?[^\s"']{8,}|https?:\/\/[^\s/@]+:[^\s/@]+@)/i.test(data.toString("utf8"));
function reject(message: string, code = "BACKUP_REJECTED"): never { throw new GitHubRepositoryError(message, code); }

/** All writes use isolated appData jobs and Git Data API; no Git process or user .git is touched. */
export class ProjectBackupService {
  #shell = createShellExecutor();
  #previews = new Map<string, BackupPreview>();
  #jobs = new Map<string, Promise<unknown>>();
  #reserved = false;
  #root: string;
  constructor(appDataDir: string, private options: Options) { this.#root = path.join(appDataDir, "project-backups"); }
  async dispose() { await this.#shell.dispose(); await Promise.allSettled([...this.#jobs.values()]); }
  async #executable() {
    if(this.options.executable)return this.options.executable;
    for(const candidate of ["/opt/homebrew/bin/gh","/usr/local/bin/gh"]){
      try{await fs.access(candidate,constants.X_OK);return candidate;}catch(e){if(!["ENOENT","EACCES"].includes((e as NodeJS.ErrnoException).code??""))reject("无法检查 GitHub 工具");}
    }
    return "gh";
  }
  async #api(endpoint: string, method = "GET", body?: unknown): Promise<any> {
    const args = ["api", "--hostname", "github.com", "--method", method, endpoint];
    if (body !== undefined) {
      await fs.mkdir(this.#root, { recursive: true, mode: 0o700 });
      const filename = path.join(this.#root, `${randomUUID()}.request.json`);
      await fs.writeFile(filename, JSON.stringify(body), { mode: 0o600 }); args.push("--input", filename);
    }
    let result: ProcessResult;
    try { result = await (this.options.execute ?? this.#shell.executeResult)({ cmd: "", executable: await this.#executable(), args, timeoutMs: 120000, maxBuffer: 72*1024*1024, env: { GH_HOST: "github.com", GH_DEBUG: "", GH_PROMPT_DISABLED: "1", GH_PAGER: "cat" } }); }
    catch { throw new GitHubRepositoryError("GitHub 请求结果未知，请核对回执", "BACKUP_NETWORK_UNKNOWN", 502); }
    if (result.status !== 0) throw new GitHubRepositoryError("GitHub 请求未成功，请检查权限和网络", "BACKUP_REMOTE_ERROR", 502);
    try { return JSON.parse(result.stdout); } catch { reject("GitHub 返回无效数据"); }
  }
  async #identity(projectId: string, requireSource = true) {
    const data = await this.options.repositories.getMappings();
    const project = data.localProjects.find(p => p.id === projectId), mapping = data.mappings.find(m => m.localProjectId === projectId);
    if (!project || !mapping || !Number.isSafeInteger(mapping.repositoryId) || mapping.repositoryId <= 0 || !/^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9_.-]{1,100}$/.test(mapping.fullName) || mapping.url !== `https://github.com/${mapping.fullName}`) reject("请先为本地项目关联准确仓库");
    const root = requireSource ? await fs.realpath(project.path) : path.resolve(project.path);
    if (requireSource) for (const protectedRoot of await this.options.protectedRoots?.() ?? []) {
      const canonical = await fs.realpath(protectedRoot);
      if (root === canonical || root.startsWith(canonical + path.sep) || canonical.startsWith(root + path.sep)) reject("所选项目包含已连接知识库，不在自动备份范围内");
    }
    if (root.split(path.sep).includes("PersonalWiki") || /knowledge|vault/i.test(project.id)) reject("知识库不在自动备份范围内");
    return { project, mapping, root };
  }
  async #head(repository: string, approvedBranch?:string, expectedId?:number) {
    if (!/^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9_.-]{1,100}$/.test(repository) || [".",".."].includes(repository.split("/")[1]!)) reject("仓库身份无效");
    const repo = await this.#api(`repos/${repository}`);
    if (!Number.isSafeInteger(repo.id) || repo.id <= 0 || (expectedId !== undefined && repo.id !== expectedId) || !["public","private","internal"].includes(repo.visibility) || repo.full_name !== repository || repo.html_url !== `https://github.com/${repository}` || repo.permissions?.push !== true || typeof repo.default_branch !== "string" || !repo.default_branch || repo.archived) reject("仓库身份或写入权限无法确认");
    const branch = approvedBranch ?? repo.default_branch;
    const ref = await this.#api(`repos/${repository}/git/ref/heads/${encodeURIComponent(branch)}`);
    if (!HASH.test(ref.object?.sha)) reject("目标仓库必须已有分支和提交");
    return { repositoryId:repo.id as number,repository:repo.full_name as string,visibility:repo.visibility as BackupTarget["visibility"],head:ref.object.sha as string,branch:branch as string,defaultBranch:repo.default_branch as string };
  }
  #digest(scan:{files:BackupFile[];excluded:string[];blocked:string[];totalBytes:number},target:BackupTarget) {
    return sha(JSON.stringify({repositoryId:target.repositoryId,repository:target.repository,visibility:target.visibility,branch:target.branch,head:target.head,...scan}));
  }
  async #assertTarget(p:BackupPreview) {
    const {mapping,root}=await this.#identity(p.projectId);
    const current=await this.#head(p.repository,p.branch,p.repositoryId);
    if(mapping.repositoryId!==p.repositoryId || mapping.fullName!==p.repository || current.visibility!==p.visibility || current.branch!==p.branch || current.defaultBranch!==p.branch || current.head!==p.head) reject("仓库身份、可见范围或分支已变化，请重新预览");
    return root;
  }
  async #read(root: string, name: string) {
    const filename = path.join(root,...name.split("/"));
    if (await fs.realpath(filename) !== filename) reject("文件变为链接，请重新预览");
    const file = await fs.open(filename,constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try { const stat = await file.stat(); if (!stat.isFile() || stat.size > BUDGET.maxFileBytes || stat.nlink !== 1) reject("文件类型或占用超限"); return await file.readFile(); } finally { await file.close(); }
  }
  async #inspect(root:string,name:string) {
    const filename=path.join(root,...name.split("/"));
    if(await fs.realpath(filename)!==filename)reject("文件变为链接，请重新预览");
    const handle=await fs.open(filename,constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const stat=await handle.stat();if(!stat.isFile()||stat.nlink!==1)reject("文件类型或硬链接状态变化，请重新预览");
      const hash=createHash("sha256"),gitHash=createHash("sha1").update(`blob ${stat.size}\0`);let tail=Buffer.alloc(0),sensitive=false,binary=false,bytes=0;
      for await(const chunk of handle.createReadStream({autoClose:false})) {
        const data=Buffer.from(chunk);hash.update(data);gitHash.update(data);const sample=Buffer.concat([tail,data]);
        sensitive ||= secret(sample);binary ||= bytes===0 && unsupportedBinary(sample);
        tail=sample.subarray(Math.max(0,sample.length-512));bytes+=data.length;
      }
      if(bytes!==stat.size)reject("读取期间文件变化，请重新预览");
      return {path:name,bytes,sha256:hash.digest("hex"),gitSha:gitHash.digest("hex"),sensitive,binary};
    }finally{await handle.close();}
  }
  async #scan(root: string) {
    const files: (BackupFile & {gitSha:string})[] = [], omitted: string[] = [], blocked: string[] = []; let totalBytes = 0;
    type Rule={base:string;pattern:RegExp;negated:boolean;directory:boolean};
    const compile=(line:string,base:string,index:number):Rule|null=>{
      const value=line.replace(/ +$/g,"");if(!value||value.startsWith("#"))return null;
      if(/[\\[\]]/.test(value)){blocked.push(`${base ? base+"/" : ""}.gitignore:${index}（规则语法暂不支持，请先明确文件集）`);return null;}
      const negated=value.startsWith("!"),raw=negated?value.slice(1):value,directory=raw.endsWith("/"),body=raw.replace(/^\//,"").replace(/\/$/,"");
      if(!body)return null;
      if(body.split("/").some(part=>part.includes("**")&&part!=="**")){blocked.push(`${base ? base+"/" : ""}.gitignore:${index}（双星语法暂不支持）`);return null;}
      let regex="";for(let i=0;i<body.length;i++){const c=body[i]!;if(c==="*"&&body[i+1]==="*"&&body[i+2]==="/"){regex+="(?:.*/)?";i+=2;}else if(c==="*"&&body[i+1]==="*"){regex+=".*";i++;}else if(c==="*")regex+="[^/]*";else if(c==="?")regex+="[^/]";else regex+=c.replace(/[.+^${}()|]/g,"\\$&");}
      const anchored=raw.startsWith("/")||body.includes("/");
      return {base,negated,directory,pattern:new RegExp(`${anchored?"^":"(?:^|/)"}${regex}$`)};
    };
    const walk = async (relative: string,inherited:Rule[]) => {
      const entries = await fs.readdir(path.join(root,relative), { withFileTypes: true });
      const rules=[...inherited],ignore=entries.find(e=>e.name===".gitignore"&&e.isFile());
      if(ignore){const data=await this.#read(root,relative?`${relative}/.gitignore`:".gitignore");data.toString("utf8").split(/\r?\n/).forEach((line,index)=>{const rule=compile(line,relative,index+1);if(rule)rules.push(rule);});}
      for (const entry of entries.sort((a,b) => a.name.localeCompare(b.name))) {
        const name = relative ? `${relative}/${entry.name}` : entry.name;
        if (!safePath(name)) { blocked.push(name); continue; }
        if (excluded.test(entry.name)) { omitted.push(name); continue; }
        const stat = await fs.lstat(path.join(root,name));
        if (stat.isSymbolicLink()) { omitted.push(`${name}（链接）`); continue; }
        let ignored=false;for(const rule of rules){const local=rule.base?name.slice(rule.base.length+1):name;if((!rule.directory||stat.isDirectory())&&rule.pattern.test(local))ignored=!rule.negated;}
        if(ignored){omitted.push(`${name}（.gitignore）`);continue;}
        if (stat.isDirectory()) { await walk(name,rules); continue; }
        if (!stat.isFile() || stat.nlink !== 1 || unsupportedBinaryName.test(name)) { blocked.push(`${name}（硬链接或不支持的二进制／文件类型）`); continue; }
        const inspected=await this.#inspect(root,name);
        if(inspected.sensitive){blocked.push(name);continue;}
        if(inspected.binary){blocked.push(`${name}（不支持的可执行二进制）`);continue;}
        files.push({path:name,bytes:inspected.bytes,sha256:inspected.sha256,gitSha:inspected.gitSha});totalBytes+=inspected.bytes;
        if(inspected.bytes>BUDGET.maxFileBytes)blocked.push(`${name}（超出工作台单文件 50 MB 安全预算）`);
      }
    }; await walk("",[]);
    if(files.length>BUDGET.maxFiles)blocked.push(`共 ${files.length} 个安全文件，超出工作台单次 5000 文件预算`);
    if(totalBytes>BUDGET.maxTotalBytes)blocked.push(`共 ${totalBytes} 字节，超出工作台单次 512 MB 预算`);
    return { files, excluded: omitted, blocked, totalBytes };
  }
  async preview(projectId: string): Promise<BackupPreview> {
    const { project, mapping, root } = await this.#identity(projectId);
    const remote = await this.#head(mapping.fullName,undefined,mapping.repositoryId), scan = await this.#scan(root), id = randomUUID();
    const parent=await this.#api(`repos/${mapping.fullName}/git/commits/${remote.head}`);if(!HASH.test(parent.tree?.sha))reject("远端提交树无效");
    const tree=await this.#tree(mapping.fullName,parent.tree.sha),known=new Set(tree.filter(e=>e.type==="blob").map(e=>e.sha));
    const newBlobs=new Set(scan.files.filter(f=>!known.has(f.gitSha)).map(f=>f.gitSha)).size;
    const preview = { id, projectId, projectName: project.name, ...remote, ...scan, prefix: `workbench-snapshots/${sha(projectId).slice(0,24)}/${id}`, digest: this.#digest(scan,remote),budget:BUDGET,requestEstimate:{newBlobs,reusedBlobs:scan.files.length-newBlobs,writes:newBlobs+4,readbacks:13} };
    this.#previews.set(id,preview); return preview;
  }
  async #save(receipt: BackupReceipt) { await fs.mkdir(this.#root,{ recursive: true, mode: 0o700 }); const target = path.join(this.#root,`${receipt.id}.receipt.json`); const temp = `${target}.${randomUUID()}.tmp`; await fs.writeFile(temp,JSON.stringify(receipt),{ mode: 0o600, flag: "wx" }); await fs.rename(temp,target); return receipt; }
  async receipts(): Promise<BackupReceipt[]> {
    let names: string[]; try { names = await fs.readdir(this.#root); } catch(e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return []; throw e; }
    const receipts: BackupReceipt[] = await Promise.all(names.filter(n => /^[0-9a-f-]{36}\.receipt\.json$/.test(n)).map(async n => JSON.parse(await fs.readFile(path.join(this.#root,n),"utf8"))));
    return receipts.map(r => (r.state === "uploading" || r.state === "restoring") && !this.#jobs.has(r.id) ? { ...r, state: r.state === "restoring" ? "partial" : r.commit ? "unknown" : "failed", message: "上次作业已中断，结果待核对；不会自动重试上传" } : r);
  }
  async confirm(id: string, confirmation: string) {
    const p = this.#previews.get(id);
    if (!p || confirmation !== `${p.repository}:${p.digest}` || p.blocked.length || !p.files.length) reject("请审阅文件集并确认准确仓库");
    if (this.#jobs.size || this.#reserved) reject("请等待当前作业结束");
    this.#reserved=true;
    try {
    this.#previews.delete(id);
    await this.#assertTarget(p);
    const receipt: BackupReceipt = { id, repository: p.repository, prefix: p.prefix, state: "uploading", message: "正在核对文件与远端" };
    await this.#save(receipt);
    const job = this.#upload(p,receipt); this.#jobs.set(id,job); void job.then(() => this.#jobs.delete(id), () => this.#jobs.delete(id)); return receipt;
    } finally { this.#reserved=false; }
  }
  async #upload(p: BackupPreview, receipt: BackupReceipt) {
    try {
      const {root}=await this.#identity(p.projectId),scan=await this.#scan(root);
      if (this.#digest(scan,p) !== p.digest) reject("文件、关联或远端变化，请重新预览");
      const stage = path.join(this.#root,p.id); await fs.mkdir(stage,{ mode: 0o700 });
      let frozen=0;
      for (const file of p.files) {
        const data = await this.#read(root,file.path); if (data.length !== file.bytes || sha(data) !== file.sha256 || secret(data)) reject("文件内容变化，请重新预览");
        const filename = path.join(stage,file.path); await fs.mkdir(path.dirname(filename),{ recursive: true }); await fs.writeFile(filename,data,{ flag: "wx",mode: 0o600 });
        if(++frozen%10===0||frozen===p.files.length){receipt.message=`正在冻结安全文件 ${frozen}/${p.files.length}`;await this.#save(receipt);}
      }
      const parent = await this.#api(`repos/${p.repository}/git/commits/${p.head}`); if (!HASH.test(parent.tree?.sha)) reject("远端提交树无效");
      const old = await this.#tree(p.repository,parent.tree.sha);
      if (old.some(e => e.path === p.prefix || e.path.startsWith(`${p.prefix}/`))) reject("快照路径已存在");
      await this.#assertTarget(p);
      const known=new Set(old.filter(e=>e.type==="blob").map(e=>e.sha));
      const tree = [];let uploaded=0;
      for (const file of p.files) {
        const data = await fs.readFile(path.join(stage,file.path)); if (sha(data) !== file.sha256) reject("冻结文件校验失败");
        const id=blobSha(data);if(!known.has(id)){await this.#blob(p,data);known.add(id);}
        tree.push({ path: `${p.prefix}/files/${file.path}`, mode: "100644",type: "blob",sha:id });
        if(++uploaded%10===0||uploaded===p.files.length){receipt.message=`正在上传或复用文件 ${uploaded}/${p.files.length}`;await this.#save(receipt);}
      }
      const manifest = { version: 1, projectId: p.projectId,projectName: p.projectName,runId:p.id,files:p.files,totalBytes:p.totalBytes };
      const manifestBytes=Buffer.from(JSON.stringify(manifest));
      await fs.writeFile(path.join(this.#root,`${p.id}.manifest.json`),manifestBytes,{mode:0o600,flag:"wx"});
      tree.push({ path: `${p.prefix}/manifest.json`,mode:"100644",type:"blob",sha:await this.#blob(p,manifestBytes) });
      const next = await this.#api(`repos/${p.repository}/git/trees`,"POST",{ base_tree: parent.tree.sha,tree }); if (!HASH.test(next.sha)) reject("远端树无效");
      const commit = await this.#api(`repos/${p.repository}/git/commits`,"POST",{ message:`Project snapshot ${p.id}`,tree:next.sha,parents:[p.head] }); if (!HASH.test(commit.sha)) reject("远端提交无效");
      receipt.commit = commit.sha; receipt.tree=next.sha; receipt.state = "unknown"; receipt.message = "正在核对分支更新"; await this.#save(receipt);
      await this.#assertTarget(p);
      await this.#api(`repos/${p.repository}/git/refs/heads/${encodeURIComponent(p.branch)}`,"PATCH",{ sha:commit.sha,force:false });
      const checked=await this.#head(p.repository,p.branch,p.repositoryId);
      if (checked.head!==commit.sha || checked.visibility!==p.visibility || checked.defaultBranch!==p.branch) reject("分支或可见范围更新待核对");
      receipt.message="正在核对远端提交、文件对象和清单";await this.#save(receipt);
      await this.#verifyUpload(p.repository,commit.sha,p.prefix,manifestBytes,next.sha);
      receipt.state = "complete"; receipt.message = "远端对象和清单已核对；恢复时将逐文件校验内容";
    } catch(e) { receipt.state = receipt.commit ? "unknown" : "failed"; receipt.message = e instanceof GitHubRepositoryError ? e.message : "备份失败，已保留作业回执"; }
    await this.#save(receipt);
  }
  async #blob(p: BackupPreview,data:Buffer) { const blob = await this.#api(`repos/${p.repository}/git/blobs`,"POST",{ content:data.toString("base64"),encoding:"base64" }); if (!HASH.test(blob.sha) || blob.sha!==blobSha(data)) reject("远端文件编号无效"); return blob.sha as string; }
  async #verifyUpload(repository:string,commit:string,prefix:string,manifestBytes:Buffer,expectedTree?:string) {
    if(!/^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9_.-]{1,100}$/.test(repository)||[".",".."].includes(repository.split("/")[1]!)||!HASH.test(commit)||!/^workbench-snapshots\/[0-9a-f]{24}\/[0-9a-f-]{36}$/.test(prefix)||(expectedTree!==undefined&&!HASH.test(expectedTree)))reject("快照定位无效");
    const saved=JSON.parse(manifestBytes.toString("utf8")) as {files:(BackupFile & {gitSha:string})[]};
    if(!Array.isArray(saved.files)||!saved.files.length||saved.files.some(f=>!safePath(f.path)||!HASH.test(f.gitSha)))reject("本地冻结清单无效");
    const remoteCommit=await this.#api(`repos/${repository}/git/commits/${commit}`);
    if(remoteCommit.sha!==commit||!HASH.test(remoteCommit.tree?.sha)||(expectedTree!==undefined&&remoteCommit.tree.sha!==expectedTree))reject("远端提交与快照树不符");
    const tree=await this.#tree(repository,remoteCommit.tree.sha);
    const manifestOid=blobSha(manifestBytes);
    const expected=new Map(saved.files.map(f=>[`${prefix}/files/${f.path}`,f.gitSha]));expected.set(`${prefix}/manifest.json`,manifestOid);
    for(const [name,oid] of expected){const item=tree.find(e=>e.path===name);if(!item||item.type!=="blob"||item.mode!=="100644"||item.sha!==oid)reject("远端文件对象与冻结清单不符");}
    if(tree.some(e=>e.path.startsWith(`${prefix}/`)&&e.type!=="tree"&&!expected.has(e.path)))reject("远端快照含未确认对象");
    const blob=await this.#api(`repos/${repository}/git/blobs/${manifestOid}`);
    if(blob.encoding!=="base64"||typeof blob.content!=="string"||blob.size!==manifestBytes.length)reject("远端清单格式或大小不符");
    if(!Buffer.from(blob.content,"base64").equals(manifestBytes))reject("远端清单与冻结清单不符");
  }
  async #tree(repo:string,commit:string): Promise<{path:string;mode:string;type:string;sha:string}[]> { const result = await this.#api(`repos/${repo}/git/trees/${commit}?recursive=1`); if (result.truncated || !Array.isArray(result.tree)) reject("远端文件集未完整读取"); return result.tree; }
  async snapshots(projectId:string) {
    const {mapping} = await this.#identity(projectId,false), head = await this.#head(mapping.fullName,undefined,mapping.repositoryId), tree = await this.#tree(mapping.fullName,head.head);
    const base = `workbench-snapshots/${sha(projectId).slice(0,24)}/`;
    return { repository:mapping.fullName,snapshots:tree.filter(e => e.path.startsWith(base) && e.path.endsWith("/manifest.json")).map(e => ({ id:e.path.slice(base.length,-14),prefix:e.path.slice(0,-14),commit:head.head })) };
  }
  async #snapshot(repository:string,commit:string,prefix:string,stage?:string) {
    if (!/^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9_.-]{1,100}$/.test(repository) || [".",".."].includes(repository.split("/")[1]!) || !HASH.test(commit) || !/^workbench-snapshots\/[0-9a-f]{24}\/[0-9a-f-]{36}$/.test(prefix)) reject("快照定位无效");
    const tree = await this.#tree(repository,commit);
    const read = async (name:string) => {
      const item = tree.find(e => e.path === name); if (!item || item.mode !== "100644" || item.type !== "blob" || !HASH.test(item.sha)) reject("快照文件缺失、含链接或可执行文件");
      const blob = await this.#api(`repos/${repository}/git/blobs/${item.sha}`); if (blob.encoding !== "base64" || typeof blob.content !== "string" || !Number.isSafeInteger(blob.size) || blob.size > BUDGET.maxFileBytes) reject("远端文件格式无效");
      const data = Buffer.from(blob.content,"base64"); if (data.length !== blob.size) reject("远端文件大小不符"); return data;
    };
    let m: {version:number;projectId:string;projectName:string;runId:string;files:BackupFile[];totalBytes:number};
    try { m = JSON.parse((await read(`${prefix}/manifest.json`)).toString("utf8")); } catch { reject("快照清单无效"); }
    if (!m || m.version !== 1 || typeof m.projectId !== "string" || typeof m.projectName !== "string" || prefix !== `workbench-snapshots/${sha(m.projectId).slice(0,24)}/${m.runId}` || !Array.isArray(m.files) || !m.files.length || m.files.length > BUDGET.maxFiles) reject("清单身份无效");
    const seen = new Set<string>(); let bytes = 0;
    for (const f of m.files) {
      if (!f || !safePath(f.path) || f.path.split("/").some(p => excluded.test(p)) || unsupportedBinaryName.test(f.path) || seen.has(f.path.normalize("NFC").toLowerCase()) || !Number.isSafeInteger(f.bytes) || f.bytes < 0 || f.bytes > BUDGET.maxFileBytes || !/^[0-9a-f]{64}$/.test(f.sha256)) reject("清单含不安全路径或文件");
      seen.add(f.path.normalize("NFC").toLowerCase()); bytes += f.bytes;
    }
    if (bytes !== m.totalBytes || bytes > BUDGET.maxTotalBytes || tree.some(e => e.path.startsWith(`${prefix}/files/`) && e.type !== "tree" && !m.files.some(f => e.path === `${prefix}/files/${f.path}`))) reject("快照文件集不符");
    for (const f of m.files) {
      const data = await read(`${prefix}/files/${f.path}`); if (data.length !== f.bytes || sha(data) !== f.sha256 || secret(data) || unsupportedBinary(data)) reject("文件完整性或安全校验失败");
      if(stage){const filename=path.join(stage,...f.path.split("/"));await fs.mkdir(path.dirname(filename),{recursive:true});await fs.writeFile(filename,data,{flag:"wx",mode:0o600});}
    }
    return { manifest:m };
  }
  async reconcile(id:string) {
    const r = (await this.receipts()).find(r => r.id === id); if (!r?.commit) reject("没有可核对的提交");
    const manifestBytes=await fs.readFile(path.join(this.#root,`${r.id}.manifest.json`));
    await this.#verifyUpload(r.repository,r.commit,r.prefix,manifestBytes,r.tree); const head = await this.#head(r.repository);
    const comparison = head.head === r.commit ? {status:"identical"} : await this.#api(`repos/${r.repository}/compare/${r.commit}...${head.head}`);
    r.state = ["identical","ahead"].includes(comparison.status) ? "complete" : "unknown"; r.message = r.state === "complete" ? "已核对远端分支中的对象和清单；恢复时将逐文件校验内容" : "未确认进入远端分支，不会自动重试上传"; return this.#save(r);
  }
  async restore(projectId:string,commit:string,prefix:string) {
    if(this.#jobs.size||this.#reserved)reject("请等待当前作业结束");
    this.#reserved=true;
    try {
    const {mapping} = await this.#identity(projectId,false), available = await this.snapshots(projectId);
    if (!available.snapshots.some(s => s.commit === commit && s.prefix === prefix)) reject("快照选择变化，请重新读取");
    const r: BackupReceipt = {id:randomUUID(),repository:mapping.fullName,prefix,commit,state:"restoring",message:"正在校验恢复文件"}; await this.#save(r);
    const job=this.#restore(projectId,mapping.fullName,commit,prefix,r);this.#jobs.set(r.id,job);void job.then(()=>this.#jobs.delete(r.id),()=>this.#jobs.delete(r.id));return r;
    } finally {this.#reserved=false;}
  }
  async #restore(projectId:string,repository:string,commit:string,prefix:string,r:BackupReceipt) {
    try {
      const stage=path.join(this.#root,`restore-${r.id}`);await fs.mkdir(stage,{mode:0o700});
      const {manifest} = await this.#snapshot(repository,commit,prefix,stage);
      if (manifest.projectId !== projectId) reject("快照项目身份不符");
      const root = await fs.realpath(await this.options.restoreRoot()), target = path.join(root,`restored-${r.id}`);
      await fs.mkdir(target,{mode:0o700}); r.restoredPath = target; await this.#save(r);
      for (let i=0;i<manifest.files.length;i++) { const f = manifest.files[i]!; const filename=path.join(target,...f.path.split("/")); await fs.mkdir(path.dirname(filename),{recursive:true}); await fs.copyFile(path.join(stage,...f.path.split("/")),filename,constants.COPYFILE_EXCL); if (sha(await fs.readFile(filename)) !== f.sha256) reject("落盘校验失败"); }
      await this.options.registerRestored({cwd:target,name:`${manifest.projectName}（恢复）`}); r.state="restored"; r.message="全部文件已核验并登记为新项目，未运行代码";
    } catch(e) { r.state="partial";r.message=e instanceof GitHubRepositoryError ? e.message : "恢复未完成，保留文件和回执供核对"; }
    return this.#save(r);
  }
}
