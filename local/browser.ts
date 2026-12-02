// The browser of the FigPal command: a headless Chrome on the user's machine, which FigPal's agent controls through the
// route BROWSER_ROUTE (ui-server.ts), for skills that read web pages. It uses the Chrome, Chromium, Edge or Brave of the
// user: no download. It starts at the first request, with a new profile (no logins and no cookies of the user), and
// stops after IDLE_MS without requests. All FigPal windows share its one page, so the requests run one at a time.

import { existsSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { type BrowserRequest, type BrowserResult, isBrowserRequest } from "@figpal/shared/browser";
import type { Browser, Page } from "playwright-core";
import { errorMessage } from "./antigravity/errors.ts";
import { readJson } from "./antigravity/routes.ts";

export type BrowserSession = { run(request: BrowserRequest): Promise<BrowserResult>; close(): Promise<void> };

/** A headless Chrome takes about 200 MB. */
const IDLE_MS = 10 * 60 * 1000;
const NAVIGATE_TIMEOUT_MS = 30_000;
/** For browser_wait_for, and for a function in the page: a function that never ends would block all requests. */
const MAX_WAIT_S = 30;
/** The largest request is a function for the page. */
const MAX_REQUEST = 1_000_000;
/** As the skills that need a browser expect. */
const VIEWPORT = { width: 1440, height: 900 };

const MAC_APPS = ["Google Chrome", "Chromium", "Microsoft Edge", "Brave Browser"];
const LINUX_COMMANDS = ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "microsoft-edge", "brave-browser"];

/** The path of a Chromium browser of the user, or undefined. The options are for tests. */
export function findBrowser({
	platform = process.platform,
	home = homedir(),
	path = process.env.PATH ?? "",
	exists = existsSync,
}: { platform?: NodeJS.Platform; home?: string; path?: string; exists?: (file: string) => boolean } = {}): string | undefined {
	const candidates =
		platform === "darwin"
			? ["/Applications", join(home, "Applications")].flatMap((folder) => MAC_APPS.map((app) => join(folder, `${app}.app`, "Contents", "MacOS", app)))
			: path
					.split(delimiter)
					.filter(Boolean)
					.flatMap((folder) => LINUX_COMMANDS.map((command) => join(folder, command)));
	return candidates.find((file) => exists(file));
}

/**
 * The route BROWSER_ROUTE, for the FigPal command (ui-server.ts) and Vite's dev server. The caller checks that the
 * request comes from FigPal's UI. GET: whether a browser is there. POST: a request for the browser, as JSON.
 */
export async function serveBrowser(browser: BrowserSession | undefined, incoming: IncomingMessage, response: ServerResponse) {
	const end = (status: number, text: string) => response.writeHead(status, { "content-type": "text/plain; charset=utf-8" }).end(text);
	const json = (value: unknown) => response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(value));
	if (incoming.method === "GET") return json({ available: browser !== undefined });
	if (incoming.method !== "POST") return end(405, "Method not allowed");
	if (!browser) return end(404, "No browser: install Chrome, then start FigPal again.");
	const request = await readJson(incoming, MAX_REQUEST).catch(() => undefined);
	if (!isBrowserRequest(request)) return end(400, "Not a browser request, or larger than 1 MB.");
	await browser.run(request).then(json, (error) => end(500, errorMessage(error)));
}

/** The page runs `code` as a function, as Playwright MCP's browser_evaluate does. An expression also works. */
const asCall = (code: string) =>
	// The new line: a comment at the end must not hide the parenthesis.
	`(() => { const value = (${code.trim().replace(/;+$/, "")}\n); return typeof value === "function" ? value() : value; })()`;

function checkUrl(url: string) {
	const protocol = URL.canParse(url) ? new URL(url).protocol : "";
	// file: would give the agent the user's files.
	if (protocol !== "http:" && protocol !== "https:") throw new Error(`FigPal opens only http and https URLs, not "${url}".`);
}

