import { randomUUID } from "node:crypto";
import { appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { StringEnum } from "@earendil-works/pi-ai";
import {
	CONFIG_DIR_NAME,
	getAgentDir,
	type AgentToolUpdateCallback,
	type ExtensionAPI,
	type ExtensionContext,
	type Theme,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { pendingRuns, trackRun, waitForRuns, type BackgroundRun, type Outcome, type Runs } from "./background.ts";
import { describeAgents, loadAgents, type AgentDefinition, type AgentDirectory } from "./agents.ts";
import { captureTail, closeTab, openTab, waitForExit, type RexTab } from "./rex.ts";
import {
	DEFAULT_MODE,
	MODES,
	isMode,
	loadRoutingConfig,
	needsRouting,
	parseModelRef,
	planModel,
	decisionRecord,
	routingContext,
	selectRoute,
	type ClassifierOutcome,
	type Mode,
	type RoutingConfig,
	type Selection,
} from "./routing.ts";
import {
	SUBAGENT_FLAG,
	TOOL_NAME,
	buildPiArgs,
	createRun,
	describeToolCall,
	finalResult,
	planSpawn,
	readActivity,
	readConfig,
	readResult,
	writeActivity,
	writeResult,
	type RunConfig,
	type SubagentResult,
} from "./run.ts";

const POLL_MS = 500;
const WAIT_TOOL_NAME = "rex_subagent_wait";
const RESULT_MESSAGE = "rex-subagent-result";

const CHILD_PROMPT = `You are a subagent started by another pi session (the parent agent) in its own Rex tab.
- Work autonomously on the task in the first user message. The user may watch this tab, but do not wait for them unless you are truly blocked.
- Your final assistant message is returned verbatim to the parent agent as a tool result. Make it a self-contained report: what you did, key findings, files changed, and anything left unresolved.`;

interface SubagentDetails {
	label: string;
	agent?: string;
	status: "running" | "background" | "done" | "error";
	runDir: string;
	elapsedMs: number;
	keepOpen: boolean;
	model?: string;
	thinking?: string;
	routing?: string;
	activity?: string;
	windowId?: string;
	sessionFile?: string;
}

function agentDirectories(ctx: ExtensionContext): AgentDirectory[] {
	const directories: AgentDirectory[] = [{ path: join(getAgentDir(), "agents"), scope: "user" }];
	if (ctx.isProjectTrusted()) directories.push({ path: join(ctx.cwd, CONFIG_DIR_NAME, "agents"), scope: "project" });
	return directories;
}

const MODE_FLAG = "subagent-mode";
const DECISION_LOG = "rex-subagent-decisions.jsonl";
const MODE_ENTRY = "rex-subagent-mode";

function initialMode(flag: unknown, ctx: ExtensionContext, config: RunConfig | undefined): Mode {
	if (isMode(flag)) return flag;
	const saved = ctx.sessionManager
		.getBranch()
		.findLast((entry) => entry.type === "custom" && entry.customType === MODE_ENTRY) as { data?: { mode?: unknown } } | undefined;
	if (isMode(saved?.data?.mode)) return saved.data.mode;
	if (isMode(config?.mode)) return config.mode;
	return loadRoutingConfig(join(getAgentDir(), "rex-subagent.json")).defaultMode;
}

async function pickClassifier(ctx: ExtensionContext, preferred: string | undefined) {
	const available = await ctx.modelRegistry.getAvailableOfType("classifier");
	const ref = preferred ? parseModelRef(preferred) : undefined;
	return (ref && available.find((m) => m.provider === ref.provider && m.id === ref.id)) ?? available[0];
}

async function sizeTask(
	ctx: ExtensionContext,
	config: RoutingConfig,
	mode: Mode,
	task: string,
	agent: AgentDefinition | undefined,
	signal: AbortSignal | undefined,
): Promise<{ selection?: Selection; failure?: string; result?: ClassifierOutcome }> {
	try {
		const classifier = await pickClassifier(ctx, config.classifier);
		if (!classifier) return { failure: "no classifier available" };
		const timeout = AbortSignal.timeout(config.timeoutMs);
		const context = routingContext(task, agent, config) as Parameters<typeof ctx.modelRegistry.classify>[1];
		const result = await ctx.modelRegistry.classify(classifier, context, {
			signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
		});
		const selection = selectRoute(result, config, mode);
		return selection
			? { selection, result }
			: { failure: `classifier gave no usable answer${result.errorMessage ? `: ${result.errorMessage}` : ""}`, result };
	} catch (error) {
		return { failure: `classifier failed: ${error instanceof Error ? error.message : String(error)}` };
	}
}

const availableModels = (ctx: ExtensionContext) =>
	ctx.modelRegistry.getAvailable().map((model) => ({ provider: model.provider, id: model.id }));

function buildParameters(agents: AgentDefinition[]) {
	const agentParam = agents.length
		? {
				agent: Type.Optional(
					StringEnum(agents.map((agent) => agent.name) as [string, ...string[]], {
						description: "Agent type. Its model, thinking, tools and instructions become defaults.",
					}),
				),
			}
		: {};
	return Type.Object({
		task: Type.String({
			description: "Complete, self-contained instructions. The subagent cannot see this conversation.",
		}),
		...agentParam,
		name: Type.Optional(Type.String({ description: "Short tab label, e.g. 'auth-scout'" })),
		cwd: Type.Optional(Type.String({ description: "Working directory (default: current cwd)" })),
		model: Type.Optional(
			Type.String({
				description:
					"Model, or a family like anthropic/claude-opus-* for its newest version. Omit to let a classifier pick one from the task's size and difficulty within the session's subagent mode (falls back to the agent's model, then the current model)",
			}),
		),
		thinking: Type.Optional(
			StringEnum(["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const, {
				description:
					"Thinking level. Omit to let a classifier pick one from the task's difficulty (falls back to the agent's level, then the current level)",
			}),
		),
		tools: Type.Optional(
			Type.Array(Type.String(), { description: "Tool allowlist; overrides the agent's tools, e.g. ['read','bash']" }),
		),
		keep_open: Type.Optional(
			Type.Boolean({ description: "Leave the subagent running in its tab after it reports (default: agent's auto-exit)" }),
		),
		background: Type.Optional(
			Type.Boolean({
				description: `Return right after spawning instead of waiting. The report arrives later as a message; call ${WAIT_TOOL_NAME} to block on it (default: false)`,
			}),
		),
	});
}

const waitParameters = Type.Object({
	names: Type.Optional(
		Type.Array(Type.String(), {
			description: "Labels of background subagents to wait for (default: every one that has not reported yet)",
		}),
	),
	any: Type.Optional(Type.Boolean({ description: "Return as soon as one of them finishes (default: wait for all)" })),
	timeout_seconds: Type.Optional(
		Type.Number({ description: "Stop waiting after this many seconds and list the ones still running; 0 checks status" }),
	),
});

function buildDescription(agents: AgentDefinition[]) {
	const base =
		`Spawn a pi subagent in a new Rex tab to work on a self-contained task with its own context window. Blocks until the subagent finishes and returns its final report. Issue several calls in one message to run subagents in parallel, each in its own tab. With background: true it returns immediately; the report is delivered as a message when the subagent finishes, and ${WAIT_TOOL_NAME} blocks until it does.`;
	if (!agents.length) return base;
	return `${base}\n\nAgent types (pass as \`agent\`; omit for a general-purpose subagent with the current model):\n${describeAgents(agents)}`;
}

function formatElapsed(ms: number) {
	const seconds = Math.round(ms / 1000);
	return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m${seconds % 60}s`;
}

async function awaitResult(
	pi: ExtensionAPI,
	tab: RexTab,
	runDir: string,
	signal: AbortSignal | undefined,
	onTick: (activity: string | undefined) => void,
): Promise<SubagentResult | undefined> {
	const watcher = new AbortController();
	let exited = false;
	const markExited = () => {
		exited = true;
	};
	waitForExit(pi.exec, tab, watcher.signal).then(markExited, markExited);
	try {
		while (true) {
			const result = readResult(runDir);
			if (result) return result;
			if (exited) {
				await sleep(POLL_MS, undefined, { signal });
				return readResult(runDir);
			}
			onTick(readActivity(runDir));
			await sleep(POLL_MS, undefined, { signal });
		}
	} finally {
		watcher.abort();
	}
}

interface Spawned {
	label: string;
	tab: RexTab;
	runDir: string;
	keepOpen: boolean;
	model?: string;
	thinking?: string;
	routing?: string;
	details: (patch: Partial<SubagentDetails>) => SubagentDetails;
}

type SpawnParams = { task: string; agent?: string; cwd?: string; background?: boolean } & Parameters<typeof planSpawn>[0];
type Report = Outcome<SubagentDetails>;

async function spawnSubagent(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	params: SpawnParams,
	mode: Mode,
	taken: (label: string) => boolean,
	signal: AbortSignal | undefined,
	onUpdate: AgentToolUpdateCallback<SubagentDetails | undefined> | undefined,
): Promise<Spawned> {
	const session = process.env.REX_SESSION ?? process.env.REX_BLOCK;
	if (!session) throw new Error("neither REX_SESSION nor REX_BLOCK is set; pi must run inside a Rex terminal");

	const available = loadAgents(agentDirectories(ctx));
	const agent = params.agent ? available.find((candidate) => candidate.name === params.agent) : undefined;
	if (params.agent && !agent) {
		throw new Error(`Unknown agent "${params.agent}". Available: ${available.map((a) => a.name).join(", ") || "(none)"}`);
	}

	const routingConfig = loadRoutingConfig(join(getAgentDir(), "rex-subagent.json"));
	const parentModel = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined;
	let sized: Awaited<ReturnType<typeof sizeTask>> = {};
	if (routingConfig.enabled && needsRouting(params)) {
		onUpdate?.({ content: [{ type: "text", text: `sizing task (${mode})…` }], details: undefined });
		sized = await sizeTask(ctx, routingConfig, mode, params.task, agent, signal);
		if (signal?.aborted) throw new Error("Subagent cancelled before it started");
	}
	const modelPlan = planModel({
		request: params,
		agentModel: agent?.model,
		parentModel,
		mode,
		config: routingConfig,
		catalog: availableModels(ctx),
		selection: sized.selection,
		failure: sized.failure,
	});
	const routing = modelPlan.note;

	const id = randomUUID().slice(0, 8);
	const plan = planSpawn(
		{ ...params, ...modelPlan.request },
		agent && { ...agent, model: modelPlan.agentModel },
		{ model: parentModel, thinking: pi.getThinkingLevel() },
		id.slice(0, 4),
	);
	const label = taken(plan.label) ? `${plan.label}-${id.slice(0, 4)}` : plan.label;
	const { keepOpen } = plan.config;
	const runDir = join(tmpdir(), "pi-rex-subagents", `${label}-${id}`);
	const started = Date.now();
	createRun(runDir, { ...plan.config, mode });
	if (routingConfig.log) {
		const record = decisionRecord({
			time: new Date(),
			cwd: ctx.cwd,
			mode,
			agent: agent?.name,
			task: params.task,
			result: sized.result,
			model: plan.model,
			thinking: plan.thinking,
			note: routing,
		});
		try {
			appendFileSync(join(getAgentDir(), DECISION_LOG), `${JSON.stringify(record)}\n`);
		} catch {}
	}

	const command = [
		"pi",
		...buildPiArgs({ runDir, label, task: params.task, model: plan.model, thinking: plan.thinking, tools: plan.tools }),
	];
	const tab = await openTab(pi.exec, {
		session,
		label,
		cwd: params.cwd ? resolve(ctx.cwd, params.cwd) : ctx.cwd,
		command,
		signal,
	});

	return {
		label,
		tab,
		runDir,
		keepOpen,
		model: plan.model,
		thinking: plan.thinking,
		routing,
		details: (patch) => ({
			label,
			agent: agent?.name,
			status: "running",
			runDir,
			keepOpen,
			model: plan.model,
			thinking: plan.thinking,
			routing,
			elapsedMs: Date.now() - started,
			windowId: tab.windowId,
			...patch,
		}),
	};
}

function progressLine(spawned: Spawned, elapsedMs: number, activity: string | undefined) {
	const model = [spawned.model?.split("/").pop(), spawned.thinking].filter(Boolean).join(":");
	return `${spawned.label}${model ? ` (${model})` : ""} running ${formatElapsed(elapsedMs)}${activity ? ` · ${activity}` : ""}`;
}

async function collectReport(
	pi: ExtensionAPI,
	spawned: Spawned,
	signal: AbortSignal | undefined,
	onTick: (activity: string | undefined) => void,
): Promise<Report> {
	const result = await awaitResult(pi, spawned.tab, spawned.runDir, signal, onTick);
	if (!result) {
		const tail = await captureTail(pi.exec, spawned.tab).catch(() => "");
		return {
			text: `Subagent ${spawned.label} exited without reporting a result.${tail ? `\n\nLast terminal output:\n${tail}` : ""}`,
			details: spawned.details({ status: "error" }),
			isError: true,
		};
	}
	const modelInfo = [spawned.model, spawned.thinking].filter(Boolean).join(":");
	const trailer = `\n\n[subagent ${spawned.label}${spawned.keepOpen ? " (tab left open)" : ""} · ${modelInfo || "default model"}${spawned.routing ? ` (${spawned.routing})` : ""} · session ${result.sessionFile ?? "n/a"}]`;
	const body = result.status === "error" ? `Subagent failed: ${result.error}\n\n${result.output}` : result.output;
	return {
		text: `${body.trim() || "(no output)"}${trailer}`,
		details: spawned.details({ status: result.status, sessionFile: result.sessionFile }),
		isError: result.status === "error",
	};
}

function renderReport(body: string, info: SubagentDetails, expanded: boolean, theme: Theme, expandHint: string) {
	if (info.status === "running" || info.status === "background") {
		const where = info.status === "background" ? "started in background" : "running";
		return theme.fg("accent", `↗ ${info.label} ${where}`) + theme.fg("dim", ` · ${formatElapsed(info.elapsedMs)}`);
	}
	const lines = body.split("\n");
	const shown = expanded ? lines : lines.slice(0, 8);
	const modelInfo = [info.model?.split("/").pop(), info.thinking].filter(Boolean).join(":");
	const summary = [info.label, modelInfo, info.routing && `(${info.routing})`, formatElapsed(info.elapsedMs)]
		.filter(Boolean)
		.join(" · ");
	const header = info.status === "done" ? theme.fg("success", `✓ ${summary}`) : theme.fg("error", `✗ ${summary}`);
	const more =
		!expanded && lines.length > shown.length
			? `\n${theme.fg("dim", `… ${lines.length - shown.length} more lines (${expandHint})`)}`
			: "";
	return `${header}\n${shown.join("\n")}${more}`;
}

interface Background {
	runs: Runs<SubagentDetails>;
	stop: AbortController;
	deliver: (run: BackgroundRun<SubagentDetails>) => void;
	changed: () => void;
}

function describeRunning(runs: BackgroundRun<SubagentDetails>[]) {
	return runs
		.map((run) => `- ${run.label}: running ${formatElapsed(Date.now() - run.startedAt)}${run.activity ? ` · ${run.activity}` : ""}`)
		.join("\n");
}

function registerTool(pi: ExtensionAPI, agents: AgentDefinition[], getMode: () => Mode, bg: Background) {
	pi.registerTool({
		name: TOOL_NAME,
		label: "Rex Subagent",
		description: buildDescription(agents),
		promptSnippet: "Delegate a self-contained task to a pi subagent running in its own Rex tab",
		promptGuidelines: [
			"Use rex_subagent for independent, well-scoped tasks (research, scouting, planning, review, isolated changes) that benefit from a fresh context; issue several rex_subagent calls in one message to parallelize.",
			"Pick the rex_subagent agent type whose description best fits the task; omit it only when none fits.",
			"rex_subagent tasks must include all context the subagent needs, because it cannot see this conversation.",
			"Do not let parallel rex_subagent calls edit the same files.",
			`Use rex_subagent with background: true when you have other work to do meanwhile; its report arrives as a message later. Call ${WAIT_TOOL_NAME} when you need a background report before continuing, instead of polling or sleeping.`,
		],
		parameters: buildParameters(agents),

		async execute(_toolCallId, rawParams, signal, onUpdate, ctx: ExtensionContext) {
			const params = rawParams as SpawnParams;
			const spawned = await spawnSubagent(pi, ctx, params, getMode(), (label) => bg.runs.has(label), signal, onUpdate);

			if (params.background) {
				const stop = bg.stop.signal;
				let activity: string | undefined;
				const work = collectReport(pi, spawned, stop, (latest) => {
					activity = latest;
					const tracked = bg.runs.get(spawned.label);
					if (tracked) tracked.activity = latest;
				}).catch((error): Report | undefined =>
					stop.aborted
						? undefined
						: {
								text: `Lost track of subagent ${spawned.label}: ${error instanceof Error ? error.message : String(error)}. Its tab may still be running; run dir ${spawned.runDir}`,
								details: spawned.details({ status: "error" }),
								isError: true,
							},
				);
				const run = trackRun(
					bg.runs,
					spawned.label,
					work,
					(finished) => {
						bg.deliver(finished);
						bg.changed();
					},
				);
				run.activity = activity;
				run.done.finally(bg.changed);
				bg.changed();
				return {
					content: [
						{
							type: "text",
							text: `Started subagent ${spawned.label} in the background. Its report will arrive as a message when it finishes; call ${WAIT_TOOL_NAME} with names ["${spawned.label}"] to block on it.`,
						},
					],
					details: spawned.details({ status: "background" }),
				};
			}

			let lastText = "";
			const tick = (activity: string | undefined) => {
				const update = spawned.details({ activity });
				const text = progressLine(spawned, update.elapsedMs, activity);
				if (text === lastText) return;
				lastText = text;
				onUpdate?.({ content: [{ type: "text", text }], details: update });
			};

			try {
				const report = await collectReport(pi, spawned, signal, tick);
				return { content: [{ type: "text", text: report.text }], details: report.details, isError: report.isError };
			} catch (error) {
				if (!signal?.aborted) throw error;
				await closeTab(pi.exec, spawned.tab).catch(() => {});
				throw new Error(`Subagent ${spawned.label} cancelled; its tab was closed`);
			}
		},

		renderCall(args, theme, context) {
			const text = (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
			const input = args as { task?: string; agent?: string; name?: string; background?: boolean };
			const label = [input.agent, input.name].filter(Boolean).join(" ");
			const task = (input.task ?? "").split("\n")[0];
			text.setText(
				theme.fg("toolTitle", theme.bold("rex_subagent ")) +
					theme.fg("accent", label ? `${label} ` : "") +
					(input.background ? theme.fg("muted", "[bg] ") : "") +
					theme.fg("dim", task.length > 100 ? `${task.slice(0, 97)}...` : task),
			);
			return text;
		},

		renderResult(result, { expanded, isPartial }, theme, context) {
			const text = (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
			const info = result.details as SubagentDetails | undefined;
			const body = result.content.find((part) => part.type === "text")?.text ?? "";
			if (isPartial || !info) {
				text.setText(theme.fg("warning", `⏳ ${body}`));
				return text;
			}
			text.setText(renderReport(body, info, expanded, theme, context.keyHint("app.tools.expand", "to expand")));
			return text;
		},
	});

	pi.registerTool({
		name: WAIT_TOOL_NAME,
		label: "Wait for Rex Subagents",
		description:
			"Block until background rex_subagent runs finish and return their reports. Defaults to every background subagent that has not reported yet. Reports returned here are not delivered again as messages.",
		promptSnippet: "Wait for background rex_subagent runs and collect their reports",
		parameters: waitParameters,

		async execute(_toolCallId, rawParams, signal, onUpdate) {
			const params = rawParams as { names?: string[]; any?: boolean; timeout_seconds?: number };
			const names = params.names?.length ? params.names : undefined;
			const targets = names ? names.flatMap((name) => bg.runs.get(name) ?? []) : pendingRuns(bg.runs);
			const progress = setInterval(() => {
				const running = targets.filter((run) => !run.outcome);
				onUpdate?.({
					content: [{ type: "text", text: `waiting on ${running.map((run) => run.label).join(", ")}` }],
					details: undefined,
				});
			}, 1000);
			let waited: Awaited<ReturnType<typeof waitForRuns<SubagentDetails>>>;
			try {
				waited = await waitForRuns(
					bg.runs,
					names,
					{
						any: params.any,
						timeoutMs: params.timeout_seconds === undefined ? undefined : Math.max(0, params.timeout_seconds) * 1000,
						signal,
					},
					bg.deliver,
				);
			} finally {
				clearInterval(progress);
				bg.changed();
			}

			const sections = waited.finished.map(
				(run) => `## ${run.label}${run.outcome?.isError ? " (failed)" : ""}\n\n${run.outcome?.text ?? ""}`,
			);
			if (waited.running.length) sections.push(`Still running:\n${describeRunning(waited.running)}`);
			if (waited.unknown.length) sections.push(`Unknown subagents: ${waited.unknown.join(", ")}`);
			if (!sections.length) sections.push("No background subagents are pending.");
			return {
				content: [{ type: "text", text: sections.join("\n\n") }],
				details: undefined,
				isError: waited.unknown.length > 0 && !waited.finished.length && !waited.running.length,
			};
		},

		renderCall(args, theme) {
			const input = args as { names?: string[]; any?: boolean };
			const target = input.names?.length ? input.names.join(", ") : "all pending";
			return new Text(
				theme.fg("toolTitle", theme.bold(`${WAIT_TOOL_NAME} `)) +
					theme.fg("accent", target) +
					(input.any ? theme.fg("dim", " (any)") : ""),
				0,
				0,
			);
		},
	});
}

