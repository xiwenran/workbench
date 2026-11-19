import JSZip from 'jszip';

const excludedSkills = new Set(['team-feishu', 'x-topic-reply-ops']);

function checkName(name) {
  if (excludedSkills.has(name.toLowerCase())) throw new Error('分享源含个人版专用技能：' + name);
}

export async function checkEchoShareEntry(filename, readFile) {
  const parts = filename.replaceAll('\\', '/').split('/');
  for (const part of parts) checkName(part.replace(/\.(?:zip|skill)$/i, ''));
  if (!readFile) return;
  if (parts.at(-1).toLowerCase() === 'skill.md') {
    const text = (await readFile()).toString('utf8').replace(/^\uFEFF/, '');
    const front = /^---[^\S\r\n]*\r?\n([\s\S]*?)\r?\n---(?:\s|$)/.exec(text);
    const name = front && /^name:\s*["']?([\w-]+)["']?\s*(?:#.*)?$/m.exec(front[1]);
    if (name) checkName(name[1]);
  }
  if (parts.slice(-2).join('/').toLowerCase() === 'echo-share/portable.zip') {
    const zip = await JSZip.loadAsync(await readFile());
    for (const item of Object.values(zip.files)) {
      await checkEchoShareEntry(item.name, item.dir ? undefined : () => item.async('nodebuffer'));
    }
  }
}