export function browserSession(executable: string): BrowserSession {
	let browser: Promise<{ browser: Browser; page: Page }> | undefined;
	let timer: NodeJS.Timeout | undefined;
	let queue: Promise<unknown> = Promise.resolve();

	const close = async () => {
		clearTimeout(timer);
		const open = browser;
		browser = undefined;
		await open?.then(({ browser }) => browser.close()).catch(() => {});
	};
	const launch = async () => {
		// Playwright loads at the first request, not at each start of the command.
		const { chromium } = await import("playwright-core");
		// cli.ts stops Chrome: Playwright's signal handlers would end the process before the servers close.
		const instance = await chromium.launch({ executablePath: executable, headless: true, handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false });
		return { browser: instance, page: await instance.newPage({ viewport: VIEWPORT }) };
	};
	const page = async () => {
		clearTimeout(timer);
		timer = setTimeout(() => void close(), IDLE_MS);
		if (!browser) {
			const launching = launch();
			browser = launching;
			// A crash or a kill of Chrome: the next request starts a new one.
			launching.then(
				({ browser: instance }) =>
					instance.on("disconnected", () => {
						if (browser === launching) browser = undefined;
					}),
				() => {},
			);
		}
		const open = browser;
		try {
			return (await open).page;
		} catch (error) {
			if (browser === open) browser = undefined;
			throw new Error(`FigPal could not start ${executable}: ${errorMessage(error)}`);
		}
	};

	const runNow = async (request: BrowserRequest): Promise<BrowserResult> => {
		if (request.op === "navigate") checkUrl(request.url);
		const current = await page();
		switch (request.op) {
			case "navigate": {
				const response = await current.goto(request.url, { waitUntil: "domcontentloaded", timeout: NAVIGATE_TIMEOUT_MS });
				return { text: `Opened ${current.url()} (HTTP ${response?.status() ?? "?"}). Title: ${await current.title()}` };
			}
			case "resize":
				await current.setViewportSize({ width: request.width, height: request.height });
				return { text: `The viewport is ${request.width} × ${request.height} px.` };
			case "wait_for": {
				const done: string[] = [];
				if (request.time !== undefined) {
					const seconds = Math.min(request.time, MAX_WAIT_S);
					await current.waitForTimeout(seconds * 1000);
					done.push(`${seconds} s`);
				}
				const timeout = MAX_WAIT_S * 1000;
				if (request.text !== undefined) {
					await current.getByText(request.text).first().waitFor({ state: "visible", timeout });
					done.push(`"${request.text}" shows`);
				}
				if (request.textGone !== undefined) {
					await current.getByText(request.textGone).first().waitFor({ state: "hidden", timeout });
					done.push(`"${request.textGone}" is gone`);
				}
				return { text: done.length ? `Waited: ${done.join(", ")}.` : "Nothing to wait for: give time, text or textGone." };
			}
			case "screenshot": {
				const type = request.type ?? "png";
				const bytes = await current.screenshot({ type, fullPage: request.fullPage ?? false });
				const size = current.viewportSize();
				return {
					text: `Screenshot of ${request.fullPage ? "the full page" : `the viewport (${size?.width} × ${size?.height} px)`} of ${current.url()}.`,
					image: { name: `screenshot.${type}`, mime: `image/${type}`, data: bytes.toString("base64") },
				};
			}
			case "evaluate": {
				// Playwright has no timeout for evaluate: a close of the browser stops the function.
				let slow = false;
				const timeout = setTimeout(() => {
					slow = true;
					void close();
				}, MAX_WAIT_S * 1000);
				try {
					return { text: JSON.stringify(await current.evaluate(asCall(request.function)), null, 2) ?? "undefined" };
				} catch (error) {
					throw slow ? new Error(`The function ran longer than ${MAX_WAIT_S} s. FigPal stopped the browser: open the page again.`) : error;
				} finally {
					clearTimeout(timeout);
				}
			}
		}
	};

	return {
		run(request) {
			const result = queue.then(() => runNow(request));
			queue = result.catch(() => {});
			return result;
		},
		close,
	};
}
