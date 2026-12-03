import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const LAUNCHER = 'cd "$1" && shift && exec pi "$@"';

export default function (pi: ExtensionAPI) {
	pi.registerCommand("btw", {
		description: "Fork the current session into a new Rex tab with the given prompt",
		handler: async (args, ctx) => {
			const prompt = args.trim();
			if (!prompt) {
				ctx.ui.notify("Usage: /btw <prompt>", "warning");
				return;
			}
			const sessionFile = ctx.sessionManager.getSessionFile();
			if (!sessionFile) {
				ctx.ui.notify("Current session is ephemeral; nothing to fork", "error");
				return;
			}
			const result = await pi.exec("rex", [
				"window", "new", "btw", "--",
				"sh", "-c", LAUNCHER, "sh", ctx.cwd,
				"--fork", sessionFile, prompt,
			]);
			if (result.code !== 0) {
				ctx.ui.notify(`rex failed: ${result.stderr || result.stdout}`, "error");
				return;
			}
			ctx.ui.notify("Opened forked session in a new Rex tab", "info");
		},
	});
}
