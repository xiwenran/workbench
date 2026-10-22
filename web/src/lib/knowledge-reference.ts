export interface KnowledgeMessageReference {
  id: string;
  title: string;
  path: string;
  text: string;
  libraryRoot: string;
  sourceSha256: string;
}
export function messageWithKnowledgeReference(text: string, reference?: KnowledgeMessageReference | null): string {
  if (!reference) return text;
  return `${text}\n\n引用《${reference.title}》（阅读时选文）\n来源：${reference.path}\n${reference.text.split('\n').map(line => '> ' + line).join('\n')}`;
}
