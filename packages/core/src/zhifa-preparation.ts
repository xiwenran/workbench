export interface DraftImage {
  artifactId: string;
  imageIndex: number;
  path: string;
  name: string;
}

export interface LocalDraft {
  schemaVersion: 1;
  id: string;
  projectId: string;
  artifactId: string;
  createdAt: string;
  title: string;
  body: string;
  images: DraftImage[];
  coverIndex: number;
}

export interface DraftInput {
  artifactId: string;
  imageIndexes?: number[];
  title?: string;
  body?: string;
  coverIndex?: number;
}
