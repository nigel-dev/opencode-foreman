import { expect, test } from "bun:test";
import { NO_FALLBACK, parseDecision, parseStatus, type Decision, type Status } from "../../src/rpc.js";
import { checkText, decisionToast, describeDecision, desiredVariant, healthText, planSummary, progressBar, statusReport } from "../../src/tui/format.js";

const decision = (fields: Partial<Decision>): Decision => ({ time: 0, sessionID: "ses_1", gate: "done", action: "none", reason: "done", ...fields });

const status = (fields: Partial<Status> = {}): Status => ({
  plan: null,
  decisions: [],
  gates: { done: true, report: true, intent: true, approval: false, loop: true, fallback: false },
  decisionModel: true,
  configFiles: [],
  logFile: null,
  syncVariants: true,
  health: { state: "ok" },
  paused: false,
  check: null,
  models: { agents: [], fallback: NO_FALLBACK },
  ...fields,
});

test("parseDecision and parseStatus accept what the server sends and reject malformed values", () => {
  const wire = JSON.parse(JSON.stringify(status({ plan: { name: "auth", path: "/p/auth.md", open: 2, done: 1 }, decisions: [decision({ detail: "bun test" })] })));
  expect(parseStatus(wire)).toEqual(status({ plan: { name: "auth", path: "/p/auth.md", open: 2, done: 1 }, decisions: [decision({ detail: "bun test" })] }));
  expect(parseStatus({ decisions: [{ gate: "bogus" }, decision({})], gates: {} })?.decisions).toHaveLength(1);
  expect(parseStatus({ gates: {} })).toBeUndefined();
  expect(parseDecision({ ...decision({}), gate: "nope" })).toBeUndefined();
  expect(parseDecision("x")).toBeUndefined();
});

test("parseStatus round-trips the models section and drops what it cannot read", () => {
  const models: Status["models"] = {
    agents: [
      { id: "orchestrator", name: "Orchestrator", mode: "primary", tier: "lead", model: "litellm/chatgpt/gpt-6.1-sol#high", source: "tier" },
      { id: "build", name: "Orchestrator", mode: "primary", tier: "lead", model: "litellm/chatgpt/gpt-6.1-sol#high", source: "tier", aliasOf: "orchestrator" },
      { id: "worker", name: "Worker", mode: "subagent", tier: "standard", source: "inherited" },
      { id: "scout", name: "scout", model: "litellm/claude-haiku-5-5", source: "override" },
    ],
    fallback: {
      cooldownMs: 900_000,
      chains: [
        { primary: "litellm/chatgpt/gpt-6.1-sol", fallbacks: ["litellm/claude-opus-5-5#high", "litellm/claude-haiku-5-5"], serving: "litellm/claude-opus-5-5#high" },
        { primary: "litellm/a", fallbacks: ["litellm/b"], serving: null },
      ],
      exhausted: [{ model: "litellm/chatgpt/gpt-6.1-sol", since: 1_000, until: 901_000 }],
    },
  };
  expect(parseStatus(JSON.parse(JSON.stringify(status({ models }))))?.models).toEqual(models);

  // A server from before the section existed, and values of the wrong shape.
  expect(parseStatus({ decisions: [], gates: {} })?.models).toEqual({ agents: [], fallback: NO_FALLBACK });
  const loose = parseStatus({
    decisions: [],
    gates: {},
    models: {
      agents: [{ id: "a", name: "A", mode: "sideways", source: "guess", tier: 3 }, { id: "b" }, "x"],
      fallback: { cooldownMs: "soon", chains: [{ primary: "p/a", fallbacks: ["p/b", 4] }, { primary: 1 }], exhausted: [{ model: "p/a", since: 1 }, { model: "p/a", since: 1, until: 2 }] },
    },
  })?.models;
  expect(loose).toEqual({
    agents: [{ id: "a", name: "A", source: "inherited" }],
    fallback: { cooldownMs: 0, chains: [{ primary: "p/a", fallbacks: ["p/b"], serving: null }], exhausted: [{ model: "p/a", since: 1, until: 2 }] },
  });
});

