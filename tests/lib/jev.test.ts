import { expect, test } from "bun:test";
import { resolveConfig } from "../../src/lib/config.js";
import { createJevDecider, parseAnswers } from "../../src/lib/jev.js";

const jev = resolveConfig({ jev: { apiKey: "test-key", url: "http://jev.test/v1/systemone", model: "jev-test" } }).jev;

// Captured from a live jev-1.14.0 response.
const body = {
  model: "jev-1.14.0",
  answers: {
    verified: { type: "noul", noul: 0.01 },
    intent: { type: "choice", choice: "implement", confidence: 1, probabilities: { trivial: 0, implement: 1 } },
    complexity: { type: "score", score: 0.71, confidence: 0.56, probabilities: { "0": 0.29, "1": 0.71 } },
  },
};

test("no decider is created without an API key", () => {
  expect(createJevDecider(resolveConfig({}, {}).jev)).toBeUndefined();
});

test("sends state and questions with bearer auth and parses each answer type", async () => {
  const requests: Array<{ url: string; init: RequestInit }> = [];
  const decider = createJevDecider(jev, async (url, init) => {
    requests.push({ url, init });
    return Response.json(body);
  });
  const questions = {
    verified: { type: "noul", instructions: "Verified?" },
    intent: { type: "choice", instructions: "Intent?", criteria: { trivial: "t", implement: "i" } },
    complexity: { type: "score", instructions: "Size?", criteria: ["small", "large"] },
  } as const;

  const answers = await decider?.ask({ request: "x" }, questions);

  expect(answers).toEqual({
    verified: { type: "noul", probability: 0.01 },
    intent: { type: "choice", choice: "implement", confidence: 1 },
    complexity: { type: "score", score: 0.71, confidence: 0.56 },
  });
  expect(requests).toHaveLength(1);
  expect(requests[0]?.url).toBe("http://jev.test/v1/systemone");
  expect(new Headers(requests[0]?.init.headers).get("authorization")).toBe("Bearer test-key");
  expect(JSON.parse(String(requests[0]?.init.body))).toEqual({ model: "jev-test", state: { request: "x" }, questions });
});

test("resolves to undefined on HTTP errors, network errors, and malformed bodies", async () => {
  const question = { q: { type: "noul", instructions: "?" } } as const;
  const failing = [
    async () => new Response("nope", { status: 503 }),
    async () => {
      throw new Error("offline");
    },
    async () => Response.json({ answers: {} }),
    async () => Response.json({ answers: { q: { type: "noul", noul: 7 } } }),
    async () => new Response("not json"),
  ];
  for (const fetchImpl of failing) {
    expect(await createJevDecider(jev, fetchImpl)?.ask("state", question)).toBeUndefined();
  }
});

test("a response missing any requested answer is rejected whole", () => {
  expect(parseAnswers(body, ["verified", "missing"])).toBeUndefined();
});

test("each call's outcome is reported, with the reason for a failure", async () => {
  const question = { q: { type: "noul", instructions: "?" } } as const;
  const outcomes: unknown[] = [];
  const observe = (outcome: unknown) => void outcomes.push(outcome);
  await createJevDecider(jev, async () => Response.json({ answers: { q: { type: "noul", noul: 0.5 } } }), observe)?.ask("s", question);
  await createJevDecider(jev, async () => new Response("no", { status: 401 }), observe)?.ask("s", question);
  await createJevDecider(jev, async () => Response.json({ answers: {} }), observe)?.ask("s", question);
  await createJevDecider(jev, async () => { throw new Error("offline"); }, observe)?.ask("s", question);
  await createJevDecider(jev, async () => { throw new DOMException("slow", "TimeoutError"); }, observe)?.ask("s", question);
  expect(outcomes).toEqual([
    { ok: true },
    { ok: false, reason: "HTTP 401" },
    { ok: false, reason: "unusable response" },
    { ok: false, reason: "could not be reached" },
    { ok: false, reason: "timed out" },
  ]);
});

