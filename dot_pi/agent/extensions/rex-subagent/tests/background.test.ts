import assert from "node:assert/strict";
import test from "node:test";
import { pendingRuns, trackRun, waitForRuns, type BackgroundRun, type Outcome, type Runs } from "../src/background.ts";

function deferred() {
	let resolve!: (outcome: Outcome<string> | undefined) => void;
	let reject!: (error: Error) => void;
	const promise = new Promise<Outcome<string> | undefined>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

const outcome = (text: string): Outcome<string> => ({ text, isError: false, details: text });

function setup() {
	const runs: Runs<string> = new Map();
	const delivered: string[] = [];
	const deliver = (run: BackgroundRun<string>) => delivered.push(run.label);
	return { runs, delivered, deliver };
}

test("an unawaited run delivers its report when it finishes", async () => {
	const { runs, delivered, deliver } = setup();
	const work = deferred();
	const run = trackRun(runs, "a", work.promise, deliver);
	assert.deepEqual(pendingRuns(runs), [run]);
	work.resolve(outcome("done"));
	await run.done;
	assert.deepEqual(delivered, ["a"]);
	assert.equal(run.reported, true);
	assert.deepEqual(pendingRuns(runs), []);
});

test("a waited run returns its report instead of delivering it", async () => {
	const { runs, delivered, deliver } = setup();
	const work = deferred();
	trackRun(runs, "a", work.promise, deliver);
	const waiting = waitForRuns(runs, undefined, {}, deliver);
	work.resolve(outcome("done"));
	const result = await waiting;
	assert.deepEqual(
		result.finished.map((run) => run.outcome?.text),
		["done"],
	);
	assert.deepEqual(delivered, []);
	assert.deepEqual(pendingRuns(runs), []);
});

test("any returns after the first run and leaves the rest to deliver themselves", async () => {
	const { runs, delivered, deliver } = setup();
	const first = deferred();
	const second = deferred();
	trackRun(runs, "a", first.promise, deliver);
	const slow = trackRun(runs, "b", second.promise, deliver);
	const waiting = waitForRuns(runs, ["a", "b"], { any: true }, deliver);
	first.resolve(outcome("a done"));
	const result = await waiting;
	assert.deepEqual(
		result.finished.map((run) => run.label),
		["a"],
	);
	assert.deepEqual(
		result.running.map((run) => run.label),
		["b"],
	);
	second.resolve(outcome("b done"));
	await slow.done;
	assert.deepEqual(delivered, ["b"]);
});

test("a timeout lists runs still going", async () => {
	const { runs, deliver } = setup();
	trackRun(runs, "a", deferred().promise, deliver);
	const result = await waitForRuns(runs, ["a", "missing"], { timeoutMs: 0 }, deliver);
	assert.deepEqual(result.finished, []);
	assert.deepEqual(
		result.running.map((run) => run.label),
		["a"],
	);
	assert.deepEqual(result.unknown, ["missing"]);
});

test("aborting a wait delivers reports that finished while waiting", async () => {
	const { runs, delivered, deliver } = setup();
	const work = deferred();
	const run = trackRun(runs, "a", work.promise, deliver);
	const controller = new AbortController();
	trackRun(runs, "b", deferred().promise, deliver);
	const waiting = waitForRuns(runs, ["a", "b"], { signal: controller.signal }, deliver);
	work.resolve(outcome("done"));
	await run.done;
	assert.deepEqual(delivered, []);
	controller.abort();
	await assert.rejects(waiting, /Stopped waiting/);
	assert.deepEqual(delivered, ["a"]);
});

test("a run whose watcher fails or is stopped is dropped", async () => {
	const { runs, delivered, deliver } = setup();
	const failed = deferred();
	const stopped = deferred();
	const a = trackRun(runs, "a", failed.promise, deliver);
	const b = trackRun(runs, "b", stopped.promise, deliver);
	failed.reject(new Error("boom"));
	stopped.resolve(undefined);
	await Promise.all([a.done, b.done]);
	assert.equal(runs.size, 0);
	assert.deepEqual(delivered, []);
});
