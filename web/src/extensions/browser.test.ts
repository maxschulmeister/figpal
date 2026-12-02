import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { type Context, fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { MemoryStorage } from "@earendil-works/pi-durable/storage/memory";
import { afterEach, describe, expect, it, vi } from "vitest";
import { browserExtension, hasBrowser } from "./browser";

/** A PNG of 1 × 1 px. */
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

/** Runs one tool call with a scripted model, against a fake route of the FigPal command. */
async function call(toolName: string, args: Parameters<typeof fauxToolCall>[1], answer: () => Response) {
	const sent: unknown[] = [];
	vi.stubGlobal("fetch", async (url: string | URL | Request, init?: RequestInit) => {
		expect([String(url), init?.method]).toEqual(["/api/browser", "POST"]);
		sent.push(JSON.parse(String(init?.body)));
		return answer();
	});
	const faux = fauxProvider({ provider: "faux", models: [{ id: "script" }] });
	const requests: Context[] = [];
	faux.setResponses([
		(request) => {
			requests.push(request);
			return fauxAssistantMessage(fauxToolCall(toolName, args), { stopReason: "toolUse" });
		},
		(request) => {
			requests.push(request);
			return fauxAssistantMessage(fauxText("Done."));
		},
	]);
	const models = createModels();
	models.setProvider(faux.provider);
	const registry = createRegistry();
	registry.install(browserExtension());
	const harness = await Harness.open(new MemoryStorage(), { models, registry }, context);
	const root = await harness.root(context, { agent: { model: { provider: "faux", modelId: "script" } } });
	await (await root.submit({ type: "input", content: "Go" }, context)).wait(context);
	await harness.close(context);
	const result = requests[1]!.messages.at(-1) as { content: ({ type: "text"; text: string } | { type: "image"; data: string; mimeType: string })[]; isError: boolean };
	return { prompt: JSON.stringify(requests[0]), sent, content: result.content, isError: result.isError };
}

afterEach(() => vi.unstubAllGlobals());

describe("hasBrowser", () => {
	it("is true only when the FigPal command says that it has a browser", async () => {
		const answer = (response: () => Promise<Response>) => vi.stubGlobal("fetch", response);
		answer(async () => Response.json({ available: true }));
		expect(await hasBrowser()).toBe(true);
		answer(async () => Response.json({ available: false }));
		expect(await hasBrowser()).toBe(false);
		// Vite's dev server without the route gives the page.
		answer(async () => new Response("<!doctype html>"));
		expect(await hasBrowser()).toBe(false);
		answer(async () => Promise.reject(new TypeError("Failed to fetch")));
		expect(await hasBrowser()).toBe(false);
	});
});

describe("browser extension", () => {
	it("tells the model that its browser tools are the tools of Playwright MCP, and opens a page", async () => {
		const { prompt, sent, content } = await call("browser_navigate", { url: "https://example.com" }, () => Response.json({ text: "Opened https://example.com/ (HTTP 200)." }));
		expect(prompt).toContain("mcp__playwright__browser_navigate");
		expect(sent).toEqual([{ op: "navigate", url: "https://example.com" }]);
		expect(content).toEqual([{ type: "text", text: "Opened https://example.com/ (HTTP 200)." }]);
	});

	it("gives the screenshot to the model as an image", async () => {
		const { sent, content } = await call("browser_take_screenshot", { type: "jpeg", fullPage: true, filename: "example.com-fullpage.jpeg" }, () =>
			Response.json({ text: "Screenshot of the full page.", image: { name: "screenshot.png", mime: "image/png", data: PNG } }),
		);
		expect(sent).toEqual([{ op: "screenshot", type: "jpeg", fullPage: true }]);
		expect(content).toEqual([
			{ type: "text", text: "Screenshot of the full page." },
			{ type: "image", data: PNG, mimeType: "image/png" },
		]);
	});

	it("runs a function in the page, and gives the error of the page", async () => {
		const { sent, content, isError } = await call("browser_evaluate", { function: "() => { throw new Error('broken') }" }, () =>
			new Response("page.evaluate: Error: broken", { status: 500 }),
		);
		expect(sent).toEqual([{ op: "evaluate", function: "() => { throw new Error('broken') }" }]);
		expect(isError).toBe(true);
		expect(JSON.stringify(content)).toContain("page.evaluate: Error: broken");
	});

	it("resizes the viewport and waits", async () => {
		const resize = await call("browser_resize", { width: 1440, height: 900 }, () => Response.json({ text: "The viewport is 1440 × 900 px." }));
		expect(resize.sent).toEqual([{ op: "resize", width: 1440, height: 900 }]);
		const wait = await call("browser_wait_for", { time: 3 }, () => Response.json({ text: "Waited: 3 s." }));
		expect(wait.sent).toEqual([{ op: "wait_for", time: 3 }]);
	});
});
