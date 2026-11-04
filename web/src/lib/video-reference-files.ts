export async function videoReferenceImage(file: File): Promise<File> {
  if (/\.(png|jpe?g|webp)$/i.test(file.name)) return file;
  if (!/\.(mp4|mov|webm|m4v)$/i.test(file.name)) throw new Error('请添加 PNG、JPG、WebP 截图或 MP4、MOV、WebM、M4V 录屏。');

  const video = document.createElement('video');
  const url = URL.createObjectURL(file);
  function waitFor(event: 'loadeddata' | 'seeked', start: () => void) {
    return new Promise<void>((resolve, reject) => {
      const finish = (error?: Error) => {
        clearTimeout(timer);
        video.removeEventListener(event, ready);
        video.removeEventListener('error', failed);
        if (error) reject(error);
        else resolve();
      };
      const ready = () => finish();
      const failed = () => finish(new Error(`无法读取「${file.name}」，请改用 MP4 或截取一张图片。`));
      const timer = setTimeout(failed, 8000);
      video.addEventListener(event, ready, { once: true });
      video.addEventListener('error', failed, { once: true });
      start();
    });
  }

  try {
    video.muted = true;
    video.preload = 'auto';
    await waitFor('loadeddata', () => { video.src = url; });
    if (Number.isFinite(video.duration) && video.duration > .4) {
      await waitFor('seeked', () => { video.currentTime = Math.min(.4, video.duration / 2); });
    }
    if (!video.videoWidth || !video.videoHeight) throw new Error('录屏没有可用画面，请添加截图。');
    const canvas = document.createElement('canvas');
    const scale = Math.min(1, 1600 / Math.max(video.videoWidth, video.videoHeight));
    canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
    canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
    const context = canvas.getContext('2d');
    if (!context) throw new Error('当前入口无法截取录屏画面。');
    context.drawImage(video, 0, 0, canvas.width, canvas.height);
    const image = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/jpeg', .92));
    if (!image) throw new Error('录屏参考图生成失败，请添加截图。');
    return new File([image], file.name.replace(/\.[^.]+$/, ' · 录屏参考帧.jpg'), { type: 'image/jpeg' });
  } finally {
    video.removeAttribute('src');
    video.load();
    URL.revokeObjectURL(url);
  }
}
