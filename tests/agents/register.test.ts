import { expect, test } from "bun:test";
import { BUILTIN_TIERS, ROSTER, TIERS } from "../../src/agents/index.js";
import { applyAgents, assignedModels, describeAgents, type AgentDraft, type AgentEditor } from "../../src/agents/register.js";
import { resolveConfig } from "../../src/lib/config.js";

function fakeEditor(existing: Record<string, Partial<AgentDraft>> = {}) {
  const agents = new Map<string, AgentDraft>();
  const blank = (id: string): AgentDraft => ({ name: id, mode: "primary", hidden: false, permissions: [] });
  for (const [id, agent] of Object.entries(existing)) agents.set(id, { ...blank(id), ...agent });
  const state: { defaultAgent?: string | undefined } = {};
  const editor: AgentEditor = {
    get: (id) => agents.get(id),
    update: (id, update) => {
      const agent = agents.get(id) ?? blank(id);
      update(agent);
      agents.set(id, agent);
    },
    remove: (id) => void agents.delete(id),
    default: (id) => {
      state.defaultAgent = id;
    },
  };
  return { editor, agents, state };
}

function agentsConfig(options: Record<string, unknown>) {
  const warnings: string[] = [];
  return { config: resolveConfig(options, {}, warnings).agents, warnings };
}

test("the roster is well formed", () => {
  const ids = ROSTER.map((agent) => agent.id);
  expect(new Set(ids).size).toBe(ids.length);
  for (const agent of ROSTER) {
    expect(agent.id).toMatch(/^[a-z][a-z-]*$/);
    expect(TIERS).toContain(agent.tier);
    expect(agent.description.length).toBeGreaterThan(20);
    expect(agent.system.length).toBeGreaterThan(200);
  }
  expect(ROSTER.filter((agent) => agent.mode !== "subagent").map((agent) => agent.id)).toEqual(["orchestrator", "planner", "deep", "security-researcher"]);
});

test("every subagent the prompts and permissions name exists", () => {
  const known = new Set([...ROSTER.map((agent) => agent.id), ...Object.keys(BUILTIN_TIERS)]);
  for (const agent of ROSTER) {
    for (const rule of agent.permissions) {
      if (rule.action === "subagent" && rule.resource !== "*") expect(known).toContain(rule.resource);
    }
  }
  const orchestrator = ROSTER.find((agent) => agent.id === "orchestrator");
  const mentioned = [...(orchestrator?.system.matchAll(/^- `([a-z-]+)`:/gm) ?? [])].flatMap((match) => (match[1] ? [match[1]] : []));
  expect(mentioned.length).toBeGreaterThan(5);
  for (const id of mentioned) expect(known).toContain(id);
});

test("with no models configured, bundled agents are registered without a model", () => {
  const { editor, agents, state } = fakeEditor({ explore: { mode: "subagent" } });
  applyAgents(editor, agentsConfig({}).config);
  expect(agents.size).toBe(ROSTER.length + 2); // +1 explore (pre-existing), +1 build alias
  expect(agents.get("orchestrator")).toMatchObject({ name: "Orchestrator", mode: "primary", hidden: false });
  expect(agents.get("orchestrator")?.model).toBeUndefined();
  // The "build" alias mirrors the orchestrator but stays hidden so stock OpenCode IDs resolve quietly.
  expect(agents.get("build")).toMatchObject({ name: "Orchestrator", mode: "primary", hidden: true });
  expect(agents.get("explore")?.model).toBeUndefined();
  const oracle = agents.get("oracle")?.permissions ?? [];
  expect(oracle.slice(0, 2)).toEqual([
    { action: "edit", resource: "*", effect: "deny" },
    { action: "subagent", resource: "*", effect: "deny" },
  ]);
  expect(oracle).toContainEqual({ action: "shell", resource: "git push *", effect: "deny" });
  // Agents that run a command from a planner or deep session can reach the reviewer for /review-work.
  for (const id of ["planner", "deep"]) {
    expect(agents.get(id)?.permissions.at(-1 - (id === "planner" ? 14 : 0))).toEqual({ action: "subagent", resource: "reviewer", effect: "allow" });
  }
  expect(state.defaultAgent).toBeUndefined();
});

