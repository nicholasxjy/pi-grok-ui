import { execFile } from "node:child_process";

const MIN_REFRESH_MS = 1_000;
const MAX_IDLE_MS = 8_000;
const RETRY_MS = 5_000;
const DIFF_ARGS = [
	"--no-optional-locks", "diff", "--shortstat", "--no-color", "--no-ext-diff", "--no-textconv", "--no-relative", "HEAD", "--",
];

export interface GitDiffDeps {
	isVisible?: () => boolean;
	runGit?: (
		cwd: string,
		args: readonly string[],
		signal: AbortSignal,
		callback: (error: Error | null, stdout: string) => void,
	) => void;
	schedule?: (fn: () => void, delay: number) => ReturnType<typeof setTimeout>;
	cancel?: (timer: ReturnType<typeof setTimeout>) => void;
	now?: () => number;
}

export function watchGitDiff(cwd: string, branch: () => string, update: (diff: string) => void, deps?: GitDiffDeps) {
	const controller = new AbortController();
	const options = { cwd, env: { ...process.env, LC_ALL: "C" }, signal: controller.signal, timeout: 30_000, windowsHide: true };
	const runGit = deps?.runGit ?? ((dir, args, _signal, cb) => {
		execFile("git", args, { ...options, cwd: dir }, (error, stdout) => cb(error, stdout));
	});
	const schedule = deps?.schedule ?? ((fn, delay) => {
		const handle = setTimeout(fn, delay);
		handle.unref?.();
		return handle;
	});
	const cancel = deps?.cancel ?? clearTimeout;
	const now = deps?.now ?? (() => performance.now());

	let timer: ReturnType<typeof setTimeout> | undefined;
	let running = false;
	let pending = false;
	let idleMs = MIN_REFRESH_MS;
	let lastDiff: string | undefined;
	let observedBranch = branch();
	let branchEpoch = 0;

	function syncBranch(): string {
		const current = branch();
		if (current !== observedBranch) {
			observedBranch = current;
			branchEpoch++;
		}
		return current;
	}

	function run(fromTimer = false) {
		syncBranch();
		if (!fromTimer) idleMs = MIN_REFRESH_MS;
		if (controller.signal.aborted) return;
		if (running) {
			if (!fromTimer) pending = true;
			return;
		}
		if (timer !== undefined) {
			cancel(timer);
			timer = undefined;
		}
		const startBranch = syncBranch();
		const startEpoch = branchEpoch;
		if (!startBranch) return;
		if (deps?.isVisible && !deps.isVisible()) {
			// The regular-mode Git row can scroll back into view without a branch change.
			timer = schedule(() => run(true), MIN_REFRESH_MS);
			return;
		}
		running = true;
		const started = now();
		runGit(cwd, DIFF_ARGS, controller.signal, (error, stdout) => {
			running = false;
			if (controller.signal.aborted) return;
			const currentBranch = syncBranch();
			const branchChanged = currentBranch !== startBranch || branchEpoch !== startEpoch;
			if (branchChanged) {
				pending = false;
				lastDiff = undefined;
				run();
				return;
			}
			const hasPending = pending;
			pending = false;
			if (error) {
				if (hasPending) {
					run();
					return;
				}
				const delay = Math.max(RETRY_MS, now() - started);
				timer = schedule(() => run(true), delay);
				return;
			}
			// --shortstat has bounded output even when thousands of paths have changed.
			const added = Number(stdout.match(/(\d+) insertions?\(\+\)/)?.[1] ?? 0);
			const removed = Number(stdout.match(/(\d+) deletions?\(-\)/)?.[1] ?? 0);
			const nextDiff = added || removed ? `+${added} −${removed}` : "";
			if (nextDiff !== lastDiff) {
				lastDiff = nextDiff;
				idleMs = MIN_REFRESH_MS;
			} else if (fromTimer && !hasPending) {
				idleMs = Math.min(MAX_IDLE_MS, idleMs * 2);
			}
			update(nextDiff);
			if (hasPending) {
				run();
				return;
			}
			// Give slow worktrees at least as much idle time as their last scan took.
			const delay = Math.max(idleMs, now() - started);
			timer = schedule(() => run(true), delay);
		});
	}

	return {
		refresh() {
			run(false);
		},
		dispose() {
			if (timer !== undefined) {
				cancel(timer);
				timer = undefined;
			}
			pending = false;
			controller.abort();
		},
	};
}
