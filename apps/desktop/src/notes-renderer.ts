import { teacherCoverTemplate, teacherCoverStyle, teacherCoverLines } from '../../../packages/core/src/teacher-cover-template.js';

/** Browser-only entry. The build injects the same renderer used by the collage UI. */
export function installNotesRenderer(renderCollage: (...args: any[]) => Promise<HTMLCanvasElement>) {
  Object.assign(window, { workbenchNotesRender: async (input: { images: { previewUrl: string }[]; title: string; subtitle: string }) => {
    const text = `${input.title}\n${input.subtitle}`;
    if (input.images.length !== 2 || teacherCoverLines(text).length !== 2) throw new Error('双页封面须提供两页和两行文字');
    const canvas = await renderCollage(input.images, teacherCoverTemplate, { background: 'auto', blur: teacherCoverStyle.blur, text, textColor: '#080808', textSize: 108 }, 0);
    return { base64: canvas.toDataURL('image/png').split(',')[1], width: canvas.width, height: canvas.height, contentType: 'image/png', template: teacherCoverTemplate.name };
  } });
}
