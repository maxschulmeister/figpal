import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders, request } from "node:http";
import { createServer as createTcpServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isRetryableAssistantError } from "@earendil-works/pi-ai/utils/retry";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BrowserRequest } from "@figpal/shared/browser";
import { startUiServer, type UiServer } from "./ui-server.ts";

const PORT = 9395;
const ORIGIN = `http://127.0.0.1:${PORT}`;
let server: UiServer | undefined;
const noUpdate = async () => ({ started: false });
const closers: (() => void)[] = [];
let home: string;

beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), "figpal-claude-"));
	vi.stubEnv("HOME", home);
	vi.stubEnv("CLAUDE_CONFIG_DIR", home);
	vi.stubEnv("CLAUDE_CODE_DEVICE_ID", undefined);
	vi.stubEnv("CLAUDE_CODE_ACCOUNT_UUID", undefined);
	vi.stubEnv("PI_OFFLINE", "1");
});

afterEach(async () => {
	await server?.close();
	server = undefined;
	for (const close of closers.splice(0)) close();
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	rmSync(home, { recursive: true, force: true });
});

/** A built UI in a new folder. */
function ui() {
	const root = mkdtempSync(join(tmpdir(), "figpal-ui-"));
	mkdirSync(join(root, "assets"));
	writeFileSync(join(root, "index.html"), "<!doctype html><title>FigPal</title>");
	writeFileSync(join(root, "assets", "index-abc.js"), "console.log(1)");
	writeFileSync(join(mkdtempSync(join(tmpdir(), "figpal-outside-")), "secret.txt"), "secret");
	return root;
}

type Reply = { status: number; headers: IncomingHttpHeaders; body: string };

/** A request with headers that fetch cannot set (Host). */
function call(path: string, { method = "GET", headers = {}, body }: { method?: string; headers?: Record<string, string>; body?: string } = {}) {
	return new Promise<Reply>((resolve, reject) => {
		// No agent: each test has a new server on the same port, and a kept socket would go to the old one.
		const outgoing = request({ host: "127.0.0.1", port: PORT, path, method, agent: false, headers: { host: `127.0.0.1:${PORT}`, ...headers } }, (response) => {
			let text = "";
			response.setEncoding("utf8");
			response.on("data", (chunk) => (text += chunk));
			response.on("end", () => resolve({ status: response.statusCode!, headers: response.headers, body: text }));
			response.on("error", reject);
			response.on("aborted", () => reject(new Error("The answer broke off.")));
		});
		outgoing.on("error", reject);
		outgoing.end(body);
	});
}

/** A server in place of api.anthropic.com and the others: it keeps each request and answers in two parts. */
async function upstream() {
	const seen: { url: string; headers: IncomingHttpHeaders; body: string }[] = [];
	const echo = createServer((incoming, response) => {
		let body = "";
		incoming.on("data", (chunk) => (body += chunk));
		incoming.on("end", () => {
			seen.push({ url: incoming.url!, headers: incoming.headers, body });
			response.writeHead(201, { "content-type": "text/event-stream", "x-upstream": "yes" });
			response.write("event: one\n\n");
			setTimeout(() => response.end("event: two\n\n"), 20);
		});
	});
	await new Promise<void>((resolve) => echo.listen(0, "127.0.0.1", resolve));
	closers.push(() => echo.close());
	const { port } = echo.address() as { port: number };
	/** The targets of the routes, before the test sends them to this server. */
	const targets: string[] = [];
	const route = (target: URL) => {
		targets.push(target.href);
		return new URL(`${target.pathname}${target.search}`, `http://127.0.0.1:${port}`);
	};
	return { seen, targets, route };
}

