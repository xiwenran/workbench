import type { ComposerSource } from '@core/conversation-types.js';

export type KnowledgeChatRequest = { kind: 'capture' | 'publication' | 'profile' | 'radar'; text: string; cwd: string };

/** 仅识别独占首行的明确命令；资料正文及非本人输入不参与动作判断。 */
export function knowledgeChatRequest(source: ComposerSource): KnowledgeChatRequest['kind'] | null {
  const firstLine = source.text.split(/\r?\n/, 1)[0];
  const command = firstLine.trim();
  const match = /^(?:请帮我|帮我|请)?(记录到(?:Obsidian|知识库)|归档已发布文章|维护项目总览|发现知识资料)(?:一下)?[。！!]?[:：]?$/i.exec(command);
  if (!match) return null;
  const start = firstLine.indexOf(command);
  for (let index = start; index < start + command.length; index++) {
    if (!source.userRanges.some(range => Number.isInteger(range.start) && Number.isInteger(range.end) && range.start >= 0 && range.end <= source.text.length && index >= range.start && index < range.end)) return null;
  }
  return match[1].startsWith('记录到') ? 'capture' : match[1] === '归档已发布文章' ? 'publication' : match[1] === '维护项目总览' ? 'profile' : 'radar';
}
