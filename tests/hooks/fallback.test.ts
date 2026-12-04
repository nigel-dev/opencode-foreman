import { expect, test } from "bun:test";
import { createFallbackGate, createFallbackState, isQuotaError, QUOTA_PATTERNS, type FallbackState, type ResolveEvent, type RetryEvent } from "../../src/hooks/fallback.js";
import { resolveConfig } from "../../src/lib/config.js";

const SOL = "litellm/chatgpt/gpt-6.1-sol";
const OPUS = "litellm/claude-opus-5-5";
const HAIKU = "litellm/claude-haiku-5-5";
const MINUTE = 60_000;

const sol = { providerID: "litellm", id: "chatgpt/gpt-6.1-sol" };
const opus = { providerID: "litellm", id: "claude-opus-5-5" };
const haiku = { providerID: "litellm", id: "claude-haiku-5-5" };

const quota = { type: "provider.quota", message: "quota exceeded", status: 429 };

function harness(chains: Record<string, unknown> = { [SOL]: [OPUS, HAIKU] }, options: { cooldownMs?: number; state?: FallbackState } = {}) {
  const clock = { now: 1_000_000 };
  const warnings: string[] = [];
  const config = resolveConfig({ fallback: { chains, ...(options.cooldownMs ? { cooldownMs: options.cooldownMs } : {}) } }, {}, warnings).fallback;
  const state = options.state ?? createFallbackState();
  const gate = createFallbackGate({ config, state, now: () => clock.now });
  return { gate, state, clock, warnings };
}

function resolveEvent(model: ResolveEvent["model"], fields: Partial<ResolveEvent> = {}): ResolveEvent {
  return { sessionID: "ses_1", agent: "orchestrator", model: { ...model }, ...fields };
}

function retryEvent(model: RetryEvent["model"], error: RetryEvent["error"] = quota, fields: Partial<RetryEvent> = {}): RetryEvent {
  return { sessionID: "ses_1", agent: "orchestrator", model, error, attempt: 2, decision: { retry: false }, ...fields };
}

/** One model request: resolve, then the retry hook if the model answers with `error`. Returns where it went. */
function request(gate: ReturnType<typeof harness>["gate"], requested: ResolveEvent["model"], error?: RetryEvent["error"], fields: Partial<ResolveEvent> = {}) {
  const resolve = resolveEvent(requested, fields);
  const resolved = gate.onResolve(resolve);
  if (!error) return { model: resolve.model, resolved };
  const retry = retryEvent(resolve.model, error, fields);
  const retried = gate.onRetry(retry);
  return { model: resolve.model, resolved, decision: retry.decision, retried };
}

// Hard part 1: the provider is everything before the first slash, and model IDs keep theirs.
test("chains are keyed by provider and a model ID that may itself contain slashes", () => {
  const { gate, state } = harness();
  const first = request(gate, sol, quota);
  expect(first.decision).toEqual({ retry: true, delay: 0 });
  expect(state.exhausted.has(SOL)).toBe(true);
  expect(request(gate, sol).model).toEqual(opus);
  // A model whose ID only ends the same way is not the one in the chain.
  const other = resolveEvent({ providerID: "litellm", id: "gpt-6.1-sol" });
  expect(gate.onResolve(other)).toBeUndefined();
  expect(other.model).toEqual({ providerID: "litellm", id: "gpt-6.1-sol" });
});

test("a quota error on the requested model retries at once on the first fallback, dropping the requested variant", () => {
  const { gate } = harness();
  const resolve = resolveEvent({ ...sol, variant: "high" });
  expect(gate.onResolve(resolve)).toBeUndefined();
  expect(resolve.model).toEqual({ ...sol, variant: "high" });

  const retry = retryEvent(resolve.model);
  expect(gate.onRetry(retry)).toEqual({ action: "retry", reason: "provider.quota 429", detail: `${SOL} → ${OPUS}` });
  expect(retry.decision).toEqual({ retry: true, delay: 0 });

  // OpenCode resolves the model again for the retry.
  const again = resolveEvent({ ...sol, variant: "high" });
  expect(gate.onResolve(again)).toEqual({ action: "fallback", reason: "out of quota", detail: `${SOL} → ${OPUS}` });
  // The fallback has no pinned variant, so the model's default applies rather than one it may not have.
  expect(again.model).toEqual(opus);

  // Later turns go straight to the fallback, and say nothing more about it.
  const later = resolveEvent(sol);
  expect(gate.onResolve(later)).toBeUndefined();
  expect(later.model).toEqual(opus);
});

