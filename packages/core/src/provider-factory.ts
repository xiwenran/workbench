import { CodexNativeWorkflow, type NativeWorkflowScopeReader, createNativeChatProvider } from "./codex-native-workflow.js";
import type { ChatProvider, ProviderSecretConfig } from "./types.js";
import { createClaudeCliProvider } from "./claude-cli-provider.js";
import { createCodexCliProvider } from "./codex-cli-provider.js";

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

const DEFAULT_OPENAI_MODEL = "gpt-4.1-mini";
const DEFAULT_ANTHROPIC_MODEL = "claude-3-7-sonnet-latest";
const DEFAULT_GEMINI_MODEL = "gemini-2.5-pro";

function buildPrompt(
  targetLanguage: string,
  mode: "quick" | "standard" | "refined",
  content: string,
  extraRequirements?: string
) {
  const qualityHint =
    mode === "quick"
      ? "Keep the translation concise and natural."
      : mode === "refined"
        ? "Deliver a polished, publication-ready translation with careful tone choices."
        : "Deliver a faithful, readable translation.";

  const extra = extraRequirements?.trim()
    ? `\nAdditional requirements: ${extraRequirements.trim()}`
    : "";

  return `Translate the following content into ${targetLanguage}. ${qualityHint}${extra}\n\n${content}`;
}

function ensureApiKey(config: ProviderSecretConfig) {
  if (!config.apiKey) {
    throw new Error(`Provider ${config.id} is missing an apiKey`);
  }
}

function normalizeBaseUrl(endpoint: string | undefined, fallback: string) {
  return (endpoint ?? fallback).replace(/\/+$/, "");
}

function extractOpenAiText(payload: any) {
  const content = payload?.choices?.[0]?.message?.content;

  if (typeof content === "string") {
    return content;
  }

  if (Array.isArray(content)) {
    return content
      .map((item) => item?.text ?? "")
      .filter(Boolean)
      .join("\n");
  }

  throw new Error("OpenAI-compatible response did not include text content");
}

function extractAnthropicText(payload: any) {
  const text = payload?.content
    ?.filter((item: any) => item?.type === "text")
    .map((item: any) => item?.text ?? "")
    .join("\n");

  if (!text) {
    throw new Error("Anthropic response did not include text content");
  }

  return text;
}

function extractGeminiText(payload: any) {
  const text = payload?.candidates?.[0]?.content?.parts
    ?.map((part: any) => part?.text ?? "")
    .filter(Boolean)
    .join("\n");

  if (!text) {
    throw new Error("Gemini response did not include text content");
  }

  return text;
}

export function createChatProvider(
  config: ProviderSecretConfig,
  fetchImpl: FetchLike = fetch,
  nativeWorkflow?: CodexNativeWorkflow,
  nativeScope?: NativeWorkflowScopeReader
): ChatProvider {
  if (nativeWorkflow) return createNativeChatProvider(nativeWorkflow, nativeScope);

  if (config.kind === "claude-cli") {
    return createClaudeCliProvider(config);
  }

  if (config.kind === "codex-cli") {
    return createCodexCliProvider(config);
  }

  ensureApiKey(config);

  if (config.kind === "openai-compatible") {
    const baseUrl = normalizeBaseUrl(config.endpoint, "https://api.openai.com/v1");
    const model = config.model ?? DEFAULT_OPENAI_MODEL;

    return {
      async chat(input) {
        const response = await fetchImpl(`${baseUrl}/chat/completions`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${config.apiKey}`
          },
          body: JSON.stringify({
            model,
            stream: false,
            messages: [
              {
                role: "system",
                content: "You are a professional translator for long-form content."
              },
              {
                role: "user",
                content: buildPrompt(input.targetLanguage, input.mode, input.content, input.extraRequirements)
              }
            ]
          })
        });

        if (!response.ok) {
          throw new Error(`OpenAI-compatible request failed: ${response.status}`);
        }

        return {
          text: extractOpenAiText(await response.json())
        };
      }
    };
  }

  if (config.kind === "anthropic") {
    const baseUrl = normalizeBaseUrl(config.endpoint, "https://api.anthropic.com/v1");
    const model = config.model ?? DEFAULT_ANTHROPIC_MODEL;

    return {
      async chat(input) {
        const response = await fetchImpl(`${baseUrl}/messages`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-api-key": config.apiKey!,
            "anthropic-version": "2023-06-01"
          },
          body: JSON.stringify({
            model,
            max_tokens: 4096,
            stream: false,
            system: "You are a professional translator for long-form content.",
            messages: [
              {
                role: "user",
                content: buildPrompt(input.targetLanguage, input.mode, input.content, input.extraRequirements)
              }
            ]
          })
        });

        if (!response.ok) {
          throw new Error(`Anthropic request failed: ${response.status}`);
        }

        return {
          text: extractAnthropicText(await response.json())
        };
      }
    };
  }

  const baseUrl = normalizeBaseUrl(
    config.endpoint,
    "https://generativelanguage.googleapis.com/v1beta/models"
  );
  const model = config.model ?? DEFAULT_GEMINI_MODEL;

  return {
    async chat(input) {
      const url = `${baseUrl}/${model}:generateContent?key=${encodeURIComponent(config.apiKey!)}`;
      const response = await fetchImpl(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          contents: [
            {
              role: "user",
              parts: [
                {
                  text: buildPrompt(input.targetLanguage, input.mode, input.content, input.extraRequirements)
                }
              ]
            }
          ]
        })
      });

      if (!response.ok) {
        throw new Error(`Gemini request failed: ${response.status}`);
      }

      return {
        text: extractGeminiText(await response.json())
      };
    }
  };
}
