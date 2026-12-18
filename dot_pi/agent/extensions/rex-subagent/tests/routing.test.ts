import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parseAgent } from "../src/agents.ts";
import {
	DEFAULT_ROUTING,
	DIFFICULTY_QUESTION,
	LOGGED_TASK_CHARS,
	MODES,
	SIZE_QUESTION,
	allowedProviders,
	clampThinking,
	decisionRecord,
	describeSelection,
	levelIndex,
	loadRoutingConfig,
	needsRouting,
	parseModelRef,
	planModel,
	routingContext,
	selectRoute,
	type Mode,
} from "../src/routing.ts";

const scored = (
	size: number,
	difficulty: number,
	confidence = 0.8,
	extra: Record<string, { type: string; score?: number; probability?: number; confidence?: number }> = {},
) => ({
	stopReason: "stop",
	answers: {
		[SIZE_QUESTION]: { type: "score", score: size, confidence },
		[DIFFICULTY_QUESTION]: { type: "score", score: difficulty, confidence },
		...extra,
	},
});
const review = (probability: number) => ({ review: { type: "bool", probability } });

const catalog = [
	"anthropic/claude-haiku-5-5",
	"anthropic/claude-sonnet-5-5",
	"anthropic/claude-opus-5-5",
	"openai-codex/gpt-6-luna",
	"openai-codex/gpt-6.2-sol",
	"openai-codex/gpt-6.2-astra",
].map((ref) => parseModelRef(ref)!);

const plan = (mode: Mode, extra: Partial<Parameters<typeof planModel>[0]> = {}) =>
	planModel({ request: {}, mode, config: DEFAULT_ROUTING, catalog, ...extra });

test("needsRouting only when the caller left model or thinking open", () => {
	assert.equal(needsRouting({}), true);
	assert.equal(needsRouting({ model: "a/b" }), true);
	assert.equal(needsRouting({ thinking: "high" }), true);
	assert.equal(needsRouting({ model: "a/b", thinking: "high" }), false);
});

test("routingContext asks size, difficulty and each override in one call", () => {
	const agent = parseAgent("scout.md", "---\ndescription: Finds things\n---\nScout.", "user", "/s")!;
	const context = routingContext("find the config loader", agent, DEFAULT_ROUTING);
	assert.deepEqual(context.state, { task: "find the config loader", agent: { name: "scout", role: "Finds things" } });
	assert.deepEqual(Object.keys(context.questions), [SIZE_QUESTION, DIFFICULTY_QUESTION, "review"]);
	const size = context.questions[SIZE_QUESTION] as { type: string; criteria: string[]; instructions: string };
	assert.equal(size.type, "score");
	assert.deepEqual(size.criteria.map((c) => c.split(":")[0]), ["small", "medium", "large"]);
	assert.match(size.instructions, /Ignore how hard/);
	const difficulty = context.questions[DIFFICULTY_QUESTION] as { criteria: string[]; instructions: string };
	assert.deepEqual(difficulty.criteria.map((c) => c.split(":")[0]), ["mechanical", "routine", "tricky", "hard"]);
	assert.match(difficulty.instructions, /not how much work there is/);
	assert.equal((context.questions.review as { type: string }).type, "bool");
	assert.deepEqual(routingContext("t", undefined, DEFAULT_ROUTING).state, { task: "t" });
});

test("levelIndex rounds and clamps", () => {
	assert.equal(levelIndex(0.4, 3), 0);
	assert.equal(levelIndex(1.5, 3), 2);
	assert.equal(levelIndex(9, 3), 2);
	assert.equal(levelIndex(-1, 4), 0);
});

const pick = (size: number, difficulty: number, mode: Mode = "claude") => {
	const selection = selectRoute(scored(size, difficulty), DEFAULT_ROUTING, mode)!;
	return `${selection.choice.model.split("/")[1]} ${selection.choice.thinking}`;
};

