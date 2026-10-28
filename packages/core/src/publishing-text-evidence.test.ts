import test from 'node:test';
import assert from 'node:assert/strict';
import {publishingContentsEqual} from './publishing-text-evidence.js';
test('仅允许全部话题的确切平台标记及不换行空格，正文变化仍拒绝',()=>{
 const text='原正文\n\n#职场成长 #能力积累';
 assert.equal(publishingContentsEqual(text,'原正文\n\n#职场成长[话题]#\u00a0#能力积累[话题]#'),true);
 for(const wrong of ['改过的正文\n\n#职场成长[话题]# #能力积累[话题]#','原正文\n\n#职场成长[话题]# #能力积累','原正文\n\n#职场成长[话题]#  #能力积累[话题]#','原正文\n\n#能力积累[话题]# #职场成长[话题]#'])assert.equal(publishingContentsEqual(text,wrong),false);
 for(const wrong of ['  '+text,text+'\n\n',text+' ', '\n'+text])assert.equal(publishingContentsEqual(text,wrong),false);
});