test("a fallback with a pinned variant is served with exactly that variant, and one without gets none", () => {
  const { gate } = harness({ [SOL]: [`${OPUS}#max`, HAIKU] });
  request(gate, { ...sol, variant: "low" }, quota);
  const pinned = resolveEvent({ ...sol, variant: "low" });
  gate.onResolve(pinned);
  expect(pinned.model).toEqual({ ...opus, variant: "max" });
  expect(gate.onRetry(retryEvent(pinned.model))?.detail).toBe(`${OPUS} → ${HAIKU}`);
  const unpinned = resolveEvent({ ...sol, variant: "low" });
  gate.onResolve(unpinned);
  expect(unpinned.model).toEqual(haiku);
});

test("a variant on a chain key is rejected, and a model repeated with another variant keeps its first entry", () => {
  const { gate, warnings } = harness({ [`${SOL}#high`]: [OPUS], [SOL]: [`${OPUS}#high`, `${OPUS}#low`, OPUS] });
  expect(warnings).toHaveLength(3);
  expect(warnings[0]).toContain("without a variant");
  request(gate, sol, quota);
  const served = resolveEvent(sol);
  gate.onResolve(served);
  expect(served.model).toEqual({ ...opus, variant: "high" });
  // Opus is the whole chain: once it runs out, whatever the variant, nothing is left.
  expect(gate.onRetry(retryEvent(served.model))?.action).toBe("exhausted");
});

// Hard part 2: a 429 on a fallback moves along the requested model's chain.
test("a quota error on a fallback moves to the next model in the requested model's chain", () => {
  // The first fallback has a chain of its own, which must not be followed instead.
  const { gate, state } = harness({ [SOL]: [OPUS, HAIKU], [OPUS]: ["litellm/claude-sonnet-5-5"] });
  expect(request(gate, sol, quota).decision).toEqual({ retry: true, delay: 0 });

  const onOpus = request(gate, sol, quota);
  expect(onOpus.model).toEqual(opus);
  expect(onOpus.retried).toEqual({ action: "retry", reason: "provider.quota 429", detail: `${OPUS} → ${HAIKU}` });
  expect(onOpus.decision).toEqual({ retry: true, delay: 0 });
  expect([...state.exhausted.keys()]).toEqual([SOL, OPUS]);

  const onHaiku = resolveEvent(sol);
  expect(gate.onResolve(onHaiku)).toEqual({ action: "fallback", reason: "out of quota", detail: `${SOL} → ${HAIKU}` });
  expect(onHaiku.model).toEqual(haiku);
});

test("the chain followed belongs to the session's agent, so another agent's request does not redirect it", () => {
  const { gate } = harness({ [SOL]: [OPUS, HAIKU], [OPUS]: ["litellm/claude-sonnet-5-5"] });
  request(gate, sol, quota);
  expect(request(gate, sol).model).toEqual(opus);
  // The title agent asks for the fallback model directly in the same session.
  expect(request(gate, opus, undefined, { agent: "title" }).model).toEqual(opus);
  // The orchestrator's request on the fallback still continues the requested model's chain.
  const retry = retryEvent(opus);
  expect(gate.onRetry(retry)?.detail).toBe(`${OPUS} → ${HAIKU}`);
});

