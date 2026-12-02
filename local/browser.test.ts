import { createServer } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type BrowserSession, browserSession, findBrowser } from "./browser.ts";

describe("findBrowser", () => {
	it("finds Chrome in the Applications folders on macOS", () => {
		const chrome = "/Users/a/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
		expect(findBrowser({ platform: "darwin", home: "/Users/a", path: "", exists: (file) => file === chrome })).toBe(chrome);
		expect(findBrowser({ platform: "darwin", home: "/Users/a", path: "", exists: () => false })).toBeUndefined();
	});

	it("finds Chrome or Chromium on the PATH on Linux", () => {
		const chromium = "/usr/local/bin/chromium";
		expect(findBrowser({ platform: "linux", home: "/home/a", path: "/usr/bin:/usr/local/bin", exists: (file) => file === chromium })).toBe(chromium);
	});
});

// The checks below need Chrome. CHROME sets another path, as for pnpm e2e.
const executable = process.env.CHROME ?? findBrowser();

describe("browserSession", () => {
	it("opens only http and https URLs", async () => {
		const session = browserSession("/no/browser");
		await expect(session.run({ op: "navigate", url: "file:///etc/passwd" })).rejects.toThrow("only http and https");
		await expect(session.run({ op: "navigate", url: "not a url" })).rejects.toThrow("only http and https");
	});

	describe.skipIf(!executable)("with Chrome", () => {
		let session: BrowserSession;
		let site: string;
		const server = createServer((_request, response) =>
			response
				.writeHead(200, { "content-type": "text/html" })
				.end("<title>Site</title><body style='margin:0;background:#08090a'><h1 style='font-size:64px;color:#f7f8f8'>Hi</h1><div style='height:3000px'></div>"),
		);

		beforeAll(async () => {
			await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
			site = `http://127.0.0.1:${(server.address() as { port: number }).port}/`;
			session = browserSession(executable!);
		});
		afterAll(async () => {
			await session?.close();
			server.close();
		});

		it("opens a page, runs a function of a skill in it, and takes screenshots", async () => {
			expect((await session.run({ op: "resize", width: 800, height: 600 })).text).toContain("800 × 600");
			expect((await session.run({ op: "navigate", url: site })).text).toContain("Site");
			// As a function in a file of a skill: comments before the function, and a semicolon after it.
			const measured = await session.run({
				op: "evaluate",
				function: "// Runs in the page.\n() => {\n  const h1 = getComputedStyle(document.querySelector('h1'));\n  return { size: h1.fontSize, color: h1.color };\n};\n",
			});
			expect(JSON.parse(measured.text)).toEqual({ size: "64px", color: "rgb(247, 248, 248)" });
			expect((await session.run({ op: "evaluate", function: "document.title" })).text).toBe('"Site"');
			expect((await session.run({ op: "wait_for", text: "Hi" })).text).toContain("Hi");

			const viewport = await session.run({ op: "screenshot" });
			expect(viewport.image?.mime).toBe("image/png");
			expect(pngSize(viewport.image!.data)).toEqual({ width: 800, height: 600 });
			const page = await session.run({ op: "screenshot", type: "jpeg", fullPage: true });
			expect(page.image?.mime).toBe("image/jpeg");
			expect(Buffer.from(page.image!.data, "base64").subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]));
		}, 60_000);

		// All FigPal windows share the page: a request must not run during another one.
		it("runs the requests one at a time", async () => {
			const [, path] = await Promise.all([
				session.run({ op: "navigate", url: `${site}second` }),
				session.run({ op: "evaluate", function: "() => location.pathname" }),
			]);
			expect(path.text).toBe('"/second"');
		}, 60_000);

		it("gives the error of the page", async () => {
			await expect(session.run({ op: "evaluate", function: "() => { throw new Error('broken') }" })).rejects.toThrow("broken");
		}, 60_000);
	});
});

function pngSize(base64: string) {
	const bytes = Buffer.from(base64, "base64");
	return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}