test("only decisions where Foreman stepped in produce a toast", () => {
  expect(decisionToast(decision({}))).toBeUndefined();
  expect(decisionToast(decision({ gate: "intent", action: "hint", reason: "implement, moderate" }))).toBeUndefined();
  expect(decisionToast(decision({ gate: "approval", action: "would-approve", reason: "risk 0.03", detail: "git status" }))).toBeUndefined();
  expect(decisionToast(decision({ action: "continue", reason: "checks-failed", detail: "bun test" }))).toEqual({
    title: "Foreman: done gate",
    message: "A project check failed, so the agent was sent the output (bun test)",
    variant: "warning",
  });
  expect(decisionToast(decision({ gate: "loop", action: "blocked", reason: "repeated call", detail: "read" }))?.message).toBe("Blocked a repeated call (read)");
  expect(decisionToast(decision({ gate: "report", action: "revise", reason: "no-outcome" }))?.variant).toBe("info");
  expect(decisionToast(decision({ gate: "approval", action: "approved", reason: "risk 0.03", detail: "git status" }))?.variant).toBe("success");
});

test("describeDecision covers every gate", () => {
  expect(describeDecision(decision({ reason: "waiting on the user" }))).toBe("left alone: waiting on the user");
  expect(describeDecision(decision({ gate: "intent", action: "hint", reason: "plan, large" }))).toBe("routed as plan, large");
  expect(describeDecision(decision({ gate: "approval", action: "kept", reason: "risk 0.6", detail: "git push" }))).toBe("kept the prompt for `git push`, risk 0.6");
  expect(describeDecision(decision({ gate: "report", action: "none", reason: "usable report" }))).toBe("left alone: usable report");
  expect(describeDecision(decision({ gate: "fallback", action: "retry", reason: "provider.quota 429", detail: "p/a → p/b" }))).toBe(
    "retried on the next model after provider.quota 429 (p/a → p/b)",
  );
});

test("model fallback toasts a switch, a return, and a used-up chain, but not the retry before a switch", () => {
  expect(decisionToast(decision({ gate: "fallback", action: "retry", reason: "provider.quota 429", detail: "p/a → p/b" }))).toBeUndefined();
  expect(decisionToast(decision({ gate: "fallback", action: "fallback", reason: "out of quota", detail: "p/a → p/b" }))).toEqual({
    title: "Foreman: model fallback",
    message: "Out of quota, switched models (p/a → p/b)",
    variant: "warning",
  });
  expect(decisionToast(decision({ gate: "fallback", action: "restored", reason: "cooldown over", detail: "p/a" }))).toEqual({
    title: "Foreman: model fallback",
    message: "Back on p/a after its cooldown",
    variant: "success",
  });
  expect(decisionToast(decision({ gate: "fallback", action: "exhausted", reason: "provider.quota 429", detail: "p/a" }))).toEqual({
    title: "Foreman: model fallback",
    message: "Every model for p/a is out of quota (provider.quota 429)",
    variant: "warning",
  });
});

test("plan summary and progress bar reflect checkbox progress", () => {
  const withPlan = status({ plan: { name: "auth", path: "/p", open: 3, done: 7 } });
  expect(planSummary(withPlan)).toBe("auth 7/10");
  expect(progressBar(withPlan)).toBe("███████░░░");
  expect(planSummary(status({ plan: { name: "loose", path: "/p", open: 0, done: 0 } }))).toBe("loose");
  expect(progressBar(status({ plan: { name: "loose", path: "/p", open: 0, done: 0 } }))).toBe("");
  expect(planSummary(status())).toBeUndefined();
  expect(planSummary(undefined)).toBeUndefined();
});

