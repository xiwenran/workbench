import type { VideoCreateInput, VideoDocument, VideoTemplate, VideoUpdateInput } from '@core/video-types.js';
import type { VideoVoiceEmotion, VideoVoiceQuote } from '@core/video-types.js';

export interface VideoWorkspace {
  videos: VideoDocument[];
  unreadableIds?: string[];
  templates: Array<{ id: VideoTemplate; name: string; description: string }>;
  modelAvailable: boolean;
  directories?:Record<string,string>;
}
export interface VideoUsage {threads:Array<{threadId:string;purpose:'creation'|'image';model:string;effort:string;requests:number;usage:import('@core/conversation-usage.js').ConversationTokenUsage|null;reason?:string}>;reason?:string}
export interface VideoTopics {items:Array<{jobId:string;index:number;title:string;author:string|null;url:string|null;observedAt:string;hasText:boolean}>;reason?:string}
export interface VideoImageQuote {
  id: string;
  revision: number;
  ratio: VideoDocument['ratio'];
  shots: Array<{ id: string; number: number; generate: boolean; prompt: string }>;
  referenceHashes: string[];
  fallbackReference?: { title: string; url: string; sha256: string };
}
async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const multipart = body instanceof FormData;
  const response = await fetch(`/api/videos${path}`, {
    method, credentials: 'same-origin', cache: 'no-store',
    ...(multipart ? {} : { headers: { 'Content-Type': 'application/json' } }),
    ...(body === undefined ? {} : { body: multipart ? body : JSON.stringify(body) })
  });
  if (!response.ok) {
    const detail = await response.json().catch(() => null) as { error?: string } | null;
    throw new Error(detail?.error || `视频操作失败（${response.status}）`);
  }
  return response.json() as Promise<T>;
}
const scope = (projectId: string) => `?${new URLSearchParams({ projectId })}`;
const path = (id: string) => `/${encodeURIComponent(id)}`;
export const videoApi = {
  voiceQuote:(projectId:string,id:string,revision:number,emotion:VideoVoiceEmotion)=>request<VideoVoiceQuote>('POST',`${path(id)}/voice/quote`,{projectId,revision,emotion}),
  voice:(projectId:string,id:string,revision:number,confirmation:{quoteId:string;approvedMaxRmb:number;emotion:VideoVoiceEmotion})=>request<VideoDocument>('POST',`${path(id)}/voice`,{projectId,revision,confirmation}),
  imageQuote: (projectId: string, id: string, revision: number, shotId?: string) =>
    request<VideoImageQuote>('POST', `${path(id)}/images/quote`, { projectId, revision, shotId }),
  images: (projectId: string, id: string, revision: number, quoteId: string, shotId?: string) =>
    request<VideoDocument>('POST', `${path(id)}/images`, { projectId, revision, shotId, confirmation: { id: quoteId } }),
  workspace: (projectId: string) => request<VideoWorkspace>('GET', `/workspace${scope(projectId)}`),
  topics:(projectId:string)=>request<VideoTopics>('GET',`/topics${scope(projectId)}`),
  topic:(projectId:string,id:string,revision:number,jobId:string,index:number)=>request<VideoDocument>('POST',`${path(id)}/topic`,{projectId,revision,jobId,index}),
  get: (projectId: string, id: string) => request<VideoDocument>('GET', `${path(id)}${scope(projectId)}`),
  usage:(projectId:string,id:string)=>request<VideoUsage>('GET',`${path(id)}/usage${scope(projectId)}`),
  chat:(projectId:string,id:string,revision:number,threadId:string,text:string)=>request<{turnId:string}>('POST',`${path(id)}/chat`,{projectId,revision,threadId,text}),
  create: (projectId: string, input: VideoCreateInput) => request<VideoDocument>('POST', '', { projectId, ...input }),
  update: (projectId: string, id: string, input: VideoUpdateInput) => request<VideoDocument>('PATCH', path(id), { projectId, ...input }),
  source: (projectId: string, id: string, input: { revision: number; title: string; text?: string; url?: string; knowledgePath?: string;knowledgeSection?:string;knowledgeExcerpt?:string }) => request<VideoDocument>('POST', `${path(id)}/source`, { projectId, ...input }),
  action: (projectId: string, id: string, revision: number, action: 'plan' | 'images' | 'preview' | 'approve' | 'render' | 'cancel' | 'recover' | 'voice', shotId?: string) => request<VideoDocument>('POST', `${path(id)}/${action}`, { projectId, revision, ...(shotId ? { shotId } : {}) }),
  upload: (projectId: string, id: string, revision: number, kind: 'image' | 'audio', file: File, reference = false, music = false) => {
    const data = new FormData();
    data.set('projectId', projectId); data.set('revision', String(revision)); data.set('kind', kind); data.set('reference', String(reference)); data.set('file', file);
    if (music) data.set('music', 'true');
    return request<VideoDocument>('POST', `${path(id)}/assets`, data);
  },
  captions: (projectId: string, id: string, revision: number, srt: string) => request<VideoDocument>('POST', `${path(id)}/captions`, { projectId, revision, srt }),
  mediaUrl: (projectId: string, id: string, assetId: string) => `/api/videos${path(id)}/media/${encodeURIComponent(assetId)}${scope(projectId)}`,
  outputUrl: (projectId: string, id: string, index: number, kind: 'video' | 'cover' | 'subtitles' | 'report') => `/api/videos${path(id)}/output/${index}/${kind}${scope(projectId)}`
};
