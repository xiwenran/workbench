export interface RongjingTemplateInput {
  backgroundId?: string;
  name: string;
  category?: string;
  points: number[][];
  templateType: 'screen' | 'document_paper';
  outputWidth?: number;
  outputHeight?: number;
}

export interface RongjingTemplateDTO {
  key: string;
  name: string;
  category: string;
  templateType: 'screen' | 'document_paper';
  points: number[][];
  outputWidth: number;
  outputHeight: number;
  width: number;
  height: number;
  backgroundUrl: string;
}

export type RongjingSource = { sourceId: string } | { artifactId: string; imageIndex: number };

export interface RongjingBatchInput {
  groups: { id: string; name: string; sources: RongjingSource[]; templateKeys: string[] }[];
  format: 'PNG' | 'JPEG';
  fit: 'stretch' | 'contain' | 'cover';
  maxWidth?: number;
  realismEnabled: boolean;
  realismStrength: number;
  diversify?: 'none' | 'low' | 'medium' | 'high';
  outputDirectory?: string;
}

export interface RongjingCollageTemplate {
  name: string;
  layout: 'grid' | 'horizontal' | 'vertical' | 'hero';
  rows: number;
  cols: number;
  gap: number;
  padding: number;
  backgroundColor: string;
  cellAspectRatio: number;
  outputWidth: number;
  outputHeight: number;
  outputCount: number;
}

export interface RongjingVideoOptions {
  realismEnabled: boolean;
  realismStrength: number;
  maxWidth: 0 | 1920 | 2560 | 3840;
}

export type RongjingOperationInput = (
  | { kind: 'office'; assetIds: string[]; documentType: 'ppt' | 'word'; maxPages: number; backend: 'auto' | 'ppt_mac' | 'word_mac' | 'libreoffice' | 'ppt_com' | 'word_com' }
  | { kind: 'collage'; sources: RongjingSource[]; template: RongjingCollageTemplate; format: 'PNG' | 'JPEG'; diversify?: 'none' | 'low' | 'medium' | 'high'; backgroundId?: string; backgroundBlur?: number; sourceName?: string }
  | { kind: 'dewatermark'; sources: RongjingSource[]; strength: 'low' | 'medium' | 'high'; format: 'PNG' | 'JPEG' | 'original' }
  | ({ kind: 'video'; assetIds: string[]; templateKeys: string[] } & RongjingVideoOptions)
  | ({ kind: 'page-video'; groups: RongjingBatchInput['groups']; holdSeconds: number; turnSeconds: number; fps: number; direction: 'right_to_left' | 'left_to_right'; musicMode: 'none' | 'fixed' | 'random'; musicIds: string[]; musicVolume: number } & RongjingVideoOptions)
) & { outputDirectory?: string };

export interface RongjingAsset {
  assetId: string;
  name: string;
  kind: 'office' | 'video' | 'audio';
  bytes: number;
}

export type RongjingBackgroundRef = { backgroundId: string; templateKey?: never } | { templateKey: string; backgroundId?: never };
export type RongjingTemplateDetectInput = RongjingBackgroundRef & { templateType: 'screen' | 'document_paper' };
export type RongjingTemplatePreviewInput = RongjingTemplateDetectInput & {
  sourceBackgroundId: string;
  points: number[][];
  fit: 'stretch' | 'contain' | 'cover';
};

export type RongjingPreviewInput =
  | { kind: 'dewatermark'; source: RongjingSource; strength: 'low' | 'medium' | 'high' }
  | { kind: 'page-video'; sources: RongjingSource[]; templateKeys: string[]; direction: 'right_to_left' | 'left_to_right'; realismEnabled: boolean; realismStrength: number; musicMode: 'none' | 'fixed' | 'random'; musicIds: string[]; musicVolume: number };

export interface RongjingPreviewJob {
  previewId: string;
  projectId: string;
  kind: 'dewatermark' | 'page-video';
  status: 'running' | 'completed' | 'cancelled' | 'failed';
  progress?: { done: number; total: number };
  previewUrl?: string;
  sourcePreviewUrl?: string;
  width?: number;
  height?: number;
  error?: string;
  expiresAt: number;
}

export interface RongjingJob {
  id: string;
  projectId: string;
  kind?: RongjingOperationInput['kind'];
  status: 'running' | 'completed' | 'cancelled' | 'failed';
  total: number;
  completed: number;
  progress?: { done: number; total: number };
  results: {
    id: string;
    groupId: string;
    templateKey: string;
    artifactId: string;
    imagePath: string;
    previewUrl: string;
    kind?: 'image' | 'video';
    sourceKey?: string;
    sourceName?: string;
    publishRel?: string;
    outputName?: string;
  }[];
  outputDirectory?: string;
  error?: string;
  cleanupWarning?: string;
  updatedAt?: number;
}

export const rongjingCapabilities = {
  templates: true,
  createTemplate: true,
  editTemplate: true,
  deleteTemplate: true,
  autoDetect: true,
  templatePreview: true,
  imageBatch: true,
  imageImport: true,
  resolution: true,
  templateOutputSize: true,
  realism: true,
  folder: false,
  video: true,
  pageVideo: true,
  bgm: true,
  office: true,
  collage: true,
  collageBackground: true,
  collageTemplates: true,
  diversify: true,
  dewatermark: true,
  backup: true,
  restore: true,
  cacheStats: true,
  manualCacheCleanup: true,
  dewatermarkPreview: true,
  pageVideoPreview: true,
};

export interface RongjingMusicTrack {
  id: string;
  name: string;
  duration: number;
  previewUrl: string;
}

export interface RongjingWorkspace {
  listTemplates(): Promise<{
    available: boolean;
    capabilities: typeof rongjingCapabilities;
    templates: RongjingTemplateDTO[];
    message?: string;
  }>;
  uploadBackground(data: string): Promise<{ backgroundId: string; width: number; height: number; previewUrl: string }>;
  saveTemplate(input: RongjingTemplateInput, key?: string): Promise<{ template: RongjingTemplateDTO }>;
  uploadSource(projectId: string, data: string | Blob, name?: string): Promise<{ sourceId: string; width: number; height: number; previewUrl: string }>;
  detectTemplate(input: RongjingTemplateDetectInput): Promise<{ points: number[][]; width: number; height: number }>;
  previewTemplate(input: RongjingTemplatePreviewInput): Promise<{ previewId: string; previewUrl: string }>;
  saveCollageTemplate(name: string, template: RongjingCollageTemplate): Promise<{ ok: true }>;
  music(): Promise<{ tracks: RongjingMusicTrack[] }>;
  importMusic(projectId: string, assetId: string): Promise<{ tracks: RongjingMusicTrack[] }>;
}
