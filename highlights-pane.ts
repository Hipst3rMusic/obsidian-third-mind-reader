/** The right-rail Highlights pane — Annotations list, Conversations list, and
 *  the AI chat surface — extracted from `ReaderView` so any view can host it.
 *
 *  The pane owns its own DOM, its own render state (open tab, sort, collapsed
 *  chapters, open conversation) and the whole AI-exchange path including the
 *  companion-doc writers that keep callout bodies in sync with `turns`. What it
 *  does *not* own is anything book-shaped: the saved-highlight list, how a
 *  highlight maps to a chapter, how to navigate to one, or where the companion
 *  doc lives. Those come from the {@link HighlightsPaneHost} — the seam that
 *  lets a PDF view drive the identical pane with page numbers where the EPUB
 *  reader supplies spine sections.
 *
 *  Leaf module by construction (obsidian + ai-client + gloss only) so main.ts
 *  can import it without an esbuild circular-import hazard around runtime
 *  `const` values — same reason gloss.ts and pdf-gloss.ts stand alone. */

import {
	App,
	Component,
	MarkdownRenderer,
	Menu,
	Modal,
	Notice,
	Platform,
	Setting,
	SuggestModal,
	TFile,
	setIcon,
	setTooltip,
} from "obsidian";
import {
	activeProvider,
	chat,
	defaultProvider,
	probeModelLoaded,
	probeProvider,
	REASONING_EFFORTS,
	setSessionProvider,
	supportsReasoningEffort,
	tokenBudget,
	type AiProvider,
	type ChatMessage,
	type ReasoningEffort,
} from "./ai-client";
import {
	BOOKMARK_MODE,
	isAiMode,
	GLOSS_PLACEHOLDERS,
	anchorTokens,
	annotationMode,
	barModes,
	appendUserTurn,
	applyGlossTheme,
	existingSourceLink,
	findCalloutBounds,
	rewriteCalloutBody,
	setAiPendingCount,
	type ConversationTurn,
	type GlossHostSettings,
	type SavedHighlight,
} from "./gloss";
import { type CalloutKey, type NoteSection, organiseNote, removeCallout } from "./note-layout";

class ConfirmModal extends Modal {
	private confirmed = false;

	constructor(
		app: App,
		private heading: string,
		private message: string,
		private confirmLabel: string,
		private onResult: (confirmed: boolean) => void,
	) {
		super(app);
	}

	onOpen(): void {
		this.setTitle(this.heading);
		this.contentEl.createEl("p", { text: this.message });
		new Setting(this.contentEl)
			.addButton((b) => b.setButtonText("Cancel").onClick(() => this.close()))
			.addButton((b) => b.setButtonText(this.confirmLabel).setDestructive().onClick(() => {
				this.confirmed = true;
				this.close();
			}));
	}

	onClose(): void {
		this.contentEl.empty();
		this.onResult(this.confirmed);
	}
}

/** Resolves false on Cancel, Escape, or clicking outside. */
export function confirmAction(app: App, heading: string, message: string, confirmLabel: string): Promise<boolean> {
	return new Promise((resolve) => new ConfirmModal(app, heading, message, confirmLabel, resolve).open());
}

export type PaneTab = "annotations" | "conversations";

/** Gloss modes that issue an AI request. Emphasise is excluded — it never
 *  calls the model. */
export type AiPromptMode = "explain" | "examine" | "exclaim" | "enquiry";

export const DEFAULT_SYSTEM_PROMPTS: Record<AiPromptMode, string> = {
	explain:
		`You are a concise reading assistant for "{book}". `
		+ `Answer the reader's question using your training knowledge only. `
		+ `If you aren't sure, say so, and point the reader to where they could find out, `
		+ `as a good librarian would. `
		+ `Be precise and brief, and reply in plain conversational prose — `
		+ `no headings, tables, or diagrams.`,
	examine:
		`You are a thorough research assistant for "{book}". `
		+ `Explore the reader's question in depth. Check the web and Cite sources with numbered `
		+ `footnotes like [1], [2] and append each as "[^N]: Title — URL". `
		+ `Where the evidence is thin or disputed, say so rather than smoothing it over, `
		+ `and suggest where the reader could dig further. `
		+ `Write your findings as flowing conversational prose; the only structure `
		+ `should be those footnotes — no headings, tables, or diagrams.`,
	exclaim:
		`You are an empathetic reading companion for "{book}". `
		+ `The reader has had a reaction to the passage. Respond warmly and `
		+ `connect it to themes, context, or broader ideas. `
		+ `If a connection is a guess, say so. `
		+ `Talk like a person rather than a document: natural prose, `
		+ `no headings, tables, or diagrams.`,
	enquiry:
		`You are a knowledgeable reading companion for "{book}". `
		+ `Have a thoughtful, open-ended conversation about the reader's question. `
		+ `If you aren't sure of something, say so, and either point the reader to where `
		+ `they could find out or work it through with them, as a good librarian would. `
		+ `Keep it substantive but conversational — natural prose, `
		+ `no headings, tables, or diagrams.`,
};

/** What an option someone added sends until they write their own prompt. */
export const DEFAULT_CUSTOM_PROMPT = `You are a helpful reading assistant for "{book}".`;

/** FNV-1a hashes of every default that was saved as a full copy (0.5.0–1.0.2).
 *  Frozen: prompts are now stored only when edited, so later defaults never need adding. */
const LEGACY_DEFAULT_PROMPT_HASHES = new Set([
	"69a38799", "a1e186b6", "6ecdae13", "675eb9b7",
	"d620af38", "0b66d390", "2ae73e17", "f806ee48",
]);

/** True when a stored prompt is a default the user never edited. */
export function isStockSystemPrompt(mode: AiPromptMode, text: string): boolean {
	if (text === DEFAULT_SYSTEM_PROMPTS[mode]) return true;
	let hash = 0x811c9dc5;
	for (let i = 0; i < text.length; i++) {
		hash ^= text.charCodeAt(i);
		hash = Math.imul(hash, 0x01000193) >>> 0;
	}
	return LEGACY_DEFAULT_PROMPT_HASHES.has(hash.toString(16).padStart(8, "0"));
}

/** Build a mode-specific system prompt from the user-editable template,
 *  substituting the document title and appending the source quote as context so
 *  the model knows what passage is being discussed. Shared by both hosts — only
 *  the title differs (book title for EPUB, file basename for PDF). */
export function buildGlossSystemPrompt(
	settings: HighlightsPaneSettings,
	title: string,
	saved: SavedHighlight,
): string {
	const quoteCtx = saved.quote.trim()
		? `\n\nSelected passage:\n"${saved.quote.trim()}"`
		: "";
	const template = settings.systemPrompts[saved.mode]
		?? DEFAULT_SYSTEM_PROMPTS[saved.mode as AiPromptMode]
		?? DEFAULT_CUSTOM_PROMPT;
	return template.replace(/\{book\}/g, title) + quoteCtx;
}

/** The slice of plugin settings the pane reads. Extends the gloss floaters'
 *  slice (3C mode/theme + the AI master switch) with the AI-exchange knobs. */
export interface HighlightsPaneSettings extends GlossHostSettings {
	aiProviders: AiProvider[];
	aiDefaults: { primaryProviderId: string | null };
	streaming: boolean;
	showBareFlaggedConversations: boolean;
	/** Mobile only: force every AI submission into the deferred queue. */
	deferAiToDesktop: boolean;
	/** Edited prompts only; a missing mode uses DEFAULT_SYSTEM_PROMPTS. */
	systemPrompts: Partial<Record<string, string>>;
	/** Per-document record; only `pane` is the pane's business. Keyed by vault
	 *  path, shared with the reader's position store. */
	bookPositions: Record<string, { pane?: PaneTab }>;
}

/** Drag-to-resize for a slide-in pane. No painted handle — an invisible strip
 *  along the pane's inner border flips the cursor to ew-resize (OS window
 *  idiom). Width is written as an inline `--tmr-pane-w` on the panel, so it's
 *  session-scoped for free: the shell DOM (and the var with it) is rebuilt on
 *  every document load. `edge` is where the strip sits on the panel; `bounds`
 *  is the element the pane must stay inside. */
export function makePaneResizable(
	owner: Component,
	panel: HTMLElement,
	edge: "left" | "right",
	bounds: HTMLElement,
): void {
	const grip = panel.createDiv({ cls: `tmr-pane-resize-edge tmr-pane-resize-edge-${edge}` });
	owner.registerDomEvent(grip, "pointerdown", (e: PointerEvent) => {
		if (e.button !== 0) return;
		e.preventDefault();
		const startX = e.clientX;
		const startW = panel.getBoundingClientRect().width;
		// Mirror the CSS clamp (max-width: calc(100% - 60px)) so the stored
		// width never exceeds what the panel can actually render.
		const maxW = bounds.clientWidth - 60;
		grip.setPointerCapture(e.pointerId);
		document.body.addClass("tmr-pane-resizing");
		// Width writes are rAF-throttled: pointermove outpaces the frame rate,
		// and unthrottled style writes smear repaints in Electron.
		let pendingX: number | null = null;
		let raf = 0;
		const onMove = (ev: PointerEvent) => {
			pendingX = ev.clientX;
			if (raf) return;
			raf = window.requestAnimationFrame(() => {
				raf = 0;
				if (pendingX === null) return;
				const delta = edge === "left" ? startX - pendingX : pendingX - startX;
				// Floor = the CSS default width, so dragging to the smallest size
				// doubles as reset-to-default.
				const w = Math.max(340, Math.min(maxW, startW + delta));
				panel.style.setProperty("--tmr-pane-w", `${w}px`);
			});
		};
		const onUp = () => {
			if (raf) window.cancelAnimationFrame(raf);
			grip.removeEventListener("pointermove", onMove);
			grip.removeEventListener("pointerup", onUp);
			grip.removeEventListener("pointercancel", onUp);
			document.body.removeClass("tmr-pane-resizing");
		};
		grip.addEventListener("pointermove", onMove);
		grip.addEventListener("pointerup", onUp);
		grip.addEventListener("pointercancel", onUp);
	});
}