export default function rexSubagentExtension(pi: ExtensionAPI) {
	let runDir: string | undefined;
	let config: RunConfig | undefined;
	let reported = false;
	let mode: Mode = DEFAULT_MODE;
	let toolRegistered = false;
	let statusCtx: ExtensionContext | undefined;

	const showMode = (ctx: ExtensionContext | undefined = statusCtx) => {
		if (!ctx || !toolRegistered) return;
		const running = [...bg.runs.values()].filter((run) => !run.outcome).length;
		ctx.ui.setStatus("rex-subagent", ctx.ui.theme.fg("dim", `subagents: ${mode}${running ? ` · ${running} running` : ""}`));
	};

	const bg: Background = {
		runs: new Map(),
		stop: new AbortController(),
		deliver: (run) => {
			const outcome = run.outcome;
			if (!outcome) return;
			pi.sendMessage(
				{
					customType: RESULT_MESSAGE,
					content: `Background subagent ${run.label} ${outcome.isError ? "failed" : "finished"}:\n\n${outcome.text}`,
					display: true,
					details: outcome.details,
				},
				{ deliverAs: "steer", triggerTurn: true },
			);
		},
		changed: () => showMode(),
	};

	pi.registerMessageRenderer<SubagentDetails>(RESULT_MESSAGE, (message, options, theme) => {
		const body = typeof message.content === "string" ? message.content.replace(/^.*\n\n/, "") : "";
		if (!message.details) return new Text(body, options.outputPad, 0);
		const header = theme.fg("muted", "background report\n");
		return new Text(
			header + renderReport(body, message.details, options.expanded, theme, options.keyHint("app.tools.expand", "to expand")),
			options.outputPad,
			0,
		);
	});

	pi.registerFlag(SUBAGENT_FLAG, {
		description: "Internal: run as a rex_subagent child reporting to this run directory",
		type: "string",
	});
	pi.registerFlag(MODE_FLAG, {
		description: `Which models rex_subagent may pick: ${MODES.join(", ")} (default: ${DEFAULT_MODE})`,
		type: "string",
	});

	pi.registerCommand("subagent-mode", {
		description: `Choose which models rex_subagent may pick (${MODES.join(", ")})`,
		getArgumentCompletions: (prefix: string) => {
			const items = MODES.filter((m) => m.startsWith(prefix.trim())).map((m) => ({ value: m, label: m }));
			return items.length ? items : null;
		},
		handler: async (args, ctx) => {
			let next: string | undefined = args.trim() || undefined;
			if (!next && ctx.hasUI) next = await ctx.ui.select(`Subagent models (current: ${mode})`, [...MODES]);
			if (!next) {
				ctx.ui.notify(`Subagent mode: ${mode}`, "info");
				return;
			}
			if (!isMode(next)) {
				ctx.ui.notify(`Unknown mode "${next}". Use one of: ${MODES.join(", ")}`, "error");
				return;
			}
			mode = next;
			pi.appendEntry(MODE_ENTRY, { mode });
			showMode(ctx);
			ctx.ui.notify(`Subagent mode: ${mode}`, "info");
		},
	});

	pi.on("session_start", (_event, ctx) => {
		const flag = pi.getFlag(SUBAGENT_FLAG);
		runDir = typeof flag === "string" && flag ? flag : undefined;
		config = runDir ? readConfig(runDir) : undefined;
		reported = false;
		statusCtx = ctx;
		bg.stop.abort();
		bg.stop = new AbortController();
		bg.runs.clear();
		mode = initialMode(pi.getFlag(MODE_FLAG), ctx, config);
		toolRegistered = !!(process.env.REX_SESSION || process.env.REX_BLOCK) && (!config || config.spawning);
		if (toolRegistered) registerTool(pi, loadAgents(agentDirectories(ctx)), () => mode, bg);
		showMode(ctx);
	});

	pi.on("session_shutdown", () => {
		bg.stop.abort();
		statusCtx = undefined;
	});

	pi.on("before_agent_start", (event) => {
		if (!config) return;
		const options = event.systemPromptOptions;
		options.sections.subagent = CHILD_PROMPT;
		if (!config.agent?.prompt) return;
		if (config.agent.promptMode === "replace") options.customPrompt = config.agent.prompt;
		else options.sections.agent = config.agent.prompt;
	});

	pi.on("tool_execution_start", (event) => {
		if (runDir && !reported) writeActivity(runDir, describeToolCall(event.toolName, event.args));
	});

	pi.on("agent_settled", (event, ctx) => {
		if (!runDir || !config || reported || event.aborted) return;
		if (pendingRuns(bg.runs).length) return;
		reported = true;
		const entries = ctx.sessionManager.getBranch() as Parameters<typeof finalResult>[0];
		writeResult(runDir, finalResult(entries, ctx.sessionManager.getSessionFile()));
		if (!config.keepOpen) ctx.shutdown();
	});
}
