import { existsSync, readFileSync } from "node:fs";
import type { AgentDefinition } from "./agents.ts";
import { matchesModel, resolveModel, type ModelRef } from "./latest.ts";
import type { SpawnRequest } from "./run.ts";

export const MODES = ["claude", "openai", "mixed"] as const;
export type Mode = (typeof MODES)[number];
export const DEFAULT_MODE: Mode = "claude";

export interface ModelChoice {
	model: string;
	thinking: string;
}

/** One step of a scored question, lowest first. */
export interface Level {
	name: string;
	description: string;
}

/** A rung on the mode's model ladder (e.g. "mid") and the thinking level to run it with. */
export interface Cell {
	rung: string;
	thinking: string;
}

/** A yes/no question that, when answered yes, moves the task to another rung, e.g. sending reviews to the top model. */
export interface ModelOverride {
	id: string;
	instructions: string;
	criteria: { true: string; false: string };
	threshold: number;
	rung: string;
}

/** Keeps automatically chosen thinking levels for a model (or family) within [min, max]. */
export interface ThinkingRange {
	model: string;
	min?: string;
	max?: string;
}

export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

export interface RoutingConfig {
	enabled: boolean;
	defaultMode: Mode;
	classifier?: string;
	timeoutMs: number;
	minConfidence: number;
	log: boolean;
	sizes: Level[];
	difficulties: Level[];
	/** Model per rung, per mode. */
	ladders: Record<Mode, Record<string, string>>;
	/** grid[difficulty][size]. */
	grid: Cell[][];
	/** Used when sizing fails and the default model's provider is not in the mode. */
	fallback: Cell;
	overrides: ModelOverride[];
	thinkingRanges: ThinkingRange[];
}

export interface ClassifierAnswer {
	type: string;
	score?: number;
	confidence?: number;
	probability?: number;
}

export interface ClassifierOutcome {
	stopReason: string;
	errorMessage?: string;
	answers: Record<string, ClassifierAnswer | undefined>;
}

export interface Selection {
	size: Level;
	difficulty: Level;
	choice: ModelChoice;
	confidence: number;
	override?: string;
}

export const SIZE_QUESTION = "size";
export const DIFFICULTY_QUESTION = "difficulty";

const SIZE_INSTRUCTIONS =
	"How much work is this task for an autonomous coding agent? Judge only its scope: how many files and steps it involves, and how much must be read or explored. Ignore how hard or risky the work is, and ignore wording about importance or care.";
const DIFFICULTY_INSTRUCTIONS =
	"How hard is each step of this task to get right? Judge only the reasoning each step needs, not how much work there is: a change across fifty files that follows one clear pattern is mechanical. Most delegated tasks are mechanical or routine. Ignore wording that urges care or stresses importance.";

export const DEFAULT_ROUTING: RoutingConfig = {
	enabled: true,
	defaultMode: DEFAULT_MODE,
	classifier: "typesafe/jev-latest",
	timeoutMs: 10_000,
	minConfidence: 0,
	log: true,
	sizes: [
		{ name: "small", description: "One or two files or a handful of steps; a focused lookup or edit" },
		{ name: "medium", description: "Several files or steps with some investigation" },
		{
			name: "large",
			description: "Many files or a long multi-step job, such as a feature, a broad refactor, or a wide research sweep",
		},
	],
	difficulties: [
		{
			name: "mechanical",
			description:
				"The steps are spelled out or obvious, such as renames, moving code, applying a given recipe, collecting or summarising facts",
		},
		{ name: "routine", description: "Standard patterns and some judgement; mistakes are easy to spot" },
		{
			name: "tricky",
			description: "Subtle logic, interacting parts, an unclear root cause, or a non-obvious approach to work out",
		},
		{
			name: "hard",
			description:
				"Concurrency, security, data integrity, protocol correctness, or designing an architecture, where errors are easy to miss",
		},
	],
	ladders: {
		claude: { cheap: "anthropic/claude-haiku-*", mid: "anthropic/claude-sonnet-*", top: "anthropic/claude-opus-*" },
		openai: { cheap: "openai-codex/gpt-*-luna", mid: "openai-codex/gpt-*-sol", top: "openai-codex/gpt-*-astra" },
		mixed: { cheap: "openai-codex/gpt-*-luna", mid: "anthropic/claude-sonnet-*", top: "anthropic/claude-opus-*" },
	},
	grid: [
		[
			{ rung: "cheap", thinking: "low" },
			{ rung: "cheap", thinking: "low" },
			{ rung: "mid", thinking: "low" },
		],
		[
			{ rung: "cheap", thinking: "medium" },
			{ rung: "mid", thinking: "medium" },
			{ rung: "mid", thinking: "high" },
		],
		[
			{ rung: "top", thinking: "medium" },
			{ rung: "top", thinking: "medium" },
			{ rung: "top", thinking: "medium" },
		],
		[
			{ rung: "top", thinking: "high" },
			{ rung: "top", thinking: "high" },
			{ rung: "top", thinking: "high" },
		],
	],
	fallback: { rung: "mid", thinking: "medium" },
	thinkingRanges: [{ model: "anthropic/claude-opus-*", min: "medium", max: "high" }],
	overrides: [
		{
			id: "review",
			instructions:
				"Does the task explicitly ask for a review, audit or critique of specific existing work (a diff, commit, PR, file, plan or design), with a verdict or a list of problems as the deliverable? General reminders to be careful or to consider security do not make a task a review.",
			criteria: {
				true: "The deliverable is a judgement of named existing work: review findings, an audit report, or a critique",
				false: "The deliverable is a change, a plan, an answer or facts found in the code; this includes searches, investigations and acting on review feedback",
			},
			threshold: 0.7,
			rung: "top",
		},
	],
};