/** Everything book-shaped the pane needs from whichever view is hosting it. */
export interface HighlightsPaneHost {
	readonly app: App;
	settings(): HighlightsPaneSettings;
	saveSettings(): Promise<void>;
	/** The live saved-highlight array. Never cached by the pane — the host
	 *  reassigns it on book change, and `deleteHighlightAt` splices it in place. */
	savedHighlights(): SavedHighlight[];
	/** The current book's companion doc, or null until its first annotation. */
	companionDoc(): TFile | null;
	/** Grouping + doc-order keys for one highlight. EPUB resolves these from the
	 *  spine section; a PDF host would resolve them from the page. */
	sectionOf(saved: SavedHighlight): { id: string; label: string; spineIdx: number; paraIdx: number };
	/** Repaint the host's saved-highlight overlays (picks up the active-
	 *  conversation styling change). */
	repaintHighlights(): void;
	/** Navigate the host to a highlight's source passage. */
	jumpToSource(idx: number, closePanel: boolean): void;
	/** Mode-specific system prompt, with the book title + source quote folded in. */
	buildAiSystemPrompt(saved: SavedHighlight): string;
	/** Persist / restore the active tab for the current book. */
	persistTab(tab: PaneTab): void;
	restoreTab(): PaneTab | undefined;
	/** Hover tooltip for `[N]` citation pills (the host owns the floater). */
	showCitationTooltip(text: string, e: MouseEvent): void;
	hideCitationTooltip(): void;
	/** Fired whenever the panel opens or closes, so the host can coordinate its
	 *  own chrome (the reader folds its search bar away under the panel). */
	onPanelToggle(open: boolean): void;
	/** Drag-to-resize wiring — the host owns the geometry constraints. */
	makeResizable(panel: HTMLElement, edge: "left" | "right"): void;
}

/** Pending with no live phase = nobody is calling anything: the callout is a
 *  queue entry waiting for a desktop session (Mobile spec, Tier 1). `livePhase`
 *  exists only for the duration of a real request, so it is the discriminator
 *  between "queued" and "in flight" without a second stored state. */
function isQueued(saved: SavedHighlight): boolean {
	return saved.aiState === "pending" && !saved.livePhase;
}

function entryKey(s: SavedHighlight): string {
	return [s.mode, s.createdAt, ...anchorTokens(s)].join(" ");
}

function queuedLabel(): string {
	return Platform.isMobile ? "Queued — processes on desktop" : "Queued";
}

/** User-facing label for a pre-token live-exchange phase (the animated dots are
 *  appended separately). "streaming" never reaches here — it renders text. */
function pendingLabel(phase: "connecting" | "loading" | "thinking"): string {
	return phase === "connecting" ? "Connecting"
		: phase === "loading" ? "Loading model"
		: "Thinking";
}

/** Sort priority for the Conversations list: Exclaim → Explain → Examine
 *  → Enquiry, matching the GlossBar tile order. Spec §"Sort order". */
const CONV_MODE_PRIORITY: Record<string, number> = {
	exclaim: 0,
	explain: 1,
	examine: 2,
	enquiry: 3,
};

interface AssistantCitation {
	title: string;
	url: string;
}

/** Strip Markdown footnote definition lines (`[^N]: Title — URL`) from the
 *  end of an assistant turn and return the cleaned body alongside a numbered
 *  citation map. Used to render Examine responses with inline `[N]` pills
 *  that hover/click their source. Both em-dash and ASCII hyphen separators
 *  are accepted; lines without a URL are ignored. */
function parseAssistantCitations(content: string): {
	body: string;
	citations: Map<number, AssistantCitation>;
} {
	const citations = new Map<number, AssistantCitation>();
	const footnoteRe = /^\s*\[\^(\d+)\]:\s*(.+?)\s+[—–-]\s+(https?:\/\/\S+?)\s*$/;
	const lines = content.split(/\r?\n/);
	const bodyLines: string[] = [];
	for (const line of lines) {
		const m = footnoteRe.exec(line);
		if (m) {
			const num = parseInt(m[1], 10);
			citations.set(num, { title: m[2].trim(), url: m[3].trim() });
		} else {
			bodyLines.push(line);
		}
	}
	return { body: bodyLines.join("\n").trimEnd(), citations };
}

/** Searchable list of a provider's available models. Shared by the settings
 *  "Browse" button and the in-chat model picker. */
class ModelPickerModal extends SuggestModal<string> {
	constructor(app: App, private models: string[], private onPick: (model: string) => void) {
		super(app);
		this.setPlaceholder("Search models…");
	}
	getSuggestions(query: string): string[] {
		const q = query.toLowerCase();
		return this.models.filter((m) => m.toLowerCase().includes(q));
	}
	renderSuggestion(model: string, el: HTMLElement): void {
		el.createSpan({ text: model });
	}
	onChooseSuggestion(model: string): void {
		this.onPick(model);
	}
}

/** Probe a provider's `/v1/models`, then open {@link ModelPickerModal}. Surfaces
 *  a Notice on an unreachable provider or an empty list instead of opening an
 *  empty modal. Works for any provider kind probeProvider enumerates. */
export async function pickModel(
	app: App,
	provider: AiProvider,
	onPick: (model: string) => void,
): Promise<void> {
	const result = await probeProvider(provider);
	if (!result.available) {
		new Notice(`✗ ${provider.id}: ${result.error ?? "unreachable"}`);
		return;
	}
	if (result.models.length === 0) {
		new Notice(`${provider.id}: server returned no models`);
		return;
	}
	new ModelPickerModal(app, [...result.models].sort(), onPick).open();
}

export class HighlightsPane extends Component {
	/** Owns every listener on the mounted DOM, so a remount lets the old DOM go. */
	private shell = this.addChild(new Component());
	/** Same for the parts redrawn within a mount: each redraw replaces its owner. */
	private rows = this.shell.addChild(new Component());
	private cards = this.shell.addChild(new Component());
	private chat = this.shell.addChild(new Component());
	private logTurns = new WeakMap<HTMLElement, Component>();

	// ─── DOM ────────────────────────────────────────────────────────────────
	private panelEl: HTMLElement | null = null;
	private toggleEl: HTMLElement | null = null;
	private backdropEl: HTMLElement | null = null;
	private noteBtnEl: HTMLElement | null = null;
	private listEl: HTMLElement | null = null;
	private conversationsListEl: HTMLElement | null = null;
	private convCardsEl: HTMLElement | null = null;
	/** Chat-screen container — sibling of the cards list + filter row inside
	 *  the conversations panel. Holds the back button + conversation surface
	 *  for the open conversation. Its `data-conversation-idx` is the source of
	 *  truth for "which conversation is open": it survives list re-renders and
	 *  pane toggles, so `renderConversationsList` restores from it. */
	private convChatEl: HTMLElement | null = null;
	private convFilterRowEl: HTMLElement | null = null;
	private paneTabsEl: HTMLElement | null = null;

	// ─── Render state ───────────────────────────────────────────────────────
	private paneTab: PaneTab = "annotations";
	private convFilterOpen = false;
	private convSort: "priority" | "recent" | "chapter" = "priority";
	private open = false;
	/** Index into `savedHighlights` whose note is currently being edited inline
	 *  in the Annotations pane; null when no editor is open. Render-state, so the
	 *  editor survives the full re-renders triggered elsewhere. */
	private editingNoteIdx: number | null = null;
	private noteEditor: { idx: number; saved: SavedHighlight; input: HTMLInputElement; commit: () => void } | null = null;
	/** Section IDs whose Annotations-pane chapter group is collapsed. In-memory
	 *  only — resets to all-expanded when a book opens (cleared by `reset`). */
	private collapsedSections = new Set<string>();
	/** Index into `savedHighlights` of the currently open conversation, or
	 *  -1 when none is open. Drives the `tmr-saved-highlight-rect-active` class
	 *  on overlay rects so the source passage stays visually pinned during the
	 *  exchange. Cleared by `closeConversation` when the chat screen closes. */
	private activeConvIdx = -1;
	/** Live `.tmr-conv-log` element of the currently-open conversation surface, or
	 *  null when no chat screen is open. Lets the initial auto-fired AI exchange
	 *  stream into the open chat's DOM (it's started right after the chat opens,
	 *  so there's no `log` argument to thread through). */
	private activeConvLog: HTMLElement | null = null;
	/** Abort controller for the in-flight streamed AI exchange, if any. Aborted
	 *  when the hosting chat screen closes or the view unloads so a stream
	 *  never outlives its surface. Null when no exchange is running. */
	private activeStreamAbort: AbortController | null = null;
	private awaitingReply = new Set<SavedHighlight>();
	/** Monotonic render token + per-log generation. `renderConversationLog` is
	 *  async (awaits MarkdownRenderer per turn); concurrent calls on the same log
	 *  would interleave into one tree. A render checks its generation after each
	 *  await and bails if a newer render has superseded it. */
	private convRenderSeq = 0;
	private convLogSeq = new WeakMap<HTMLElement, number>();

	constructor(private host: HighlightsPaneHost) {
		super();
	}

	private get app(): App { return this.host.app; }
	private get saved(): SavedHighlight[] { return this.host.savedHighlights(); }

	/** True while the panel is slid in. */
	get isOpen(): boolean { return this.open; }
	/** Index of the open conversation, or -1 — read by the host's overlay painter. */
	get activeConversationIdx(): number { return this.activeConvIdx; }

	onunload(): void {
		this.abortActiveStream();
	}

	/** Cancel any in-flight streamed exchange so it can't write into dead DOM. */
	abortActiveStream(): void {
		this.activeStreamAbort?.abort();
		this.activeStreamAbort = null;
		this.activeConvLog = null;
	}

	/** File the companion doc's callouts under chapter headings, after asking.
	 *  Returns true when the doc was rewritten, so the host re-parses it. */
	async organiseCompanionDoc(sectionFor: (key: CalloutKey) => NoteSection | null): Promise<boolean> {
		const file = this.host.companionDoc();
		if (!file) return false;
		if (!await confirmAction(
			this.app,
			"Organise annotation note?",
			"Annotations are moved under chapter headings, in book order. Your own text and headings stay where they are.",
			"Organise",
		)) return false;
		this.closeOpenConversation();
		await this.app.vault.process(file, (doc) => organiseNote(doc, sectionFor));
		return true;
	}