// Hard part 3: an ordinary rate limit is left to OpenCode.
test("a rate limit that says when to retry does not trigger a fallback", () => {
  const { gate, state } = harness();
  const limited = request(gate, sol, { type: "provider.rate-limit", message: "slow down", status: 429, retryAfterMs: 20_000 });
  expect(limited.retried).toBeUndefined();
  expect(limited.decision).toEqual({ retry: false });
  expect(state.exhausted.size).toBe(0);
  expect(request(gate, sol).model).toEqual(sol);

  const proposed = retryEvent(sol, { type: "provider.rate-limit", message: "slow down", status: 429, retryAfterMs: 5_000 }, { decision: { retry: true, delay: 5_000 } });
  expect(gate.onRetry(proposed)).toBeUndefined();
  expect(proposed.decision).toEqual({ retry: true, delay: 5_000 });

  expect(gate.onRetry(retryEvent(sol, { type: "provider.internal", message: "Internal Server Error", status: 500 }))).toBeUndefined();
  expect(state.exhausted.size).toBe(0);
});

const CLAUDE_LIMIT =
  "litellm.InternalServerError: AnthropicException - Claude Code returned an error result: You've reached your Fable limit. Switch to another model, or manage usage credits at https://claude.ai/settings/usage?from=cc_cli_limit_message, to continue.. Handle with `litellm.InternalServerError`.\nLiteLLM: model group 'claude-fable-5-2' failed with the error above. No fallback was attempted.";

test("quota errors are recognised by type, or by a 429 with no retry time", () => {
  expect(isQuotaError({ type: "provider.quota", message: "" })).toBe(true);
  expect(isQuotaError({ type: "provider.chatgpt-limit", message: "", status: 429 })).toBe(true);
  expect(isQuotaError({ type: "provider.rate-limit", message: "", status: 429, retryAfterMs: 1_000 })).toBe(false);
  expect(isQuotaError({ type: "provider.rate-limit", message: "" })).toBe(false);
  expect(isQuotaError({ type: "provider.auth", message: "", status: 401 })).toBe(false);
});

test("a usage limit reported as a server error is a quota error, from the message or the response body", () => {
  expect(isQuotaError({ type: "provider.server", message: CLAUDE_LIMIT, status: 500 })).toBe(true);
  expect(isQuotaError({ type: "provider.server", message: "Internal Server Error", status: 500, response: { body: CLAUDE_LIMIT } })).toBe(true);
  for (const text of ["You've reached your usage limit", "usage limit hit", "insufficient_quota", "Quota exceeded", "quota exhausted", "You exceeded your current quota", "out of credits", "out of quota", "buy usage credits"]) {
    expect(isQuotaError({ type: "provider", message: text })).toBe(true);
  }
  for (const text of ["Internal Server Error", "overloaded", "Overloaded_error: try again", "connection reset"]) {
    expect(isQuotaError({ type: "provider.server", message: text, status: 500, response: { body: text } })).toBe(false);
  }
  expect(isQuotaError({ type: "provider.server", message: CLAUDE_LIMIT, status: 500, retryAfterMs: 5_000 })).toBe(false);
  for (const pattern of QUOTA_PATTERNS) expect(pattern.flags).toContain("i");
});

test("a usage limit reported as a 500 retries on the next model at once", () => {
  for (const error of [
    { type: "provider.server", message: CLAUDE_LIMIT, status: 500 },
    { type: "provider.server", message: "Internal Server Error", status: 500, response: { body: CLAUDE_LIMIT } },
  ]) {
    const { gate, state } = harness();
    const first = request(gate, sol, error);
    expect(first.decision).toEqual({ retry: true, delay: 0 });
    expect(state.exhausted.has(SOL)).toBe(true);
    expect(request(gate, sol).model).toEqual(opus);
  }
});

test("an overloaded or plain server error, or a limit with a retry time, does not fall back", () => {
  for (const error of [
    { type: "provider.server", message: "Overloaded", status: 500 },
    { type: "provider.server", message: "Internal Server Error", status: 500 },
    { type: "provider.server", message: CLAUDE_LIMIT, status: 500, retryAfterMs: 5_000 },
  ]) {
    const { gate, state } = harness();
    const attempt = request(gate, sol, error);
    expect(attempt.decision).toEqual({ retry: false });
    expect(state.exhausted.size).toBe(0);
    expect(request(gate, sol).model).toEqual(sol);
  }
});

