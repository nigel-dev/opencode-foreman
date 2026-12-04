import type { FallbackConfig } from "../lib/config.js";
import { formatModel, type ModelRef } from "../lib/models.js";
import { BoundedMap } from "../lib/sessions.js";

/** A model as OpenCode's hook events carry it. */
export interface EventModel {
  readonly providerID: string;
  readonly id: string;
  readonly variant?: string | undefined;
}

/** OpenCode's `experimental.model.resolve` event: `model` starts as the session's or agent's choice. */
export interface ResolveEvent {
  readonly sessionID: string;
  readonly agent: string;
  model: EventModel;
}

/** OpenCode's `retry` event. `model` is the model the failed request was actually sent to. */
export interface RetryEvent {
  readonly sessionID: string;
  readonly agent: string;
  readonly model: EventModel;
  readonly error: {
    readonly type: string;
    readonly message: string;
    readonly status?: number | undefined;
    readonly response?: { readonly body: string } | undefined;
    readonly retryAfterMs?: number | undefined;
  };
  readonly attempt: number;
  decision: { retry: false } | { retry: true; delay: number };
}

/** What the gate did, in the shape of a recorded decision. */
export interface FallbackNotice {
  readonly action: "fallback" | "restored" | "retry" | "exhausted";
  readonly reason: string;
  readonly detail: string;
}

interface Served {
  /** The model the session's agent asked for. */
  readonly requested: string;
  /** The model the request went to. */
  readonly served: string;
}

/**
 * What outlives a config change: when each model ran out of quota, and which model each session's agent
 * was last served with. Held in memory only, so a plugin reload starts again from the primaries.
 */
export interface FallbackState {
  /** Model `provider/model` to the time it last ran out of quota. */
  readonly exhausted: Map<string, number>;
  /** Keyed by session and agent, which a retry also carries, so title and compaction requests are told apart. */
  readonly served: BoundedMap<string, Served>;
}

export function createFallbackState(): FallbackState {
  return { exhausted: new Map(), served: new BoundedMap() };
}

/** The chains and the models passed over right now, for the status view. Models are written as in the config. */
export interface FallbackSnapshot {
  readonly cooldownMs: number;
  readonly chains: ReadonlyArray<{
    readonly primary: string;
    readonly fallbacks: readonly string[];
    /** The model a request for the primary goes to right now; null when the whole chain is out of quota. */
    readonly serving: string | null;
  }>;
  /** Only models whose cooldown is still running. */
  readonly exhausted: ReadonlyArray<{ readonly model: string; readonly since: number; readonly until: number }>;
}

export interface FallbackGate {
  /** Serves a request whose model is out of quota with the first fallback that is not. */
  onResolve(event: ResolveEvent): FallbackNotice | undefined;
  /** Marks a model out of quota and retries at once when the resolve hook will pick another model. */
  onRetry(event: RetryEvent): FallbackNotice | undefined;
  /** Reads the state without changing it. */
  snapshot(): FallbackSnapshot;
}

export interface FallbackGateDeps {
  readonly config: FallbackConfig;
  readonly state: FallbackState;
  readonly now?: () => number;
}

/** Quota runs out per model, so a model is identified without its variant. */
function modelKey(model: EventModel): string {
  return formatModel({ providerID: model.providerID, id: model.id });
}

function servedKey(sessionID: string, agent: string): string {
  return `${sessionID}\u0000${agent}`;
}

/**
 * Wording that says a usage limit or quota is used up, matched against an error's message and response body.
 * Some gateways report a used-up subscription as a retryable server error, so only the text tells.
 */
export const QUOTA_PATTERNS: readonly RegExp[] = [
  /reached your .* limit/i,
  /usage limit/i,
  /insufficient_quota/i,
  /quota.*(exceeded|exhausted)|(exceeded|exhausted).*quota/i,
  /out of (credits|quota)/i,
  /usage credits/i,
];

/**
 * Out of quota, as opposed to briefly rate limited. A rate limit that says when to try again is left to
 * OpenCode's own backoff; a 429 that does not, or an error whose text reports a used-up limit, is treated
 * as a used-up quota.
 */
export function isQuotaError(error: RetryEvent["error"]): boolean {
  if (error.type === "provider.quota") return true;
  if (error.retryAfterMs !== undefined) return false;
  if (error.status === 429) return true;
  const texts = [error.message, error.response?.body];
  return texts.some((text) => text !== undefined && QUOTA_PATTERNS.some((pattern) => pattern.test(text)));
}

