export type VideoTemplate = 'characters' | 'handdraw' | 'science';
export type VideoStatus = 'draft' | 'planned' | 'making_images' | 'making_audio' | 'ready' | 'rendering' | 'preview_ready' | 'approved' | 'complete' | 'failed' | 'unknown';
export interface VideoDrawingPart { id: string; polygon: number[][] }
export interface VideoSciencePart { type: 'box' | 'cylinder' | 'extrude' | 'tube' | 'coil' | 'globe'; x: number; y: number; z: number; w?: number; d?: number; h?: number; radius?: number; r?: number; points?: number[][]; turns?: number; angle?: number; alpha?: number; glow?: number; drawOrder?: number; color?: string; label?: string; keys?: Array<{ t: number; x?: number; y?: number; z?: number; h?: number; angle?: number; alpha?: number; glow?: number }> }
export interface VideoSourceRect { x: number; y: number; w: number; h: number }
export interface VideoCharacterLayer { crop?: VideoSourceRect; type: 'image' | 'text' | 'arrow' | 'line' | 'underline'; points?: number[][]; lineWidth?: number; bold?: boolean; angle?: number; alpha?: number; progress?: number; assetId?: string; text?: string; x: number; y: number; w: number; h?: number; size?: number; color?: string; from?: number; to?: number; keys?: Array<{ t: number; x?: number; y?: number; w?: number; angle?: number; alpha?: number; progress?: number }> }
export interface VideoScienceLink { from: number; to: number; start: number; end: number; color?: string; label?: string; points?: number[][]; mode?: 'reveal' | 'flow'; speed?: number }
export interface VideoShot { id: string; narration: string; imagePrompt: string; title?:string; imageAssetId?: string; seconds?: number; drawingParts?: VideoDrawingPart[]; drawingSourceRect?: VideoSourceRect; drawingContextRect?: VideoSourceRect; drawingContextAssetId?: string; drawingSourcePolygon?: number[][]; drawingImageSha256?:string; characterImageSha256?:string; scienceParts?: VideoSciencePart[]; scienceLinks?: VideoScienceLink[]; characterLayers?: VideoCharacterLayer[] }
export interface VideoSource { id: string; kind: 'text' | 'link' | 'knowledge'; title: string; text: string; url?: string; knowledgePath?: string; knowledgeSection?: string; knowledgeExcerpt?: string; sourceSha256?: string; sha256: string }
export interface VideoAsset { id: string; kind: 'image' | 'audio'; path: string; sha256: string; bytes: number; createdAt: string; threadId?: string; turnId?: string;sourceUrl?:string }
export interface VideoCaption { start: number; end: number; text: string }
export interface VideoJob { id: string; kind: 'plan' | 'chat' | 'image' | 'voice' | 'render'; state: 'running' | 'complete' | 'failed' | 'unknown' | 'cancelled'; revision: number;recoveryRevision?:number; shotId?: string; shotIds?: string[]; completedShotIds?: string[]; stage?:'drawing-parts'|'character-layers'; threadId?: string; turnId?: string; submitted?: boolean;modelCompleted?:boolean; startedAt: string; finishedAt?: string; error?: string;diagnosticPath?:string }
export interface VideoOutput { kind: 'preview' | 'final'; revision: number; video: string; cover: string; subtitles: string; report: string; fingerprint: string; createdAt: string }
export interface VideoDocument {
  version: 1; id: string; projectId: string; title: string; brief: string; audience: string;
  template: VideoTemplate; ratio: '16:9' | '9:16'; targetSeconds: number;
  revision: number; status: VideoStatus; createdAt: string; updatedAt: string;
  sources: VideoSource[]; shots: VideoShot[]; assets: VideoAsset[];
  referenceAssetIds: string[]; audioAssetId?: string; captions: VideoCaption[];
  sfx?: Array<{kind:'tap'|'paper'|'pop'|'chime';time:number;gain:number}>;
  audioScriptSha256?: string;
  drawingTool?:'hand'|'none';
  jobs: VideoJob[]; outputs: VideoOutput[];
  approval?: { revision: number; fingerprint: string; approvedAt: string };
  error?: string;
}
export interface VideoCreateInput { title: string; brief?: string; audience?: string; template?: VideoTemplate; ratio?: '16:9' | '9:16'; targetSeconds?: number }
export interface VideoUpdateInput { revision: number; sfx?: VideoDocument['sfx']; title?: string; brief?: string; audience?: string; template?: VideoTemplate; ratio?: '16:9' | '9:16'; targetSeconds?: number; shots?: VideoShot[]; referenceAssetIds?: string[]; audioAssetId?: string; captions?: VideoCaption[];drawingTool?:'hand'|'none' }
export const VIDEO_TEMPLATES: Array<{ id: VideoTemplate; name: string; description: string }> = [
  { id: 'characters', name: '草地牛＋噜噜', description: '角色插画、动作与讲解' },
  { id: 'handdraw', name: '手绘讲解', description: '逐笔描绘、填色与口播' },
  { id: 'science', name: '原理科普', description: '用结构和过程解释一个原理' }
];