// Hard part 4: once the cooldown is over the requested model is used again.
test("the requested model is used again once its cooldown is over", () => {
  const { gate, state, clock } = harness(undefined, { cooldownMs: 10 * MINUTE });
  request(gate, sol, quota);
  expect(request(gate, sol).model).toEqual(opus);

  clock.now += 10 * MINUTE - 1;
  expect(request(gate, sol).model).toEqual(opus);

  clock.now += 1;
  const back = resolveEvent(sol);
  expect(gate.onResolve(back)).toEqual({ action: "restored", reason: "cooldown over", detail: SOL });
  expect(back.model).toEqual(sol);
  expect(state.exhausted.has(SOL)).toBe(false);
});

test("the cooldown defaults to 30 minutes", () => {
  const { gate, clock } = harness();
  request(gate, sol, quota);
  clock.now += 30 * MINUTE - 1;
  expect(request(gate, sol).model).toEqual(opus);
  clock.now += 1;
  expect(request(gate, sol).model).toEqual(sol);
});

test("each model's cooldown runs on its own, so a fallback can come back before the requested model", () => {
  const { gate, clock } = harness(undefined, { cooldownMs: 10 * MINUTE });
  // Another session used Opus directly and ran it out first.
  request(gate, opus, quota, { sessionID: "ses_2" });
  clock.now += 5 * MINUTE;
  request(gate, sol, quota);
  expect(request(gate, sol).model).toEqual(haiku);
  clock.now += 5 * MINUTE; // Opus's cooldown is over, Sol's is not.
  expect(request(gate, sol).model).toEqual(opus);
  clock.now += 5 * MINUTE;
  expect(request(gate, sol).model).toEqual(sol);
});

// Hard part 5: with every model out of quota OpenCode's own decision stands.
test("with every model out of quota the request and OpenCode's decision are left alone", () => {
  const { gate, state } = harness();
  request(gate, sol, quota);
  request(gate, sol, quota);
  const last = request(gate, sol, quota);
  expect(last.model).toEqual(haiku);
  expect(last.retried).toEqual({ action: "exhausted", reason: "provider.quota 429", detail: SOL });
  expect(last.decision).toEqual({ retry: false });
  expect(state.exhausted.size).toBe(3);

  // The next turn goes to the requested model as asked, says nothing, and is not retried.
  const next = request(gate, { ...sol, variant: "high" }, quota);
  expect(next.model).toEqual({ ...sol, variant: "high" });
  expect(next.resolved).toBeUndefined();
  expect(next.retried?.action).toBe("exhausted");
  expect(next.decision).toEqual({ retry: false });

  const proposed = retryEvent(sol, quota, { decision: { retry: true, delay: 2_000 } });
  gate.onRetry(proposed);
  expect(proposed.decision).toEqual({ retry: true, delay: 2_000 });
});

// Hard part 6: a retry is forced only when the resolve hook will pick a different model.
test("a model without a chain of its own is marked but never retried, even when it is another chain's fallback", () => {
  const { gate, state } = harness();
  const direct = request(gate, opus, quota);
  expect(direct.model).toEqual(opus);
  expect(direct.retried).toBeUndefined();
  expect(direct.decision).toEqual({ retry: false });
  // It is still passed over by the chain it belongs to.
  expect(state.exhausted.has(OPUS)).toBe(true);
  request(gate, sol, quota);
  expect(request(gate, sol).model).toEqual(haiku);
});

test("switching the session to a model without a chain stops it continuing the old chain", () => {
  const { gate } = harness();
  request(gate, sol, quota);
  expect(request(gate, sol).model).toEqual(opus);
  // The user picks Opus itself, which has no chain; the request resolves to Opus unchanged.
  const picked = request(gate, opus, quota);
  expect(picked.model).toEqual(opus);
  expect(picked.decision).toEqual({ retry: false });
});

test("models in no chain are ignored entirely", () => {
  const { gate, state } = harness();
  const unrelated = request(gate, { providerID: "anthropic", id: "claude-opus-5-5" }, quota);
  expect(unrelated.resolved).toBeUndefined();
  expect(unrelated.retried).toBeUndefined();
  expect(unrelated.decision).toEqual({ retry: false });
  expect(state.exhausted.size).toBe(0);
});

