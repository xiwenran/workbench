interface VisualPromptInput {
  kind: "cover" | "infographic" | "xhs" | "illustrator" | "comic";
  title: string;
  summary: string;
  body: string;
  /** 多图模式：第几张（0 开始），及该图对应的片段 */
  panelIndex?: number;
  panelContent?: string;
  panelCount?: number;
  options?: {
    mood?: string;
    style?: string;
    cardCount?: number;
  };
}

export function buildVisualPrompt(input: VisualPromptInput): string {
  const mood = input.options?.mood ?? "editorial";
  const style = input.options?.style ?? "modern";
  const cardCount = input.options?.cardCount ?? 8;

  switch (input.kind) {
    case "cover":
      return [
        "Create a polished cover image for a long-form article.",
        `Title: ${input.title}`,
        `Summary: ${input.summary}`,
        `Body cues: ${input.body}`,
        `Mood: ${mood}`,
        `Style direction: ${style}`,
        "Focus on a single striking composition, bold hierarchy, and clean editorial typography."
      ].join("\n");
    case "infographic":
      return [
        "Create a vertical infographic for a knowledge post.",
        `Title: ${input.title}`,
        `Summary: ${input.summary}`,
        `Key material: ${input.body}`,
        `Mood: ${mood}`,
        `Style direction: ${style}`,
        "Emphasize structure, section dividers, and concise data storytelling."
      ].join("\n");
    case "xhs":
      return [
        `Create a ${cardCount}-card Xiaohongshu carousel storyboard.`,
        `Title: ${input.title}`,
        `Summary: ${input.summary}`,
        `Body cues: ${input.body}`,
        `Mood: ${mood}`,
        `Style direction: ${style}`,
        "Use native xiaohongshu pacing with hook, breakdown, and takeaway cards.",
        "Make the composition clean, highly readable, and ready for image generation."
      ].join("\n");
    case "illustrator": {
      const idx = (input.panelIndex ?? 0) + 1;
      const total = input.panelCount ?? 1;
      const content = input.panelContent ?? input.body;
      return [
        `Create an article illustration (image ${idx} of ${total}).`,
        `Article title: ${input.title}`,
        `Section content: ${content}`,
        `Mood: ${input.options?.mood ?? "editorial"}`,
        `Style direction: ${input.options?.style ?? "modern"}`,
        "Make the illustration visually compelling and thematically consistent with the section. Clean composition, no text overlay."
      ].join("\n");
    }
    case "comic": {
      const panel = (input.panelIndex ?? 0) + 1;
      const total = input.panelCount ?? 1;
      const content = input.panelContent ?? input.body;
      return [
        `Create panel ${panel} of ${total} for a comic strip.`,
        `Story: ${input.title}`,
        `This panel: ${content}`,
        `Mood: ${input.options?.mood ?? "playful"}`,
        `Style direction: ${input.options?.style ?? "flat illustration"}`,
        "Comic panel style: clear characters, bold outlines, minimal background, expressive scene. No text bubbles."
      ].join("\n");
    }
    default:
      return [
        `Title: ${input.title}`,
        `Summary: ${input.summary}`,
        `Body cues: ${input.body}`
      ].join("\n");
  }
}

/** 将 Markdown 正文切分为 N 段，用于多图生成 */
export function splitContentPanels(content: string, maxPanels = 6): string[] {
  const lines = content.split("\n");
  const panels: string[] = [];
  let current: string[] = [];

  for (const line of lines) {
    const trimmed = line.trim();
    // H2/H3 标题开启新段
    if ((trimmed.startsWith("## ") || trimmed.startsWith("### ")) && current.length > 0) {
      panels.push(current.join(" ").replace(/#{1,6}\s/g, "").trim());
      current = [trimmed.replace(/^#{1,6}\s/, "")];
    } else if (trimmed) {
      current.push(trimmed.replace(/^[-*]\s+/, "").replace(/^#{1,6}\s/, ""));
    }
  }
  if (current.length > 0) {
    panels.push(current.join(" ").trim());
  }

  // 合并过短的段落
  const merged: string[] = [];
  for (const p of panels) {
    if (merged.length > 0 && merged.at(-1)!.length < 80 && merged.length < maxPanels) {
      merged[merged.length - 1] += " " + p;
    } else if (merged.length < maxPanels) {
      merged.push(p);
    } else {
      merged[merged.length - 1] += " " + p;
    }
  }

  return merged.filter(Boolean).slice(0, maxPanels);
}