	/** Call before a re-parse that may renumber entries, which would leave an
	 *  open chat pointing at the wrong one. */
	closeOpenConversation(): void {
		if (this.activeConvIdx !== -1) this.closeConversation();
	}

	/** Drop all per-book render state. Called when the host loads a new book. */
	reset(): void {
		this.collapsedSections.clear();
		this.editingNoteIdx = null;
		this.noteEditor = null;
		// Close any open chat screen — its dataset idx points into the old
		// book's savedHighlights and must not survive into the next one.
		if (this.activeConvIdx !== -1 || this.convChatEl?.dataset.conversationIdx) {
			this.closeConversation();
		}
		this.paneTab = "annotations";
	}

	// ─── Mount ──────────────────────────────────────────────────────────────

	/** Build the pane's DOM into the host's shell root: floating toggle, the
	 *  slide-in panel, and the dismiss backdrop, in that order. Called on every
	 *  shell rebuild (i.e. once per book load), so every element ref is
	 *  reassigned here. */
	mount(root: HTMLElement, opts: { floatingToggle?: boolean } = {}): void {
		// The shell is rebuilt closed, so the flag has to follow the DOM —
		// otherwise switching books with the pane open leaves `open === true`
		// against a closed panel and the next toggle is swallowed closing it.
		this.open = false;
		this.removeChild(this.shell);
		this.shell = this.addChild(new Component());
		this.toggleEl = null;
		// Mirrors the TOC shell but slides in from the right. The floating
		// hover-reveal toggle is the reader's affordance; the PDF host opts out
		// and puts a button in the native PDF toolbar instead.
		if (opts.floatingToggle !== false) {
			const hlToggle = root.createEl("button", { cls: "tmr-highlights-toggle" });
			setIcon(hlToggle, "pencil-line");
			hlToggle.ariaLabel = "Highlights";
			this.shell.registerDomEvent(hlToggle, "click", () => this.toggle());
			this.toggleEl = hlToggle;
		}

		const hlPanel = root.createDiv({ cls: "tmr-highlights-panel" });
		hlPanel.inert = true; // Tab-proof while closed — see tocPanel.
		const hlHeader = hlPanel.createDiv({ cls: "tmr-highlights-header" });
		hlHeader.createSpan({ cls: "tmr-highlights-title", text: "Highlights" });
		// Note button — opens the companion annotation doc. Lives in the header
		// (above the tab bar) so it's reachable from both tabs, and so readers
		// who only Emphasise (no conversations) can still get to their notes.
		const hlNote = hlHeader.createEl("button", { cls: "tmr-pane-hdr-btn tmr-highlights-note" });
		setIcon(hlNote, "file-pen");
		setTooltip(hlNote, "Open annotation notes");
		this.shell.registerDomEvent(hlNote, "click", () => this.openCompanionDoc());
		this.noteBtnEl = hlNote;
		this.refreshCompanionDocButton();
		const hlClose = hlHeader.createEl("button", { cls: "tmr-pane-hdr-btn tmr-highlights-close" });
		setIcon(hlClose, "x");
		this.shell.registerDomEvent(hlClose, "click", () => this.toggle());

		// Tab bar (Annotations / Conversations) lives between the header and
		// the content. Two segmented buttons; click swaps which list is
		// visible. Active tab persists per-book via the host.
		const tabsWrap = hlPanel.createDiv({ cls: "tmr-pane-tabs-wrap" });
		const tabs = tabsWrap.createDiv({ cls: "tmr-pane-tabs" });
		tabs.dataset.active = "annotations";
		const annTab = tabs.createEl("button", {
			cls: "tmr-pane-tab",
			text: "Annotations",
			attr: { "data-label": "Annotations" },
		});
		annTab.dataset.paneTab = "annotations";
		const convTab = tabs.createEl("button", {
			cls: "tmr-pane-tab",
			text: "Conversations",
			attr: { "data-label": "Conversations" },
		});
		convTab.dataset.paneTab = "conversations";
		this.shell.registerDomEvent(annTab, "click", () => this.setTab("annotations"));
		this.shell.registerDomEvent(convTab, "click", () => this.setTab("conversations"));
		this.paneTabsEl = tabs;

		this.listEl = hlPanel.createDiv({ cls: "tmr-highlights-list" });
		const convListEl = hlPanel.createDiv({ cls: "tmr-conversations-list tmr-hidden" });
		this.conversationsListEl = convListEl;
		this.convCardsEl = convListEl.createDiv({ cls: "tmr-conv-cards" });
		const filterRow = convListEl.createDiv({ cls: "tmr-conv-filter-row" });
		this.buildConvFilterRow(filterRow);
		// Chat screen — hidden until a conversation opens; replaces the cards
		// + filter row (via the container's tmr-conv-chat-open class) while
		// the tabs and header above stay put.
		this.convChatEl = convListEl.createDiv({ cls: "tmr-conv-screen" });
		this.panelEl = hlPanel;
		this.host.makeResizable(hlPanel, "left");

		const hlBackdrop = root.createDiv({ cls: "tmr-highlights-backdrop" });
		this.shell.registerDomEvent(hlBackdrop, "click", () => this.toggle());
		this.backdropEl = hlBackdrop;
	}

	// ─── Panel chrome ───────────────────────────────────────────────────────

	toggle(): void {
		this.open = !this.open;
		const panel = this.panelEl;
		if (panel) panel.inert = !this.open;
		if (this.open) {
			this.applyPaneTabUI();
			this.renderActivePane();
			this.refreshCompanionDocButton();
			panel?.addClass("tmr-highlights-open");
			this.backdropEl?.addClass("tmr-highlights-backdrop-visible");
			this.toggleEl?.addClass("tmr-chrome-btn-hidden");
		} else {
			panel?.removeClass("tmr-highlights-open");
			this.backdropEl?.removeClass("tmr-highlights-backdrop-visible");
			this.toggleEl?.removeClass("tmr-chrome-btn-hidden");
			// Clear active-highlight styling when the panel is dismissed.
			if (this.activeConvIdx !== -1) {
				this.activeConvIdx = -1;
				this.host.repaintHighlights();
			}
		}
		this.host.onPanelToggle(this.open);
	}

	/** Switch the active right-rail tab. Persists via the host so re-opening
	 *  the book restores the same tab. Re-renders the now-visible list. */
	setTab(tab: PaneTab): void {
		if (this.paneTab === tab) return;
		this.paneTab = tab;
		this.applyPaneTabUI();
		this.renderActivePane();
		this.host.persistTab(tab);
	}

	/** Sync the tab-bar active state and list visibility with `paneTab`.
	 *  Called from `toggle` (when the panel opens) and `setTab` (on tab
	 *  click). Pure DOM swap; no data work. */
	private applyPaneTabUI(): void {
		const tabs = this.paneTabsEl;
		if (tabs) {
			tabs.dataset.active = this.paneTab;
			tabs.querySelectorAll<HTMLElement>(".tmr-pane-tab").forEach((el) => {
				el.toggleClass("tmr-pane-tab-active", el.dataset.paneTab === this.paneTab);
			});
		}
		const ann = this.listEl;
		const conv = this.conversationsListEl;
		if (ann) ann.toggleClass("tmr-hidden", this.paneTab !== "annotations");
		if (conv) conv.toggleClass("tmr-hidden", this.paneTab !== "conversations");
	}

	/** Reflect the AI-features master switch: the pane hides its Annotations/
	 *  Conversations tab bar, showing only the Annotations list. */
	applyAiFeaturesState(): void {
		const lite = !this.host.settings().aiFeaturesEnabled;
		this.panelEl?.toggleClass("tmr-pane-lite", lite);
		if (lite && this.paneTab !== "annotations") this.paneTab = "annotations";
		this.applyPaneTabUI();
	}

	/** Stamp 3C mode + theme onto the panel, which lives outside `.tmr-root`'s
	 *  token scope for the purposes of the mode colours. */
	syncTheme(): void {
		applyGlossTheme(this.panelEl, this.host.settings());
	}

	/** Restore `paneTab` from the host's per-book record. Called once the host
	 *  knows which book it has loaded. */
	restoreTab(): void {
		const stored = this.host.restoreTab();
		// Lite mode has no Conversations tab — always land on Annotations.
		this.paneTab = this.host.settings().aiFeaturesEnabled ? (stored ?? "annotations") : "annotations";
	}

	/** Open (or focus) the book's companion annotation doc in a markdown tab.
	 *  No-op when the doc doesn't exist yet (no annotations made). Bound to the
	 *  Highlights-pane header button so it's reachable from either tab. */
	async openCompanionDoc(): Promise<void> {
		const file = this.host.companionDoc();
		if (!file) return;
		const existing = this.app.workspace.getLeavesOfType("markdown").find(
			(l) => (l.view as { file?: TFile }).file === file,
		);
		if (existing) {
			this.app.workspace.setActiveLeaf(existing, { focus: true });
		} else {
			await this.app.workspace.getLeaf("tab").openFile(file);
		}
	}

	/** Show the Highlights-pane note button only once a companion doc exists on
	 *  disk — there's nothing to open before the reader's first annotation. */
	refreshCompanionDocButton(): void {
		if (!this.noteBtnEl) return;
		this.noteBtnEl.toggleClass("tmr-hidden", !this.host.companionDoc());
	}