test("selectRoute combines size and difficulty through the grid", () => {
	const table = [0, 1, 2, 3].map((difficulty) => [0, 1, 2].map((size) => pick(size, difficulty)));
	assert.deepEqual(table, [
		["claude-haiku-* low", "claude-haiku-* low", "claude-sonnet-* low"],
		["claude-haiku-* medium", "claude-sonnet-* medium", "claude-sonnet-* high"],
		["claude-sonnet-* high", "claude-sonnet-* high", "claude-opus-* medium"],
		["claude-sonnet-* high", "claude-opus-* medium", "claude-opus-* high"],
	]);
	assert.equal(pick(2.2, 0.3, "openai"), "gpt-*-sol low");
	assert.equal(pick(0, 0, "mixed"), "gpt-*-luna low");
	assert.equal(pick(1.6, 1.2, "mixed"), "claude-sonnet-* high");
	assert.equal(pick(-4, 99), "claude-sonnet-* high");
});

test("selectRoute names the levels and takes the lower confidence", () => {
	const selection = selectRoute(
		{
			stopReason: "stop",
			answers: {
				[SIZE_QUESTION]: { type: "score", score: 2, confidence: 0.9 },
				[DIFFICULTY_QUESTION]: { type: "score", score: 0, confidence: 0.4 },
			},
		},
		DEFAULT_ROUTING,
		"claude",
	)!;
	assert.equal(selection.size.name, "large");
	assert.equal(selection.difficulty.name, "mechanical");
	assert.equal(selection.confidence, 0.4);
});

test("selectRoute rejects failed, malformed, partial and low-confidence answers", () => {
	assert.equal(selectRoute({ stopReason: "error", errorMessage: "401", answers: {} }, DEFAULT_ROUTING, "claude"), undefined);
	assert.equal(selectRoute({ stopReason: "stop", answers: {} }, DEFAULT_ROUTING, "claude"), undefined);
	const sizeOnly = { stopReason: "stop", answers: { [SIZE_QUESTION]: { type: "score", score: 1, confidence: 0.9 } } };
	assert.equal(selectRoute(sizeOnly, DEFAULT_ROUTING, "claude"), undefined);
	assert.equal(
		selectRoute({ stopReason: "stop", answers: { ...scored(1, 1).answers, [SIZE_QUESTION]: { type: "bool" } } }, DEFAULT_ROUTING, "claude"),
		undefined,
	);
	assert.equal(selectRoute(scored(Number.NaN, 1), DEFAULT_ROUTING, "claude"), undefined);
	assert.equal(selectRoute(scored(2, 1, 0.2), { ...DEFAULT_ROUTING, minConfidence: 0.5 }, "claude"), undefined);
});

test("selectRoute sends reviews to the top rung, keeping the cell's thinking", () => {
	const small = selectRoute(scored(0, 1, 0.9, review(0.95)), DEFAULT_ROUTING, "claude")!;
	assert.deepEqual(small.choice, { model: "anthropic/claude-opus-*", thinking: "medium" });
	assert.equal(small.override, "review");
	assert.equal(selectRoute(scored(1, 1, 0.9, review(0.95)), DEFAULT_ROUTING, "openai")!.choice.model, "openai-codex/gpt-*-astra");
	const notReview = selectRoute(scored(1, 1, 0.9, review(0.5)), DEFAULT_ROUTING, "claude")!;
	assert.equal(notReview.override, undefined);
	assert.equal(notReview.choice.model, "anthropic/claude-sonnet-*");
});

test("describeSelection names the size, difficulty and override", () => {
	const selection = selectRoute(scored(0, 2, 0.9, review(0.95)), DEFAULT_ROUTING, "claude")!;
	assert.equal(describeSelection(selection), "small, tricky, review (90%)");
	assert.equal(describeSelection(selectRoute(scored(2, 0, 0.5), DEFAULT_ROUTING, "claude")!), "large, mechanical (50%)");
});

test("every default ladder keeps each mode within its providers", () => {
	assert.deepEqual([...allowedProviders(DEFAULT_ROUTING, "claude")], ["anthropic"]);
	assert.deepEqual([...allowedProviders(DEFAULT_ROUTING, "openai")], ["openai-codex"]);
	assert.deepEqual([...allowedProviders(DEFAULT_ROUTING, "mixed")].sort(), ["anthropic", "openai-codex"]);
});

