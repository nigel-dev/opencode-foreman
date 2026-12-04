import { expect, test } from "bun:test";
import { NO_FALLBACK, type AgentModelInfo, type FallbackStatus, type ModelsStatus, type Status } from "../../src/rpc.js";
import { statusReport, type AgentModel } from "../../src/tui/format.js";
import { SIDEBAR_WIDTH, agentRows, countdown, fitLine, liveChain, modelLabels, modelsPanel, modelsReport, servingFor, type PanelLine } from "../../src/tui/models.js";

const SOL = "litellm/chatgpt/gpt-6.1-sol";
const OPUS = "litellm/claude-opus-5-5";
const HAIKU = "litellm/claude-haiku-5-5";
const MINUTE = 60_000;
const NOW = 1_000_000;

const agent = (id: string, fields: Partial<AgentModelInfo> = {}): AgentModelInfo => ({ id, name: id, mode: "subagent", source: fields.model ? "tier" : "inherited", ...fields });

const roster: readonly AgentModelInfo[] = [
  agent("orchestrator", { mode: "primary", tier: "lead", model: `${SOL}#high` }),
  agent("security-researcher", { mode: "primary", tier: "security" }),
  agent("worker", { tier: "standard", model: SOL }),
  agent("worker-deep", { tier: "deep", model: `${OPUS}#high` }),
  agent("worker-visual", { tier: "deep", model: `${OPUS}#low`, source: "override" }),
  agent("plan-consultant", { tier: "consult", model: `${OPUS}#high` }),
  agent("build", { mode: "primary", tier: "lead", model: `${SOL}#high`, aliasOf: "orchestrator" }),
  // OpenCode's own agent: Foreman gives it a model but does not know its mode.
  { id: "explore", name: "explore", tier: "fast", model: HAIKU, source: "tier" },
];

const chain = { primary: SOL, fallbacks: [`${OPUS}#high`, HAIKU], serving: SOL };
const fallback = (exhausted: Record<string, number> = {}, cooldownMs = 15 * MINUTE): FallbackStatus => ({
  cooldownMs,
  chains: [chain],
  exhausted: Object.entries(exhausted).map(([model, since]) => ({ model, since, until: since + cooldownMs })),
});
const models = (fields: Partial<ModelsStatus> = {}): ModelsStatus => ({ agents: roster, fallback: NO_FALLBACK, ...fields });

const ref = (value: string) => {
  const [base = "", variant] = value.split("#");
  const slash = base.indexOf("/");
  return { providerID: base.slice(0, slash), id: base.slice(slash + 1), ...(variant ? { variant } : {}) };
};
/** OpenCode's agent list for the roster above, plus its stock agents and one defined in the user's own config. */
const live: readonly AgentModel[] = [
  { id: "plan", mode: "primary" },
  { id: "general", mode: "subagent" },
  { id: "explore", mode: "subagent", model: ref(HAIKU) },
  { id: "title", mode: "primary", hidden: true },
  { id: "build", mode: "primary", hidden: true, model: ref(`${SOL}#high`) },
  ...roster.filter((item) => item.mode && !item.aliasOf).map((item) => ({ id: item.id, mode: item.mode ?? "subagent", ...(item.model ? { model: ref(item.model) } : {}) })),
  { id: "scout", mode: "subagent", model: ref(HAIKU) },
];

const text = (row: PanelLine) => `${row.name}${row.note}${row.gap}${row.value}`;
/** A panel line as it reads: the left part, then the value pushed to the sidebar's right edge. */
const line = (left: string, value: string) => `${left}${" ".repeat(SIDEBAR_WIDTH - left.length - value.length)}${value}`;

