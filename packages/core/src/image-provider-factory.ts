import { CodexNativeWorkflow, type NativeWorkflowScopeReader, createNativeImageProvider } from "./codex-native-workflow.js";
import type {
  ImageGenerateResult,
  ImageProvider,
  ImageProviderSecretConfig
} from "./types.js";
import { createCodexImageProvider } from "./codex-image-provider.js";

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

function normalizeBaseUrl(endpoint: string | undefined, fallback: string) {
  return (endpoint ?? fallback).replace(/\/+$/, "");
}

function ensureApiKey(config: ImageProviderSecretConfig) {
  if (!config.apiKey) {
    throw new Error(`Image provider ${config.id} is missing an apiKey`);
  }
}

function decodeBase64Image(base64: string): Uint8Array {
  return Buffer.from(base64, "base64");
}

function buildImageResult(base64: string): ImageGenerateResult {
  return {
    mimeType: "image/png",
    extension: "png",
    binary: decodeBase64Image(base64)
  };
}

function buildTypedImageResult(base64: string, mimeType: string | undefined): ImageGenerateResult {
  return {
    mimeType: mimeType ?? "image/png",
    extension: mimeType?.includes("jpeg") || mimeType?.includes("jpg") ? "jpg" : "png",
    binary: decodeBase64Image(base64)
  };
}

export function createImageProvider(
  config: ImageProviderSecretConfig,
  fetchImpl: FetchLike = fetch,
  nativeWorkflow?: CodexNativeWorkflow,
  nativeScope?: NativeWorkflowScopeReader
): ImageProvider {
  if (nativeWorkflow) return createNativeImageProvider(nativeWorkflow, nativeScope);

  if (config.kind === "codex-cli") {
    return createCodexImageProvider(config);
  }

  ensureApiKey(config);
  if (config.kind === "google-images") {
    const baseUrl = normalizeBaseUrl(
      config.endpoint,
      "https://generativelanguage.googleapis.com/v1beta"
    );
    const model = config.model ?? "gemini-2.5-flash-image-preview";

    return {
      async generate(input) {
        const response = await fetchImpl(
          `${baseUrl}/models/${model}:generateContent?key=${encodeURIComponent(config.apiKey!)}`,
          {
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
                      text: `${input.prompt}\n\nPreferred output size: ${input.size ?? config.size ?? "1536x1024"}`
                    }
                  ]
                }
              ]
            })
          }
        );

        if (!response.ok) {
          throw new Error(`Google image generation request failed: ${response.status}`);
        }

        const payload = await response.json();
        const inlineData = payload?.candidates?.[0]?.content?.parts?.find(
          (part: any) => typeof part?.inlineData?.data === "string"
        )?.inlineData;

        if (!inlineData?.data) {
          throw new Error("Image generation response did not include base64 data");
        }

        return buildTypedImageResult(inlineData.data, inlineData.mimeType);
      }
    };
  }

  const baseUrl = normalizeBaseUrl(config.endpoint, "https://api.openai.com/v1");
  const model = config.model ?? "gpt-image-1";

  return {
    async generate(input) {
      const response = await fetchImpl(`${baseUrl}/images/generations`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${config.apiKey}`
        },
        body: JSON.stringify({
          model,
          prompt: input.prompt,
          size: input.size ?? config.size ?? "1536x1024"
        })
      });

      if (!response.ok) {
        throw new Error(`Image generation request failed: ${response.status}`);
      }

      const payload = await response.json();
      const base64 = payload?.data?.[0]?.b64_json;

      if (typeof base64 !== "string" || !base64) {
        throw new Error("Image generation response did not include base64 data");
      }

      return buildImageResult(base64);
    }
  };
}
