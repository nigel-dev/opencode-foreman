import type { JevConfig } from "./config.js";
import { runKeyCommand, type KeyResult } from "./key-command.js";

export type Question =
  | { readonly type: "noul"; readonly instructions: string; readonly criteria?: { readonly true: string; readonly false: string } }
  | { readonly type: "choice"; readonly instructions: string; readonly criteria: Readonly<Record<string, string>> }
  | { readonly type: "score"; readonly instructions: string; readonly criteria: readonly string[] };

export type Answer =
  | { readonly type: "noul"; readonly probability: number }
  | { readonly type: "choice"; readonly choice: string; readonly confidence: number }
  | { readonly type: "score"; readonly score: number; readonly confidence: number };

export type Answers = Readonly<Record<string, Answer>>;

export interface Decider {
  /** Resolves to `undefined` when the decision model is unreachable or returns an unusable response. */
  ask(state: unknown, questions: Readonly<Record<string, Question>>): Promise<Answers | undefined>;
}

type Fetch = (input: string, init: RequestInit) => Promise<Response>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function unit(value: unknown): number | undefined {
  return typeof value === "number" && value >= 0 && value <= 1 ? value : undefined;
}

function parseAnswer(value: unknown): Answer | undefined {
  if (!isRecord(value)) return undefined;
  if (value.type === "noul") {
    const probability = unit(value.noul);
    return probability === undefined ? undefined : { type: "noul", probability };
  }
  const confidence = unit(value.confidence);
  if (confidence === undefined) return undefined;
  if (value.type === "choice" && typeof value.choice === "string") {
    return { type: "choice", choice: value.choice, confidence };
  }
  if (value.type === "score" && typeof value.score === "number" && Number.isFinite(value.score)) {
    return { type: "score", score: value.score, confidence };
  }
  return undefined;
}

export function parseAnswers(body: unknown, names: readonly string[]): Answers | undefined {
  if (!isRecord(body) || !isRecord(body.answers)) return undefined;
  const answers: Record<string, Answer> = {};
  for (const name of names) {
    const answer = parseAnswer(body.answers[name]);
    if (!answer) return undefined;
    answers[name] = answer;
  }
  return answers;
}

export type JevOutcome = { readonly ok: true } | { readonly ok: false; readonly reason: string };

/**
 * `observe` is told how each call went, so a silent failure can be shown to the user.
 * Without a static key, `jev.apiKeyCommand` is run on the first call and its key is kept until the API rejects it.
 */
export function createJevDecider(
  config: JevConfig,
  fetchImpl: Fetch = fetch,
  observe: (outcome: JevOutcome) => void = () => {},
  runCommand: (command: string) => Promise<KeyResult> = runKeyCommand,
): Decider | undefined {
  const { apiKey, apiKeyCommand } = config;
  if (!apiKey && !apiKeyCommand) return undefined;

  let cached: string | undefined;
  let pending: Promise<KeyResult> | undefined;
  /** Calls that arrive while the command runs share that one run; a failed run caches nothing. */
  const commandKey = (command: string): Promise<KeyResult> => {
    if (cached !== undefined) return Promise.resolve({ ok: true, key: cached });
    pending ??= new Promise<KeyResult>((resolve) => resolve(runCommand(command)))
      .catch((): KeyResult => {
        // Every gate treats a missing decision as "do nothing", so a runner that throws is a failed run, not an error for the gate.
        return { ok: false, reason: "has no key: jev.apiKeyCommand could not be run" };
      })
      .then((result) => {
        pending = undefined;
        if (result.ok) cached = result.key;
        return result;
      });
    return pending;
  };

  return {
    async ask(state, questions) {
      let key = apiKey;
      if (!key && apiKeyCommand) {
        const result = await commandKey(apiKeyCommand);
        if (!result.ok) {
          // Every gate treats a missing decision as "do nothing", so a failing key command never blocks a session.
          observe({ ok: false, reason: result.reason });
          return undefined;
        }
        key = result.key;
      }
      try {
        const response = await fetchImpl(config.url, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
          body: JSON.stringify({ model: config.model, state, questions }),
          signal: AbortSignal.timeout(config.timeoutMs),
        });
        if (!response.ok) {
          // A command-provided key the API rejects may have been rotated, so the next call fetches it again.
          if (!apiKey && (response.status === 401 || response.status === 403) && cached === key) cached = undefined;
          observe({ ok: false, reason: `HTTP ${response.status}` });
          return undefined;
        }
        const answers = parseAnswers(await response.json(), Object.keys(questions));
        observe(answers ? { ok: true } : { ok: false, reason: "unusable response" });
        return answers;
      } catch (error) {
        // Every gate treats a missing decision as "do nothing", so an outage never blocks a session.
        observe({ ok: false, reason: error instanceof Error && error.name === "TimeoutError" ? "timed out" : "could not be reached" });
        return undefined;
      }
    },
  };
}

export function probability(answers: Answers, name: string): number | undefined {
  const answer = answers[name];
  return answer?.type === "noul" ? answer.probability : undefined;
}