test("model names drop the provider and leading path unless two models would then read the same", () => {
  const one = modelLabels([`${SOL}#high`, OPUS, HAIKU]);
  expect(one(`${SOL}#high`)).toBe("gpt-6.1-sol#high");
  expect(one(SOL)).toBe("gpt-6.1-sol");
  expect(one(`${OPUS}#low`)).toBe("claude-opus-5-5#low");

  // Different providers alone do not bring the prefix back.
  const mixed = modelLabels([OPUS, "local/qwen-coder"]);
  expect(mixed(OPUS)).toBe("claude-opus-5-5");
  expect(mixed("local/qwen-coder")).toBe("qwen-coder");

  // The same model through two providers does, and only for that model.
  const clash = modelLabels([`${OPUS}#high`, "anthropic/claude-opus-5-5", HAIKU, SOL, "openai/gpt-6.1-sol"]);
  expect(clash(`${OPUS}#high`)).toBe("litellm/claude-opus-5-5#high");
  expect(clash("anthropic/claude-opus-5-5")).toBe("anthropic/claude-opus-5-5");
  expect(clash(HAIKU)).toBe("claude-haiku-5-5");
  expect(clash(SOL)).toBe("chatgpt/gpt-6.1-sol");
  expect(clash("openai/gpt-6.1-sol")).toBe("openai/gpt-6.1-sol");
  // A model that was not in the set is shown in full.
  expect(one("x/y#z")).toBe("x/y#z");
});

test("the countdown rounds up and switches units", () => {
  expect(countdown(400)).toBe("1s");
  expect(countdown(45_000)).toBe("45s");
  expect(countdown(59_001)).toBe("1m");
  expect(countdown(11 * MINUTE + 1)).toBe("12m");
  expect(countdown(60 * MINUTE)).toBe("1h");
  expect(countdown(64 * MINUTE + 30_000)).toBe("1h 5m");
});

test("a line keeps its value whole, drops the note first, then shortens the name", () => {
  const roomy = fitLine(38, { name: "worker-deep", note: "deep", value: "claude-opus-5-5#high" });
  expect(text(roomy)).toBe("worker-deep deep  claude-opus-5-5#high");
  expect(text(roomy)).toHaveLength(38);
  expect(roomy).toMatchObject({ nameTone: "normal", noteTone: "muted", valueTone: "normal" });

  // No room for the whole note: it goes, rather than being cut.
  const tight = fitLine(38, { name: "plan-consultant", note: "consult", value: "claude-opus-5-5#high" });
  expect(text(tight)).toBe("plan-consultant   claude-opus-5-5#high");
  expect(tight.note).toBe("");

  const cut = fitLine(38, { name: "security-researcher", note: "security", value: "claude-opus-5-5#high" });
  expect(text(cut)).toBe("security-researc… claude-opus-5-5#high");
  expect(text(cut)).toHaveLength(38);

  expect(text(fitLine(38, { name: "→ claude-haiku-5-5" }))).toBe("→ claude-haiku-5-5");
  // Narrower than the value: left to the host's own truncation.
  expect(text(fitLine(10, { name: "worker", value: "claude-opus-5-5#high" }))).toBe("worker claude-opus-5-5#high");
});

test("OpenCode's agent list decides the agents and models; Foreman adds the tier and the source", () => {
  const rows = agentRows(models(), live);
  const visible = rows.filter((row) => !row.hidden);
  expect(visible.filter((row) => row.group === "primary").map((row) => row.id)).toEqual(["orchestrator", "security-researcher", "plan"]);
  expect(visible.filter((row) => row.group === "subagent").map((row) => row.id)).toEqual(["worker", "worker-deep", "worker-visual", "plan-consultant", "explore", "general", "scout"]);
  expect(rows.filter((row) => row.hidden).map((row) => row.id)).toEqual(["build", "title"]);

  const row = (id: string) => rows.find((item) => item.id === id);
  expect(row("orchestrator")).toEqual({ id: "orchestrator", group: "primary", tier: "lead", model: `${SOL}#high`, source: "tier", hidden: false });
  expect(row("worker-visual")).toMatchObject({ tier: "deep", model: `${OPUS}#low`, source: "override" });
  expect(row("security-researcher")).toEqual({ id: "security-researcher", group: "primary", tier: "security", source: "inherited", hidden: false });
  expect(row("explore")).toMatchObject({ group: "subagent", tier: "fast", source: "tier" });
  // Set in OpenCode's own config, which Foreman knows nothing about.
  expect(row("scout")).toEqual({ id: "scout", group: "subagent", model: HAIKU, source: "config", hidden: false });
  expect(row("general")).toEqual({ id: "general", group: "subagent", source: "inherited", hidden: false });
  expect(row("build")).toMatchObject({ hidden: true, aliasOf: "orchestrator" });

  // What will run wins over what Foreman configured, and is then no longer credited to the tier.
  const changed = live.map((item) => (item.id === "worker" ? { ...item, model: ref(`${OPUS}#max`) } : item));
  expect(agentRows(models(), changed).find((item) => item.id === "worker")).toMatchObject({ model: `${OPUS}#max`, source: "config", tier: "standard" });
});

