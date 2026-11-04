import type { ReactNode } from 'react';
import type { VideoDocument, VideoShot } from '@core/video-types.js';
import { videoApi } from '../../lib/video-api.js';

function timeLabel(seconds: number) {
  const whole = Math.floor(seconds);
  return `${String(Math.floor(whole / 60)).padStart(2, '0')}:${String(whole % 60).padStart(2, '0')}`;
}

export function VideoConversationResults({ projectId, video, media, actions, onShot }: {
  projectId: string;
  video: VideoDocument;
  media: ReactNode;
  actions: ReactNode;
  onShot: (id: string) => void;
}) {
  let start = video.audioAssetId && video.captions.length ? 0 : undefined;
  const shots = video.shots.map(shot => {
    const timed = start !== undefined && typeof shot.seconds === 'number' && Number.isFinite(shot.seconds) && shot.seconds > 0;
    const label = timed ? timeLabel(start!) : '待对齐';
    start = timed ? start! + shot.seconds! : undefined;
    return { shot, label };
  });

  function shotCard({ shot, label }: { shot: VideoShot; label: string }, index: number) {
    return <button key={shot.id} type="button" className="video-result-shot" onClick={() => onShot(shot.id)}>
      {shot.imageAssetId && <img src={videoApi.mediaUrl(projectId, video.id, shot.imageAssetId)} alt="" loading="lazy" />}
      <span><small>第 {index + 1} 镜 · {label}</small><strong>{shot.title || shot.narration || shot.imagePrompt}</strong></span>
      <span aria-hidden="true">›</span>
    </button>;
  }

  return <section className="video-chat-results" aria-label="视频制作结果">
    <header><strong>{shots.length ? `分镜 · ${shots.length} 镜` : '当前视频'}</strong></header>
    {!shots.length && video.brief && <p className="video-result-brief">{video.brief}</p>}
    {shots.length > 0 && <div className="video-result-shots">{shots.slice(0, 4).map(shotCard)}
      {shots.length > 4 && <details><summary>查看其余 {shots.length - 4} 镜</summary>{shots.slice(4).map((row, index) => shotCard(row, index + 4))}</details>}
    </div>}
    {video.audioAssetId && <div className="video-result-audio"><strong>旁白</strong><audio controls preload="none" aria-label="试听旁白" src={videoApi.mediaUrl(projectId, video.id, video.audioAssetId)} />{video.captions.length > 0 && <small>{video.captions.length} 条字幕</small>}</div>}
    {media}
    {actions}
  </section>;
}
