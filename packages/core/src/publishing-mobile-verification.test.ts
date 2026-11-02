import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,symlink,access} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {observeMobilePublication} from './publishing-mobile-verification.js';
const id='a'.repeat(24);
test('非法作品编号在连接设备和创建目录前拒绝；环境缺失明确阻塞，不回退浏览器',async()=>{
 const root=await mkdtemp(path.join(tmpdir(),'mobile-verification-')),options={runtimeRoot:root,adapterRoot:root,outputDir:path.join(root,'out')};
 await assert.rejects(observeMobilePublication('../invalid',options),/作品编号无效/);await assert.rejects(access(options.outputDir));
 const result=await observeMobilePublication(id,options);assert.equal(result.status,'blocked');assert.match(result.reason!,/未改用浏览器/);
});
async function fixture(status:string,change:string=''){
 const root=await mkdtemp(path.join(tmpdir(),'mobile-verification-'));
 await mkdir(path.join(root,'python/bin'),{recursive:true});await symlink('/usr/bin/python3',path.join(root,'python/bin/python3'));
 await writeFile(path.join(root,'open_note.py'),`import sys,json\nfrom pathlib import Path\na=sys.argv\np=Path(a[a.index('--output')+1])\np.joinpath('opened.xml').write_text('<hierarchy/>')\np.joinpath('opened.png').write_bytes(bytes.fromhex('89504e470d0a1a0a'))\nr={'source':'native-xhs','requestedPostId':a[a.index('--post-id')+1],'status':'${status}','observedAt':'2026-10-31T02:00:00Z','activity':'com.xingin.NoteDetailActivity','visibleTexts':['可见文字'],'screens':[{'xmlFile':'opened.xml','pngFile':'opened.png'}],'reason':'普通登录界面无关闭入口','private':'sensitive'}\n${change}\np.joinpath('report.json').write_text(json.dumps(r))\nraise SystemExit(0 if r['status']=='visible' else 2)\n`);
 return {runtimeRoot:root,adapterRoot:root,outputDir:path.join(root,'out')};
}
test('原生CLI退出2仍保留真实阻塞原因与截图，白名单排除私有字段',async()=>{
 for(const status of ['visible','blocked']){const result=await observeMobilePublication(id,await fixture(status));assert.equal(result.status,status);assert.equal(result.screens.length,1);assert.ok(!('private'in result));assert.match(result.directory,/note-/);}
});
test('错误作品归属、截图越界和无详情证据不能报可见',async()=>{
 for(const change of ["r['requestedPostId']='b'*24","r['screens'][0]['pngFile']='../private.png'","r['screens']=[]","r['activity']='RouterPageActivity'"])await assert.rejects(observeMobilePublication(id,await fixture('visible',change)));
});
test('调用中断时终止本机模拟Python任务并明确阻塞，不读取虚假可见回执',async()=>{
 const options=await fixture('visible');
 await writeFile(path.join(options.adapterRoot,'open_note.py'),'import time\ntime.sleep(10)\n');
 const result=await observeMobilePublication(id,{...options,signal:AbortSignal.timeout(100)});
 assert.equal(result.status,'blocked');
 assert.match(result.reason!,/读取未完成/);
 assert.equal(result.screens.length,0);
 await assert.rejects(access(path.join(result.directory,'report.json')));
});