export const isMode = (value: unknown): value is Mode => MODES.includes(value as Mode);

const levelsValid = (levels: unknown): levels is Level[] =>
	Array.isArray(levels) && levels.length > 0 && levels.every((level: Level) => level?.name && level.description);

const hasRung = (config: RoutingConfig, rung: unknown) =>
	typeof rung === "string" && MODES.every((mode) => typeof config.ladders?.[mode]?.[rung] === "string");

const cellValid = (config: RoutingConfig, cell: Cell | undefined) => !!cell?.thinking && hasRung(config, cell.rung);

const tableValid = (config: RoutingConfig) =>
	levelsValid(config.sizes) &&
	levelsValid(config.difficulties) &&
	Array.isArray(config.grid) &&
	config.grid.length === config.difficulties.length &&
	config.grid.every(
		(row) => Array.isArray(row) && row.length === config.sizes.length && row.every((cell) => cellValid(config, cell)),
	) &&
	cellValid(config, config.fallback);

const overridesValid = (config: RoutingConfig) =>
	Array.isArray(config.overrides) &&
	config.overrides.every((o) => o?.id && o.instructions && o.criteria && hasRung(config, o.rung));

const TABLE_KEYS = ["sizes", "difficulties", "ladders", "grid", "fallback"] as const;

export function loadRoutingConfig(path: string): RoutingConfig {
	if (!existsSync(path)) return DEFAULT_ROUTING;
	try {
		const config = { ...DEFAULT_ROUTING, ...(JSON.parse(readFileSync(path, "utf8")) as Partial<RoutingConfig>) };
		if (!isMode(config.defaultMode)) config.defaultMode = DEFAULT_MODE;
		if (!tableValid(config)) for (const key of TABLE_KEYS) Object.assign(config, { [key]: DEFAULT_ROUTING[key] });
		if (!overridesValid(config)) config.overrides = DEFAULT_ROUTING.overrides;
		if (!Array.isArray(config.thinkingRanges)) config.thinkingRanges = DEFAULT_ROUTING.thinkingRanges;
		return config;
	} catch {
		return DEFAULT_ROUTING;
	}
}

export const needsRouting = (request: SpawnRequest) => !request.model || !request.thinking;

export const providerOf = (model: string) => model.split("/")[0];

export function allowedProviders(config: RoutingConfig, mode: Mode): Set<string> {
	return new Set(Object.values(config.ladders[mode]).map(providerOf));
}

const levelCriteria = (levels: Level[]) => levels.map((level) => `${level.name}: ${level.description}`);

export function routingContext(task: string, agent: AgentDefinition | undefined, config: RoutingConfig) {
	const questions: Record<string, unknown> = {
		[SIZE_QUESTION]: { type: "score", instructions: SIZE_INSTRUCTIONS, criteria: levelCriteria(config.sizes) },
		[DIFFICULTY_QUESTION]: {
			type: "score",
			instructions: DIFFICULTY_INSTRUCTIONS,
			criteria: levelCriteria(config.difficulties),
		},
	};
	for (const override of config.overrides) {
		questions[override.id] = { type: "bool", instructions: override.instructions, criteria: override.criteria };
	}
	return {
		state: { task, ...(agent && { agent: { name: agent.name, role: agent.description } }) },
		questions,
	};
}

const scoreAnswer = (answer: ClassifierAnswer | undefined) =>
	answer?.type === "score" && typeof answer.score === "number" && Number.isFinite(answer.score)
		? { score: answer.score, confidence: answer.confidence ?? 0 }
		: undefined;

export const levelIndex = (score: number, length: number) => Math.min(length - 1, Math.max(0, Math.round(score)));

export function selectRoute(result: ClassifierOutcome, config: RoutingConfig, mode: Mode): Selection | undefined {
	if (result.stopReason !== "stop") return undefined;
	const size = scoreAnswer(result.answers[SIZE_QUESTION]);
	const difficulty = scoreAnswer(result.answers[DIFFICULTY_QUESTION]);
	if (!size || !difficulty) return undefined;
	const confidence = Math.min(size.confidence, difficulty.confidence);
	if (confidence < config.minConfidence) return undefined;

	const sizeIndex = levelIndex(size.score, config.sizes.length);
	const difficultyIndex = levelIndex(difficulty.score, config.difficulties.length);
	const cell = config.grid[difficultyIndex][sizeIndex];
	const override = config.overrides.find((o) => (result.answers[o.id]?.probability ?? 0) >= o.threshold);
	return {
		size: config.sizes[sizeIndex],
		difficulty: config.difficulties[difficultyIndex],
		choice: { model: config.ladders[mode][override?.rung ?? cell.rung], thinking: cell.thinking },
		confidence,
		override: override?.id,
	};
}

