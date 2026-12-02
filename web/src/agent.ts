// The FigPal agent: a pi-durable Harness for one Figma file, and its models: Claude, ChatGPT, Google Antigravity and the
// providers of pi-ai with API keys, all through routes of the FigPal command.

import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { CompleteAttachment } from "@assistant-ui/react";
import type { Api, CredentialStore, ImageContent, Model, ModelsStore, Provider, StreamOptions, TextContent, TranscriptContext } from "@earendil-works/pi-ai";
import { createModels, type Models } from "@earendil-works/pi-ai/models";
import { createRegistry, Harness, type InputSubmissionDraft, type Report, type Storage } from "@earendil-works/pi-durable";
import { IndexedDbStorage } from "@earendil-works/pi-durable/storage/indexeddb";
import type { FileInfo } from "@figpal/shared";
import type { Bridge } from "./bridge";
import { figmaExtension } from "./extensions/figma";
import { imagesExtension } from "./extensions/images";
import { skillsExtension } from "./extensions/skills";
import { subagentExtension } from "./extensions/subagent";
import { localExtension } from "./extensions/local";
import { rulesExtension } from "./extensions/rules";
import { webExtension } from "./extensions/web";
import { browserExtension } from "./extensions/browser";
import type { LocalFiles } from "./local";
import { ANTHROPIC_ROUTE, fetchAsServer } from "./providers/anthropic-route";
import { antigravityProvider } from "./providers/antigravity";
import { apiKeyProviders, BASE_URL_ROUTES, forwardFetch, forwardUrl, SEARCH_TOOLS } from "./providers/catalog";
import { CHATGPT_ROUTE, chatgptProvider } from "./providers/chatgpt";
import { chipsForModel, clean, describeNode } from "./node-chips";
import { claudeProvider } from "./providers/claude";
import { withRemoteCatalog } from "./providers/remote-catalog";
import { UserText } from "./transcript";

/**
 * Sends the requests of `provider` with extra stream options, to the route at `baseUrl` (of each model) if given, and
 * adds the provider's own web search tool. pi-ai keeps the answer text, not the search results or the citations.
 */
function throughRoute(provider: Provider, extra: Pick<StreamOptions, "fetch" | "transport">, baseUrl?: (model: Model<Api>) => string): Provider {
	const searchTool = SEARCH_TOOLS[provider.id];
	const withSearch = (context: TranscriptContext, options: StreamOptions | undefined): StreamOptions => {
		// A request without tools is a compaction summary: a search there costs time, and its text would go into the
		// summary that later turns trust. The tools are in the system messages for every provider.
		const hasTools = context.messages.some((message) => message.role === "system" && message.toolsAdded?.length);
		if (!hasTools || !searchTool) return { ...options, ...extra };
		return {
			...options,
			...extra,
			onPayload: async (payload, model) => {
				const body = ((await options?.onPayload?.(payload, model)) ?? payload) as { tools?: unknown[] };
				return { ...body, tools: [...(body.tools ?? []), searchTool] };
			},
		};
	};
	return {
		...provider,
		stream: (model, context, options) =>
			provider.stream((baseUrl ? { ...model, baseUrl: baseUrl(model) } : model) as Model<Api>, context, withSearch(context, options)),
		streamSimple: (model, context, options) =>
			provider.streamSimple(baseUrl ? { ...model, baseUrl: baseUrl(model) } : model, context, withSearch(context, options)),
	};
}

/**
 * Claude, ChatGPT and the providers with API keys. Their requests go through routes on the page origin (the FigPal
 * command): their APIs refuse browser requests, or Claude subscription requests must look like server requests.
 * Providers with a bundled model list also get the newer models of pi.dev (`models.refresh()`), kept in `modelsStore`.
 */
export function createAgentModels(credentials: CredentialStore, origin: string, modelsStore?: ModelsStore): Models {
	const models = createModels({ credentials, modelsStore });
	const forward = forwardFetch(origin);
	// Providers that list their models themselves (Radius) keep their list.
	const catalog = (provider: Provider) => (provider.refreshModels ? provider : withRemoteCatalog(provider));
	for (const provider of apiKeyProviders().map(catalog)) {
		const server = BASE_URL_ROUTES[provider.id];
		models.setProvider(server ? throughRoute(provider, {}, (model) => forwardUrl(origin, server(model))) : throughRoute(provider, { fetch: forward }));
	}
	models.setProvider(throughRoute(catalog(claudeProvider(origin)), { fetch: fetchAsServer }, () => `${origin}${ANTHROPIC_ROUTE}`));
	// A browser WebSocket cannot send headers, so ChatGPT uses SSE.
	models.setProvider(throughRoute(catalog(chatgptProvider()), { transport: "sse" }, () => `${origin}${CHATGPT_ROUTE}`));
	// Its ACP server lists the models of the account.
	models.setProvider(antigravityProvider(origin));
	return models;
}