test("before OpenCode's list has loaded, the agents are Foreman's own, with the alias hidden", () => {
  const rows = agentRows(models(), undefined);
  expect(rows.filter((row) => !row.hidden && row.group === "primary").map((row) => row.id)).toEqual(["orchestrator", "security-researcher"]);
  expect(rows.filter((row) => !row.hidden && row.group === "subagent").map((row) => row.id)).toEqual(["worker", "worker-deep", "worker-visual", "plan-consultant", "explore"]);
  expect(rows.find((row) => row.id === "build")?.hidden).toBe(true);
});

test("the panel lists primaries, then subagents, with the tier and an inherited marker, and no fallback lines without chains", () => {
  const panel = modelsPanel(models(), live, NOW);
  expect(panel.primary.map(text)).toEqual([
    line("orchestrator lead", "gpt-6.1-sol#high"),
    // The tier shows only where the whole of it fits.
    line("security-researcher", "inherited"),
    line("plan", "inherited"),
  ]);
  expect(panel.subagents.map(text)).toEqual([
    line("worker standard", "gpt-6.1-sol"),
    "worker-deep deep claude-opus-5-5#high",
    line("worker-visual", "claude-opus-5-5#low"),
    line("plan-consultant", "claude-opus-5-5#high"),
    line("explore fast", "claude-haiku-5-5"),
    line("general", "inherited"),
    line("scout", "claude-haiku-5-5"),
  ]);
  expect(panel.fallback).toEqual([]);
  expect(panel.primary[0]).toMatchObject({ name: "orchestrator", note: " lead", noteTone: "muted", valueTone: "normal" });
  expect(panel.primary[1]).toMatchObject({ note: "", valueTone: "muted" });
  for (const row of [...panel.primary, ...panel.subagents]) expect(text(row)).toHaveLength(SIDEBAR_WIDTH);

  // A wider sidebar has room for every tier.
  const wide = modelsPanel(models(), live, NOW, 44);
  expect(wide.primary.map(text)[1]).toBe("security-researcher security       inherited");
  expect(wide.subagents.map(text)[3]).toBe("plan-consultant consult claude-opus-5-5#high");
});

test("with chains and nothing out of quota, the primary is marked as serving", () => {
  const panel = modelsPanel(models({ fallback: fallback() }), live, NOW);
  expect(panel.fallback.map(text)).toEqual([line("gpt-6.1-sol", "serving"), "→ claude-opus-5-5#high", "→ claude-haiku-5-5"]);
  expect(panel.fallback.map((row) => row.nameTone)).toEqual(["normal", "muted", "muted"]);
  expect(panel.primary.map(text)[0]).toBe(line("orchestrator lead", "gpt-6.1-sol#high"));
});

