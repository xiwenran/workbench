const tags=(value:string)=>Array.from(value.matchAll(/(?:^|\s)#([\p{L}\p{N}_-]+)/gu),m=>m[1]);
const normal=(value:string)=>value.replace(/\r\n/g,'\n').replace(/\u00a0/g,' ');
/** 仅去掉平台为全部已绑定话题添加的确切标记，正文、空格和段落仍须一致。 */
export function publishingContentsEqual(expected: string, actual: unknown) {
  if(typeof actual!=='string'||actual.length>20_000)return false;
  if(normal(actual)===normal(expected))return true;
  const marked=Array.from(actual.matchAll(/#([\p{L}\p{N}_-]+)\[话题\]#/gu),m=>m[1]);
  if(!marked.length||JSON.stringify(marked)!==JSON.stringify(tags(expected)))return false;
  return normal(actual.replace(/#([\p{L}\p{N}_-]+)\[话题\]#/gu,'#$1'))===normal(expected);
}
