// A scriptable OpenAI-compatible chat completions server for the model fallback end-to-end run.
// Usage: bun scripts/fallback-e2e/fake-provider.ts   (serves every model with an OK reply and prints its URL)

/** What the request was for, told apart by opencode's prompts and headers. */
export type Kind = "main" | "title" | "compaction" | "child";

export interface RecordedRequest {
  readonly time: number;
  readonly path: string;
  readonly model: string;
  /** The `fake_variant` body field each configured variant adds, so the variant that was sent is visible. */
  readonly variant: string | undefined;
  readonly kind: Kind;
  readonly sessionID: string | undefined;
  readonly parentSessionID: string | undefined;
  /** Whether the conversation already holds a tool result, so a scripted tool call is made only once. */
  readonly hasToolResult: boolean;
  readonly firstUserText: string;
  status: number;
}

export type Reply =
  | { readonly type: "ok"; readonly text?: string }
  /** What opencode 2.4.2 classifies as `provider.quota`: a 429 whose error code is `insufficient_quota`, with no retry time. */
  | { readonly type: "quota" }
  /** What it classifies as `provider.rate-limit` with `retryAfterMs`: a 429 rate limit error with `retry-after`. */
  | { readonly type: "rate-limit"; readonly retryAfterSeconds: number }
  /** A subscription limit through a gateway: an HTTP 500 whose error text, not its status, says the limit is used up. */
  | { readonly type: "limit-500" }
  | { readonly type: "tool"; readonly name: string; readonly args: Record<string, unknown> };

/** Decides the reply to one request; `previous` holds the earlier requests for the same model. */
export type Behaviour = (request: RecordedRequest, previous: readonly RecordedRequest[]) => Reply;

export interface FakeProvider {
  readonly url: string;
  readonly requests: RecordedRequest[];
  script(model: string, behaviour: Behaviour): void;
  stop(): void;
}

export const always =
  (reply: Reply): Behaviour =>
  () =>
    reply;

/** `first` for the first `count` requests of the given kinds, then OK. */
export const failFirst =
  (count: number, first: Reply, kinds: readonly Kind[] = ["main", "child"]): Behaviour =>
  (request, previous) =>
    kinds.includes(request.kind) && previous.filter((item) => kinds.includes(item.kind)).length < count ? first : { type: "ok" };

interface ChatMessage {
  readonly role?: unknown;
  readonly content?: unknown;
}

function text(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((part: unknown) => (typeof part === "object" && part !== null && "text" in part && typeof part.text === "string" ? part.text : "")).join("");
}

function classify(messages: readonly ChatMessage[], parentSessionID: string | undefined): Kind {
  const system = messages.filter((message) => message.role === "system").map((message) => text(message.content)).join("\n");
  if (system.startsWith("You name conversations")) return "title";
  const all = messages.map((message) => text(message.content)).join("\n");
  if (all.includes("<template>") && all.includes("## Objective")) return "compaction";
  return parentSessionID ? "child" : "main";
}

function sse(model: string, chunks: readonly object[]): Response {
  const lines = chunks.map((chunk) => `data: ${JSON.stringify({ id: "chatcmpl-fake", object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model, ...chunk })}\n\n`);
  return new Response(`${lines.join("")}data: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
}

const CLAUDE_LIMIT =
  "litellm.InternalServerError: AnthropicException - Claude Code returned an error result: You've reached your Fable limit. Switch to another model, or manage usage credits at https://claude.ai/settings/usage?from=cc_cli_limit_message, to continue.. Handle with `litellm.InternalServerError`.\nLiteLLM: model group 'claude-fable-5-2' failed with the error above. No fallback was attempted.";

const USAGE = { usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } };

function respond(reply: Reply, model: string): Response {
  switch (reply.type) {
    case "quota":
      return Response.json(
        { error: { message: "You exceeded your current quota, please check your plan and billing details.", type: "insufficient_quota", code: "insufficient_quota" } },
        { status: 429 },
      );
    case "limit-500":
      return Response.json({ error: { message: CLAUDE_LIMIT, type: "internal_server_error", code: "500" } }, { status: 500 });
    case "rate-limit":
      return Response.json(
        { error: { message: "Rate limit reached for requests. Please try again shortly.", type: "rate_limit_error", code: "rate_limit_exceeded" } },
        { status: 429, headers: { "retry-after": String(reply.retryAfterSeconds) } },
      );
    case "tool":
      return sse(model, [
        { choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id: `call_${Date.now()}`, type: "function", function: { name: reply.name, arguments: JSON.stringify(reply.args) } }] }, finish_reason: null }] },
        { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], ...USAGE },
      ]);
    case "ok":
      return sse(model, [
        { choices: [{ index: 0, delta: { role: "assistant", content: reply.text ?? `served-by:${model}` }, finish_reason: null }] },
        { choices: [{ index: 0, delta: {}, finish_reason: "stop" }], ...USAGE },
      ]);
  }
}

export function startFakeProvider(): FakeProvider {
  const requests: RecordedRequest[] = [];
  const behaviours = new Map<string, Behaviour>();
  const server = Bun.serve({
    // Loopback only: nothing outside this machine can reach the fake.
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (request.method !== "POST" || !url.pathname.endsWith("/chat/completions")) return Response.json({ error: { message: `unexpected ${request.method} ${url.pathname}` } }, { status: 404 });
      const body = (await request.json()) as { model?: unknown; messages?: unknown; fake_variant?: unknown };
      const messages: ChatMessage[] = Array.isArray(body.messages) ? body.messages : [];
      const model = typeof body.model === "string" ? body.model : "";
      const parentSessionID = request.headers.get("x-opencode-parent-session-id") ?? undefined;
      const recorded: RecordedRequest = {
        time: Date.now(),
        path: url.pathname,
        model,
        variant: typeof body.fake_variant === "string" ? body.fake_variant : undefined,
        kind: classify(messages, parentSessionID),
        sessionID: request.headers.get("x-opencode-session-id") ?? undefined,
        parentSessionID,
        hasToolResult: messages.some((message) => message.role === "tool"),
        firstUserText: text(messages.find((message) => message.role === "user")?.content),
        status: 0,
      };
      const previous = requests.filter((item) => item.model === model);
      requests.push(recorded);
      const reply = (behaviours.get(model) ?? always({ type: "ok" }))(recorded, previous);
      const response = respond(reply, model);
      recorded.status = response.status;
      return response;
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}/v1`,
    requests,
    script: (model, behaviour) => void behaviours.set(model, behaviour),
    stop: () => void server.stop(true),
  };
}

if (import.meta.main) {
  const fake = startFakeProvider();
  console.log(fake.url);
}