test("while a model is out of quota its agents show the stand-in, and the chain shows the countdown", () => {
  const status = models({ fallback: fallback({ [SOL]: NOW - 3 * MINUTE }) });
  const panel = modelsPanel(status, live, NOW);
  // Both agents on the model, whatever their variant. The stand-in leaves no room for the tier.
  expect(panel.primary.map(text)[0]).toBe(line("orchestrator", "→ claude-opus-5-5#high"));
  expect(panel.subagents.map(text)[0]).toBe(line("worker", "→ claude-opus-5-5#high"));
  expect(panel.primary[0]).toMatchObject({ nameTone: "normal", valueTone: "warning" });
  // Agents on other models are untouched.
  expect(panel.subagents.map(text)[1]).toBe("worker-deep deep claude-opus-5-5#high");
  expect(panel.subagents[1]?.valueTone).toBe("normal");

  expect(panel.fallback.map(text)).toEqual([line("gpt-6.1-sol", "out 12m"), line("→ claude-opus-5-5#high", "serving"), "→ claude-haiku-5-5"]);
  expect(panel.fallback.map((row) => [row.nameTone, row.valueTone])).toEqual([
    ["warning", "warning"],
    ["normal", "muted"],
    ["muted", "normal"],
  ]);

  // The first fallback runs out too: the next one stands in, and its own agents have nothing standing in for them.
  const both = modelsPanel(models({ fallback: fallback({ [SOL]: NOW - 3 * MINUTE, [OPUS]: NOW - MINUTE }) }), live, NOW);
  expect(both.primary.map(text)[0]).toBe(line("orchestrator lead", "→ claude-haiku-5-5"));
  // Opus is the primary of no chain; "no quota" does not fit beside this name, so the colour alone flags it.
  expect(both.subagents.map(text)[1]).toBe(line("worker-deep", "claude-opus-5-5#high"));
  expect(both.subagents[1]?.valueTone).toBe("warning");
  expect(both.fallback.map(text)).toEqual([line("gpt-6.1-sol", "out 12m"), line("→ claude-opus-5-5#high", "out 14m"), line("→ claude-haiku-5-5", "serving")]);
});

test("a cooldown that ends is handled from the timestamps, without a new status", () => {
  const status = models({ fallback: fallback({ [SOL]: NOW - 3 * MINUTE }) });
  const before = NOW + 12 * MINUTE - 20_000;
  expect(modelsPanel(status, live, before).fallback.map(text)[0]).toBe(line("gpt-6.1-sol", "out 20s"));
  expect(servingFor(`${SOL}#high`, status.fallback, before)).toEqual({ state: "fallback", model: `${OPUS}#high`, remainingMs: 20_000 });

  const after = NOW + 12 * MINUTE;
  expect(servingFor(`${SOL}#high`, status.fallback, after)).toEqual({ state: "ok" });
  const panel = modelsPanel(status, live, after);
  expect(panel.primary.map(text)[0]).toBe(line("orchestrator lead", "gpt-6.1-sol#high"));
  expect(panel.primary[0]?.valueTone).toBe("normal");
  expect(panel.fallback.map(text)).toEqual([line("gpt-6.1-sol", "serving"), "→ claude-opus-5-5#high", "→ claude-haiku-5-5"]);
});

test("with the whole chain out of quota nothing is serving and the agents keep their model, flagged", () => {
  const out = fallback({ [SOL]: NOW - 10 * MINUTE, [OPUS]: NOW - 5 * MINUTE, [HAIKU]: NOW - MINUTE });
  expect(liveChain(chain, out, NOW).map((item) => item.serving)).toEqual([false, false, false]);
  // Until the first model of the chain is back, which is the primary here.
  expect(servingFor(SOL, out, NOW)).toEqual({ state: "out", remainingMs: 5 * MINUTE });
  expect(servingFor(undefined, out, NOW)).toEqual({ state: "ok" });

  const panel = modelsPanel(models({ fallback: out }), live, NOW);
  // "no quota" takes the tier's place where it fits; the model is in the warning colour either way.
  expect(panel.primary.map(text)[0]).toBe(line("orchestrator", "gpt-6.1-sol#high"));
  expect(panel.primary[0]).toMatchObject({ note: "", valueTone: "warning" });
  expect(panel.subagents.map(text)[0]).toBe(line("worker no quota", "gpt-6.1-sol"));
  expect(panel.subagents[0]).toMatchObject({ note: " no quota", noteTone: "warning", valueTone: "warning" });
  expect(panel.fallback.map(text)).toEqual([line("gpt-6.1-sol", "out 5m"), line("→ claude-opus-5-5#high", "out 10m"), line("→ claude-haiku-5-5", "out 14m")]);
  expect(panel.fallback.every((row) => row.valueTone === "warning")).toBe(true);
});

