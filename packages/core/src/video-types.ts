import type { VideoNotebookLayer } from './video-notebook.js';
export type VideoTemplate = 'characters' | 'handdraw' | 'material';
export interface VideoMaterialShot {
  layout: 'hero' | 'wave' | 'media' | 'focus' | 'compare' | 'quote';
  body?: string;
  theme?: 'dark' | 'light';
  focus?: VideoSourceRect;
  compareAssetId?: string;
  transition?: { type: 'cut' | 'dissolve' | 'wipe' | 'zoom' | 'iris'; duration: number };
}
export type VideoStatus = 'draft' | 'planned' | 'making_images' | 'making_audio' | 'ready' | 'rendering' | 'preview_ready' | 'approved' | 'complete' | 'failed' | 'unknown';
export type VideoVoiceEmotion = 'auto' | 'calm';
export interface VideoVoiceQuote {
  id: string; label: string; model: 'speech-2.8-turbo'; emotion: VideoVoiceEmotion;
  maxRmb: number; firstUseFeeRmb: number; textFeeRmb: number; uncachedPhrases: number;
  totalPhrases: number; expiresAt: string; priceChecked: string; unavailableReason?: string;
}
export interface VideoDrawingPart { id: string; polygon: number[][] }
export interface VideoSourceRect { x: number; y: number; w: number; h: number }
export interface VideoDrawingStyle { preset: 'xili-notes-v1'; layout?: { paperColor?: string; paperGrain?: boolean; captionSize?: number; captionBaseline?: number; labelBottom?: number }; hand?: { assetId: string; nib: [number,number]; wrist?: [number,number]; scale?: number; forearmToEdge?: boolean } }
export interface VideoDrawingAction { settleFrame?: VideoSourceRect; settleEnd?: number; id: string; assetId: string; outlineAssetId?: string; drawingSpeed?: number; drawingPlaybackRate?: number; start: number; end: number; sceneEnd: number; drawingFrame: VideoSourceRect; drawingParts: VideoDrawingPart[]; drawingSourceRect?: VideoSourceRect; drawingSourcePolygon?: number[][]; title?: string }
export interface VideoDrawingLabel { gradientEnd?: string; text: string; start: number; end: number; x: number; y: number; size: number; color: string; anchor?: 'lt'|'ls'|'ms'; bold?: boolean }
export interface VideoCharacterLayer { crop?: VideoSourceRect; type: 'image' | 'text' | 'arrow' | 'line' | 'underline'; points?: number[][]; lineWidth?: number; bold?: boolean; angle?: number; alpha?: number; progress?: number; assetId?: string; text?: string; x: number; y: number; w: number; h?: number; size?: number; color?: string; from?: number; to?: number; keys?: Array<{ t: number; x?: number; y?: number; w?: number; angle?: number; alpha?: number; progress?: number }> }
export interface VideoShot { id: string; narration: string; imagePrompt: string; title?:string; imageAssetId?: string; seconds?: number; drawingParts?: VideoDrawingPart[]; drawingFrame?: VideoSourceRect; drawingSourceRect?: VideoSourceRect; drawingContextRect?: VideoSourceRect; drawingContextAssetId?: string; drawingSourcePolygon?: number[][]; drawingImageSha256?:string; characterImageSha256?:string; characterLayers?: VideoCharacterLayer[]; material?: VideoMaterialShot }
export function videoShotNeedsImage(template: VideoTemplate, shot: VideoShot): boolean {
  if (template === 'material') return ['media', 'focus', 'compare'].includes(shot.material?.layout ?? 'media');
  return !(template === 'characters' && shot.characterLayers?.length);
}
export function videoShotHasPicture(template: VideoTemplate, shot: VideoShot): boolean {
  return (!videoShotNeedsImage(template, shot) || !!shot.imageAssetId)
    && (template !== 'material' || shot.material?.layout !== 'compare' || !!shot.material.compareAssetId);
}
export interface VideoSource { id: string; kind: 'text' | 'link' | 'knowledge'; title: string; text: string; url?: string; knowledgePath?: string; knowledgeSection?: string; knowledgeExcerpt?: string; sourceSha256?: string; sha256: string }
export interface VideoAsset { id: string; kind: 'image' | 'audio'; path: string; sha256: string; bytes: number; createdAt: string; threadId?: string; turnId?: string;sourceUrl?:string }
export interface VideoCaption { start: number; end: number; text: string }
export interface VideoJob { id: string; kind: 'plan' | 'chat' | 'image' | 'voice' | 'render'; state: 'running' | 'complete' | 'failed' | 'unknown' | 'cancelled'; revision: number;recoveryRevision?:number; shotId?: string; shotIds?: string[]; completedShotIds?: string[]; stage?:'drawing-parts'|'character-layers'; threadId?: string; turnId?: string; submitted?: boolean;modelCompleted?:boolean; startedAt: string; finishedAt?: string; error?: string;diagnosticPath?:string; outputKind?: 'preview' | 'final'; fingerprint?: string }
export interface VideoOutput { kind: 'preview' | 'final'; revision: number; video: string; cover: string; subtitles: string; report: string; fingerprint: string; createdAt: string }
export interface VideoDocument {
  version: 1; id: string; projectId: string; title: string; brief: string; audience: string;
  template: VideoTemplate; ratio: '16:9' | '9:16'; targetSeconds: number;
  revision: number; status: VideoStatus; createdAt: string; updatedAt: string;
  sources: VideoSource[]; shots: VideoShot[]; assets: VideoAsset[];
  referenceAssetIds: string[]; audioAssetId?: string; captions: VideoCaption[];
  music?: { assetId: string; gain: number };
  sfx?: Array<{kind:'tap'|'paper'|'pop'|'chime';time:number;gain:number}>;
  audioScriptSha256?: string;
  drawingTool?:'hand'|'none';
  drawingStyle?: VideoDrawingStyle;
  drawingActions?: VideoDrawingAction[];
  drawingLabels?: VideoDrawingLabel[];
  drawingOverlays?: VideoNotebookLayer[];
  jobs: VideoJob[]; outputs: VideoOutput[];
  approval?: { revision: number; fingerprint: string; approvedAt: string };
  error?: string;
}
export interface VideoCreateInput { handdrawPreset?: 'xili-notes-v1'; title: string; brief?: string; audience?: string; template?: VideoTemplate; ratio?: '16:9' | '9:16'; targetSeconds?: number }
export interface VideoUpdateInput { drawingOverlays?: VideoNotebookLayer[]; revision: number; sfx?: VideoDocument['sfx']; title?: string; brief?: string; audience?: string; template?: VideoTemplate; ratio?: '16:9' | '9:16'; targetSeconds?: number; shots?: VideoShot[]; referenceAssetIds?: string[]; audioAssetId?: string; music?: VideoDocument['music'] | null; captions?: VideoCaption[];drawingStyle?: VideoDrawingStyle;drawingTool?:'hand'|'none'; drawingActions?: VideoDrawingAction[]; drawingLabels?: VideoDrawingLabel[] }
export const VIDEO_TEMPLATES: Array<{ id: VideoTemplate; name: string; description: string }> = [
  { id: 'characters', name: '草地牛＋噜噜', description: '角色插画、动作与讲解' },
  { id: 'handdraw', name: '手绘讲解', description: '逐笔描绘、填色与口播' },
  { id: 'material', name: '动效讲解', description: '真实画面、动态文字与口播' },
];