export interface ModelPlanInput {
	request: SpawnRequest;
	agentModel?: string;
	parentModel?: string;
	mode: Mode;
	config: RoutingConfig;
	catalog: readonly ModelRef[];
	selection?: Selection;
	failure?: string;
}

export interface ModelPlan {
	request: SpawnRequest;
	agentModel?: string;
	note?: string;
}

export function clampThinking(thinking: string, model: string, ranges: readonly ThinkingRange[]): string {
	const range = ranges.find((r) => matchesModel(r.model, model));
	const level = THINKING_LEVELS.indexOf(thinking);
	if (!range || level < 0) return thinking;
	const min = range.min ? THINKING_LEVELS.indexOf(range.min) : -1;
	const max = range.max ? THINKING_LEVELS.indexOf(range.max) : -1;
	if (min >= 0 && level < min) return THINKING_LEVELS[min];
	if (max >= 0 && level > max) return THINKING_LEVELS[max];
	return thinking;
}

const fill = (request: SpawnRequest, model: string, thinking: string): SpawnRequest => ({
	...request,
	model: request.model ?? model,
	thinking: request.thinking ?? thinking,
});

export function describeSelection(selection: Selection): string {
	const parts = [selection.size.name, selection.difficulty.name, selection.override].filter(Boolean);
	return `${parts.join(", ")} (${Math.round(selection.confidence * 100)}%)`;
}

/**
 * Explicit call values always win. A classifier selection fills what the call left open. Without one, the agent's or
 * parent's model is kept only if the mode allows its provider; otherwise the mode's fallback rung stands in, so openai
 * mode never silently falls back to a Claude default.
 */
export function planModel(input: ModelPlanInput): ModelPlan {
	const { config, mode, catalog } = input;
	const request = { ...input.request, model: resolveModel(input.request.model, catalog) ?? input.request.model };
	const agentModel = resolveModel(input.agentModel, catalog);
	let failure = input.failure;

	if (input.selection) {
		const model = resolveModel(input.selection.choice.model, catalog);
		if (model && catalog.some((ref) => `${ref.provider}/${ref.id}` === model)) {
			return {
				request: fill(request, model, clampThinking(input.selection.choice.thinking, model, config.thinkingRanges)),
				agentModel,
				note: `auto: ${describeSelection(input.selection)}`,
			};
		}
		failure = `${input.selection.choice.model} unavailable`;
	}

	const note = failure && `defaults: ${failure}`;
	const fallbackModel = request.model ?? agentModel ?? input.parentModel;
	if (request.model || (fallbackModel && allowedProviders(config, mode).has(providerOf(fallbackModel)))) {
		return { request, agentModel, note };
	}
	const { rung, thinking } = config.fallback;
	const model = resolveModel(config.ladders[mode][rung], catalog);
	if (!model) return { request, agentModel, note };
	return {
		request: fill(request, model, clampThinking(thinking, model, config.thinkingRanges)),
		agentModel,
		note: `${mode} fallback: ${rung}${failure ? `; ${failure}` : ""}`,
	};
}

export interface DecisionRecord {
	time: string;
	cwd: string;
	mode: Mode;
	agent?: string;
	taskChars: number;
	task: string;
	answers?: Record<string, number | undefined>;
	model?: string;
	thinking?: string;
	note?: string;
}

export const LOGGED_TASK_CHARS = 4000;

export function decisionRecord(input: {
	time: Date;
	cwd: string;
	mode: Mode;
	agent?: string;
	task: string;
	result?: ClassifierOutcome;
	model?: string;
	thinking?: string;
	note?: string;
}): DecisionRecord {
	const answers = input.result?.answers;
	return {
		time: input.time.toISOString(),
		cwd: input.cwd,
		mode: input.mode,
		agent: input.agent,
		taskChars: input.task.length,
		task: input.task.length > LOGGED_TASK_CHARS ? `${input.task.slice(0, LOGGED_TASK_CHARS - 3)}...` : input.task,
		answers:
			answers &&
			Object.fromEntries(Object.entries(answers).map(([id, answer]) => [id, answer?.score ?? answer?.probability])),
		model: input.model,
		thinking: input.thinking,
		note: input.note,
	};
}

export function parseModelRef(ref: string): { provider: string; id: string } | undefined {
	const slash = ref.indexOf("/");
	if (slash <= 0 || slash === ref.length - 1) return undefined;
	return { provider: ref.slice(0, slash), id: ref.slice(slash + 1) };
}
