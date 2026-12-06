import assert from "node:assert/strict";
import { test } from "node:test";
import { watchGitDiff } from "../src/git-diff.ts";

test("watchGitDiff queues concurrent refresh and backs off exponentially when diff is unchanged", () => {
	let branch = "main";
	const updates: string[] = [];
	const scheduled: { delay: number; fn: () => void; cleared: boolean }[] = [];
	const pendingRuns: ((error: Error | null, stdout: string) => void)[] = [];
	let now = 0;

	const watcher = watchGitDiff(
		"/repo",
		() => branch,
		(diff) => updates.push(diff),
		{
			runGit(_cwd, _args, _signal, cb) {
				pendingRuns.push(cb);
			},
			schedule(fn, delay) {
				const entry = { delay, fn, cleared: false };
				scheduled.push(entry);
				return entry as unknown as ReturnType<typeof setTimeout>;
			},
			cancel(handle) {
				(handle as unknown as { cleared: boolean }).cleared = true;
			},
			now: () => now,
		},
	);

	// Trigger initial refresh while it stays running, then call refresh() again (e.g. agent_settled).
	watcher.refresh();
	assert.equal(pendingRuns.length, 1);
	watcher.refresh();
	assert.equal(pendingRuns.length, 1, "still waiting on in-flight git");

	// First run finishes with unchanged empty diff -> queued pending refresh must run immediately!
	pendingRuns.shift()!(null, "");
	assert.equal(pendingRuns.length, 1, "queued refresh must trigger immediately after in-flight finishes");

	// Queued run finishes with diff "+3 -1" (changed) -> delay should be MIN_REFRESH_MS (1000ms)
	pendingRuns.shift()!(null, " 1 file changed, 3 insertions(+), 1 deletion(-)\n");
	assert.deepEqual(updates, ["", "+3 −1"]);
	assert.equal(scheduled.at(-1)?.delay, 1000);

	// Next poll fires with unchanged diff -> backs off to 2000ms -> 4000ms -> 8000ms (capped)
	scheduled.at(-1)!.fn();
	pendingRuns.shift()!(null, " 1 file changed, 3 insertions(+), 1 deletion(-)\n");
	assert.equal(scheduled.at(-1)?.delay, 2000);

	scheduled.at(-1)!.fn();
	pendingRuns.shift()!(null, " 1 file changed, 3 insertions(+), 1 deletion(-)\n");
	assert.equal(scheduled.at(-1)?.delay, 4000);

	scheduled.at(-1)!.fn();
	pendingRuns.shift()!(null, " 1 file changed, 3 insertions(+), 1 deletion(-)\n");
	assert.equal(scheduled.at(-1)?.delay, 8000);

	scheduled.at(-1)!.fn();
	pendingRuns.shift()!(null, " 1 file changed, 3 insertions(+), 1 deletion(-)\n");
	assert.equal(scheduled.at(-1)?.delay, 8000, "idle backoff should cap at 8000ms");

	// Explicit refresh() resets idle backoff to 1000ms
	watcher.refresh();
	pendingRuns.shift()!(null, " 1 file changed, 3 insertions(+), 1 deletion(-)\n");
	assert.equal(scheduled.at(-1)?.delay, 1000, "explicit refresh resets backoff");

	watcher.dispose();
});

test("watchGitDiff discards stale branch diff when branch changes mid-scan and new scan fails", () => {
	let branch = "old-branch";
	const updates: string[] = [];
	const pendingRuns: ((error: Error | null, stdout: string) => void)[] = [];

	const watcher = watchGitDiff(
		"/repo",
		() => branch,
		(diff) => updates.push(diff),
		{
			runGit(_cwd, _args, _signal, cb) {
				pendingRuns.push(cb);
			},
			schedule() {
				return { unref() {} } as unknown as ReturnType<typeof setTimeout>;
			},
			cancel() {},
			now: () => 0,
		},
	);

	watcher.refresh();
	assert.equal(pendingRuns.length, 1);

	branch = "new-branch";
	watcher.refresh();
	// Old scan returns +12 -3 after branch already switched
	pendingRuns.shift()!(null, " 1 file changed, 12 insertions(+), 3 deletions(-)\n");
	assert.deepEqual(updates, [], "must not emit old-branch diff under new branch");
	assert.equal(pendingRuns.length, 1, "new-branch scan should be queued immediately");

	// New scan fails -> stale old-branch diff must still never appear
	pendingRuns.shift()!(new Error("git failed"), "");
	assert.deepEqual(updates, []);

	watcher.dispose();
});

test("watchGitDiff discards stale diff across A -> B -> A branch switch cycle", () => {
	let branch = "main";
	const updates: string[] = [];
	const pendingRuns: ((error: Error | null, stdout: string) => void)[] = [];

	const watcher = watchGitDiff(
		"/repo",
		() => branch,
		(diff) => updates.push(diff),
		{
			runGit(_cwd, _args, _signal, cb) {
				pendingRuns.push(cb);
			},
			schedule() {
				return { unref() {} } as unknown as ReturnType<typeof setTimeout>;
			},
			cancel() {},
			now: () => 0,
		},
	);

	watcher.refresh();
	assert.equal(pendingRuns.length, 1);

	// Switch main -> tmp -> main while the first main scan is still running
	branch = "tmp";
	watcher.refresh();
	branch = "main";
	watcher.refresh();

	// Resolve delayed first scan with +12 -0 -> must be discarded because branch switched away and back
	pendingRuns.shift()!(null, " 1 file changed, 12 insertions(+)\n");
	assert.deepEqual(updates, [], "stale diff across A->B->A cycle must be discarded");
	assert.equal(pendingRuns.length, 1, "rescan on current branch must run immediately");

	// Even if rescan fails, old +12 -0 must never appear
	pendingRuns.shift()!(new Error("git failed"), "");
	assert.deepEqual(updates, []);

	// Next successful scan updates normally
	watcher.refresh();
	pendingRuns.shift()!(null, "");
	assert.deepEqual(updates, [""]);

	watcher.dispose();
});