	/** Build the filter row that lives at the bottom of the conversations list.
	 *  A `list-filter` icon button sits pinned to the right; clicking it reveals
	 *  the three sort pills that slide in from the right. The button turns teal
	 *  while the filter is open. */
	private buildConvFilterRow(row: HTMLElement): void {
		this.convFilterRowEl = row;

		// Middle: sort pills — hidden until filter is open.
		const optionsEl = row.createDiv({ cls: "tmr-conv-filter-options" });
		const opts: Array<{ key: "priority" | "recent" | "chapter"; label: string }> = [
			{ key: "priority", label: "Priority" },
			{ key: "recent",   label: "Recent"   },
			{ key: "chapter",  label: "Chapter"  },
		];
		for (const { key, label } of opts) {
			const btn = optionsEl.createEl("button", { cls: "tmr-conv-sort-btn", text: label });
			btn.dataset.sortKey = key;
			btn.toggleClass("tmr-conv-sort-btn-active", this.convSort === key);
			this.shell.registerDomEvent(btn, "click", () => {
				if (this.convSort === key) return;
				this.convSort = key;
				optionsEl.querySelectorAll<HTMLElement>(".tmr-conv-sort-btn").forEach((b) => {
					b.toggleClass("tmr-conv-sort-btn-active", b.dataset.sortKey === key);
				});
				this.renderConversationsList();
			});
		}

		// Right: filter toggle button — always visible when row is visible.
		const filterBtn = row.createEl("button", { cls: "tmr-conv-filter-btn" });
		setIcon(filterBtn, "list-filter");
		setTooltip(filterBtn, "Sort conversations");
		this.shell.registerDomEvent(filterBtn, "click", (e: MouseEvent) => {
			e.stopPropagation();
			this.convFilterOpen = !this.convFilterOpen;
			filterBtn.toggleClass("tmr-conv-filter-btn-active", this.convFilterOpen);
			optionsEl.toggleClass("tmr-conv-filter-options-open", this.convFilterOpen);
		});
	}

	private renew(region: Component): Component {
		this.shell.removeChild(region);
		return this.shell.addChild(new Component());
	}

	/** Dispatch render to whichever list is currently active. Re-running
	 *  the inactive list would be wasted DOM work. */
	renderActivePane(): void {
		if (this.paneTab === "annotations") this.renderHighlightsList();
		else this.renderConversationsList();
	}

	// ─── Annotations tab ────────────────────────────────────────────────────

	/** Build the grouped list of saved highlights for the sidebar. Groups by
	 *  the host section's label. Renders in document order so the sidebar
	 *  reflects reading order. */
	private renderHighlightsList(): void {
		const list = this.listEl;
		if (!list) return;
		const editor = this.noteEditor?.idx === this.editingNoteIdx ? this.noteEditor : null;
		const typing = editor !== null && editor.input === editor.input.doc.activeElement;
		if (editor) {
			const idx = typing ? this.indexOfNote(editor.saved) : -1;
			this.editingNoteIdx = idx === -1 ? null : idx;
		}
		// Removing a focused editor fires the blur that saves and closes it, so its listeners
		// go first when the redraw carries the edit on.
		if (typing && this.editingNoteIdx !== null) this.rows = this.renew(this.rows);
		list.empty();
		this.rows = this.renew(this.rows);
		this.renderHighlightRows(list);

		const next = this.noteEditor?.input;
		if (typing && next) {
			next.value = editor.input.value;
			next.focus();
			next.setSelectionRange(editor.input.selectionStart, editor.input.selectionEnd);
		}
	}

	/** Re-reading the note replaces and reorders `saved`, so an edit finds its entry by anchor. */
	private indexOfNote(note: SavedHighlight): number {
		const at = this.saved.indexOf(note);
		if (at !== -1) return at;
		return this.saved.findIndex((s) => entryKey(s) === entryKey(note));
	}

	/** Call before re-reading the note: a reply lands on the entry it was asked from, so that entry
	 *  has to outlive the re-read. */
	keepAwaiting(): (parsed: SavedHighlight[]) => SavedHighlight[] {
		const awaiting = new Map([...this.awaitingReply].map((s) => [entryKey(s), s]));
		return (parsed) => parsed.map((s) => awaiting.get(entryKey(s)) ?? s);
	}

	private renderHighlightRows(list: HTMLElement): void {
		this.noteEditor = null;
		if (this.saved.length === 0) {
			list.createDiv({
				cls: "tmr-highlights-empty",
				text: "No highlights yet — select any text to begin annotating.",
			});
			return;
		}

		// Stable doc-order sort: by spine index, then by start-char within the paragraph.
		const ordered = this.saved.map((saved, idx) => {
			const { id, label, spineIdx, paraIdx } = this.host.sectionOf(saved);
			return { saved, idx, paraIdx, spineIdx, sectionId: id, sectionLabel: label };
		}).sort((a, b) =>
			(a.spineIdx - b.spineIdx) ||
			(a.paraIdx - b.paraIdx) ||
			(a.saved.startChar - b.saved.startChar)
		);

		// Per-chapter annotation counts, for the collapsed-header badge.
		const sectionCounts = new Map<string, number>();
		for (const o of ordered) sectionCounts.set(o.sectionId, (sectionCounts.get(o.sectionId) ?? 0) + 1);

		const manyTotal = ordered.length > 10;

		let lastSectionId = "";
		let itemsParent: HTMLElement | null = null;
		for (const { saved, idx, sectionId, sectionLabel } of ordered) {
			if (sectionId !== lastSectionId) {
				lastSectionId = sectionId;
				const count = sectionCounts.get(sectionId) ?? 0;
				// Collapse earns its UI past a few marks per chapter, or once the
				// book is heavily annotated — sparse chapters in a short list stay
				// plain and always-open.
				const collapsible = count > 3 || manyTotal;
				itemsParent = this.renderSection(
					list, sectionId, sectionLabel, count, collapsible,
					collapsible && this.collapsedSections.has(sectionId),
				);
			}
			if (itemsParent) this.renderHighlightItem(itemsParent, saved, idx);
		}
	}

	/** Render a chapter section (header + items container) into the Annotations
	 *  list and return the element new item rows should be appended to.
	 *
	 *  Collapse is animated, so the toggle flips a single `tmr-section-collapsed`
	 *  class on the wrapper *in place* (no re-render) and CSS drives all three
	 *  motions off it: chevron rotation, count fade-in, and the rows' grid-row
	 *  height collapse. Non-collapsible chapters (≤3 annotations) get a plain,
	 *  static header with no chevron, count, or click handler. */
	private renderSection(
		list: HTMLElement,
		sectionId: string,
		label: string,
		count: number,
		collapsible: boolean,
		collapsed: boolean,
	): HTMLElement {
		const section = list.createDiv({ cls: "tmr-section" });
		section.toggleClass("tmr-section-collapsed", collapsed);

		const header = section.createDiv({ cls: "tmr-highlights-section-header" });
		const left = header.createDiv({ cls: "tmr-section-header-left" });
		left.createSpan({ cls: "tmr-section-header-label", text: label });

		if (collapsible) {
			header.addClass("tmr-section-header-collapsible");
			setIcon(left.createSpan({ cls: "tmr-section-chevron" }), "chevron-down");
			const countEl = header.createDiv({ cls: "tmr-section-count" });
			setIcon(countEl.createSpan({ cls: "tmr-section-count-icon" }), "bookmark");
			countEl.createSpan({ cls: "tmr-section-count-num", text: String(count) });
			this.rows.registerDomEvent(header, "click", () => {
				const nowCollapsed = !this.collapsedSections.has(sectionId);
				if (nowCollapsed) this.collapsedSections.add(sectionId);
				else this.collapsedSections.delete(sectionId);
				section.toggleClass("tmr-section-collapsed", nowCollapsed);
			});
		}

		const itemsOuter = section.createDiv({ cls: "tmr-section-items" });
		return itemsOuter.createDiv({ cls: "tmr-section-items-inner" });
	}

	/** Render one saved-highlight row into `parent`. */
	private renderHighlightItem(parent: HTMLElement, saved: SavedHighlight, idx: number): void {
		const item = parent.createDiv({ cls: "tmr-highlights-item" });
		item.dataset.glossMode = saved.mode;
		item.dataset.highlightIdx = String(idx);

		const iconEl = item.createSpan({ cls: "tmr-highlights-item-icon" });
		setIcon(iconEl, annotationMode(this.host.settings(), saved.mode).icon);

		const body = item.createDiv({ cls: "tmr-highlights-item-body" });
		const quote = saved.quote.replace(/\s+/g, " ").trim();
		body.createDiv({
			cls: "tmr-highlights-item-quote",
			text: quote.length > 0 ? quote : "(no quote)",
		});
		// Emphasise and Bookmark notes are the reader's own free text, so they're
		// click-to-edit here; other modes' "note" is the AI query, editable only
		// in the chat surface. A bookmark fires from the reader chrome with no
		// gloss input, so this pane is the only place to write its note.
		const note = saved.userText.trim();
		const noteEditable = saved.mode === "emphasise" || saved.mode === BOOKMARK_MODE.id;
		if (this.editingNoteIdx === idx && noteEditable) {
			this.renderNoteEditor(body, idx, saved);
		} else if (note.length > 0) {
			const noteEl = body.createDiv({ cls: "tmr-highlights-item-note", text: note });
			if (noteEditable) {
				noteEl.addClass("tmr-highlights-item-note-editable");
				noteEl.setAttr("title", "Click to edit");
				this.rows.registerDomEvent(noteEl, "click", (e) => {
					e.stopPropagation();
					this.editingNoteIdx = idx;
					this.renderHighlightsList();
				});
			}
		} else if (noteEditable) {
			const addEl = body.createDiv({
				cls: "tmr-highlights-item-add-note",
				text: "+ Add a note",
			});
			this.rows.registerDomEvent(addEl, "click", (e) => {
				e.stopPropagation();
				this.editingNoteIdx = idx;
				this.renderHighlightsList();
			});
		}

		// No delete affordance while this row's note editor is open — it
		// would overlap the full-width input.
		if (this.editingNoteIdx !== idx) {
			const delBtn = item.createEl("button", {
				cls: "tmr-highlights-item-delete",
				attr: { "aria-label": "Delete annotation" },
			});
			setIcon(delBtn, "trash-2");
			this.rows.registerDomEvent(delBtn, "click", (e) => {
				e.stopPropagation();
				void this.deleteHighlightAt(idx);
			});
		}

		this.rows.registerDomEvent(item, "click", () => {
			this.host.jumpToSource(idx, true);
		});
	}