test("tier models apply to every agent in the tier and per-agent models override them", () => {
  const { config } = agentsConfig({
    models: { fast: "anthropic/claude-haiku-5-5#low", consult: "openai/gpt-6-astra#high" },
    agents: { "plan-reviewer": { model: "openai/gpt-6-astra#xhigh" }, build: { model: "anthropic/claude-sonnet-5-5" } },
  });
  const { editor, agents } = fakeEditor({ explore: { mode: "subagent" }, build: {} });
  applyAgents(editor, config);
  const haiku = { providerID: "anthropic", id: "claude-haiku-5-5", variant: "low" };
  expect(agents.get("librarian")?.model).toEqual(haiku);
  expect(agents.get("worker-quick")?.model).toEqual(haiku);
  expect(agents.get("explore")?.model).toEqual(haiku);
  expect(agents.get("oracle")?.model).toEqual({ providerID: "openai", id: "gpt-6-astra", variant: "high" });
  expect(agents.get("plan-reviewer")?.model).toEqual({ providerID: "openai", id: "gpt-6-astra", variant: "xhigh" });
  // The registered build alias mirrors the orchestrator, so the build override (aimed at stock build) is ignored.
  expect(agents.get("build")?.model).toBeUndefined();
  expect(agents.get("worker")?.model).toBeUndefined();
  expect(Object.fromEntries(assignedModels(config))).toMatchObject({ explore: haiku });
  expect(assignedModels(config).has("build")).toBe(false);
  expect(assignedModels(config).has("worker")).toBe(false);
});

test("with bundled agents off, build overrides apply to the stock agent and assignedModels agrees", () => {
  const model = { providerID: "a", id: "b", variant: "high" };
  const modelled = agentsConfig({ bundledAgents: false, agents: { build: { model: "a/b#high" } } }).config;
  const first = fakeEditor({ build: { system: "stock" } });
  applyAgents(first.editor, modelled);
  expect(first.agents.get("build")).toMatchObject({ system: "stock", model });
  expect(Object.fromEntries(assignedModels(modelled))).toEqual({ build: model });

  const disabled = agentsConfig({ bundledAgents: false, agents: { build: { disabled: true } } }).config;
  const second = fakeEditor({ build: { system: "stock" } });
  applyAgents(second.editor, disabled);
  expect(second.agents.has("build")).toBe(false);
  expect(assignedModels(disabled).has("build")).toBe(false);
});

test("the build alias uses the orchestrator's effective model, including an orchestrator override", () => {
  const { config } = agentsConfig({ models: { lead: "a/tier#low" }, agents: { orchestrator: { model: "a/override#high" } } });
  const { editor, agents } = fakeEditor();
  applyAgents(editor, config);
  const override = { providerID: "a", id: "override", variant: "high" };
  expect(agents.get("orchestrator")?.model).toEqual(override);
  expect(agents.get("build")).toMatchObject({ hidden: true, name: "Orchestrator", model: override });
  expect(assignedModels(config).get("build")).toEqual(override);

  const tiered = agentsConfig({ models: { lead: "a/tier#low" } }).config;
  const plain = fakeEditor();
  applyAgents(plain.editor, tiered);
  expect(plain.agents.get("build")?.model).toEqual({ providerID: "a", id: "tier", variant: "low" });
  expect(assignedModels(tiered).get("build")).toEqual({ providerID: "a", id: "tier", variant: "low" });
});

test("the build alias is not registered when the orchestrator is disabled, and stock build overrides apply", () => {
  const { config } = agentsConfig({ agents: { orchestrator: { disabled: true }, build: { model: "a/b#high" } } });
  const { editor, agents } = fakeEditor({ build: { system: "stock", hidden: false } });
  applyAgents(editor, config);
  expect(agents.has("orchestrator")).toBe(false);
  expect(agents.get("build")).toMatchObject({ system: "stock", hidden: false, model: { providerID: "a", id: "b", variant: "high" } });
  expect(assignedModels(config).get("build")).toEqual({ providerID: "a", id: "b", variant: "high" });

  const removed = agentsConfig({ agents: { orchestrator: { disabled: true }, build: { disabled: true } } }).config;
  const second = fakeEditor({ build: { system: "stock" } });
  applyAgents(second.editor, removed);
  expect(second.agents.has("build")).toBe(false);
  expect(assignedModels(removed).has("build")).toBe(false);

  const untouched = fakeEditor();
  applyAgents(untouched.editor, agentsConfig({ agents: { orchestrator: { disabled: true } } }).config);
  expect(untouched.agents.has("build")).toBe(false);
});

