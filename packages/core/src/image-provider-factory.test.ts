import test from "node:test";
import assert from "node:assert/strict";

import { createImageProvider } from "./image-provider-factory.js";

test("createImageProvider calls an OpenAI images endpoint and returns binary image data", async () => {
  let request: { url: string; init?: RequestInit } | undefined;
  const provider = createImageProvider(
    {
      id: "visual-openai",
      kind: "openai-images",
      label: "Visual OpenAI",
      endpoint: "https://api.example.com/v1",
      apiKey: "image-secret",
      model: "gpt-image-1"
    },
    async (url, init) => {
      request = { url, init };
      return new Response(
        JSON.stringify({
          data: [
            {
              b64_json: Buffer.from("<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>").toString("base64")
            }
          ]
        }),
        { status: 200 }
      );
    }
  );

  const result = await provider.generate({
    prompt: "A bold editorial cover image",
    size: "1536x1024"
  });

  assert.equal(request?.url, "https://api.example.com/v1/images/generations");
  assert.equal(
    (request?.init?.headers as Record<string, string> | undefined)?.Authorization,
    "Bearer image-secret"
  );
  assert.equal(result.mimeType, "image/png");
  assert.equal(result.extension, "png");
  assert.equal(result.binary.byteLength > 0, true);
});

test("createImageProvider supports Google Gemini image generation", async () => {
  let request: { url: string; init?: RequestInit } | undefined;
  const provider = createImageProvider(
    {
      id: "visual-gemini",
      kind: "google-images",
      label: "Visual Gemini",
      endpoint: "https://generativelanguage.googleapis.com/v1beta",
      apiKey: "google-secret",
      model: "gemini-3-pro-image-preview"
    },
    async (url, init) => {
      request = { url, init };
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    inlineData: {
                      mimeType: "image/png",
                      data: Buffer.from("png-bytes").toString("base64")
                    }
                  }
                ]
              }
            }
          ]
        }),
        { status: 200 }
      );
    }
  );

  const result = await provider.generate({
    prompt: "A Gemini-generated editorial cover",
    size: "1536x1024"
  });

  assert.equal(
    request?.url,
    "https://generativelanguage.googleapis.com/v1beta/models/gemini-3-pro-image-preview:generateContent?key=google-secret"
  );
  assert.match(String(request?.init?.body ?? ""), /A Gemini-generated editorial cover/);
  assert.equal(result.mimeType, "image/png");
  assert.equal(result.extension, "png");
  assert.equal(result.binary.byteLength > 0, true);
});