export function createFallbackGate(deps: FallbackGateDeps): FallbackGate {
  const { config, state } = deps;
  const now = deps.now ?? Date.now;
  const chains = new Map(Object.entries(config.chains).map(([requested, chain]) => [requested, chain.map((model) => ({ key: modelKey(model), model }))]));
  const known = new Set([...chains.keys(), ...[...chains.values()].flatMap((chain) => chain.map((entry) => entry.key))]);

  /** When `key` ran out of quota, while its cooldown is still running. */
  function coolingSince(key: string, time: number): number | undefined {
    const since = state.exhausted.get(key);
    return since !== undefined && time - since < config.cooldownMs ? since : undefined;
  }

  function exhausted(key: string, time: number): boolean {
    if (coolingSince(key, time) !== undefined) return true;
    state.exhausted.delete(key);
    return false;
  }

  /**
   * The model a request for `requested` goes to: itself while it has quota, else the first fallback that has, else none.
   * `out` decides which models are out of quota; the default also forgets the ones whose cooldown is over.
   */
  function choose(requested: string, time: number, out: (key: string, time: number) => boolean = exhausted): { key: string; model?: ModelRef } | undefined {
    if (!out(requested, time)) return { key: requested };
    return chains.get(requested)?.find((entry) => !out(entry.key, time));
  }

  return {
    onResolve(event) {
      const requested = modelKey(event.model);
      const key = servedKey(event.sessionID, event.agent);
      if (!chains.has(requested)) {
        // A stale record would make a retry continue a chain this request is not on.
        state.served.delete(key);
        return undefined;
      }
      const choice = choose(requested, now());
      const previous = state.served.get(key);
      // With every model out of quota the request goes where it was going, and OpenCode reports the error.
      const served = choice?.key ?? requested;
      state.served.set(key, { requested, served });
      if (choice?.model) {
        // The requested variant is never carried over: the fallback may not have it, and OpenCode rejects
        // a variant the model lacks. The chain entry's own variant applies, else the model's default.
        const { providerID, id, variant } = choice.model;
        event.model = { providerID, id, ...(variant !== undefined ? { variant } : {}) };
      }
      const before = previous?.requested === requested ? previous.served : requested;
      if (!choice || before === served) return undefined;
      return served === requested
        ? { action: "restored", reason: "cooldown over", detail: requested }
        : { action: "fallback", reason: "out of quota", detail: `${requested} → ${served}` };
    },

    onRetry(event) {
      if (!isQuotaError(event.error)) return undefined;
      const failed = modelKey(event.model);
      if (!known.has(failed)) return undefined;
      // The resolve hook sees the model the agent asked for, which differs from the failed one when the
      // request was already on a fallback; the chain to continue is the one for the requested model.
      const last = state.served.get(servedKey(event.sessionID, event.agent));
      const requested = last?.served === failed ? last.requested : failed;
      const time = now();
      state.exhausted.set(failed, time);
      if (!chains.has(requested)) return undefined;
      const reason = event.error.status === undefined ? event.error.type : `${event.error.type} ${event.error.status}`;
      // Retrying is only worth it when the resolve hook will pick a different model; otherwise the same
      // model would be asked again, so OpenCode's own decision stands.
      const next = choose(requested, time);
      if (!next || next.key === failed) return { action: "exhausted", reason, detail: requested };
      event.decision = { retry: true, delay: 0 };
      return { action: "retry", reason, detail: `${failed} → ${next.key}` };
    },

    snapshot() {
      const time = now();
      const cooling = (key: string, at: number) => coolingSince(key, at) !== undefined;
      return {
        cooldownMs: config.cooldownMs,
        chains: [...chains].map(([primary, chain]) => {
          const choice = choose(primary, time, cooling);
          return {
            primary,
            fallbacks: chain.map((entry) => formatModel(entry.model)),
            serving: choice ? (choice.model ? formatModel(choice.model) : choice.key) : null,
          };
        }),
        // A model left over from an earlier config is on no chain now, so it is not reported.
        exhausted: [...known].flatMap((model) => {
          const since = coolingSince(model, time);
          return since === undefined ? [] : [{ model, since, until: since + config.cooldownMs }];
        }),
      };
    },
  };
}