describe("UI server", () => {
	it("discovers the Claude version once at startup and keeps it for offline starts", async () => {
		vi.stubEnv("PI_OFFLINE", "0");
		const registry = vi.fn<typeof fetch>(async () => Response.json({ version: "2.2.123" }));
		vi.stubGlobal("fetch", registry);
		server = await startUiServer({ root: ui(), port: PORT, origin: ORIGIN, version: "1.2.3", update: noUpdate });
		const settings = await call("/api/claude");
		expect(settings.status).toBe(200);
		expect(settings.headers["cache-control"]).toBe("no-store");
		expect(JSON.parse(settings.body)).toEqual({ version: "2.2.123" });
		expect(JSON.parse((await call("/api/claude")).body)).toEqual({ version: "2.2.123" });
		expect(registry).toHaveBeenCalledExactlyOnceWith("https://registry.npmjs.org/@anthropic-ai%2fclaude-code/latest", { signal: expect.any(AbortSignal) });
		expect(JSON.parse(readFileSync(join(home, ".config", "figpal", "claude-version.json"), "utf8"))).toEqual({ version: "2.2.123" });
		await server.close();
		vi.stubEnv("PI_OFFLINE", "1");
		server = await startUiServer({ root: ui(), port: PORT, origin: ORIGIN, version: "1.2.3", update: noUpdate });
		expect(JSON.parse((await call("/api/claude")).body)).toEqual({ version: "2.2.123" });
		expect(registry).toHaveBeenCalledTimes(1);
		expect((await call("/api/claude", { method: "POST" })).status).toBe(405);
		expect((await call("/api/claude", { headers: { origin: "https://evil.example" } })).status).toBe(403);
		expect((await call("/api/claude", { headers: { "sec-fetch-site": "cross-site" } })).status).toBe(403);
	});

	it("loads optional Claude identity from its config, with environment values first, without saving it", async () => {
		vi.stubEnv("PI_OFFLINE", "0");
		vi.stubGlobal("fetch", vi.fn<typeof fetch>(async () => Response.json({ version: "2.1.280" })));
		const fileIdentity = { deviceId: "a".repeat(64), accountUuid: "123e4567-e89b-12d3-a456-426614174000" };
		writeFileSync(join(home, ".claude.json"), JSON.stringify({ userID: fileIdentity.deviceId, oauthAccount: { accountUuid: fileIdentity.accountUuid }, accessToken: "must-not-leave-this-file" }));
		server = await startUiServer({ root: ui(), port: PORT, origin: ORIGIN, version: "1.2.3", update: noUpdate });
		expect(JSON.parse((await call("/api/claude")).body)).toEqual({ version: "2.1.280", identity: fileIdentity });
		expect(JSON.parse(readFileSync(join(home, ".config", "figpal", "claude-version.json"), "utf8"))).toEqual({ version: "2.1.280" });
		await server.close();
		vi.stubEnv("PI_OFFLINE", "1");
		const environmentIdentity = { deviceId: "b".repeat(64), accountUuid: "223e4567-e89b-42d3-a456-426614174000" };
		vi.stubEnv("CLAUDE_CODE_DEVICE_ID", environmentIdentity.deviceId);
		vi.stubEnv("CLAUDE_CODE_ACCOUNT_UUID", environmentIdentity.accountUuid);
		server = await startUiServer({ root: ui(), port: PORT, origin: ORIGIN, version: "1.2.3", update: noUpdate });
		expect(JSON.parse((await call("/api/claude")).body)).toEqual({ version: "2.1.280", identity: environmentIdentity });
		await server.close();
		vi.stubEnv("CLAUDE_CODE_DEVICE_ID", "invalid");
		server = await startUiServer({ root: ui(), port: PORT, origin: ORIGIN, version: "1.2.3", update: noUpdate });
		expect(JSON.parse((await call("/api/claude")).body)).toEqual({ version: "2.1.280", identity: fileIdentity });
	});

	it.each(["offline", "network error", "HTTP error", "invalid JSON", "invalid version"])("keeps the cached Claude version after %s", async (failure) => {
		const cache = join(home, ".config", "figpal", "claude-version.json");
		mkdirSync(join(home, ".config", "figpal"), { recursive: true });
		writeFileSync(cache, '{"version":"2.2.100"}');
		vi.stubEnv("PI_OFFLINE", failure === "offline" ? "1" : "0");
		const registry = vi.fn<typeof fetch>(async () => {
			if (failure === "network error") throw new Error("Registry unavailable");
			if (failure === "HTTP error") return new Response("Unavailable", { status: 503 });
			if (failure === "invalid JSON") return new Response("not JSON");
			return Response.json({ version: "2.2.123-beta" });
		});
		vi.stubGlobal("fetch", registry);
		server = await startUiServer({ root: ui(), port: PORT, origin: ORIGIN, version: "1.2.3", update: noUpdate });
		expect(JSON.parse((await call("/api/claude")).body)).toEqual({ version: "2.2.100" });
		expect(JSON.parse(readFileSync(cache, "utf8"))).toEqual({ version: "2.2.100" });
		if (failure === "offline") expect(registry).not.toHaveBeenCalled();
	});

	it.each(["not JSON", '{"version":"invalid"}'])("uses the bundled Claude version with a broken cache: %s", async (cache) => {
		mkdirSync(join(home, ".config", "figpal"), { recursive: true });
		writeFileSync(join(home, ".config", "figpal", "claude-version.json"), cache);
		writeFileSync(join(home, ".claude.json"), '{"userID":"invalid","oauthAccount":{"accountUuid":"invalid"}}');
		server = await startUiServer({ root: ui(), port: PORT, origin: ORIGIN, version: "1.2.3", update: noUpdate });
		expect(JSON.parse((await call("/api/claude")).body)).toEqual({ version: "2.1.325" });
	});

	it("serves the built UI: the page revalidates, a build's files stay in the cache, and only Figma can frame them", async () => {
		server = await startUiServer({ root: ui(), port: PORT, origin: ORIGIN, version: "1.2.3", update: noUpdate });
		const page = await call("/");
		expect(page).toMatchObject({ status: 200, body: "<!doctype html><title>FigPal</title>" });
		expect(page.headers).toMatchObject({
			"content-type": "text/html; charset=utf-8",
			"cache-control": "no-cache",
			"content-security-policy": "frame-ancestors https://www.figma.com; img-src 'self' data:",
		});
		const script = await call("/assets/index-abc.js");
		expect(script).toMatchObject({ status: 200, body: "console.log(1)" });
		expect(script.headers).toMatchObject({ "content-type": "text/javascript; charset=utf-8", "cache-control": "public, max-age=31536000, immutable" });
		// A file of a deleted build: not the page, which the browser would run as a script.
		expect((await call("/assets/index-old.js")).status).toBe(404);
	});

	it("refuses other host names (DNS rebinding) and paths out of the UI folder", async () => {
		server = await startUiServer({ root: ui(), port: PORT, origin: ORIGIN, version: "1.2.3", update: noUpdate });
		expect((await call("/", { headers: { host: "evil.example:9395" } })).status).toBe(403);
		expect((await call("/", { headers: { host: `localhost:${PORT}` } })).status).toBe(200);
		expect((await call("/../figpal-outside/secret.txt")).status).toBe(404);
		expect((await call("/%2e%2e/secret.txt")).status).toBe(404);
	});

	it("answers /health, so that the plugin and the install know that FigPal runs, and its version", async () => {
		server = await startUiServer({ root: ui(), port: PORT, origin: ORIGIN, version: "1.2.3", update: noUpdate });
		// The plugin asks from its first page, which has no origin.
		const health = await call("/health", { headers: { origin: "null", "sec-fetch-site": "cross-site" } });
		expect(health.status).toBe(200);
		expect(JSON.parse(health.body)).toEqual({ app: "figpal", version: "1.2.3" });
	});

	it("sends a route upstream without the browser headers, with the user-agent that the page wanted, and streams the answer", async () => {
		const { seen, targets, route } = await upstream();
		server = await startUiServer({ root: ui(), port: PORT, origin: ORIGIN, version: "1.2.3", update: noUpdate, route });
		const reply = await call("/api/anthropic/v1/messages?beta=true", {
			method: "POST",
			body: '{"model":"claude"}',
			headers: {
				origin: ORIGIN,
				referer: `${ORIGIN}/`,
				"sec-fetch-site": "same-origin",
				"sec-ch-ua": "Chrome",
				"anthropic-dangerous-direct-browser-access": "true",
				"user-agent": "Mozilla/5.0",
				"x-figpal-user-agent": "claude-cli/2.1.280",
				authorization: "Bearer sk-ant-oat01-x",
				"content-type": "application/json",
			},
		});
		expect(targets).toEqual(["https://api.anthropic.com/v1/messages?beta=true"]);
		expect(reply).toMatchObject({ status: 201, body: "event: one\n\nevent: two\n\n" });
		expect(reply.headers["x-upstream"]).toBe("yes");
		const sent = seen[0]!;
		expect(sent.body).toBe('{"model":"claude"}');
		expect(sent.headers).toMatchObject({ host: "api.anthropic.com", "user-agent": "claude-cli/2.1.280", authorization: "Bearer sk-ant-oat01-x" });
		for (const name of ["origin", "referer", "sec-fetch-site", "sec-ch-ua", "anthropic-dangerous-direct-browser-access", "x-figpal-user-agent"])
			expect(sent.headers[name], name).toBeUndefined();
	});

	it("maps the routes of ChatGPT, skills.sh and other providers to their servers", async () => {
		const { targets, route } = await upstream();
		server = await startUiServer({ root: ui(), port: PORT, origin: ORIGIN, version: "1.2.3", update: noUpdate, route });
		const same = { "sec-fetch-site": "same-origin" };
		await call("/api/chatgpt/backend-api/codex/responses", { method: "POST", headers: { ...same, origin: ORIGIN } });
		await call("/api/skills/search?q=figma", { headers: same });
		await call("/api/forward/api.mistral.ai/v1/chat/completions", { method: "POST", headers: { ...same, origin: ORIGIN } });
		expect(targets).toEqual([
			"https://chatgpt.com/backend-api/codex/responses",
			"https://skills.sh/api/search?q=figma",
			"https://api.mistral.ai/v1/chat/completions",
		]);
	});

	// A provider can close the connection in the middle of an answer. Without a handler, the error stopped the process.
	it("ends the answer when the server upstream breaks off, and keeps running", async () => {
		const broken = createServer((_incoming, response) => {
			response.writeHead(200, { "content-type": "text/event-stream" });
			response.write("event: one\n\n");
			setTimeout(() => response.socket?.destroy(), 20);
		});
		await new Promise<void>((resolve) => broken.listen(0, "127.0.0.1", resolve));
		closers.push(() => broken.close());
		const { port } = broken.address() as { port: number };
		server = await startUiServer({ root: ui(), port: PORT, origin: ORIGIN, version: "1.2.3", update: noUpdate, route: (target) => new URL(target.pathname, `http://127.0.0.1:${port}`) });
		await call("/api/forward/api.example.com/v1", { headers: { "sec-fetch-site": "same-origin" } }).catch(() => undefined);
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect((await call("/health")).status).toBe(200);
	});

	// The agent runs a failed model call again only if pi-ai knows its text as a temporary error.
	it("answers a failed connection upstream with an error that the agent retries", async () => {
		// The TLS alert "bad record mac": a server sends it when an upload arrives damaged.
		const alert = createTcpServer((socket) => socket.once("data", () => socket.end(Buffer.from([0x15, 3, 3, 0, 2, 2, 20]))));
		await new Promise<void>((resolve) => alert.listen(0, "127.0.0.1", resolve));
		closers.push(() => alert.close());
		const { port } = alert.address() as { port: number };
		server = await startUiServer({ root: ui(), port: PORT, origin: ORIGIN, version: "1.2.3", update: noUpdate, route: (target) => new URL(target.pathname, `https://127.0.0.1:${port}`) });
		const reply = await call("/api/chatgpt/backend-api/codex/responses", { method: "POST", headers: { origin: ORIGIN, "sec-fetch-site": "same-origin" } });
		expect(reply.status).toBe(502);
		expect(isRetryableAssistantError({ stopReason: "error", errorMessage: reply.body } as Parameters<typeof isRetryableAssistantError>[0]), reply.body).toBe(true);
	});

	it("refuses route requests of other web pages", async () => {
		const { seen, route } = await upstream();
		server = await startUiServer({ root: ui(), port: PORT, origin: ORIGIN, version: "1.2.3", update: noUpdate, route });
		expect((await call("/api/skills/search?q=x", { headers: { "sec-fetch-site": "cross-site" } })).status).toBe(403);
		expect((await call("/api/anthropic/v1/messages", { method: "POST", headers: { origin: "https://evil.example" } })).status).toBe(403);
		expect((await call("/api/forward/", { headers: { "sec-fetch-site": "same-origin" } })).status).toBe(404);
		expect(seen).toEqual([]);
	});

	it("starts the update for a POST of the UI, and for no other request", async () => {
		let updates = 0;
		const update = async () => {
			updates++;
			return { started: true };
		};
		server = await startUiServer({ root: ui(), port: PORT, origin: ORIGIN, version: "1.2.3", update });
		expect((await call("/api/update", { method: "POST", headers: { origin: "https://evil.example" } })).status).toBe(403);
		expect((await call("/api/update", { method: "POST", headers: { "sec-fetch-site": "cross-site" } })).status).toBe(403);
		expect((await call("/api/update", { headers: { "sec-fetch-site": "same-origin" } })).status).toBe(405);
		expect(updates).toBe(0);
		const reply = await call("/api/update", { method: "POST", headers: { origin: ORIGIN, "sec-fetch-site": "same-origin" } });
		expect([reply.status, reply.headers["content-type"], reply.body]).toEqual([200, "application/json", '{"started":true}']);
		expect(updates).toBe(1);
	});

	it("passes the Antigravity routes of the UI to Antigravity, and refuses other web pages", async () => {
		const antigravity = join(home, "antigravity");
		mkdirSync(join(antigravity, "gemini", "antigravity-acp"), { recursive: true });
		writeFileSync(join(antigravity, "gemini", "antigravity-acp", "acp_token.json"), '{"refresh_token":"x"}');
		server = await startUiServer({ root: ui(), port: PORT, origin: ORIGIN, version: "1.2.3", update: noUpdate, antigravity });
		expect((await call("/api/antigravity/logout", { method: "POST", headers: { origin: "https://evil.example" } })).status).toBe(403);
		expect(existsSync(join(antigravity, "gemini", "antigravity-acp", "acp_token.json"))).toBe(true);
		const reply = await call("/api/antigravity/logout", { method: "POST", headers: { origin: ORIGIN, "sec-fetch-site": "same-origin" } });
		expect(reply.status).toBe(200);
		expect(existsSync(join(antigravity, "gemini", "antigravity-acp", "acp_token.json"))).toBe(false);
	});

	it("passes the browser requests of the UI to the browser, and refuses other web pages and bad requests", async () => {
		const requests: unknown[] = [];
		const browser = {
			run: async (request: BrowserRequest) => {
				requests.push(request);
				if (request.op === "evaluate") throw new Error("page.evaluate: broken");
				return { text: "Opened https://example.com/." };
			},
			close: async () => {},
		};
		const ui_ = { origin: ORIGIN, "sec-fetch-site": "same-origin", "content-type": "application/json" };
		server = await startUiServer({ root: ui(), port: PORT, origin: ORIGIN, version: "1.2.3", update: noUpdate, browser });
		expect(JSON.parse((await call("/api/browser", { headers: ui_ })).body)).toEqual({ available: true });
		const navigate = JSON.stringify({ op: "navigate", url: "https://example.com" });
		expect((await call("/api/browser", { method: "POST", headers: { origin: "https://evil.example" }, body: navigate })).status).toBe(403);
		expect((await call("/api/browser", { method: "POST", headers: ui_, body: '{"op":"navigate"}' })).status).toBe(400);
		expect((await call("/api/browser", { method: "POST", headers: ui_, body: "not JSON" })).status).toBe(400);
		expect((await call("/api/browser", { method: "POST", headers: ui_, body: '{"op":"wait_for","time":-1}' })).status).toBe(400);
		const large = JSON.stringify({ op: "evaluate", function: "x".repeat(1_000_001) });
		expect((await call("/api/browser", { method: "POST", headers: ui_, body: large })).status).toBe(400);
		expect(requests).toEqual([]);
		const reply = await call("/api/browser", { method: "POST", headers: ui_, body: navigate });
		expect([reply.status, JSON.parse(reply.body)]).toEqual([200, { text: "Opened https://example.com/." }]);
		const failed = await call("/api/browser", { method: "POST", headers: ui_, body: JSON.stringify({ op: "evaluate", function: "() => 1" }) });
		expect([failed.status, failed.body]).toEqual([500, "page.evaluate: broken"]);
		expect(requests).toEqual([JSON.parse(navigate), { op: "evaluate", function: "() => 1" }]);

		await server.close();
		server = await startUiServer({ root: ui(), port: PORT, origin: ORIGIN, version: "1.2.3", update: noUpdate });
		expect(JSON.parse((await call("/api/browser", { headers: ui_ })).body)).toEqual({ available: false });
		expect((await call("/api/browser", { method: "POST", headers: ui_, body: navigate })).status).toBe(404);
	});
});
