// Start-up and everything around the chat: the threads, the accounts and the settings.

import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { AgentChange, Conversation, ConversationId, DocumentWatch, EntryId, Harness, SubmissionId } from "@earendil-works/pi-durable";
import type { FileInfo } from "@figpal/shared";
import {
	Button,
	ChevronDownIcon,
	ChevronLeftIcon,
	Dialog,
	EyeClosedIcon,
	IconButton,
	Paragraph,
	PlusIcon,
	SegmentedControl,
	SlidersIcon,
	Tabs,
	Text,
	Tooltip,
} from "figma-kit";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Accounts, errorText, FIGMA, TokenAccount } from "./accounts";
import { createAgentModels, openAgent } from "./agent";
import { hasBrowser } from "./extensions/browser";
import { applyStagedImport } from "./backup";
import { BackupSettings } from "./backup-panel";
import type { Bridge } from "./bridge";
import { Chat } from "./chat";
import { uiCredentials } from "./credentials";
import { localModelsStore } from "./providers/remote-catalog";
import { clampThinkingLevel, type Models } from "@earendil-works/pi-ai/models";
import { defaultModel, enabledModelGroups, loadSettings, type Settings, saveSettings, TEXT_SIZES, type TextSize, textModel } from "./settings";
import { chipLabels } from "./node-chips";
import { RulesPanel } from "./rules-panel";
import { SkillsPanel } from "./skills-panel";
import { connectLocal, type LocalFiles, type LocalState } from "./local";
import { LocalHelperSettings } from "./local-panel";
import { installDefaultSkills } from "./skills/defaults";
import { EnabledModels, TextModel } from "./enabled-models";
import { UpdateNotice, UpdateSettings, useUpdate } from "./update-panel";
import { type FoldingGroup, OPEN_GROUPS, ThreadList, threadTitle, UnreadDot } from "./thread-list";
import {
	currentThread,
	archiveThread,
	forkThread,
	nameThread,
	newThread,
	doneWatcher,
	noteMessage,
	renameThread,
	selectThread,
	settleThread,
	type ThreadList as List,
	Threads,
} from "./threads";

type Phase =
	| { kind: "starting" }
	| { kind: "failed"; message: string }
	/** A backup goes in before FigPal opens its storage. `blocked`: FigPal in another file has a database open. */
	| { kind: "importing"; blocked: boolean }
	| { kind: "locked" }
	| { kind: "ready"; harness: Harness };

const INIT_TIMEOUT_MS = 5000;

/** The agent of a new thread: the saved model, or the default model of the first connected provider. */
function newThreadAgent({ model, thinkingLevel }: Settings, models: Models, connected: ReadonlySet<string>): AgentChange | undefined {
	if (connected.has(model.provider) && models.getModel(model.provider, model.modelId)) return { model, thinkingLevel };
	const fallback = defaultModel(models, connected);
	return fallback && { model: fallback, thinkingLevel };
}

/** Errors of actions after the start: the chat stays open. */
const report = (error: unknown) => console.error("FigPal:", error);
const NO_LOCAL: LocalState = { folders: [], manage: false, home: false };