const commandJev = resolveConfig({ jev: { apiKeyCommand: "fetch-key", url: "http://jev.test/v1/systemone", model: "jev-test" } }, {}).jev;
const commandQuestion = { q: { type: "noul", instructions: "?" } } as const;
const okBody = { answers: { q: { type: "noul", noul: 0.5 } } };

/** A key command that hands out the given results in order and counts how often it ran. */
function fakeCommand(...results: Array<{ ok: true; key: string } | { ok: false; reason: string }>) {
  const state = { runs: 0 };
  const run = async () => {
    const result = results[Math.min(state.runs, results.length - 1)];
    state.runs++;
    if (!result) throw new Error("no result");
    return result;
  };
  return { state, run };
}

test("a decider is created from a key command alone", () => {
  expect(createJevDecider(commandJev)).toBeDefined();
});

test("with a command, the request carries the command's output and the command runs once", async () => {
  const command = fakeCommand({ ok: true, key: "from-command" });
  const auth: Array<string | null> = [];
  const decider = createJevDecider(commandJev, async (_url, init) => {
    auth.push(new Headers(init.headers).get("authorization"));
    return Response.json(okBody);
  }, undefined, command.run);
  for (let call = 0; call < 3; call++) expect(await decider?.ask("s", commandQuestion)).toBeDefined();
  expect(auth).toEqual(["Bearer from-command", "Bearer from-command", "Bearer from-command"]);
  expect(command.state.runs).toBe(1);
});

test("a failed run resolves to undefined, reports the reason, and the next call runs the command again", async () => {
  const command = fakeCommand({ ok: false, reason: "has no key: jev.apiKeyCommand exited with status 1" }, { ok: true, key: "k2" });
  const outcomes: unknown[] = [];
  const requests: string[] = [];
  const decider = createJevDecider(commandJev, async () => {
    requests.push("sent");
    return Response.json(okBody);
  }, (outcome) => void outcomes.push(outcome), command.run);
  expect(await decider?.ask("s", commandQuestion)).toBeUndefined();
  expect(requests).toEqual([]);
  expect(await decider?.ask("s", commandQuestion)).toBeDefined();
  expect(command.state.runs).toBe(2);
  expect(outcomes).toEqual([{ ok: false, reason: "has no key: jev.apiKeyCommand exited with status 1" }, { ok: true }]);
});

test.each([401, 403])("an HTTP %d to a command-provided key makes the next call run the command again", async (status) => {
  const command = fakeCommand({ ok: true, key: "old" }, { ok: true, key: "new" });
  const outcomes: unknown[] = [];
  const auth: Array<string | null> = [];
  let calls = 0;
  const decider = createJevDecider(commandJev, async (_url, init) => {
    auth.push(new Headers(init.headers).get("authorization"));
    return calls++ === 0 ? new Response("no", { status }) : Response.json(okBody);
  }, (outcome) => void outcomes.push(outcome), command.run);
  expect(await decider?.ask("s", commandQuestion)).toBeUndefined();
  expect(command.state.runs).toBe(1);
  expect(await decider?.ask("s", commandQuestion)).toBeDefined();
  expect(command.state.runs).toBe(2);
  expect(auth).toEqual(["Bearer old", "Bearer new"]);
  expect(outcomes).toEqual([{ ok: false, reason: `HTTP ${status}` }, { ok: true }]);
});

test("another HTTP error does not drop a command-provided key", async () => {
  const command = fakeCommand({ ok: true, key: "k" });
  const decider = createJevDecider(commandJev, async () => new Response("down", { status: 503 }), undefined, command.run);
  await decider?.ask("s", commandQuestion);
  await decider?.ask("s", commandQuestion);
  expect(command.state.runs).toBe(1);
});