test("the status dialog groups the agents by where their model comes from and lists the fallback chains", () => {
  const quiet = modelsReport(models({ fallback: fallback() }), live, NOW);
  expect(quiet).toEqual([
    "Models:",
    "  lead: gpt-6.1-sol#high (orchestrator)",
    "  security: inherited (security-researcher)",
    "  standard: gpt-6.1-sol (worker)",
    "  deep: claude-opus-5-5#high (worker-deep)",
    "  consult: claude-opus-5-5#high (plan-consultant)",
    "  fast: claude-haiku-5-5 (explore)",
    "  no tier: inherited (plan, general)",
    "  override: claude-opus-5-5#low (worker-visual)",
    "  outside Foreman: claude-haiku-5-5 (scout)",
    "  build runs as orchestrator.",
    "Fallback (15m cooldown):",
    "  gpt-6.1-sol (serving) → claude-opus-5-5#high → claude-haiku-5-5",
  ]);

  // Agents of one tier share a line.
  const shared = modelsReport(models({ agents: [...roster, agent("reviewer", { tier: "deep", model: `${OPUS}#high` })] }), undefined, NOW);
  expect(shared).toContain("  deep: claude-opus-5-5#high (worker-deep, reviewer)");

  const active = modelsReport(models({ fallback: fallback({ [SOL]: NOW - 3 * MINUTE }) }), live, NOW);
  expect(active).toContain("  lead: gpt-6.1-sol#high → claude-opus-5-5#high for 12m (orchestrator)");
  expect(active).toContain("  standard: gpt-6.1-sol → claude-opus-5-5#high for 12m (worker)");
  expect(active).toContain("  gpt-6.1-sol (out, back in 12m) → claude-opus-5-5#high (serving) → claude-haiku-5-5");

  const out = modelsReport(models({ fallback: fallback({ [SOL]: NOW - 10 * MINUTE, [OPUS]: NOW - 5 * MINUTE, [HAIKU]: NOW - MINUTE }) }), live, NOW);
  expect(out).toContain("  lead: gpt-6.1-sol#high, out of quota for 5m (orchestrator)");
  expect(out).toContain("  gpt-6.1-sol (out, back in 5m) → claude-opus-5-5#high (out, back in 10m) → claude-haiku-5-5 (out, back in 14m). Every model is out of quota.");

  // No chains: no fallback part. Nothing at all: no section.
  expect(modelsReport(models(), live, NOW).some((row) => row.startsWith("Fallback"))).toBe(false);
  expect(modelsReport({ agents: [], fallback: NO_FALLBACK }, undefined, NOW)).toEqual([]);

  const status: Status = {
    plan: null,
    decisions: [],
    gates: { done: false, report: false, intent: false, approval: false, loop: true, fallback: true },
    decisionModel: false,
    configFiles: [],
    logFile: null,
    syncVariants: true,
    health: { state: "off" },
    paused: false,
    check: null,
    models: models({ fallback: fallback({ [SOL]: NOW - 3 * MINUTE }) }),
  };
  const report = statusReport(status, undefined, live, NOW);
  expect(report).toContain("Models:\n  lead: gpt-6.1-sol#high → claude-opus-5-5#high for 12m (orchestrator)");
  // Ahead of the decisions, so a long list of those cannot push the models off a dialog that does not scroll.
  expect(report.indexOf("Fallback (15m cooldown):")).toBeLessThan(report.indexOf("No decisions recorded"));
  expect(report.indexOf("Decision model:")).toBeLessThan(report.indexOf("Models:"));
});