export function App({ bridge }: { bridge: Bridge }) {
	const [phase, setPhase] = useState<Phase>({ kind: "starting" });
	const [file, setFile] = useState<FileInfo>();
	const [connected, setConnected] = useState<ReadonlySet<string>>();
	const [settings, setSettings] = useState<Settings>();
	const [thread, setThread] = useState<Conversation>();
	const [list, setList] = useState<List>();
	const [showThreads, setShowThreads] = useState(false);
	const [settingsOpen, setSettingsOpen] = useState(false);
	const [settingsTab, setSettingsTab] = useState<string>("models");
	const busy = useRef(false);
	const update = useUpdate();
	const credentials = useMemo(() => uiCredentials(bridge), [bridge]);
	// The catalogs that pi.dev gave before: the agent and the model lists wait for them, so that a chat with a newer model
	// continues.
	const [models, savedCatalogs] = useMemo(() => {
		const models = createAgentModels(credentials, location.origin, localModelsStore());
		return [models, models.refresh({ allowNetwork: false })] as const;
	}, [credentials]);
	// The models for subagents: the enabled models of the connected providers. The agent reads them when it needs them,
	// from the newest settings, without a code.js call.
	const allowedModels = useRef<string[]>([]);
	useEffect(() => {
		if (!settings || !connected) return;
		allowedModels.current = enabledModelGroups(models, connected, settings.enabledModels).flatMap(({ provider, models: list }) =>
			list.map((model) => `${provider.id}/${model.id}`),
		);
	}, [models, settings, connected]);

	const fail = useCallback((error: unknown) => setPhase({ kind: "failed", message: errorText(error) }), []);
	const [local, setLocal] = useState<LocalState>(NO_LOCAL);
	const outsideAgents = useRef(false);
	outsideAgents.current = settings?.outsideAgents ?? false;
	/** The connection to the local helpers, and the folder listeners of the agent: the agent starts before the connection. */
	const [localLink] = useState(() => ({
		connection: undefined as ReturnType<typeof connectLocal> | undefined,
		folders: [] as string[],
		listeners: new Set<(folders: string[]) => void>(),
	}));
	// FigPal looks for helpers once it knows the file: an outside agent can choose the file by its name.
	const fileName = file?.fileName;
	useEffect(() => {
		if (fileName === undefined) return;
		const connection = connectLocal({
			bridge,
			file: fileName,
			allowAgents: () => outsideAgents.current,
			onChange: (state) => {
				setLocal(state);
				localLink.folders = state.folders;
				for (const listener of localLink.listeners) listener(state.folders);
			},
		});
		localLink.connection = connection;
		return () => {
			connection.stop();
			localLink.connection = undefined;
		};
	}, [bridge, fileName, localLink]);


	const openExternal = useCallback(
		(url: string) => bridge.request("open-external", { url }).catch((error) => console.error("FigPal:", error)),
		[bridge],
	);
	const refreshConnected = useCallback(
		() =>
			Promise.all([credentials.list(), savedCatalogs]).then(async ([list]) => {
				setConnected(new Set(list.map((info) => info.providerId)));
				// The newer catalogs of pi.dev, for the connected providers.
				const catalogs = () => JSON.stringify(models.getAllModels());
				const before = catalogs();
				const { errors } = await models.refresh();
				for (const [provider, error] of errors) console.warn(`FigPal: the model list of ${provider}:`, error);
				// Only after a change: a new Set updates the views that read the models with "connected", and a new agent of a
				// new thread.
				if (catalogs() !== before) setConnected((current) => current && new Set(current));
			}, fail),
		[credentials, models, savedCatalogs, fail],
	);

	useEffect(() => {
		if (window.parent === window) {
			setPhase({ kind: "failed", message: "Open FigPal from the Plugins menu in Figma Desktop." });
			return;
		}
		const timer = setTimeout(
			() => setPhase({ kind: "failed", message: "The plugin did not answer. Run FigPal again." }),
			INIT_TIMEOUT_MS,
		);
		const stop = bridge.onEvent((event) => {
			if (event.type === "init") {
				clearTimeout(timer);
				setFile(event.file);
			}
			// The first chip of a new chat comes from the last selection of the user.
			else if (event.type === "selection" && !event.byAgent)
				setFile((current) => current && { ...current, selection: event.selection, selectionCount: event.selectionCount });
			else if (event.type === "page") setFile((current) => current && { ...current, page: event.page });
		});
		bridge.ready();
		return () => {
			stop();
			clearTimeout(timer);
		};
	}, [bridge]);

	const fileId = file?.fileId;
	// The key does not change while FigPal runs: it is part of the file's ID when code.js can read it.
	const fileKey = file?.fileKey ?? null;
	useEffect(() => {
		if (!fileId) return;
		void refreshConnected();
		loadSettings(bridge).then(setSettings, fail);
		const local = {
			files: (request: Parameters<LocalFiles>[0]) =>
				localLink.connection?.files(request) ?? Promise.reject(new Error("FigPal is not connected to a local helper.")),
			subscribe: (listener: (folders: string[]) => void) => {
				localLink.listeners.add(listener);
				listener(localLink.folders);
			},
		};
		applyStagedImport({
			onStart: () => setPhase({ kind: "importing", blocked: false }),
			onBlocked: () => setPhase({ kind: "importing", blocked: true }),
		})
			.then(() => Promise.all([hasBrowser(), savedCatalogs]))
			.then(([browser]) => {
				// In the background: the Skills tab shows an error.
				installDefaultSkills().catch((error) => console.warn("FigPal: default skills:", error));
				return openAgent(fileId, { models, bridge, credentials, fileKey, subagentModels: () => allowedModels.current, local, browser });
			})
			.then(
				// The first failure stays: a later result must not hide it.
				(harness) =>
					setPhase((current) =>
						current.kind === "failed" ? current : harness === "locked" ? { kind: "locked" } : { kind: "ready", harness },
					),
				fail,
			);
	}, [fileId, fileKey, models, savedCatalogs, bridge, credentials, refreshConnected, fail, localLink]);

	const harness = phase.kind === "ready" ? phase.harness : undefined;
	// When the work of a chat ends, it is unread if another chat is open then (also work that a restart continues).
	const [working, setWorking] = useState<ReadonlySet<ConversationId>>(new Set());
	// The folded groups of the chat list, while FigPal is open.
	const [openGroups, setOpenGroups] = useState(OPEN_GROUPS);
	const watchDone = useMemo(() => harness && doneWatcher(harness, report, setWorking), [harness]);

	const openConversation = useCallback(
		async (id: ConversationId) => (harness ? harness.conversation(id, context) : undefined),
		[harness],
	);
	const ready = harness !== undefined && settings !== undefined && connected !== undefined;
	// Undefined until a provider is connected, so that the first thread gets a model that works.
	const agent = useMemo(() => settings && connected && newThreadAgent(settings, models, connected), [settings, models, connected]);

	// The open thread, once. Later changes come from the thread actions.
	useEffect(() => {
		if (!harness || !agent || thread) return;
		currentThread(harness, agent).then(setThread, fail);
	}, [harness, agent, thread, fail]);

	// The thread list exists once a thread is open (currentThread makes it).
	const hasThread = thread !== undefined;
	useEffect(() => {
		if (!harness || !hasThread) return;
		let watch: DocumentWatch<List> | undefined;
		let closed = false;
		harness.watchDoc(Threads, context).then((attached) => {
			if (closed) return void attached?.stop();
			watch = attached;
			if (!attached) return;
			setList(attached.value);
			attached.start(async (call) => {
				if (call.kind === "value") setList(call.value);
			});
		}, fail);
		return () => {
			closed = true;
			void watch?.stop();
		};
	}, [harness, hasThread, fail]);

	if (phase.kind === "failed") return <Notice>{phase.message}</Notice>;
	if (phase.kind === "importing")
		return <Notice>{phase.blocked ? "Close FigPal in your other files. Then the import continues." : "Importing your backup…"}</Notice>;
	if (phase.kind === "locked")
		return <Notice>FigPal is open for this file in another window. Close it, then run FigPal again.</Notice>;
	if (!ready || !file) return null;

	const updateSettings = (change: Partial<Settings>) => {
		const next = { ...settings, ...change };
		setSettings(next);
		saveSettings(bridge, next).catch(report);
	};

	const accounts = (
		<Accounts connected={connected} models={models} credentials={credentials} openExternal={openExternal} onChange={refreshConnected} />
	);
	if (!agent)
		return (
			<div className="flex h-full flex-col justify-center gap-4 p-6">
				<Text size="large" weight="strong">
					Connect a model
				</Text>
				{accounts}
			</div>
		);

	/** One thread action at a time: a double click must not make two threads. Then the chat shows, or the list stays. */
	const run = (action: () => Promise<Conversation>, showChat = true) => {
		if (busy.current) return;
		busy.current = true;
		action()
			.then((next) => {
				setThread(next);
				if (showChat) setShowThreads(false);
			}, fail)
			.finally(() => {
				busy.current = false;
			});
	};
	const current = list?.threads.find((info) => info.id === thread?.id);
	/**
	 * Hides the panel. When no chat and no subagent works, the notice says so; code.js changes the notice only while the
	 * panel is hidden.
	 */
	const hide = () =>
		bridge
			.request("background", { message: "FigPal works in the background." })
			.then(() => harness.waitForIdle(context))
			.then(() => bridge.request("background", { message: "FigPal is done.", update: true }))
			.catch(report);

	return (
		<div className="flex h-full flex-col">
			<header className="flex h-10 shrink-0 items-center gap-1 border-b border-default px-2">
				{showThreads ? (
					<>
						<Tooltip content="Back">
							<IconButton aria-label="Back to the chat" onClick={() => setShowThreads(false)}>
								<ChevronLeftIcon />
							</IconButton>
						</Tooltip>
						<Text weight="strong">Chats</Text>
					</>
				) : (
					// figma-kit's Button does not shrink: a long title would push the icons out of the window.
					<Button variant="text" className="min-w-0 shrink gap-1" onClick={() => setShowThreads(true)}>
						<span className="truncate">{threadTitle(current)}</span>
						{/* Another chat is done and not read. */}
						{list?.threads.some((info) => info.unread && !info.archived && info.id !== thread?.id) && (
							<UnreadDot label="Other chats are unread" />
						)}
						<ChevronDownIcon size="4" />
					</Button>
				)}
				<div className="ml-auto flex shrink-0 gap-1">
					<Tooltip content="New chat">
						<IconButton aria-label="New chat" onClick={() => run(() => newThread(harness, agent))}>
							<PlusIcon />
						</IconButton>
					</Tooltip>
					<Tooltip content="Run in the background">
						<IconButton aria-label="Run in the background" onClick={() => void hide()}>
							<EyeClosedIcon />
						</IconButton>
					</Tooltip>
					<Tooltip content="Settings">
						<IconButton aria-label="Settings" onClick={() => setSettingsOpen(true)}>
							<SlidersIcon />
						</IconButton>
					</Tooltip>
				</div>
			</header>
			<UpdateNotice update={update} />
			{/* Only the chat list scrolls here. The chat scrolls in its own area, so the message box stays in view. */}
			<main className={`min-h-0 flex-1 ${showThreads ? "overflow-y-auto" : "overflow-clip"}`}>
				{showThreads && list ? (
					<ThreadList
						list={list}
						working={working}
						openGroups={openGroups}
						onOpenGroup={(group: FoldingGroup, open: boolean) => setOpenGroups((current) => ({ ...current, [group]: open }))}
						onOpen={(id: ConversationId) =>
							id === thread?.id ? setShowThreads(false) : run(() => selectThread(harness, id))
						}
						onRename={(id, title) => renameThread(harness, id, title).catch(report)}
						onSettle={(id, settled) => settleThread(harness, id, settled).catch(report)}
						// Keep the handle of the open thread, so that its chat does not load again.
						onArchive={(id) =>
							run(async () => {
								const next = await archiveThread(harness, id, agent);
								return next.id === thread?.id ? thread : next;
							}, false)
						}
					/>
				) : (
					thread && (
						<Chat
							key={thread.id}
							thread={thread}
							file={file}
							bridge={bridge}
							models={models}
							connected={connected}
							enabledModels={settings.enabledModels}
							openExternal={openExternal}
							fork={(at: EntryId) => run(() => forkThread(thread, at, current?.title ?? ""))}
							openConversation={openConversation}
							onSend={(text, submission) => {
								const label = chipLabels(text);
								// After the first answer, the text generation model names the chat.
								noteMessage(harness, thread.id, label)
									.then(async (first) => {
										if (!first) return;
										const chat = (await thread.agent(context)).model ?? settings.model;
										const model = textModel(models, connected, settings.textModel, chat);
										const thinking = model && clampThinkingLevel(model, settings.textThinking);
										if (model && thinking) await nameThread(harness, submission, label, { models, model, thinking });
									})
									.catch(report);
								watchDone?.(thread.id);
							}}
							abortSubmission={(id) => harness.abortSubmission(Number(id) as SubmissionId, context, thread.id)}
							textSize={settings.textSize}
							onModelChange={updateSettings}
							onEditModels={() => {
								setSettingsTab("models");
								setSettingsOpen(true);
							}}
						/>
					)
				)}
			</main>
			<Dialog.Root open={settingsOpen} onOpenChange={setSettingsOpen}>
				<Dialog.Portal>
					<Dialog.Popup size="fullscreen" className="flex flex-col">
						{/* Both panels stay mounted: a tab switch must not stop a login or an install. */}
						<Tabs.Root value={settingsTab} onValueChange={setSettingsTab} className="flex min-h-0 flex-1 flex-col">
							{/* "‹ Settings", as "‹ Chats" in the chat list: an X here would sit under the X of the plugin window. */}
							<Dialog.Header className="gap-1 px-2">
								<Tooltip content="Back">
									<Dialog.Close aria-label="Back to the chat">
										<ChevronLeftIcon />
									</Dialog.Close>
								</Tooltip>
								<Dialog.Title>Settings</Dialog.Title>
								<Tabs.List className="ml-auto">
									<Tabs.Tab value="general">General</Tabs.Tab>
									<Tabs.Tab value="rules">Rules</Tabs.Tab>
									<Tabs.Tab value="models">Models</Tabs.Tab>
									<Tabs.Tab value="skills">Skills</Tabs.Tab>
								</Tabs.List>
							</Dialog.Header>
							<Tabs.Panel value="rules" keepMounted className="min-h-0 flex-1 overflow-y-auto data-[hidden]:hidden">
								<Dialog.Section>
									<RulesPanel bridge={bridge} />
								</Dialog.Section>
							</Tabs.Panel>
							<Tabs.Panel value="models" keepMounted className="min-h-0 flex-1 overflow-y-auto data-[hidden]:hidden">
								<Dialog.Section>{accounts}</Dialog.Section>
								<Dialog.Section>
									<EnabledModels
										models={models}
										connected={connected}
										value={settings.enabledModels}
										onChange={(enabledModels) => updateSettings({ enabledModels })}
									/>
								</Dialog.Section>
								<Dialog.Section>
									<TextModel
										models={models}
										connected={connected}
										value={settings}
										onChange={updateSettings}
									/>
								</Dialog.Section>
								<Dialog.Section>
									<div className="flex items-center justify-between gap-2">
										<Text weight="strong" id="text-size">
											Text size
										</Text>
										<SegmentedControl.Root
											aria-labelledby="text-size"
											value={settings.textSize}
											onValueChange={(textSize) => updateSettings({ textSize: textSize as TextSize })}
										>
											{TEXT_SIZES.map((size) => (
												<SegmentedControl.Item key={size} value={size}>
													<SegmentedControl.Text>{size[0]!.toUpperCase() + size.slice(1)}</SegmentedControl.Text>
												</SegmentedControl.Item>
											))}
										</SegmentedControl.Root>
									</div>
								</Dialog.Section>
							</Tabs.Panel>
							<Tabs.Panel value="skills" keepMounted className="min-h-0 flex-1 overflow-y-auto data-[hidden]:hidden">
								<Dialog.Section>
									<SkillsPanel />
								</Dialog.Section>
							</Tabs.Panel>
							<Tabs.Panel value="general" keepMounted className="min-h-0 flex-1 overflow-y-auto data-[hidden]:hidden">
								<Dialog.Section>
									<TokenAccount kind={FIGMA} connected={connected} credentials={credentials} onChange={refreshConnected} />
								</Dialog.Section>
								<LocalHelperSettings
									settings={settings}
									local={local}
									onChange={updateSettings}
									onChangeFolders={(change) => localLink.connection?.changeFolders(change) ?? Promise.resolve()}
								/>
								<BackupSettings />
								<UpdateSettings update={update} />
							</Tabs.Panel>
						</Tabs.Root>
					</Dialog.Popup>
				</Dialog.Portal>
			</Dialog.Root>
		</div>
	);
}

function Notice({ children }: { children: ReactNode }) {
	return (
		<div className="flex h-full items-center justify-center p-6 text-center">
			<Paragraph>{children}</Paragraph>
		</div>
	);
}
