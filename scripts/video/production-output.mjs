export const captionClosingMarks = '，。；：、！？…）》」』】〕〉”’％．.,;:!?)]}';

export function normalizeCaptionText(text) {
  const lines = [];
  for (const raw of text.split(/\r?\n/u)) {
    let line = raw.trim();
    while (line && captionClosingMarks.includes(line[0]) && !/^[.．]\d/u.test(line)) {
      if (lines.length) lines[lines.length - 1] += line[0];
      line = line.slice(1).trimStart();
    }
    if (line) lines.push(line);
  }
  return lines.join('\n');
}

export function duckedMusicFilters(voiceInput, musicInput, gain) {
  return [
    `${voiceInput}asplit=2[narration][duckkey]`,
    `${musicInput}volume=${gain}[musicbed]`,
    '[musicbed][duckkey]sidechaincompress=threshold=0.018:ratio=8:attack=15:release=300:detection=rms:mix=0.75[ducked]',
    '[narration][ducked]amix=inputs=2:normalize=0:duration=first,alimiter=limit=0.97:level=false:latency=true[a]'
  ];
}
