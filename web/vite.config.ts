import type { IncomingMessage } from "node:http";
import { homedir } from "node:os";
import { BROWSER_ROUTE } from "@figpal/shared/browser";
import { ANTIGRAVITY_ROUTE, BROWSER_HEADERS, ROUTES, USER_AGENT_HEADER } from "@figpal/shared/routes";
import { CLAUDE_CONFIG_ROUTE } from "@figpal/shared/claude";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin, type ProxyOptions } from "vite";
import { antigravityRoutes } from "../local/antigravity/routes.ts";
import { browserSession, findBrowser, serveBrowser } from "../local/browser.ts";
import { antigravityFolder } from "../local/install.ts";
import { licenses } from "../local/licenses.ts";
import { discoverClaude, serveClaudeConfig } from "../local/claude.ts";

/** As the FigPal command (local/ui-server.ts): no browser headers upstream, and the user-agent that the page wanted. */
const asServerRequest: ProxyOptions["configure"] = (proxy) => {
	proxy.on("proxyReq", (req) => {
		const userAgent = req.getHeader(USER_AGENT_HEADER);
		if (typeof userAgent === "string") req.setHeader("user-agent", userAgent);
		for (const name of req.getHeaderNames())
			if (name === USER_AGENT_HEADER || BROWSER_HEADERS.includes(name) || name.startsWith("sec-")) req.removeHeader(name);
	});
};

// The routes of the FigPal command, for the browser checks (e2e/), which run FigPal's UI on this server.
const proxy = Object.fromEntries(
	Object.values(ROUTES).map(({ path, target }): [string, ProxyOptions] => {
		const { origin, pathname } = new URL(target);
		const prefix = pathname === "/" ? "" : pathname;
		return [path, { target: origin, changeOrigin: true, rewrite: (url) => `${prefix}${url.slice(path.length)}`, configure: asServerRequest }];
	}),
);

const claudeSettings: Plugin = {
	name: "figpal-claude",
	async configureServer(server) {
		const config = await discoverClaude();
		server.middlewares.use((incoming, response, next) => {
			if (incoming.url?.split("?")[0] !== CLAUDE_CONFIG_ROUTE) return next();
			serveClaudeConfig(incoming, response, config);
		});
	},
};

/** As the FigPal command: only the page of this server can use a route. */
function fromPage(incoming: IncomingMessage) {
	const { host, origin, "sec-fetch-site": site } = incoming.headers;
	return (origin === undefined || origin === `http://${host}`) && (site === undefined || site === "same-origin");
}

/** Antigravity as the FigPal command runs it, with the ACP server and the Google login of the installed FigPal. */
const antigravity: Plugin = {
	name: "figpal-antigravity",
	configureServer(server) {
		const routes = antigravityRoutes({ root: antigravityFolder(homedir(), process.platform) });
		server.httpServer?.on("close", () => void routes.close());
		server.middlewares.use((incoming, response, next) => {
			const path = incoming.url?.split("?")[0] ?? "";
			if (!path.startsWith(`${ANTIGRAVITY_ROUTE}/`)) return next();
			if (!fromPage(incoming)) return void response.writeHead(403).end("Forbidden");
			routes.handle(incoming, response, path.slice(ANTIGRAVITY_ROUTE.length));
		});
	},
};

/** The browser of the agent, as the FigPal command has it. */
const browser: Plugin = {
	name: "figpal-browser",
	configureServer(server) {
		const executable = findBrowser();
		const session = executable === undefined ? undefined : browserSession(executable);
		server.httpServer?.on("close", () => void session?.close());
		server.middlewares.use((incoming, response, next) => {
			if (incoming.url?.split("?")[0] !== BROWSER_ROUTE) return next();
			if (!fromPage(incoming)) return void response.writeHead(403).end("Forbidden");
			void serveBrowser(session, incoming, response);
		});
	},
};

/** licenses.md in the build: the bundled libraries with their licenses (THIRD_PARTY_NOTICES.md). */
const licenseFile: Plugin = {
	name: "figpal-licenses",
	apply: "build",
	generateBundle() {
		this.emitFile({ type: "asset", fileName: "licenses.md", source: licenses("Licenses of the libraries in FigPal's UI", this.getModuleIds()) });
	},
};

export default defineConfig({
	plugins: [react(), tailwindcss(), licenseFile, claudeSettings, antigravity, browser],
	server: { port: 5173, strictPort: true, proxy },
});
