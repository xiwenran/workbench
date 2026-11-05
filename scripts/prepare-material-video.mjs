import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
export const materialVideoFiles = [
  'scripts/video/production-output.mjs',
  'skills/ip-handdraw-video/references/common-production.md',
  ...['cli.mjs','browser-rpc.mjs','audio-peaks.mjs','manifest.mjs','render-web.mjs','runtime.js','preview.html','README.md','NOTICE','LICENSE'].map(f=>'tools/material-video/'+f),
  ...['SKILL.md','agents/openai.yaml','references/reuse.md','references/production.md','references/motion-recipes.md','references/approved-narrative.md','templates/production-brief.md','templates/shot-card.json','scripts/video.mjs','scripts/video.sh','assets/keynote-reference/baseline.json','assets/narrative-reference/baseline.json'].map(f=>'skills/ip-material-video/'+f)
];
export const materialReferenceFiles=['accepted.mp4','assets/listening-cutout.png','assets/manbo-offline.html','assets/voice-cover-macro.png','audio/voice.mp3','compositions.html','image-prompts.json','peaks.js','project.json','storyboard.json'];
export const narrativeReferenceFiles=['accepted.mp4','assets/devtools-add-source.png','assets/finance-check.png','assets/live-add.png','assets/live-home.png','assets/live-mine.png','assets/live-stats.png','assets/receipts-scene.png','audio/mix.wav','audio/voice.wav','audio/music.wav','compositions.html','storyboard-data.js','project.json','storyboard.json','words.json','image-prompt.txt','sources.md'];
const references={'keynote-reference':materialReferenceFiles,'narrative-reference':narrativeReferenceFiles};
export function validateMaterialVideoEntries(entries,bundle){
  const expected=[...materialVideoFiles,...Object.entries(references).flatMap(([name,files])=>files.map(f=>'skills/ip-material-video/assets/'+name+'/'+f))].sort();
  if(bundle.version!==1||JSON.stringify(Object.keys(bundle.files??{}).sort())!==JSON.stringify(expected)||JSON.stringify([...entries].sort())!==JSON.stringify([...expected,'bundle.json'].sort()))throw new Error('素材视频资源缺项或包含清单外文件');
}
/** 仅复制制作入口与已登记素材，API 密钥和会议原声不进入包。 */
export async function prepareMaterialVideo({sourceRoot,mediaRoot=sourceRoot,resourceRoot}) {
  const destination=path.join(resourceRoot,'material-video');
  await fs.mkdir(destination,{recursive:true});
  if(await fs.realpath(destination)!==destination)throw new Error('素材视频资源目录不能重定向');
  const files={};
  async function copy(root,relative,expected){
    if(!relative || path.posix.isAbsolute(relative) || relative.split('/').some(p=>!p||p==='.'||p==='..') || relative.includes('\\'))throw new Error('素材视频资源路径无效');
    const from=path.join(root,relative);
    if(await fs.realpath(from)!==from || !(await fs.lstat(from)).isFile())throw new Error('素材视频来源不能重定向');
    const bytes=await fs.readFile(from),sha256=hash(bytes);
    if(expected && sha256!==expected)throw new Error('已认可素材摘要不符：'+relative);
    const target=path.join(destination,relative);await fs.mkdir(path.dirname(target),{recursive:true});
    await fs.writeFile(target,bytes,{flag:'wx'});files[relative]={sha256,bytes:bytes.length};
  }
  for(const file of materialVideoFiles)await copy(sourceRoot,file);
  for(const [name,expected] of Object.entries(references)){
    const base='skills/ip-material-video/assets/'+name+'/';
    const baseline=JSON.parse(await fs.readFile(path.join(sourceRoot,base,'baseline.json'),'utf8'));
    if(JSON.stringify(baseline.files.map(f=>f.path).sort())!==JSON.stringify([...expected].sort()))throw new Error('素材视频基线文件集合发生变化：'+name);
    for(const file of baseline.files)await copy(mediaRoot,base+file.path,file.sha256);
  }
  await fs.writeFile(path.join(destination,'bundle.json'),JSON.stringify({version:1,files},null,2),{flag:'wx'});
  return {directory:destination,files};
}