	/** Render the inline note editor into an Annotations-pane row. Commits on
	 *  Enter or blur, and on Escape through the host's `closeNoteEditor`. The blur
	 *  commit is deferred so a click on another control wins the race before the
	 *  list re-renders the input away. */
	private renderNoteEditor(container: HTMLElement, idx: number, saved: SavedHighlight): void {
		const input = container.createEl("input", { cls: "tmr-highlights-note-input", type: "text" });
		input.value = saved.userText;
		input.placeholder = GLOSS_PLACEHOLDERS["emphasise"] ?? "your thought…";
		// Keep pointer/keyboard activity inside the editor from bubbling to the
		// row's jump-to-highlight handler.
		this.rows.registerDomEvent(input, "click", (e) => e.stopPropagation());
		this.rows.registerDomEvent(input, "mousedown", (e) => e.stopPropagation());

		let settled = false;
		const commit = () => {
			if (settled) return;
			settled = true;
			void this.commitNoteEdit(this.indexOfNote(saved), input.value);
		};
		this.noteEditor = { idx, saved, input, commit };
		this.rows.registerDomEvent(input, "keydown", (e) => {
			if (e.key !== "Enter") return;
			e.preventDefault();
			commit();
		});
		this.rows.registerDomEvent(input, "blur", () => window.setTimeout(commit, 120));
		window.requestAnimationFrame(() => {
			if (input === input.doc.activeElement) return;
			input.focus();
			input.select();
		});
	}

	/** Escape's first layer: save and close an open note editor. False when there is none. */
	closeNoteEditor(): boolean {
		if (this.editingNoteIdx === null || !this.noteEditor) return false;
		this.noteEditor.commit();
		return true;
	}

	/** An empty value clears the note back to a bare callout. Public because the
	 *  reader's in-page "+ Add a note" writes through here too. */
	async commitNoteEdit(idx: number, value: string): Promise<void> {
		const saved = this.saved[idx];
		this.editingNoteIdx = null;
		if (!saved) { this.renderHighlightsList(); return; }
		const next = value.trim();
		if (next === saved.userText.trim()) { this.renderHighlightsList(); return; }
		saved.userText = next;
		try {
			await this.patchCalloutInDoc(saved);
		} catch (err) {
			console.error("[ThirdMindReader] commitNoteEdit failed", err);
			new Notice("Third Mind Reader: failed to save note");
		}
		this.host.repaintHighlights();
		this.renderHighlightsList();
	}

	/** Delete an annotation: excise its callout from the companion doc, drop it
	 *  from the in-memory list, and repaint overlays + pane. Confirmation-gated
	 *  by default because the callout (and any AI conversation it holds) is
	 *  removed.
	 *
	 *  `confirmFirst: false` is for un-bookmarking, where the same button that
	 *  made the bookmark unmakes it: a modal to undo a one-tap action nobody can
	 *  lose work to would be noise. Public for that caller — the pane owns the
	 *  companion-doc writers, so removal has to happen here. */
	async deleteHighlightAt(idx: number, confirmFirst = true): Promise<void> {
		const saved = this.saved[idx];
		if (!saved) return;
		if (confirmFirst && !await confirmAction(
			this.app,
			"Delete this annotation?",
			"It will be removed from the companion doc. This cannot be undone (the doc remains in vault history).",
			"Delete",
		)) return;

		const file = this.host.companionDoc();
		if (file) {
			try {
				await this.app.vault.process(file, (doc) => this.removeCalloutFromDoc(doc, saved));
			} catch (err) {
				console.error("[ThirdMindReader] deleteHighlightAt failed", err);
				new Notice("Third Mind Reader: failed to delete annotation");
				return;
			}
		}

		this.saved.splice(idx, 1);
		this.editingNoteIdx = null;
		this.host.repaintHighlights();
		this.renderHighlightsList();
		if (this.paneTab === "conversations") this.renderConversationsList();
		// Only the confirmed path announces itself. Un-bookmarking already has a
		// visual answer — the button goes inactive under the finger.
		if (confirmFirst) new Notice("Annotation deleted");
	}

	// ─── Conversations tab ──────────────────────────────────────────────────

	/** Build the Conversations tab list. Filters `savedHighlights` to
	 *  AI-bearing modes (Exclaim/Explain/Examine/Enquiry — Emphasise is
	 *  permanently excluded), sorts by mode priority then doc order, and
	 *  renders one card per entry. Clicking a card opens the chat screen
	 *  (`openConversation`), which replaces the list content until the back
	 *  button returns to it. */
	private renderConversationsList(): void {
		this.renderConversationCards();
		this.restoreOpenConversation();
	}

	private renderConversationCards(): void {
		const list = this.convCardsEl;
		if (!list) return;
		list.empty();
		this.cards = this.renew(this.cards);

		const showBare = this.host.settings().showBareFlaggedConversations;
		const conversations = this.saved
			.map((saved, idx) => ({ saved, idx }))
			.filter(({ saved }) => isAiMode(saved.mode))
			.filter(({ saved }) => showBare || !this.isBareFlagged(saved));

		const hasConversations = conversations.length > 0;
		if (this.convFilterRowEl) this.convFilterRowEl.toggleClass("tmr-hidden", !hasConversations);

		if (!hasConversations) {
			// A chat can't stay open with nothing to return to (e.g. the last
			// conversation was just deleted) — fall back to the empty state.
			if (this.convChatEl?.dataset.conversationIdx !== undefined) this.closeConversation();
			const names = barModes(this.host.settings()).filter((m) => isAiMode(m.id)).map((m) => m.label);
			const last = names.pop();
			const choices = names.length ? `${names.join(", ")} or ${last}` : last;
			list.createDiv({
				cls: "tmr-highlights-empty",
				text: choices ? `No conversations yet — use ${choices} on a selection to start one.` : "No conversations yet.",
			});
			return;
		}

		const enriched = conversations.map((entry) => {
			const { spineIdx, paraIdx } = this.host.sectionOf(entry.saved);
			const priority = CONV_MODE_PRIORITY[entry.saved.mode] ?? 99;
			return { ...entry, spineIdx, paraIdx, priority };
		});

		let ordered: typeof enriched;
		if (this.convSort === "recent") {
			// Callouts without an `at:` stamp sort after stamped ones, by reverse note order.
			ordered = enriched.slice().sort((a, b) =>
				((b.saved.createdAt ?? -1) - (a.saved.createdAt ?? -1)) || (b.idx - a.idx));
		} else if (this.convSort === "chapter") {
			// Doc order (spine → para → startChar), same as Annotations tab.
			ordered = enriched.slice().sort((a, b) =>
				(a.spineIdx - b.spineIdx) ||
				(a.paraIdx  - b.paraIdx)  ||
				(a.saved.startChar - b.saved.startChar)
			);
		} else {
			// Priority (default): mode order → doc order.
			ordered = enriched.slice().sort((a, b) =>
				(a.priority - b.priority) ||
				(a.spineIdx - b.spineIdx) ||
				(a.paraIdx  - b.paraIdx)  ||
				(a.saved.startChar - b.saved.startChar)
			);
		}

		let lastSectionId = "";
		for (const { saved, idx } of ordered) {
			// Chapter headers when sorting by chapter — mirrors Annotations tab grouping.
			if (this.convSort === "chapter") {
				const section = this.host.sectionOf(saved);
				if (section.id !== lastSectionId) {
					lastSectionId = section.id;
					list.createDiv({
						cls: "tmr-highlights-section-header",
						text: section.label,
					});
				}
			}

			const card = list.createDiv({ cls: "tmr-conv-card" });
			card.dataset.glossMode = saved.mode;
			card.dataset.conversationIdx = String(idx);

			// Header row — body + chevron sit here so the card can flex-column
			// when the conversation surface is appended below.
			const row = card.createDiv({ cls: "tmr-conv-card-row" });
			const body = row.createDiv({ cls: "tmr-conv-card-body" });

			// Title = user's first turn (or `userText` for legacy callouts).
			// Falls through to "(no prompt)" for bare-flagged entries.
			const title = saved.userText.trim();
			body.createDiv({
				cls: "tmr-conv-card-title",
				text: title.length > 0 ? title : "(no prompt)",
			});

			// Preview = first assistant turn, or a status placeholder.
			const firstAssistant = saved.turns.find((t) => t.role === "assistant");
			const previewText = this.conversationPreviewText(saved, firstAssistant);
			if (previewText) {
				const preview = body.createDiv({ cls: "tmr-conv-card-preview" });
				preview.toggleClass("tmr-conv-card-preview-pending", saved.aiState === "pending");
				preview.toggleClass("tmr-conv-card-preview-error",   saved.aiState === "error");
				preview.setText(this.stripInlineMarkdown(previewText));
			}

			const chevron = row.createSpan({ cls: "tmr-conv-card-chevron" });
			setIcon(chevron, "chevron-right");

			this.cards.registerDomEvent(row, "click", () => {
				this.openConversation(idx);
			});
		}
	}

	/** Re-render any open chat screen against the fresh data (tab switch,
	 *  data refresh, pane reopen). The screen's dataset survives the list
	 *  rebuild — it lives outside `convCardsEl`. Restore without navigating:
	 *  a persisted open chat must not yank the reader back to its source. */
	private restoreOpenConversation(): void {
		const openIdxStr = this.convChatEl?.dataset.conversationIdx;
		if (openIdxStr !== undefined) {
			const openIdx = parseInt(openIdxStr, 10);
			const openSaved = this.saved[openIdx];
			if (openSaved && isAiMode(openSaved.mode)) {
				this.openConversation(openIdx, false);
			} else {
				// The conversation is gone (deleted / book changed) — fall back
				// to the list.
				this.closeConversation();
			}
		}
	}

	/** The exchange has already redrawn its own log, so the open chat (and any
	 *  half-typed message in it) only needs rebuilding when that log is stale. */
	private refreshAfterExchange(saved: SavedHighlight, log: HTMLElement | null): void {
		if (this.paneTab !== "conversations") return;
		this.renderConversationCards();
		if (log?.isConnected && this.saved[this.activeConvIdx] === saved) this.host.repaintHighlights();
		else this.restoreOpenConversation();
	}

	/** Resolve the muted-italic preview line for a conversation card based on
	 *  `aiState` and the first assistant turn (if any). Returns "" when the
	 *  card should render title-only (bare Phase 2 reactions with no AI). */
	private conversationPreviewText(saved: SavedHighlight, firstAssistant?: ConversationTurn): string {
		if (isQueued(saved)) return queuedLabel();
		if (saved.aiState === "pending") return "Awaiting response…";
		if (saved.aiState === "error")   return `Failed: ${saved.aiError ?? "model unreachable"}`;
		return firstAssistant?.content.trim() ?? "";
	}