test("planModel resolves the selected rung to the newest model in its family", () => {
	for (const mode of MODES) {
		const selection = selectRoute(scored(2, 3), DEFAULT_ROUTING, mode)!;
		const result = plan(mode, { selection });
		assert.equal(result.note, "auto: large, hard (80%)");
		assert.equal(result.request.thinking, "high");
		assert.equal(result.request.model, mode === "openai" ? "openai-codex/gpt-6.2-astra" : "anthropic/claude-opus-5-5");
	}
});

test("clampThinking keeps opus between medium and high", () => {
	const ranges = DEFAULT_ROUTING.thinkingRanges;
	assert.equal(clampThinking("xhigh", "anthropic/claude-opus-5-5", ranges), "high");
	assert.equal(clampThinking("low", "anthropic/claude-opus-5-5", ranges), "medium");
	assert.equal(clampThinking("high", "anthropic/claude-opus-6", ranges), "high");
	assert.equal(clampThinking("xhigh", "anthropic/claude-sonnet-5-5", ranges), "xhigh");
	assert.equal(clampThinking("weird", "anthropic/claude-opus-5-5", ranges), "weird");
	assert.equal(clampThinking("xhigh", "a/b", [{ model: "a/b", max: "medium" }]), "medium");
});

test("planModel clamps automatic opus thinking but not explicit thinking", () => {
	const easyReview = selectRoute(scored(0, 0, 0.9, review(0.95)), DEFAULT_ROUTING, "claude")!;
	assert.deepEqual(plan("claude", { selection: easyReview }).request, { model: "anthropic/claude-opus-5-5", thinking: "medium" });
	assert.equal(plan("claude", { selection: easyReview, request: { thinking: "low" } }).request.thinking, "low");
	const cheapReview = selectRoute(scored(0, 0, 0.9, review(0.95)), DEFAULT_ROUTING, "openai")!;
	assert.equal(plan("openai", { selection: cheapReview }).request.thinking, "low");
});

test("planModel keeps explicit call values", () => {
	const selection = selectRoute(scored(0, 0), DEFAULT_ROUTING, "claude")!;
	const result = plan("claude", { request: { model: "x/y", thinking: "max" }, selection });
	assert.deepEqual(result.request, { model: "x/y", thinking: "max" });
	assert.equal(plan("openai", { request: { model: "anthropic/claude-opus-*" } }).request.model, "anthropic/claude-opus-5-5");
	assert.equal(plan("claude", { request: { thinking: "max" }, selection }).request.thinking, "max");
});

test("planModel falls back to the agent's model when the mode allows it", () => {
	const result = plan("claude", { agentModel: "anthropic/claude-sonnet-*", failure: "no classifier available" });
	assert.deepEqual(result.request, { model: undefined });
	assert.equal(result.agentModel, "anthropic/claude-sonnet-5-5");
	assert.equal(result.note, "defaults: no classifier available");
	assert.equal(plan("mixed", { parentModel: "openai-codex/gpt-6-luna" }).request.model, undefined);
});

test("planModel replaces a default the mode forbids with the fallback rung", () => {
	const result = plan("openai", { agentModel: "anthropic/claude-sonnet-*", failure: "timeout" });
	assert.deepEqual(result.request, { model: "openai-codex/gpt-6.2-sol", thinking: "medium" });
	assert.equal(result.note, "openai fallback: mid; timeout");
	assert.equal(plan("claude", { parentModel: "openai-codex/gpt-6-luna" }).request.model, "anthropic/claude-sonnet-5-5");
});

test("planModel treats an unavailable model as a classifier failure", () => {
	const selection = selectRoute(scored(2, 3), DEFAULT_ROUTING, "claude")!;
	const noOpus = catalog.filter((ref) => ref.id !== "claude-opus-5-5");
	const result = plan("claude", { selection, catalog: noOpus, agentModel: "anthropic/claude-haiku-*" });
	assert.equal(result.request.model, undefined);
	assert.equal(result.agentModel, "anthropic/claude-haiku-5-5");
	assert.equal(result.note, "defaults: anthropic/claude-opus-* unavailable");
});

