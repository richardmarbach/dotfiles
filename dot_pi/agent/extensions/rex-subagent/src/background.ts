export interface Outcome<D = unknown> {
	text: string;
	isError: boolean;
	details: D;
}

export interface BackgroundRun<D = unknown> {
	label: string;
	startedAt: number;
	activity?: string;
	outcome?: Outcome<D>;
	reported: boolean;
	waiters: number;
	done: Promise<Outcome<D> | undefined>;
}

export type Runs<D = unknown> = Map<string, BackgroundRun<D>>;

export function trackRun<D>(
	runs: Runs<D>,
	label: string,
	work: Promise<Outcome<D> | undefined>,
	deliver: (run: BackgroundRun<D>) => void,
	now = Date.now(),
): BackgroundRun<D> {
	const run: BackgroundRun<D> = { label, startedAt: now, reported: false, waiters: 0, done: Promise.resolve(undefined) };
	run.done = work.then(
		(outcome) => {
			run.outcome = outcome;
			if (outcome && run.waiters === 0) {
				run.reported = true;
				deliver(run);
			}
			if (!outcome) runs.delete(label);
			return outcome;
		},
		() => {
			runs.delete(label);
			return undefined;
		},
	);
	runs.set(label, run);
	return run;
}

export const pendingRuns = <D>(runs: Runs<D>) => [...runs.values()].filter((run) => !run.reported);

export interface WaitResult<D> {
	finished: BackgroundRun<D>[];
	running: BackgroundRun<D>[];
	unknown: string[];
}

export async function waitForRuns<D>(
	runs: Runs<D>,
	labels: string[] | undefined,
	options: { any?: boolean; timeoutMs?: number; signal?: AbortSignal },
	deliver: (run: BackgroundRun<D>) => void,
): Promise<WaitResult<D>> {
	const unknown = (labels ?? []).filter((label) => !runs.has(label));
	const targets = labels ? labels.flatMap((label) => runs.get(label) ?? []) : pendingRuns(runs);
	const waiting = targets.filter((run) => !run.outcome);
	for (const run of waiting) run.waiters++;

	let aborted = false;
	const stops: Promise<void>[] = [];
	const cleanups: (() => void)[] = [];
	if (options.timeoutMs !== undefined) {
		stops.push(
			new Promise((resolve) => {
				const timer = setTimeout(resolve, options.timeoutMs);
				cleanups.push(() => clearTimeout(timer));
			}),
		);
	}
	if (options.signal) {
		const signal = options.signal;
		stops.push(
			new Promise((resolve) => {
				const onAbort = () => {
					aborted = true;
					resolve();
				};
				if (signal.aborted) onAbort();
				signal.addEventListener("abort", onAbort, { once: true });
				cleanups.push(() => signal.removeEventListener("abort", onAbort));
			}),
		);
	}

	try {
		if (waiting.length) {
			const finished = waiting.map((run) => run.done.then(() => undefined));
			await Promise.race([options.any ? Promise.race(finished) : Promise.all(finished), ...stops]);
		}
	} finally {
		for (const cleanup of cleanups) cleanup();
		for (const run of waiting) run.waiters--;
	}

	const finished = targets.filter((run) => run.outcome);
	const running = targets.filter((run) => !run.outcome && runs.has(run.label));
	for (const run of finished) {
		if (run.reported) continue;
		if (aborted && run.waiters === 0) {
			run.reported = true;
			deliver(run);
		} else if (!aborted) {
			run.reported = true;
		}
	}
	if (aborted) throw new Error("Stopped waiting; background subagents keep running and report when they finish");
	return { finished, running, unknown };
}