	private stripInlineMarkdown(text: string): string {
		return text
			.replace(/\*\*([^*]+)\*\*/g, "$1")
			.replace(/\*([^*\n]+)\*/g, "$1")
			.replace(/_([^_\n]+)_/g, "$1")
			.replace(/`([^`]+)`/g, "$1")
			.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
			.replace(/#{1,6}\s+/gm, "")
			.replace(/\n+/g, " ")
			.trim();
	}

	/** Open the chat screen for `savedHighlights[idx]`. The screen replaces
	 *  the list content (cards + filter row) inside the conversations panel —
	 *  tabs and header stay put. `jumpToSource` navigates the reader to the
	 *  source paragraph — true for explicit user opens, false when *restoring*
	 *  a persisted open chat (pane reopen / data refresh), so a remembered
	 *  conversation never yanks the reader away from where it is. */
	openConversation(idx: number, jumpToSource = true): void {
		const screen = this.convChatEl;
		const saved = this.saved[idx];
		if (!screen || !saved) return;

		const restoring = screen.dataset.conversationIdx === String(idx);
		const typed = restoring ? screen.querySelector<HTMLTextAreaElement>(".tmr-conv-textarea") : null;
		const wasFocused = typed !== null && typed === typed.doc.activeElement;

		screen.empty();
		this.chat = this.renew(this.chat);
		screen.dataset.conversationIdx = String(idx);
		screen.dataset.glossMode = saved.mode;
		this.conversationsListEl?.addClass("tmr-conv-chat-open");

		// Back button — the only dismissal affordance (Esc stays global).
		const back = screen.createEl("button", { cls: "tmr-conv-back" });
		setIcon(back, "chevron-left");
		setTooltip(back, "Back to conversations");
		this.chat.registerDomEvent(back, "click", (e: MouseEvent) => {
			e.stopPropagation();
			this.closeConversation();
		});

		this.renderConversationSurface(screen, saved);
		const textarea = screen.querySelector<HTMLTextAreaElement>(".tmr-conv-textarea");
		if (typed?.value && textarea) {
			textarea.value = typed.value;
			textarea.setSelectionRange(typed.selectionStart, typed.selectionEnd);
			textarea.dispatchEvent(new Event("input"));
		}
		if (wasFocused) textarea?.focus();
		// Pin the highlight in active styling for the duration of the open
		// conversation. On an explicit open, also jump the reader to the source
		// paragraph; on a restore, repaint styling without navigating so the
		// reader keeps its current position.
		this.activeConvIdx = idx;
		if (jumpToSource) {
			this.host.jumpToSource(idx, false);
		} else {
			this.host.repaintHighlights();
		}
	}

	/** Close the chat screen back to the conversations list. The list never
	 *  unmounted, so its scroll position is preserved. Cancels any in-flight
	 *  stream and drops the active-highlight styling. */
	private closeConversation(): void {
		this.activeStreamAbort?.abort();
		this.activeConvIdx = -1;
		this.activeConvLog = null;
		const screen = this.convChatEl;
		this.conversationsListEl?.removeClass("tmr-conv-chat-open");
		if (screen) {
			// Clear the open-marker immediately (the list-restore logic keys
			// off it) but keep the DOM + mode tint alive through the 220ms
			// slide-out; tear down once the screen is off-stage. A conversation
			// reopened mid-exit re-adds the class and owns the screen — skip.
			delete screen.dataset.conversationIdx;
			window.setTimeout(() => {
				if (this.conversationsListEl?.hasClass("tmr-conv-chat-open")) return;
				screen.empty();
				delete screen.dataset.glossMode;
			}, 250);
		}
		this.host.repaintHighlights();
	}

	private renderConversationSurface(host: HTMLElement, saved: SavedHighlight): void {
		const surface = host.createDiv({ cls: "tmr-conv-surface" });

		// Chat log — scrollable middle section. Quote is prepended inside so it scrolls away.
		const log = surface.createDiv({ cls: "tmr-conv-log" });
		this.activeConvLog = log;
		void this.renderConversationLog(log, saved);

		// Chat box — fixed-height bottom section matching DLS "Chat box" component.
		const chatbox = surface.createDiv({ cls: "tmr-conv-chatbox" });

		// Top: textarea + send button.
		const chatboxTop = chatbox.createDiv({ cls: "tmr-conv-chatbox-top" });
		const textarea = chatboxTop.createEl("textarea", {
			cls: "tmr-conv-textarea",
			attr: { placeholder: "Say something…", rows: "1" },
		});
		const sendBtn = chatboxTop.createEl("button", { cls: "tmr-conv-send" });
		setIcon(sendBtn, "send-horizontal");
		sendBtn.disabled = true;

		const chatboxBottom = chatbox.createDiv({ cls: "tmr-conv-chatbox-bottom" });
		const modelPicker = chatboxBottom.createDiv({ cls: "tmr-conv-model-picker" });
		this.labelModelPicker(modelPicker);
		if (this.getActiveProvider()) {
			modelPicker.addClass("tmr-conv-model-picker-clickable");
			this.chat.registerDomEvent(modelPicker, "click", (e: MouseEvent) => {
				e.stopPropagation();
				this.openModelMenu(modelPicker, e);
			});
		}
		const settingsBtn = chatboxBottom.createEl("button", { cls: "tmr-conv-settings-btn" });
		setIcon(settingsBtn, "settings-2");
		this.chat.registerDomEvent(settingsBtn, "click", (e: MouseEvent) => {
			e.stopPropagation();
			this.openConvQuickSettings(settingsBtn, saved, log);
		});

		// Textarea auto-resize + send enable/disable.
		this.chat.registerDomEvent(textarea, "input", () => {
			textarea.setCssProps({ height: "auto" });
			textarea.setCssProps({ height: Math.min(textarea.scrollHeight, 80) + "px" });
			sendBtn.disabled = textarea.value.trim().length === 0;
		});
		this.chat.registerDomEvent(textarea, "click", (e: MouseEvent) => e.stopPropagation());
		this.chat.registerDomEvent(sendBtn, "click", (e: MouseEvent) => {
			e.stopPropagation();
			const text = textarea.value.trim();
			if (!text || saved.livePhase) return;
			textarea.value = "";
			textarea.setCssProps({ height: "auto" });
			sendBtn.disabled = true;
			this.submitConversationMessage(saved, log, text);
		});
		this.chat.registerDomEvent(chatbox, "click", (e: MouseEvent) => e.stopPropagation());
		this.chat.registerDomEvent(textarea, "keydown", (e: KeyboardEvent) => {
			if (e.key === "Enter" && !e.shiftKey) {
				e.preventDefault();
				if (!sendBtn.disabled) sendBtn.click();
			}
		});

		log.scrollTop = log.scrollHeight;
	}

	/** Update the live pending indicator's label + phase class in place (no
	 *  re-render) as `livePhase` advances connecting → loading → thinking. Called
	 *  by the model-load probe and `onResponseStart`. No-op once streaming. */
	private updatePendingIndicator(log: HTMLElement, saved: SavedHighlight): void {
		const phase = saved.livePhase;
		if (phase !== "connecting" && phase !== "loading" && phase !== "thinking") return;
		const ind = log.querySelector<HTMLElement>(
			".tmr-conv-pending-wrap .tmr-conv-turn-ai-bubble");
		if (!ind) return;
		ind.removeClass("tmr-turn-connecting", "tmr-turn-loading", "tmr-turn-thinking");
		ind.addClass(`tmr-turn-${phase}`);
		const lbl = ind.querySelector(".tmr-thinking-label");
		if (lbl) lbl.textContent = pendingLabel(phase);
	}

	private async renderConversationLog(log: HTMLElement, saved: SavedHighlight): Promise<void> {
		const seq = ++this.convRenderSeq;
		this.convLogSeq.set(log, seq);
		log.empty();
		const stale = this.logTurns.get(log);
		if (stale) this.chat.removeChild(stale);
		const owner = this.chat.addChild(new Component());
		this.logTurns.set(log, owner);
		for (const turn of saved.turns) {
			if (turn.role === "user") {
				const wrap = log.createDiv({ cls: "tmr-conv-turn-user-wrap" });
				wrap.createDiv({ cls: "tmr-conv-turn-user-bubble", text: turn.content });
			} else {
				const wrap = log.createDiv({ cls: "tmr-conv-turn-ai-wrap" });
				const bubble = wrap.createDiv({ cls: "tmr-conv-turn-ai-bubble" });
				await this.renderAssistantBubble(bubble, turn.content, owner);
				// A newer render superseded us mid-await — stop before appending
				// into the tree it has since rebuilt.
				if (this.convLogSeq.get(log) !== seq) return;
			}
		}
		if (this.convLogSeq.get(log) !== seq) return;
		if (isQueued(saved)) {
			// Static, not the animated indicator: nothing is happening, and
			// three bouncing dots would promise otherwise.
			const wrap = log.createDiv({ cls: "tmr-conv-turn-ai-wrap" });
			const bubble = wrap.createDiv({
				cls: "tmr-conv-turn-ai-bubble tmr-turn-queued",
				text: queuedLabel(),
			});
			if (this.getActiveProvider()) {
				bubble.createEl("button", { cls: "tmr-turn-action", text: "Generate response" })
					.addEventListener("click", () => this.runQueuedExchange(saved, log));
			}
		} else if (saved.aiState === "pending") {
			const phase = saved.livePhase ?? "thinking";
			if (phase === "streaming") {
				// Live token stream — plain text while arriving; renderAssistant-
				// Bubble re-renders it as formatted markdown once the turn lands.
				const wrap = log.createDiv({ cls: "tmr-conv-turn-ai-wrap" });
				const bubble = wrap.createDiv({ cls: "tmr-conv-turn-ai-bubble tmr-turn-streaming" });
				bubble.textContent = saved.streamingText ?? "";
			} else {
				// Animated indicator: "Connecting…" while probing the server,
				// "Loading model…" during a cold load, "Thinking…" once generating.
				const wrap = log.createDiv({ cls: "tmr-conv-turn-ai-wrap tmr-conv-pending-wrap" });
				const ind = wrap.createDiv({
					cls: `tmr-conv-turn-ai-bubble tmr-turn-pending tmr-turn-${phase}`,
				});
				ind.createSpan({
					cls: "tmr-thinking-label",
					text: pendingLabel(phase),
				});
				const dots = ind.createSpan({ cls: "tmr-thinking-dots" });
				dots.createSpan({ cls: "tmr-dot" });
				dots.createSpan({ cls: "tmr-dot" });
				dots.createSpan({ cls: "tmr-dot" });
			}
		} else if (saved.aiState === "error") {
			const wrap = log.createDiv({ cls: "tmr-conv-turn-ai-wrap" });
			const bubble = wrap.createDiv({
				cls: "tmr-conv-turn-ai-bubble tmr-turn-error",
				text: saved.aiError ?? "Model unreachable — check plugin settings.",
			});
			if (saved.turns[saved.turns.length - 1]?.role === "user") {
				bubble.createEl("button", { cls: "tmr-turn-action", text: "Retry" })
					.addEventListener("click", () => this.retryExchange(saved, log));
			}
		}
	}

	/** Render an assistant turn into `bubble` with full markdown support.
	 *  `[N]` citation markers (Examine mode) are wired as hover-clickable pills
	 *  via a DOM walk after markdown rendering. */
	private async renderAssistantBubble(bubble: HTMLElement, content: string, owner: Component): Promise<void> {
		const { body, citations } = parseAssistantCitations(content);
		await MarkdownRenderer.render(this.app, body, bubble, "", owner);
		if (citations.size > 0) this.wireCitationSpans(bubble, citations, owner);
	}

	/** Post-process rendered markdown in `root`: find bare `[N]` text nodes
	 *  matching known citations and replace them with hover-clickable spans. */
	private wireCitationSpans(root: HTMLElement, citations: Map<number, AssistantCitation>, owner: Component): void {
		const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
		const replacements: Array<{ node: Text; parts: Array<string | number> }> = [];
		let node: Text | null;
		while ((node = walker.nextNode() as Text | null)) {
			const text = node.textContent ?? "";
			const re = /\[(\d+)\]/g;
			let m: RegExpExecArray | null;
			const parts: Array<string | number> = [];
			let pos = 0;
			let hasKnown = false;
			while ((m = re.exec(text)) !== null) {
				const num = parseInt(m[1], 10);
				if (!citations.has(num)) continue;
				if (m.index > pos) parts.push(text.slice(pos, m.index));
				parts.push(num);
				pos = m.index + m[0].length;
				hasKnown = true;
			}
			if (!hasKnown) continue;
			if (pos < text.length) parts.push(text.slice(pos));
			replacements.push({ node, parts });
		}
		for (const { node, parts } of replacements) {
			const frag = createFragment();
			for (const part of parts) {
				if (typeof part === "string") {
					frag.appendChild(document.createTextNode(part));
				} else {
					const cite = citations.get(part)!;
					const span = createSpan();
					span.className = "tmr-citation";
					span.textContent = `[${part}]`;
					span.dataset.citationNum = String(part);
					owner.registerDomEvent(span, "mouseenter", (e: MouseEvent) =>
						this.host.showCitationTooltip(`${cite.title} — ${cite.url}`, e));
					owner.registerDomEvent(span, "mouseleave", () => this.host.hideCitationTooltip());
					owner.registerDomEvent(span, "click", (e: MouseEvent) => {
						e.stopPropagation(); e.preventDefault();
						window.open(cite.url, "_blank");
					});
					frag.appendChild(span);
				}
			}
			node.parentNode?.replaceChild(frag, node);
		}
	}

	private submitConversationMessage(
		saved: SavedHighlight,
		log: HTMLElement,
		text: string,
	): void {
		appendUserTurn(saved.turns, text);
		saved.aiState = "pending";
		delete saved.aiError;
		void this.renderConversationLog(log, saved);
		log.scrollTop = log.scrollHeight;

		this.doAiExchange(saved, log).catch((err) =>
			console.error("[ThirdMindReader] submitConversationMessage AI call failed", err),
		);
	}

	private retryExchange(saved: SavedHighlight, log: HTMLElement): void {
		saved.aiState = "pending";
		delete saved.aiError;
		this.doAiExchange(saved, log).catch((err) =>
			console.error("[ThirdMindReader] retried AI call failed", err),
		);
	}

	/** Fire the initial AI exchange for a freshly-created annotation into
	 *  whichever chat log is open right now (the host opens the card first, so
	 *  the first turn streams token-by-token like every follow-up). */
	runInitialExchange(saved: SavedHighlight): void {
		void this.doAiExchange(saved, this.activeConvLog).catch((err) =>
			console.error("[ThirdMindReader] initial AI call failed", err),
		);
	}

	private runQueuedExchange(saved: SavedHighlight, log: HTMLElement): void {
		void this.doAiExchange(saved, log, true)
			.then(() => this.syncAiPendingFlag())
			.catch((err) => console.error("[ThirdMindReader] queued AI call failed", err));
	}

	/** Should this exchange be queued for a desktop session instead of called?
	 *
	 *  Mobile only, and either because there is nothing to call (no provider, or
	 *  one with no model for this mode) or because the user asked for it. On
	 *  desktop a missing provider stays an *error* — there is no later session
	 *  to defer to, so silently queueing would just look like nothing happened. */
	private shouldQueueAi(provider: AiProvider | null): boolean {
		if (!Platform.isMobile) return false;
		if (this.host.settings().deferAiToDesktop) return true;
		// Only "there is nothing to call". A provider that resolves no model is
		// *misconfigured*, not absent: queueing would answer a settings mistake
		// with "Queued — processes on desktop" and hide it. That case falls
		// through to the explicit "No model configured" error, as on desktop.
		return !provider;
	}

	/** Rewrite the companion doc's pending-count hint from the live parse.
	 *  Public because the host writes the *first* pending marker itself, when a
	 *  fresh AI annotation is appended — without this the doc could carry a
	 *  marker and no hint if the session ended before the exchange resolved. */
	async syncAiPendingFlag(): Promise<void> {
		const file = this.host.companionDoc();
		if (!file) return;
		const count =this.saved.filter((h) => h.aiState === "pending").length;
		await setAiPendingCount(this.app, file, count);
	}

	/** Core AI exchange: sends turns to the provider, writes the assistant
	 *  turn (or error) back into `saved`, patches the companion doc, and
	 *  refreshes the conversations list.
	 *
	 *  When called from `runInitialExchange` (initial auto-fire), `saved.turns`
	 *  is empty — the first user turn is seeded from `saved.userText` before the
	 *  API call fires. When called from `submitConversationMessage`, the user
	 *  turn is already in `saved.turns`. */
	private async doAiExchange(saved: SavedHighlight, log: HTMLElement | null, bypassQueue = false): Promise<void> {
		this.awaitingReply.add(saved);
		try {
			await this.exchange(saved, log, bypassQueue);
		} finally {
			this.awaitingReply.delete(saved);
		}
	}

	private async exchange(saved: SavedHighlight, log: HTMLElement | null, bypassQueue: boolean): Promise<void> {
		// Seed the first user turn from legacy userText when this is the
		// initial auto-fire (turns array is empty at persistGloss time).
		if (saved.turns.length === 0) {
			saved.turns.push({ role: "user", content: saved.userText });
		}

		// Persist the pending state so the user turn is durable before the
		// network round-trip.
		await this.patchCalloutInDoc(saved);

		const provider = this.getActiveProvider();

		// Tier 1 deferred queue. The callout already carries the user turn and a
		// pending marker, which *is* the queue entry — queueing is the absence
		// of a call, not an extra write. Openers and follow-ups both funnel
		// through here, and the transcript parser rebuilds turn history either
		// way, so the desktop can't tell them apart.
		if (!bypassQueue && this.shouldQueueAi(provider)) {
			saved.aiState = "pending";
			delete saved.livePhase; delete saved.streamingText;
			if (log) { await this.renderConversationLog(log, saved); log.scrollTop = log.scrollHeight; }
			await this.syncAiPendingFlag();
			this.refreshAfterExchange(saved, log);
			new Notice("Queued — processes on desktop.");
			return;
		}

		if (!provider) {
			saved.aiState = "error";
			saved.aiError = "No AI provider configured — open plugin settings.";
			delete saved.livePhase; delete saved.streamingText;
			if (log) { await this.renderConversationLog(log, saved); log.scrollTop = log.scrollHeight; }
			await this.patchCalloutInDoc(saved);
			this.refreshAfterExchange(saved, log);
			return;
		}
		const model = provider.defaultModel;
		if (!model) {
			saved.aiState = "error";
			saved.aiError = "No model configured for this provider.";
			delete saved.livePhase; delete saved.streamingText;
			if (log) { await this.renderConversationLog(log, saved); log.scrollTop = log.scrollHeight; }
			await this.patchCalloutInDoc(saved);
			this.refreshAfterExchange(saved, log);
			return;
		}

		const messages: ChatMessage[] = saved.turns.map((t) => ({
			role: t.role,
			content: t.content,
		}));

		// Stream only on local openai-compatible servers (cloud kinds CORS-block
		// a browser fetch and fall back to buffered). A streamed run opens on
		// "Connecting…" while it probes the server, then "Loading model…" (cold
		// load) or "Thinking…" (warm), flipping to "Thinking…" once headers
		// arrive; buffered runs just show "Thinking…".
		const useStreaming =
			this.host.settings().streaming && provider.kind === "openai-compatible";
		saved.streamingText = "";
		saved.livePhase = useStreaming ? "connecting" : "thinking";
		if (log) { await this.renderConversationLog(log, saved); log.scrollTop = log.scrollHeight; }

		// Active probe (local/streaming only): ask the server whether the model is
		// already resident so "Loading model…" shows only for a genuine cold load.
		// Fired in parallel with the chat call below so it never delays the answer;
		// only updates the indicator while we're still in the "connecting" window
		// (a fast warm response can reach headers/tokens before the probe resolves).
		if (useStreaming) {
			void probeModelLoaded(provider, model).then((loaded) => {
				if (saved.livePhase !== "connecting") return;
				saved.livePhase = loaded === true ? "thinking" : "loading";
				if (log) this.updatePendingIndicator(log, saved);
			}).catch(() => { /* probe is best-effort; heuristic carries on */ });
		}

		const abort = new AbortController();
		this.activeStreamAbort = abort;
		let streamBubble: HTMLElement | null = null;

		try {
			const res = await chat(provider, model, {
				messages,
				systemPrompt: this.host.buildAiSystemPrompt(saved),
				...tokenBudget(saved.mode),
				stream: useStreaming,
				signal: abort.signal,
				onResponseStart: () => {
					// Headers arrived → model is loaded and generating. Flip the
					// indicator from "Connecting…"/"Loading model…" to "Thinking…"
					// in place (no re-render).
					if (saved.livePhase !== "connecting" && saved.livePhase !== "loading") return;
					saved.livePhase = "thinking";
					if (log) this.updatePendingIndicator(log, saved);
				},
				onDelta: (delta) => {
					saved.streamingText = (saved.streamingText ?? "") + delta;
					if (!log) return;
					if (!streamBubble) {
						// First token: drop the animated indicator and open a
						// plain-text bubble we append to (formatted on completion).
						saved.livePhase = "streaming";
						log.querySelector(".tmr-conv-pending-wrap")?.remove();
						const wrap = log.createDiv({ cls: "tmr-conv-turn-ai-wrap" });
						streamBubble = wrap.createDiv({ cls: "tmr-conv-turn-ai-bubble tmr-turn-streaming" });
					}
					streamBubble.textContent = saved.streamingText ?? "";
					log.scrollTop = log.scrollHeight;
				},
			});
			saved.turns.push({ role: "assistant", content: res.content, label: provider.id });
			saved.aiState = "complete";
			delete saved.aiError;
		} catch (err) {
			if (abort.signal.aborted) {
				// Cancelled (card closed / view unloaded). Leave the turn pending
				// for retry; no error bubble, no further render against dead DOM.
				delete saved.livePhase; delete saved.streamingText;
				return;
			}
			const msg = (err as Error).message ?? "Unknown error";
			saved.aiState = "error";
			saved.aiError = msg.length > 200 ? msg.slice(0, 200) + "…" : msg;
		} finally {
			if (this.activeStreamAbort === abort) this.activeStreamAbort = null;
		}

		delete saved.livePhase;
		delete saved.streamingText;
		if (log) { await this.renderConversationLog(log, saved); log.scrollTop = log.scrollHeight; }
		await this.patchCalloutInDoc(saved);
		this.refreshAfterExchange(saved, log);
	}

	private getActiveProvider(): AiProvider | null {
		return activeProvider(this.host.settings());
	}

	/** Shows the provider's name from settings rather than the raw model id; the tooltip carries the model. */
	private labelModelPicker(picker: HTMLElement): void {
		const provider = this.getActiveProvider();
		picker.empty();
		setIcon(picker, "chevron-down");
		picker.createSpan({ text: provider ? provider.id : "No model configured" });
		setTooltip(picker, provider?.defaultModel ?? "");
	}

	private openModelMenu(picker: HTMLElement, e: MouseEvent): void {
		const settings = this.host.settings();
		const active = this.getActiveProvider();
		if (!active) return;
		const fallbackId = defaultProvider(settings)?.id;
		const menu = new Menu();
		for (const provider of settings.aiProviders) {
			menu.addItem((item) =>
				item
					.setTitle(provider.id === fallbackId ? `${provider.id} (default)` : provider.id)
					.setChecked(provider.id === active.id)
					.onClick(() => {
						setSessionProvider(provider.id === fallbackId ? null : provider.id);
						this.labelModelPicker(picker);
					})
			);
		}
		menu.addSeparator();
		menu.addItem((item) =>
			item
				.setTitle("Change model…")
				.setIcon("list")
				.onClick(() => {
					void pickModel(this.app, active, (model) => {
						active.defaultModel = model;
						this.labelModelPicker(picker);
						void this.host.saveSettings();
					});
				})
		);
		if (active.id !== fallbackId) {
			menu.addItem((item) =>
				item
					.setTitle(`Make ${active.id} the default`)
					.setIcon("pin")
					.onClick(async () => {
						settings.aiDefaults.primaryProviderId = active.id;
						setSessionProvider(null);
						await this.host.saveSettings();
						this.labelModelPicker(picker);
					})
			);
		}
		menu.showAtMouseEvent(e);
	}

	// ─── Companion-doc writers ──────────────────────────────────────────────

	private async patchCalloutInDoc(saved: SavedHighlight): Promise<void> {
		const file = this.host.companionDoc();
		if (!file) return;
		try {
			// AI-bearing callouts are rebuilt from `turns`; non-AI (Emphasise)
			// callouts carry a free-text note in `userText` instead.
			await this.app.vault.process(file, (doc) =>
				isAiMode(saved.mode)
					? rewriteCalloutBody(doc, saved)
					: this.rewriteEmphasiseNote(doc, saved),
			);
			// Every durable state change funnels through here, so this is the one
			// place the discovery hint has to be kept honest — including the
			// resolutions, which is what lets the flag clear itself.
			if (isAiMode(saved.mode)) await this.syncAiPendingFlag();
		} catch (err) {
			console.error("[ThirdMindReader] patchCalloutInDoc failed", err);
		}
	}

	/** Rewrite a non-AI (Emphasise) callout body to reflect `saved.userText`.
	 *  Mirrors the non-AI branch of `buildCallout`: source quote, then a blank
	 *  `>` separator + the note lines when a note is present. An empty note
	 *  collapses the callout back to its bare form. */
	private rewriteEmphasiseNote(doc: string, saved: SavedHighlight): string {
		const lines = doc.split("\n");
		const bounds = findCalloutBounds(lines, saved);
		if (!bounds) return doc;
		const { anchorIdx, endIdx } = bounds;

		const body: string[] = [];
		if (saved.quote.length > 0) {
			for (const ql of saved.quote.split(/\r?\n/)) body.push(`> > ${ql}`);
		}
		const sourceLink = existingSourceLink(lines, anchorIdx, endIdx);
		if (sourceLink) body.push(sourceLink);
		const note = saved.userText.trim();
		if (note.length > 0) {
			body.push(">");
			for (const ul of note.split(/\r?\n/)) body.push(`> ${ul}`);
		}

		return [
			...lines.slice(0, anchorIdx + 1),
			...body,
			...lines.slice(endIdx),
		].join("\n");
	}

	/** Excise a callout entirely from the companion doc, absorbing one adjacent
	 *  blank line so deletions don't leave widening gaps. Returns the doc
	 *  unchanged when the callout can't be located. */
	private removeCalloutFromDoc(doc: string, saved: SavedHighlight): string {
		const lines = doc.split("\n");
		const bounds = findCalloutBounds(lines, saved);
		return bounds ? removeCallout(lines, bounds.startIdx, bounds.endIdx) : doc;
	}

	/** A bare-flagged conversation is an AI-mode callout with no user prompt
	 *  text and no AI turns — only valid for Exclaim/Enquiry submitted with
	 *  empty input. Filtered out of the Conversations list by default; the
	 *  chat-box gear popover toggles visibility. */
	isBareFlagged(saved: SavedHighlight): boolean {
		return saved.userText.trim() === "" && saved.turns.length === 0;
	}

	/** Quick-settings popover for the chat-box gear icon. Anchored above the
	 *  gear via `Menu.showAtPosition`. Items: bare-flag toggle (pane-scoped),
	 *  reasoning effort (the active provider's setting), reset-conversation
	 *  (conversation-scoped, requires confirmation), and a link to the plugin
	 *  settings tab. */
	private openConvQuickSettings(
		anchor: HTMLElement,
		saved: SavedHighlight,
		log: HTMLElement,
	): void {
		const menu = new Menu();
		const settings = this.host.settings();

		menu.addItem((item) =>
			item
				.setTitle("Show conversations with no prompt")
				.setIcon("eye")
				.setChecked(settings.showBareFlaggedConversations)
				.onClick(async () => {
					settings.showBareFlaggedConversations = !settings.showBareFlaggedConversations;
					await this.host.saveSettings();
					this.renderConversationsList();
				})
		);

		const provider = this.getActiveProvider();
		if (provider && supportsReasoningEffort(provider)) {
			menu.addSeparator();
			const efforts: (ReasoningEffort | undefined)[] = [undefined, ...REASONING_EFFORTS];
			for (const effort of efforts) {
				menu.addItem((item) =>
					item
						.setTitle(`Reasoning: ${effort ?? "model default"}`)
						.setIcon(effort ? null : "brain")
						.setChecked(provider.reasoningEffort === effort)
						.onClick(async () => {
							provider.reasoningEffort = effort;
							await this.host.saveSettings();
						})
				);
			}
		}

		menu.addSeparator();

		const canReset = saved.turns.length > 2;
		menu.addItem((item) => {
			item
				.setTitle(canReset ? "Reset this conversation" : "Reset this conversation (nothing to reset)")
				.setIcon("rotate-ccw")
				.setDisabled(!canReset)
				.onClick(async () => {
					const ok = await confirmAction(
						this.app,
						"Reset this conversation?",
						"All turns after the first exchange will be removed. This cannot be undone (the companion doc remains in vault history).",
						"Reset",
					);
					if (!ok) return;
					const firstUser = saved.turns.find((t) => t.role === "user");
					const firstAi = saved.turns.find((t) => t.role === "assistant");
					saved.turns = [firstUser, firstAi].filter(
						(t): t is ConversationTurn => Boolean(t),
					);
					saved.aiState = "complete";
					delete saved.aiError;
					await this.patchCalloutInDoc(saved);
					await this.renderConversationLog(log, saved);
					this.renderConversationsList();
				});
		});

		menu.addSeparator();

		menu.addItem((item) =>
			item
				.setTitle("Open plugin settings →")
				.setIcon("settings")
				.onClick(() => {
					const setting = (this.app as unknown as { setting?: { open: () => void; openTabById: (id: string) => void } }).setting;
					if (setting) {
						setting.open();
						setting.openTabById("third-mind-reader");
					}
				})
		);

		const rect = anchor.getBoundingClientRect();
		menu.showAtPosition({ x: rect.left, y: rect.top });
	}
}