test("loadRoutingConfig merges overrides and survives bad files", () => {
	const dir = mkdtempSync(join(tmpdir(), "rex-routing-test-"));
	try {
		const path = join(dir, "rex-subagent.json");
		assert.equal(loadRoutingConfig(path), DEFAULT_ROUTING);

		writeFileSync(path, JSON.stringify({ enabled: false, timeoutMs: 500, defaultMode: "openai" }));
		const partial = loadRoutingConfig(path);
		assert.equal(partial.enabled, false);
		assert.equal(partial.timeoutMs, 500);
		assert.equal(partial.defaultMode, "openai");
		assert.deepEqual(partial.grid, DEFAULT_ROUTING.grid);

		const ladders = { ...DEFAULT_ROUTING.ladders, claude: { cheap: "a/cheap", mid: "a/mid", top: "a/top" } };
		writeFileSync(path, JSON.stringify({ ladders }));
		assert.deepEqual(loadRoutingConfig(path).ladders, ladders);
		assert.deepEqual(loadRoutingConfig(path).grid, DEFAULT_ROUTING.grid);

		const one = { name: "any", description: "everything" };
		const ladder = { only: "a/b" };
		const custom = {
			sizes: [one],
			difficulties: [one],
			ladders: { claude: ladder, openai: ladder, mixed: ladder },
			grid: [[{ rung: "only", thinking: "low" }]],
			fallback: { rung: "only", thinking: "low" },
			overrides: [],
		};
		writeFileSync(path, JSON.stringify(custom));
		assert.deepEqual(loadRoutingConfig(path).grid, custom.grid);
		assert.deepEqual(loadRoutingConfig(path).sizes, custom.sizes);

		writeFileSync(path, JSON.stringify({ defaultMode: "nope", grid: [[{ rung: "missing", thinking: "low" }]] }));
		assert.equal(loadRoutingConfig(path).defaultMode, "claude");
		assert.deepEqual(loadRoutingConfig(path).grid, DEFAULT_ROUTING.grid);

		writeFileSync(path, JSON.stringify({ ladders: { claude: { cheap: "a/b" } } }));
		assert.deepEqual(loadRoutingConfig(path).ladders, DEFAULT_ROUTING.ladders);

		writeFileSync(path, JSON.stringify({ overrides: [{ id: "x", instructions: "i", criteria: {}, threshold: 0.5, rung: "nope" }] }));
		assert.deepEqual(loadRoutingConfig(path).overrides, DEFAULT_ROUTING.overrides);

		writeFileSync(path, "{nope");
		assert.equal(loadRoutingConfig(path), DEFAULT_ROUTING);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("decisionRecord keeps scores and truncates long tasks", () => {
	const record = decisionRecord({
		time: new Date("2026-01-02T03:04:05Z"),
		cwd: "/repo",
		mode: "claude",
		agent: "reviewer",
		task: "x".repeat(LOGGED_TASK_CHARS + 100),
		result: scored(1.2, 1.8, 0.9, review(0.97)),
		model: "anthropic/claude-opus-5-5",
		thinking: "high",
		note: "auto: medium, tricky, review (90%)",
	});
	assert.equal(record.time, "2026-01-02T03:04:05.000Z");
	assert.equal(record.taskChars, LOGGED_TASK_CHARS + 100);
	assert.equal(record.task.length, LOGGED_TASK_CHARS);
	assert.deepEqual(record.answers, { [SIZE_QUESTION]: 1.2, [DIFFICULTY_QUESTION]: 1.8, review: 0.97 });
	assert.equal(decisionRecord({ time: new Date(), cwd: "/", mode: "openai", task: "t" }).answers, undefined);
});

test("parseModelRef splits provider from model id", () => {
	assert.deepEqual(parseModelRef("openrouter/typesafe/jev-1.13"), { provider: "openrouter", id: "typesafe/jev-1.13" });
	assert.equal(parseModelRef("bare"), undefined);
	assert.equal(parseModelRef("/x"), undefined);
	assert.equal(parseModelRef("x/"), undefined);
});
