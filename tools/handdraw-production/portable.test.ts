import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs/promises';import path from 'node:path';import {fileURLToPath} from 'node:url';import {createHash,randomUUID} from 'node:crypto';import {execFile} from 'node:child_process';import {promisify} from 'node:util';
import {XILI_HANDDRAW_PRESET} from '../../packages/core/src/video-handdraw-preset.js';
const execute=promisify(execFile),home=path.dirname(fileURLToPath(import.meta.url)),repo=path.resolve(home,'../..');
test('固定样例素材摘要完整且清单只使用项目内相对引用',async()=>{
 const root=path.join(home,'examples/skill-share'),checks=JSON.parse(await fs.readFile(path.join(root,'checksums.json'),'utf8'));
 for(const [relative,expected] of Object.entries(checks.files)){assert.ok(!path.isAbsolute(relative)&&!relative.includes('..'));assert.equal(createHash('sha256').update(await fs.readFile(path.join(root,relative))).digest('hex'),expected);}
 const p=JSON.parse(await fs.readFile(path.join(root,'manifest.json'),'utf8'));assert.deepEqual([p.width,p.height],[XILI_HANDDRAW_PRESET.width,XILI_HANDDRAW_PRESET.height]);assert.deepEqual(p.layout,XILI_HANDDRAW_PRESET.layout);
 for(const file of [p.voice.path,p.captionFont,p.hand.path,...p.actions.flatMap((a:any)=>[a.path,a.outlineMask])]){assert.equal(typeof file,'string');assert.ok(!path.isAbsolute(file)&&!file.split('/').includes('..'));await fs.access(path.join(root,file));}
});
test('初始化新选题复制预设和IP素材，明确尚未制作完成',async()=>{
 const parent=path.join(repo,'.tmp/handdraw-kit-tests',randomUUID());await fs.mkdir(parent,{recursive:true});const project=path.join(parent,'new-topic');
 const result=JSON.parse((await execute(process.execPath,['--import','tsx',path.join(home,'cli.ts'),'init',project,'--title','测试新选题'],{cwd:repo})).stdout);
 assert.equal(result.status,'initialized_not_render_ready');assert.deepEqual(JSON.parse(await fs.readFile(path.join(project,'preset.json'),'utf8')),XILI_HANDDRAW_PRESET);assert.deepEqual(JSON.parse(await fs.readFile(path.join(project,'scenes.json'),'utf8')),[]);await fs.access(path.join(project,'README.md'));await fs.access(path.join(project,'assets/ip-hand.png'));
 await assert.rejects(execute(process.execPath,['--import','tsx',path.join(home,'cli.ts'),'init',project],{cwd:repo}));
});
test('旧渲染组件不能静默冒充当前制作包',async()=>{
 const root=path.join(repo,'.tmp/handdraw-kit-tests',randomUUID());await fs.mkdir(path.join(root,'scripts/video'),{recursive:true});await fs.writeFile(path.join(root,'scripts/video/render-handdraw.py'),'old');
 await assert.rejects(execute(process.execPath,['--import','tsx',path.join(home,'cli.ts'),'doctor','.','--runtime',root],{cwd:repo}),/视频运行组件与当前源码不一致/);
});