type AgentOptions = {
	models: Models;
	bridge: Pick<Bridge, "request">;
	/** The Figma token for the REST tools (figma_rest, figma_diff_versions) is the credential "figma". */
	credentials: Pick<CredentialStore, "read">;
	/** The key of the file in the REST API, for figma_diff_versions. Null if code.js cannot read it. */
	fileKey: string | null;
	/** The models that the main agent can give to subagents: from the settings. */
	subagentModels(): string[];
	/** The folders that local helpers share, and their files. `subscribe` gives each change of the folders. */
	local?: { files: LocalFiles; subscribe(listener: (folders: string[]) => void): void };
	/** Whether the FigPal command has a browser (Chrome of the user): then the agent gets the browser tools. */
	browser?: boolean;
};

/** Opens the Harness on `storage` and continues the runs that a restart stopped. `threads.ts` opens the threads. */
export async function startAgent(storage: Storage, options: AgentOptions): Promise<Harness> {
	const registry = createRegistry();
	registry.install(figmaExtension(options.bridge, options.credentials, options.fileKey));
	registry.install(skillsExtension());
	registry.install(webExtension());
	if (options.browser) registry.install(browserExtension());
	registry.install(subagentExtension({ subagentModels: options.subagentModels }));
	registry.install(imagesExtension());
	// Last: the user's rules come after FigPal's own instructions.
	registry.install(rulesExtension(options.bridge));
	// The file tools only while a helper shares folders.
	options.local?.subscribe((folders) => {
		const extension = localExtension(options.local!.files, folders);
		if (folders.length) registry.install(extension);
		else registry.uninstall(extension);
	});
	// pi-durable reports failures of the storage, tasks and extensions here, and nowhere else.
	const onReport = (report: Report) => console.error("FigPal agent:", report);
	const harness = await Harness.open(storage, { models: options.models, registry, onReport }, context);
	harness.resume();
	return harness;
}

/**
 * Opens the agent of a file in the browser. The storage of a file can have one owner at a time, so a Web Lock guards
 * it while the page lives. Returns "locked" if another FigPal window has the file open.
 */
export function openAgent(fileId: string, options: AgentOptions): Promise<Harness | "locked"> {
	const name = `figpal:file:${fileId}`;
	// Without this, the browser can clear IndexedDB (and the threads) when the disk is full.
	navigator.storage.persist().catch((error) => console.error("FigPal storage:", error));
	return new Promise((resolve, reject) => {
		void navigator.locks.request(name, { ifAvailable: true }, async (lock) => {
			if (!lock) {
				resolve("locked");
				return;
			}
			try {
				resolve(await startAgent(await IndexedDbStorage.open(name), options));
			} catch (error) {
				reject(error);
				return;
			}
			await new Promise(() => {});
		});
	});
}

/**
 * The model gets the file and the page before the text, and the nodes of each chip in the text. The selection goes
 * only as chips: a chip that the user removed is not sent. The transcript shows the text with its chips.
 */
export function userInput(text: string, file: FileInfo, attachments: readonly CompleteAttachment[] = []): InputSubmissionDraft {
	const name = file.fileKey ? `${clean(file.fileName)} (key ${file.fileKey})` : clean(file.fileName);
	const block = `<figma>\nFile: ${name}\nPage: ${describeNode(file.page)}\n</figma>`;
	const typed = `${block}\n\n${chipsForModel(text)}`;
	if (attachments.length === 0) return { type: "input", content: typed, entry: { kind: UserText.kind, data: { text } } };
	// Images go to the model as images, text files as text (assistant-ui wraps them in <attachment name="…">).
	const parts = attachments.flatMap((attachment) =>
		attachment.content.flatMap((part): (TextContent | ImageContent)[] =>
			part.type === "text" ? [{ type: "text", text: part.text }] : part.type === "image" ? [imageContent(part.image)] : [],
		),
	);
	// The names, for the chips of the sent message. The images stay in the model content only.
	const files = attachments.map(({ name, type, contentType }) => ({ name, type, ...(contentType && { contentType }) }));
	return { type: "input", content: [{ type: "text", text: typed }, ...parts], entry: { kind: UserText.kind, data: { text, files } } };
}

/** A data URL, "data:image/png;base64,…", as an image for the model. */
function imageContent(url: string): ImageContent {
	const match = /^data:([^;,]+);base64,(.*)$/.exec(url);
	if (!match) throw new Error("FigPal can send only images as data URLs.");
	return { type: "image", mimeType: match[1]!, data: match[2]! };
}