test("build.disabled with bundled agents on still registers a hidden alias, and assignedModels agrees", () => {
  const { config } = agentsConfig({ models: { lead: "a/tier#low" }, agents: { build: { disabled: true } } });
  const { editor, agents } = fakeEditor({ build: { system: "stock" } });
  applyAgents(editor, config);
  const lead = { providerID: "a", id: "tier", variant: "low" };
  expect(agents.get("build")).toMatchObject({ hidden: true, name: "Orchestrator", model: lead });
  expect(agents.get("build")?.system).not.toBe("stock");
  expect(assignedModels(config).get("build")).toEqual(lead);
});

test("the build alias drops a model left on the stock agent when the orchestrator has none", () => {
  const { config } = agentsConfig({});
  const { editor, agents } = fakeEditor({ build: { model: { providerID: "p", id: "stock-build", variant: "low" } } });
  applyAgents(editor, config);
  expect(agents.get("build")).toMatchObject({ hidden: true, name: "Orchestrator" });
  expect(agents.get("build")?.model).toBeUndefined();
  expect(agents.get("orchestrator")?.model).toBeUndefined();
  expect(assignedModels(config).has("build")).toBe(false);
});

test("the security researcher uses the security tier, writes only under .foreman/security, and delegates to three agents", () => {
  const { config } = agentsConfig({ models: { security: "openai/gpt-6-astra#xhigh" } });
  const { editor, agents } = fakeEditor({ explore: { mode: "subagent" } });
  applyAgents(editor, config);
  const agent = agents.get("security-researcher");
  expect(ROSTER.find((candidate) => candidate.id === "security-researcher")?.tier).toBe("security");
  expect(agent).toMatchObject({ name: "Security researcher", mode: "primary", model: { providerID: "openai", id: "gpt-6-astra", variant: "xhigh" } });
  const permissions = agent?.permissions ?? [];
  const edits = permissions.filter((rule) => rule.action === "edit");
  expect(edits).toEqual([
    { action: "edit", resource: "*", effect: "deny" },
    { action: "edit", resource: ".foreman/security/*", effect: "allow" },
    { action: "edit", resource: "*/.foreman/security/*", effect: "allow" },
  ]);
  const subagents = permissions.filter((rule) => rule.action === "subagent");
  expect(subagents[0]).toEqual({ action: "subagent", resource: "*", effect: "deny" });
  expect(subagents.slice(1).map((rule) => `${rule.resource}:${rule.effect}`)).toEqual(["explore:allow", "librarian:allow", "oracle:allow"]);
  expect(permissions).toContainEqual({ action: "shell", resource: "git push *", effect: "deny" });
  expect(resolveConfig({}, {}).intentGate.soloAgents).toContain("security-researcher");
});

test("disabling a bundled agent withholds ours, and disabling any other agent removes it", () => {
  const { config } = agentsConfig({ agents: { writer: { disabled: true }, legacy: { disabled: true }, ghost: { disabled: true } } });
  const { editor, agents } = fakeEditor({ writer: { system: "mine" }, legacy: {} });
  applyAgents(editor, config);
  expect(agents.get("writer")?.system).toBe("mine");
  expect(agents.has("legacy")).toBe(false);
  expect(agents.has("ghost")).toBe(false);
});

test("bundledAgents false registers nothing but still applies models to existing agents", () => {
  const { config } = agentsConfig({ bundledAgents: false, models: { fast: "a/b" }, agents: { worker: { model: "c/d" } } });
  const { editor, agents } = fakeEditor({ explore: {}, worker: { system: "user worker" } });
  applyAgents(editor, config);
  expect([...agents.keys()].sort()).toEqual(["explore", "worker"]);
  expect(agents.get("explore")?.model).toEqual({ providerID: "a", id: "b" });
  expect(agents.get("worker")).toMatchObject({ system: "user worker", model: { providerID: "c", id: "d" } });
});

