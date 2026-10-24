export interface KnowledgeMessageReference {
  id: string;
  title: string;
  path: string;
  text: string;
  libraryRoot: string;
  /** 原库稳定身份和授权版本；发送前按这两个字段重新读取原库。 */
  libraryId?: string;
  authorizationRevision?: string;
  sourceSha256: string;
}
export function messageWithKnowledgeReference(text: string, reference?: KnowledgeMessageReference | null): string {
  if (!reference) return text;
  return `${text}\n\n引用《${reference.title}》（阅读时选文）\n来源：${reference.path}\n${reference.text.split('\n').map(line => '> ' + line).join('\n')}`;
}