test("statusReport lists the plan, gates, decisions, config, and log", () => {
  const report = statusReport(
    status({
      plan: { name: "auth", path: "/home/me/r/.foreman/plans/auth.md", open: 1, done: 2 },
      decisions: [decision({ action: "continue", reason: "plan-open" })],
      configFiles: ["/home/me/.config/opencode/foreman.jsonc"],
      logFile: "/home/me/.local/share/opencode/foreman/decisions.jsonl",
    }),
    (path) => path.replace("/home/me", "~"),
  );
  expect(report).toContain("Plan: auth, 2 of 3 tasks done");
  expect(report).toContain("~/r/.foreman/plans/auth.md");
  expect(report).toContain("On: Done gate, Report gate, Intent gate, Loop guard");
  expect(report).toContain("Off: Approval gate");
  expect(report).toContain("Done gate: the plan still has open tasks");
  expect(report).toContain("Config: ~/.config/opencode/foreman.jsonc");
  expect(report).toContain("Log: ~/.local/share/opencode/foreman/decisions.jsonl");

  const empty = statusReport(status({ decisionModel: false, health: { state: "off" } }));
  expect(empty).toContain("Plan: none active");
  expect(empty).toContain("No decisions recorded");
  expect(empty).toContain("no key is set, so only the loop guard");
  expect(empty).toContain("defaults (no foreman.json found)");
});

test("desiredVariant uses the session's agent, else the variant the primary agents agree on", () => {
  const opus = { providerID: "anthropic", id: "claude-opus-5-5" };
  const fable = { providerID: "anthropic", id: "claude-fable-5-2" };
  const agents = [
    { id: "orchestrator", mode: "primary", model: { ...opus, variant: "high" } },
    { id: "planner", mode: "primary", model: { ...fable, variant: "high" } },
    { id: "worker-visual", mode: "subagent", model: { ...fable, variant: "max" } },
    { id: "build", mode: "primary" },
  ];
  const model = (ref: { providerID: string; id: string }) => ({ providerID: ref.providerID, modelID: ref.id });
  expect(desiredVariant(agents, model(opus))).toBe("high");
  expect(desiredVariant(agents, model(fable))).toBe("high");
  expect(desiredVariant(agents, model(fable), "worker-visual")).toBe("max");
  expect(desiredVariant(agents, model(fable), "build")).toBe("high");
  expect(desiredVariant(agents, { providerID: "openai", modelID: "gpt-6-astra" })).toBeUndefined();
  const split = [...agents, { id: "custom", mode: "all", model: { ...opus, variant: "low" } }];
  expect(desiredVariant(split, model(opus))).toBeUndefined();
  expect(desiredVariant(split, model(opus), "custom")).toBe("low");
  expect(desiredVariant([{ id: "hidden", mode: "primary", hidden: true, model: { ...opus, variant: "max" } }], model(opus))).toBeUndefined();
});

test("health, pause, and a running check are shown in the status report and footer", () => {
  expect(healthText({ state: "failing", detail: "HTTP 401" })).toContain("not answering: HTTP 401");
  expect(healthText({ state: "unknown" })).toContain("not used yet");
  const busy = status({ paused: true, health: { state: "failing", detail: "timed out" }, check: { command: "bun test", index: 1, total: 2, startedAt: 10_000 } });
  const report = statusReport(busy);
  expect(report).toContain("Decision model: not answering: timed out");
  expect(report).toContain("Supervision is paused");
  expect(report).toContain("Running check 2 of 2: bun test");
  expect(checkText(busy, 22_400)).toBe("checking 2/2 bun test 12s");
  expect(checkText(status({ check: { command: "bun test", index: 0, total: 1, startedAt: 0 } }), 3_000)).toBe("checking bun test 3s");
  expect(checkText(status(), 0)).toBeUndefined();
});

test("an exhausted limit and a pause each produce a toast", () => {
  expect(decisionToast(decision({ action: "exhausted", reason: "checks-failed", detail: "bun test" }))).toEqual({
    title: "Foreman: done gate",
    message: "A project check still fails (bun test), and the continuation limit is used up",
    variant: "warning",
  });
  expect(decisionToast(decision({ action: "paused", reason: "by command" }))?.message).toBe("Supervision paused for this session.");
  expect(decisionToast(decision({ action: "resumed", reason: "by command" }))?.variant).toBe("info");
  expect(decisionToast(decision({ action: "none", reason: "cancelled" }))).toBeUndefined();
});
