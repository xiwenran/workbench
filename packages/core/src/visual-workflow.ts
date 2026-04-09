interface VisualPromptInput {
  kind: "cover" | "infographic" | "xhs";
  title: string;
  summary: string;
  body: string;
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
    default:
      return [
        `Title: ${input.title}`,
        `Summary: ${input.summary}`,
        `Body cues: ${input.body}`
      ].join("\n");
  }
}
