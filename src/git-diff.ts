import { execFile } from "node:child_process";

const REFRESH_MS = 1_000;
const RETRY_MS = 5_000;
const DIFF_ARGS = [
	"--no-optional-locks", "diff", "--shortstat", "--no-color", "--no-ext-diff", "--no-textconv", "--no-relative", "HEAD", "--",
];

export function watchGitDiff(cwd: string, branch: () => string, update: (diff: string) => void) {
	const controller = new AbortController();
	const options = { cwd, env: { ...process.env, LC_ALL: "C" }, signal: controller.signal, timeout: 30_000, windowsHide: true };
	let timer: ReturnType<typeof setTimeout> | undefined;
	let running = false;

	function refresh() {
		if (controller.signal.aborted || running) return;
		clearTimeout(timer);
		const startBranch = branch();
		if (!startBranch) return;
		running = true;
		const started = performance.now();
		execFile("git", DIFF_ARGS, options, (error, stdout) => {
			running = false;
			if (controller.signal.aborted) return;
			if (branch() !== startBranch) {
				refresh();
				return;
			}
			// Give slow worktrees at least as much idle time as their last scan took.
			const delay = Math.max(error ? RETRY_MS : REFRESH_MS, performance.now() - started);
			timer = setTimeout(refresh, delay);
			timer.unref();
			if (error) return;
			// --shortstat has bounded output even when thousands of paths have changed.
			const added = Number(stdout.match(/(\d+) insertions?\(\+\)/)?.[1] ?? 0);
			const removed = Number(stdout.match(/(\d+) deletions?\(-\)/)?.[1] ?? 0);
			update(added || removed ? `+${added} −${removed}` : "");
		});
	}

	return {
		refresh,
		dispose() {
			clearTimeout(timer);
			controller.abort();
		},
	};
}
