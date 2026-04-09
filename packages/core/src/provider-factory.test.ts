import test from "node:test";
import assert from "node:assert/strict";

import { createChatProvider } from "./provider-factory.js";

test("createChatProvider calls an OpenAI-compatible chat endpoint", async () => {
  let request: { url: string; init?: RequestInit } | undefined;
  const provider = createChatProvider(
    {
      id: "openai-main",
      kind: "openai-compatible",
      label: "OpenAI",
      endpoint: "https://api.example.com/v1",
      apiKey: "secret",
      model: "gpt-4.1-mini"
    },
    async (url, init) => {
      request = { url, init };
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: "translated output" } }]
        }),
        { status: 200 }
      );
    }
  );

  const response = await provider.chat({
    content: "Hello",
    targetLanguage: "zh-CN",
    mode: "standard"
  });

  assert.equal(request?.url, "https://api.example.com/v1/chat/completions");
  assert.equal(
    (request?.init?.headers as Record<string, string> | undefined)?.Authorization,
    "Bearer secret"
  );
  assert.equal(response.text, "translated output");
});

test("createChatProvider calls an Anthropic messages endpoint", async () => {
  const provider = createChatProvider(
    {
      id: "claude-main",
      kind: "anthropic",
      label: "Claude",
      apiKey: "secret",
      model: "claude-3-7-sonnet-latest"
    },
    async () =>
      new Response(
        JSON.stringify({
          content: [{ type: "text", text: "anthropic output" }]
        }),
        { status: 200 }
      )
  );

  const response = await provider.chat({
    content: "Hello",
    targetLanguage: "zh-CN",
    mode: "refined"
  });

  assert.equal(response.text, "anthropic output");
});

test("createChatProvider calls a Gemini generateContent endpoint", async () => {
  let requestUrl = "";
  const provider = createChatProvider(
    {
      id: "gemini-main",
      kind: "gemini",
      label: "Gemini",
      apiKey: "secret",
      model: "gemini-2.5-pro"
    },
    async (url) => {
      requestUrl = url;
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [{ text: "gemini output" }]
              }
            }
          ]
        }),
        { status: 200 }
      );
    }
  );

  const response = await provider.chat({
    content: "Hello",
    targetLanguage: "ja",
    mode: "quick"
  });

  assert.match(requestUrl, /gemini-2\.5-pro:generateContent\?key=secret/);
  assert.equal(response.text, "gemini output");
});