test("a static key never runs a command, even after an HTTP 401", async () => {
  const command = fakeCommand({ ok: true, key: "unused" });
  const both = { ...jev, apiKeyCommand: "fetch-key" };
  const auth: Array<string | null> = [];
  const decider = createJevDecider(both, async (_url, init) => {
    auth.push(new Headers(init.headers).get("authorization"));
    return new Response("no", { status: 401 });
  }, undefined, command.run);
  await decider?.ask("s", commandQuestion);
  await decider?.ask("s", commandQuestion);
  expect(auth).toEqual(["Bearer test-key", "Bearer test-key"]);
  expect(command.state.runs).toBe(0);
});

test("concurrent first calls share one run of the command", async () => {
  let release: (key: string) => void = () => {};
  const state = { runs: 0 };
  const run = () =>
    new Promise<{ ok: true; key: string }>((resolve) => {
      state.runs++;
      release = (key) => resolve({ ok: true, key });
    });
  const decider = createJevDecider(commandJev, async () => Response.json(okBody), undefined, run);
  const calls = [decider?.ask("s", commandQuestion), decider?.ask("s", commandQuestion), decider?.ask("s", commandQuestion)];
  await Promise.resolve();
  release("shared");
  const answers = await Promise.all(calls);
  expect(answers.every((answer) => answer !== undefined)).toBe(true);
  expect(state.runs).toBe(1);
});

test("a key command runner that rejects fails open and is run again on the next call", async () => {
  let runs = 0;
  const run = async () => {
    runs++;
    if (runs === 1) throw new Error("spawn exploded with secret-text");
    return { ok: true as const, key: "k" };
  };
  const outcomes: unknown[] = [];
  const decider = createJevDecider(commandJev, async () => Response.json(okBody), (outcome) => void outcomes.push(outcome), run);
  expect(await decider?.ask("s", commandQuestion)).toBeUndefined();
  expect(await decider?.ask("s", commandQuestion)).toBeDefined();
  expect(runs).toBe(2);
  expect(outcomes).toEqual([{ ok: false, reason: "has no key: jev.apiKeyCommand could not be run" }, { ok: true }]);
});

test("by default the key comes from the real key command", async () => {
  const config = resolveConfig({ jev: { apiKeyCommand: "printf real-key", url: "http://jev.test/v1/systemone" } }, {}).jev;
  const auth: Array<string | null> = [];
  const decider = createJevDecider(config, async (_url, init) => {
    auth.push(new Headers(init.headers).get("authorization"));
    return Response.json(okBody);
  });
  expect(await decider?.ask("s", commandQuestion)).toBeDefined();
  expect(auth).toEqual(["Bearer real-key"]);
});

test("a late 401 for a key that was already replaced does not drop the new key", async () => {
  const command = fakeCommand({ ok: true, key: "old" }, { ok: true, key: "new" });
  const auth: Array<string | null> = [];
  const respond: Array<(response: Response) => void> = [];
  const decider = createJevDecider(commandJev, (_url, init) =>
    new Promise<Response>((resolve) => {
      auth.push(new Headers(init.headers).get("authorization"));
      respond.push(resolve);
    }), undefined, command.run);
  const requests = async (count: number) => {
    for (let waited = 0; respond.length < count && waited < 2_000; waited += 5) await new Promise((resolve) => setTimeout(resolve, 5));
    expect(respond).toHaveLength(count);
  };

  const first = decider?.ask("s", commandQuestion);
  const second = decider?.ask("s", commandQuestion);
  await requests(2);
  respond[0]?.(new Response("no", { status: 401 }));
  await first;

  const third = decider?.ask("s", commandQuestion);
  await requests(3);
  respond[2]?.(Response.json(okBody));
  await third;
  respond[1]?.(new Response("no", { status: 401 }));
  await second;

  const fourth = decider?.ask("s", commandQuestion);
  await requests(4);
  respond[3]?.(Response.json(okBody));
  await fourth;

  expect(auth).toEqual(["Bearer old", "Bearer old", "Bearer new", "Bearer new"]);
  expect(command.state.runs).toBe(2);
});