test("every retry the gate forces is followed by a resolve to a different model, until none is left", () => {
  const { gate } = harness({ [SOL]: [OPUS, HAIKU, "litellm/claude-sonnet-5-5"] });
  const served: string[] = [];
  let decision: RetryEvent["decision"] = { retry: true, delay: 0 };
  // One request walking the chain, the way OpenCode alternates resolve and retry.
  for (let attempt = 2; decision.retry && attempt < 12; attempt++) {
    const resolve = resolveEvent(sol);
    gate.onResolve(resolve);
    served.push(`${resolve.model.providerID}/${resolve.model.id}`);
    const retry = retryEvent(resolve.model, quota, { attempt });
    gate.onRetry(retry);
    decision = retry.decision;
  }
  expect(served).toEqual([SOL, OPUS, HAIKU, "litellm/claude-sonnet-5-5"]);
  expect(decision).toEqual({ retry: false });
});

test("exhaustion is shared by every session and survives a rebuilt gate", () => {
  const state = createFallbackState();
  const first = harness(undefined, { state });
  request(first.gate, sol, quota);
  const rebuilt = harness(undefined, { state });
  expect(request(rebuilt.gate, sol, undefined, { sessionID: "ses_2" }).model).toEqual(opus);
});

test("the snapshot reports each chain, the models still cooling down, and what serves a chain now, and changes nothing", () => {
  const { gate, state, clock } = harness({ [SOL]: [`${OPUS}#high`, HAIKU], [OPUS]: [HAIKU] }, { cooldownMs: 10 * MINUTE });
  const start = clock.now;
  const chains = (first: string | null, second: string | null) => [
    { primary: SOL, fallbacks: [`${OPUS}#high`, HAIKU], serving: first },
    { primary: OPUS, fallbacks: [HAIKU], serving: second },
  ];
  expect(gate.snapshot()).toEqual({ cooldownMs: 10 * MINUTE, chains: chains(SOL, OPUS), exhausted: [] });

  // The requested model runs out: its first fallback serves, with the variant it is pinned to.
  request(gate, sol, quota);
  expect(gate.snapshot()).toEqual({
    cooldownMs: 10 * MINUTE,
    chains: chains(`${OPUS}#high`, OPUS),
    exhausted: [{ model: SOL, since: start, until: start + 10 * MINUTE }],
  });

  // A minute later the fallback runs out as well, which also moves the chain it heads.
  clock.now += MINUTE;
  request(gate, sol, quota);
  expect(gate.snapshot().chains).toEqual(chains(HAIKU, HAIKU));
  expect(gate.snapshot().exhausted).toEqual([
    { model: SOL, since: start, until: start + 10 * MINUTE },
    { model: OPUS, since: start + MINUTE, until: start + 11 * MINUTE },
  ]);

  // Every model out: nothing serves either chain.
  request(gate, sol, quota);
  expect(gate.snapshot().chains).toEqual(chains(null, null));
  expect(gate.snapshot().exhausted.map((entry) => entry.model)).toEqual([SOL, OPUS, HAIKU]);

  // A cooldown that is over no longer shows, though the snapshot itself forgets nothing.
  clock.now = start + 10 * MINUTE;
  expect(gate.snapshot().chains).toEqual(chains(SOL, null));
  expect(gate.snapshot().exhausted.map((entry) => entry.model)).toEqual([OPUS, HAIKU]);
  expect([...state.exhausted.keys()]).toEqual([SOL, OPUS, HAIKU]);
});

test("the snapshot leaves out a model that an earlier config's chain marked", () => {
  const state = createFallbackState();
  request(harness({ "litellm/old": ["litellm/older"] }, { state }).gate, { providerID: "litellm", id: "old" }, quota);
  expect(state.exhausted.has("litellm/old")).toBe(true);
  expect(harness(undefined, { state }).gate.snapshot().exhausted).toEqual([]);
});
