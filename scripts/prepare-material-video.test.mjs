import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {prepareMaterialVideo,validateMaterialVideoEntries} from './prepare-material-video.mjs';
test('素材解说包从固定文件和摘要复制，包含独立样例且没有会议录音和密钥',async()=>{
 const root=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'material-pack-')));
 const result=await prepareMaterialVideo({sourceRoot:process.cwd(),resourceRoot:root});
 assert.ok(result.files['skills/ip-material-video/SKILL.md']);
 assert.ok(result.files['skills/ip-material-video/assets/keynote-reference/audio/voice.mp3']);
 assert.ok(!Object.keys(result.files).some(f=>/minimax_preview|本人音色参考|\.key|credentials|secrets/.test(f)));
 validateMaterialVideoEntries([...Object.keys(result.files),'bundle.json'],{version:1,files:result.files});
 assert.throws(()=>validateMaterialVideoEntries([...Object.keys(result.files),'bundle.json','extra.py'],{version:1,files:{...result.files,'extra.py':{sha256:'0'.repeat(64),bytes:0}}}),/清单外/);
 await assert.rejects(prepareMaterialVideo({sourceRoot:process.cwd(),resourceRoot:root}),{code:'EEXIST'});
});
