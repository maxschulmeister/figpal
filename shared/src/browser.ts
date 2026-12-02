// The browser of the FigPal command (local/browser.ts): a headless Chrome on the user's machine, for skills that read web
// pages. FigPal's agent sends these requests to the route BROWSER_ROUTE. The names follow the tools of the Playwright
// MCP server, because skills name those tools.

import type { WireAttachment } from "./local.ts";
import { isRecord } from "./protocol.ts";

export const SCREENSHOT_TYPES = ["png", "jpeg"] as const;

export type BrowserRequest =
	| { op: "navigate"; url: string }
	| { op: "resize"; width: number; height: number }
	/** time: seconds. text: wait until it shows; textGone: until it goes. */
	| { op: "wait_for"; time?: number; text?: string; textGone?: string }
	| { op: "screenshot"; type?: (typeof SCREENSHOT_TYPES)[number]; fullPage?: boolean }
	/** A function, for example "() => document.title", or an expression. */
	| { op: "evaluate"; function: string };

export type BrowserResult = { text: string; image?: WireAttachment };

/** GET: `{ available: boolean }`. POST a BrowserRequest: a BrowserResult, or an error text. */
export const BROWSER_ROUTE = "/api/browser";

const optional = (value: unknown, type: "string" | "number" | "boolean") => value === undefined || typeof value === type;
const size = (value: unknown) => Number.isInteger(value) && (value as number) > 0;

/** Checks a request from the UI. The command calls it before it trusts the request. */
export function isBrowserRequest(value: unknown): value is BrowserRequest {
	if (!isRecord(value)) return false;
	switch (value.op) {
		case "navigate":
			return typeof value.url === "string";
		case "resize":
			return size(value.width) && size(value.height);
		case "wait_for":
			return (value.time === undefined || (typeof value.time === "number" && value.time >= 0)) && optional(value.text, "string") && optional(value.textGone, "string");
		case "screenshot":
			return (value.type === undefined || SCREENSHOT_TYPES.includes(value.type as never)) && optional(value.fullPage, "boolean");
		case "evaluate":
			return typeof value.function === "string";
		default:
			return false;
	}
}