test("defaultAgent is set only when that agent exists", () => {
  const present = fakeEditor();
  applyAgents(present.editor, agentsConfig({ defaultAgent: "orchestrator" }).config);
  expect(present.state.defaultAgent).toBe("orchestrator");

  const missing = fakeEditor();
  applyAgents(missing.editor, agentsConfig({ defaultAgent: "nobody" }).config);
  expect(missing.state.defaultAgent).toBeUndefined();
});

test("malformed models and unknown tiers are reported and ignored", () => {
  const { config, warnings } = agentsConfig({ models: { fast: "nonsense", turbo: "a/b" }, agents: { worker: { model: 5 } } });
  expect(config.tiers).toEqual({});
  expect(config.overrides.worker).toEqual({});
  expect(warnings).toHaveLength(3);
});

test("routing hints name bundled agents only when they are registered", () => {
  expect(resolveConfig({}, {}).intentGate.routes.research).toContain("`librarian`");
  expect(resolveConfig({ bundledAgents: false }, {}).intentGate.routes.research).not.toContain("`librarian`");
});

test("describeAgents lists each registered agent with its tier, its model, and where the model came from", () => {
  const { config } = agentsConfig({
    models: { lead: "a/lead#high", fast: "a/fast" },
    agents: { worker: { model: "a/override" }, tester: { disabled: true }, scout: { model: "b/scout" }, ghost: { disabled: true }, noted: {} },
  });
  const agents = describeAgents(config);
  const by = (id: string) => agents.find((agent) => agent.id === id);
  // Roster order, then the alias, OpenCode's own explore, and any other agent an override gives a model to.
  expect(agents.map((agent) => agent.id)).toEqual([...ROSTER.filter((agent) => agent.id !== "tester").map((agent) => agent.id), "build", "explore", "scout"]);
  const lead = { providerID: "a", id: "lead", variant: "high" };
  expect(by("orchestrator")).toEqual({ id: "orchestrator", name: "Orchestrator", mode: "primary", tier: "lead", model: lead, source: "tier" });
  expect(by("worker")).toEqual({ id: "worker", name: "Worker", mode: "subagent", tier: "standard", model: { providerID: "a", id: "override" }, source: "override" });
  expect(by("planner")).toEqual({ id: "planner", name: "Planner", mode: "primary", tier: "reasoning", source: "inherited" });
  expect(by("build")).toEqual({ id: "build", name: "Orchestrator", mode: "primary", tier: "lead", model: lead, source: "tier", aliasOf: "orchestrator" });
  // Agents Foreman does not register have no mode of its own to report.
  expect(by("explore")).toEqual({ id: "explore", name: "explore", tier: "fast", model: { providerID: "a", id: "fast" }, source: "tier" });
  expect(by("scout")).toEqual({ id: "scout", name: "scout", model: { providerID: "b", id: "scout" }, source: "override" });
  expect(new Map(agents.flatMap((agent) => (agent.model ? [[agent.id, agent.model] as const] : [])))).toEqual(new Map(assignedModels(config)));

  // The alias follows an override on its target, and says so.
  const overridden = describeAgents(agentsConfig({ models: { lead: "a/lead" }, agents: { orchestrator: { model: "a/own" }, build: { model: "a/ignored" } } }).config);
  expect(overridden.find((agent) => agent.id === "build")).toMatchObject({ model: { providerID: "a", id: "own" }, source: "override", aliasOf: "orchestrator" });

  // With bundled agents off there is no roster and no alias: only explore and the agents with an override.
  const off = describeAgents(agentsConfig({ bundledAgents: false, models: { lead: "a/lead" }, agents: { build: { model: "a/b" }, explore: { disabled: true } } }).config);
  expect(off).toEqual([{ id: "build", name: "build", model: { providerID: "a", id: "b" }, source: "override" }]);
  expect(describeAgents(agentsConfig({ bundledAgents: false }).config)).toEqual([{ id: "explore", name: "explore", tier: "fast", source: "inherited" }]);
});
