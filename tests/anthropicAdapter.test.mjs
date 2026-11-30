import test from "node:test";
import assert from "node:assert/strict";
import { createAnthropicExecutor } from "../dist/models/anthropicAdapter.js";

const task = {
  id: "A1", title: "Review change", description: "Review a small change",
  kind: "review", requirementIds: ["R1"], dependsOn: [], status: "ready"
};

test("Anthropic adapter uses Messages API, aggregates text blocks, and reports provider usage", async () => {
  let request;
  const events = [];
  const executor = createAnthropicExecutor({
    apiKey: "secret-test-key",
    modelId: "claude-test-model",
    fetchImpl: async (url, init) => {
      request = { url: String(url), init, body: JSON.parse(init.body) };
      return new Response(JSON.stringify({
        type: "message",
        content: [{ type: "text", text: "first" }, { type: "tool_use", id: "ignored", name: "not-run", input: {} }, { type: "text", text: "second" }],
        stop_reason: "end_turn",
        usage: { input_tokens: 12, output_tokens: 7 }
      }), {
        status: 200,
        headers: {
          "content-type": "application/json",
          "anthropic-ratelimit-requests-limit": "100",
          "anthropic-ratelimit-requests-remaining": "95"
        }
      });
    },
    onTelemetry: (event) => events.push(event)
  });
  const result = await executor.execute(task, "anthropic", "claude-test-model");
  assert.equal(request.url, "https://api.anthropic.com/v1/messages");
  assert.equal(request.init.headers["x-api-key"], "secret-test-key");
  assert.equal(request.init.headers["anthropic-version"], "2023-06-01");
  assert.equal(request.body.model, "claude-test-model");
  assert.equal(request.body.max_tokens, 2048);
  assert.equal(result.status, "success");
  assert.equal(result.summary, "first\nsecond");
  assert.deepEqual(result.usage, { inputTokens: 12, outputTokens: 7, totalTokens: 19 });
  assert.ok(result.evidence.some((line) => line.includes("12 input tokens")));
  assert.equal(events[0].inputTokens, 12);
  assert.equal(events[0].outputTokens, 7);
  assert.equal(events[0].totalTokens, 19);
  assert.ok(!JSON.stringify(result).includes("secret-test-key"));
});

test("Anthropic adapter refuses success responses without usable text blocks", async () => {
  const executor = createAnthropicExecutor({
    apiKey: "test-key",
    modelId: "claude-test-model",
    fetchImpl: async () => new Response(JSON.stringify({
      type: "message", content: [{ type: "image", source: {} }], usage: { input_tokens: 1, output_tokens: 1 }
    }), { status: 200 })
  });
  const result = await executor.execute(task, "anthropic", "claude-test-model");
  assert.equal(result.status, "failure");
  assert.match(result.errors[0], /INVALID_RESPONSE/);
});

test("Anthropic adapter does not retry authentication failures or leak credentials", async () => {
  let calls = 0;
  const executor = createAnthropicExecutor({
    apiKey: "private-key",
    modelId: "claude-test-model",
    maxAttempts: 3,
    fetchImpl: async () => {
      calls++;
      return new Response("{}", { status: 401 });
    }
  });
  const result = await executor.execute(task, "anthropic", "claude-test-model");
  assert.equal(calls, 1);
  assert.equal(result.status, "failure");
  assert.match(result.errors[0], /AUTHENTICATION HTTP 401/);
  assert.ok(!JSON.stringify(result).includes("private-key"));
});

test("Anthropic adapter rejects mismatched provider/model selections without making requests", async () => {
  let calls = 0;
  const executor = createAnthropicExecutor({
    apiKey: "test-key",
    modelId: "claude-test-model",
    fetchImpl: async () => { calls++; return new Response("{}", { status: 200 }); }
  });
  const result = await executor.execute(task, "openai", "claude-test-model");
  assert.equal(result.status, "skipped");
  assert.equal(result.errors[0], "ADAPTER_MISMATCH");
  assert.equal(calls, 0);
});

import { discoverAnthropicModels } from "../dist/models/anthropicAdapter.js";

test("Anthropic model discovery uses native auth, validates schema, and follows bounded cursors", async () => {
  const calls = [];
  const result = await discoverAnthropicModels({
    apiKey: "discovery-secret",
    maxModels: 3,
    fetchImpl: async (url, init) => {
      const parsed = new URL(String(url));
      calls.push({ url: parsed, init });
      assert.equal(parsed.pathname, "/v1/models");
      assert.equal(init.method, "GET");
      assert.equal(init.redirect, "error");
      assert.equal(init.headers["x-api-key"], "discovery-secret");
      assert.equal(init.headers["anthropic-version"], "2023-06-01");
      if (calls.length === 1) {
        assert.equal(parsed.searchParams.get("limit"), "3");
        assert.equal(parsed.searchParams.has("after_id"), false);
        return new Response(JSON.stringify({
          data: [
            { id: "claude-z", display_name: "Claude Z", created_at: "2025-01-01T00:00:00Z" },
            { id: "claude-a", display_name: "Claude A", created_at: "2025-01-02T00:00:00Z" }
          ],
          has_more: true,
          last_id: "cursor-1"
        }), { status: 200 });
      }
      assert.equal(parsed.searchParams.get("after_id"), "cursor-1");
      return new Response(JSON.stringify({
        data: [{ id: "claude-m" }],
        has_more: false
      }), { status: 200 });
    }
  });
  assert.equal(calls.length, 2);
  assert.deepEqual(result.models.map(model => model.id), ["claude-a", "claude-m", "claude-z"]);
  assert.equal(result.models.find(model => model.id === "claude-a").ownedBy, "Anthropic: Claude A");
  assert.equal(result.models.find(model => model.id === "claude-a").created, 1735776000);
  assert.equal(result.provider, "anthropic");
  assert.equal(result.truncated, undefined);
  assert.ok(!JSON.stringify(result).includes("discovery-secret"));
});

test("Anthropic model discovery rejects malformed cursors, invalid schemas, and auth failures", async () => {
  await assert.rejects(discoverAnthropicModels({
    apiKey: "key",
    fetchImpl: async () => new Response(JSON.stringify({ data: [], has_more: true }), { status: 200 })
  }), /cursor/);
  await assert.rejects(discoverAnthropicModels({
    apiKey: "key",
    fetchImpl: async () => new Response(JSON.stringify({ models: [] }), { status: 200 })
  }), /schema/);
  await assert.rejects(discoverAnthropicModels({
    apiKey: "key",
    fetchImpl: async () => new Response("{}", { status: 401 })
  }), /rejected credentials/);
  await assert.rejects(discoverAnthropicModels({ apiKey: "key", maxPages: 21 }), /maxPages/);
});

test("Anthropic model discovery reports truncation when the page budget is exhausted", async () => {
  let calls = 0;
  const result = await discoverAnthropicModels({
    apiKey: "key",
    maxPages: 1,
    fetchImpl: async () => {
      calls++;
      return new Response(JSON.stringify({ data: [{ id: "claude-one" }], has_more: true, last_id: "next" }), { status: 200 });
    }
  });
  assert.equal(calls, 1);
  assert.equal(result.truncated, true);
  assert.deepEqual(result.models.map(model => model.id), ["claude-one"]);
});
