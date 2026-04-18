import type { SkillParamSchema } from "../skill-param-schema.js";
import { BAOYU_COMPRESS_IMAGE_SKILL_SCHEMA } from "./baoyu-compress-image.js";
import { BAOYU_FORMAT_MARKDOWN_SKILL_SCHEMA } from "./baoyu-format-markdown.js";
import { BAOYU_IMAGINE_SKILL_SCHEMA } from "./baoyu-imagine.js";
import { BAOYU_MARKDOWN_TO_HTML_SKILL_SCHEMA } from "./baoyu-markdown-to-html.js";
import { BAOYU_POST_TO_WECHAT_SKILL_SCHEMA } from "./baoyu-post-to-wechat.js";
import { BAOYU_POST_TO_WEIBO_SKILL_SCHEMA } from "./baoyu-post-to-weibo.js";
import { BAOYU_POST_TO_X_SKILL_SCHEMA } from "./baoyu-post-to-x.js";
import { BAOYU_SLIDE_DECK_SKILL_SCHEMA } from "./baoyu-slide-deck.js";
import { BAOYU_TRANSLATE_SKILL_SCHEMA } from "./baoyu-translate.js";
import { BAOYU_URL_TO_MARKDOWN_SKILL_SCHEMA } from "./baoyu-url-to-markdown.js";
import { BAOYU_YOUTUBE_TRANSCRIPT_SKILL_SCHEMA } from "./baoyu-youtube-transcript.js";

export const SKILL_SCHEMAS: Record<string, SkillParamSchema> = {
  "baoyu-format-markdown": BAOYU_FORMAT_MARKDOWN_SKILL_SCHEMA,
  "baoyu-imagine": BAOYU_IMAGINE_SKILL_SCHEMA,
  "baoyu-translate": BAOYU_TRANSLATE_SKILL_SCHEMA,
  "baoyu-markdown-to-html": BAOYU_MARKDOWN_TO_HTML_SKILL_SCHEMA,
  "baoyu-slide-deck": BAOYU_SLIDE_DECK_SKILL_SCHEMA,
  "baoyu-url-to-markdown": BAOYU_URL_TO_MARKDOWN_SKILL_SCHEMA,
  "baoyu-youtube-transcript": BAOYU_YOUTUBE_TRANSCRIPT_SKILL_SCHEMA,
  "baoyu-compress-image": BAOYU_COMPRESS_IMAGE_SKILL_SCHEMA,
  "baoyu-post-to-x": BAOYU_POST_TO_X_SKILL_SCHEMA,
  "baoyu-post-to-wechat": BAOYU_POST_TO_WECHAT_SKILL_SCHEMA,
  "baoyu-post-to-weibo": BAOYU_POST_TO_WEIBO_SKILL_SCHEMA
};
