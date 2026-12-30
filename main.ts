import {
	Plugin,
	PluginSettingTab,
	Setting,
	SettingGroup,
	SettingPage,
	type SettingDefinition,
	type SettingDefinitionItem,
	type SettingDefinitionPage,
	Menu,
	App,
	Component,
	ItemView,
	WorkspaceLeaf,
	type ViewStateResult,
	type ViewState,
	TFile,
	setIcon,
	addIcon,
	Notice,
	SecretComponent,
	TextComponent,
	Modal,
	Platform,
	Scope,
	AbstractInputSuggest,
	TFolder,
	FileSystemAdapter,
	MarkdownPreviewRenderer,
	apiVersion,
	getLinkpath,
	normalizePath,
	sanitizeHTMLToDom,
} from "obsidian";
import {
	parseBook,
	READER_EXTENSIONS,
	renderSpineRange,
	expandSelfClosingTags,
	revokeImageUrls,
	releaseImages,
	imageUrl,
	IMAGE_ATTR,
	extractLinkPreview,
	resolveEpubHref,
	EpubBook,
	EpubDrmError,
	EpubTocItem,
	type EpubLinkPreview,
} from "./epub";
import { OffsetMap, type CursorRange, isRegisterableBlock, REGISTERABLE_BLOCK_SELECTOR, decorateChapterOpeners } from "./pretext-layer";
import { paintTocPages, renderTocTree, revealActiveTocRows } from "./toc-tree";
import { findPrintPages, lastLabelBefore, pageAtTop, type PlacedMark, type PrintPages } from "./print-pages";
import { ReadingPace, countWords, readSamples, timeLeftLabel } from "./reading-pace";
import { capitalCrossed, capitalLeftOut, selectCapitalWord, textRects, tintCapitals, type Point } from "./capital-selection";
import { CapitalWatcher, capitalRenderer, disposeCapitals, paintCapitals, stripCapitals, type CapitalLayout } from "./initials";
import { CAPITAL_CHOICES, CAPITAL_FAMILIES, CAPITAL_MODES, capitalPool, capitalStyleFor, isCapitalChoice, isCapitalMode, resolveCapitals, toggleInPool, type CapitalChoice, type CapitalFamily, type CapitalMode } from "./initials-styles";
import { activeProvider, isLocalEndpoint, probeProvider, REASONING_EFFORTS, starterModel, supportsReasoningEffort, type AiProvider, type ProviderKind, type LocalRuntime, type ReasoningEffort } from "./ai-client";
import { findFlaggedDocs, processPendingInFile } from "./ai-queue";
import { CapitalPickerModal, LibraryView, renderCapitalGrid, LIBRARY_VIEW_TYPE, LIBRARY_CARD_STYLES, type LibraryCardStyle } from "./library-view";
import { type LibraryBook, type LibraryOverride, scanLibrary, invalidateMetaCache, configureLibraryPaths, libraryRootPath, annotationsFolderPath, defaultAnnotationsPath, DEFAULT_LIBRARY_ROOT, companionDocPath, companionDocName, cleanNoteName, DEFAULT_NOTE_NAME, findCompanionDoc, isCompanionDoc, watchCompanionDocs, isExplodedEpub } from "./library-scan";
import { findBooks, importBooks, IMPORT_EXTENSIONS, type ImportEntry } from "./book-import";
// Shared Gloss grammar — the annotation surface, saved-highlight model, and
// companion-doc writers that the EPUB reader and the PDF controller both drive.
import {
	ANCHOR_PREFIX_LEN,
	AnnotationPreview,
	BOOKMARK_MODE,
	isAiMode,
	annotationMode,
	barModes,
	glossbarCss,
	modeTextColour,
	GlossSurface,
	applyGlossTheme,
	fileCallout,
	type GlossHostSettings,
	buildCallout,
	calloutHeader,
	ensureCompanionDoc,
	getNavbarSlot,
	getSafeViewport,
	hitTestHighlightRects,
	isTextInputFocused,
	parseSavedHighlights,
	quickHighlightOn,
	registerTouchSelectionRaise,
	type SavedHighlight,
} from "./gloss";
// The right-rail Highlights pane (Annotations / Conversations / AI chat). Owns
// its own DOM and the whole AI-exchange path; ReaderView is its first host.
import {
	DEFAULT_SYSTEM_PROMPTS,
	HighlightsPane,
	buildGlossSystemPrompt,
	confirmAction,
	makePaneResizable,
	isStockSystemPrompt,
	pickModel,
	type AiPromptMode,
	type HighlightsPaneHost,
	type PaneTab,
} from "./highlights-pane";
import { customSettingPage, glossbarPage } from "./glossbar-settings";
import { type NoteSection, needsOrganising, organiseNote, spineNoteSection } from "./note-layout";
import { registerNoteFoldActions } from "./note-actions";
import { PdfGlossManager, pdfNoteSections } from "./pdf-gloss";
import { registerNativeChrome, sheetKeyboardUp } from "./native-chrome";
import { addBundledFonts, loadCyrillicFaces } from "./bundled-fonts";
import { PAGED, PageSettler, sideOnScreen, VERTICAL, type PageFlow, type PageOf } from "./page-flow";
import { keptText, trimToPage } from "./page-selection";
import { SpreadSlide } from "./spread-slide";
import { WheelTurns } from "./wheel-turns";

export const READER_VIEW_TYPE = "third-mind-reader";

export function underWindowButtons(el: HTMLElement): boolean {
	const doc = el.ownerDocument;
	const body = doc.body.classList;
	const band = parseFloat(getComputedStyle(doc.body).getPropertyValue("--header-height")) || 40;
	return body.contains("is-hidden-frameless") && !body.contains("is-fullscreen")
		&& !!el.closest(".workspace-tabs")?.classList.contains("mod-top-left-space")
		&& el.getBoundingClientRect().top < band;
}

// Book search: shortest queryable string, total hits collected before bailing,
// and how many rows actually render (the rest collapse into a "more" footer).
const SEARCH_MIN_CHARS = 2;
const SEARCH_MAX_HITS = 500;
const SEARCH_RENDER_CAP = 100;

const isMeasureCount = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n >= 1;

/** One registry entry per document, so every open reader adds and removes its own ranges. */
let adjacentHighlight: Highlight | null = null;

/** Fixed in-between colours for the page-turn fade (`::highlight(tmr-fade-N)` in styles.css).
 *  Moving a range between them repaints only its own text, where an animated colour
 *  variable would restyle the whole chapter every frame. */
const FADE_RUNGS = 8;
let fadeLadder: Highlight[] = [];

function adjacentFadeLadder(): Highlight[] {
	if (!fadeLadder.length) {
		fadeLadder = Array.from({ length: FADE_RUNGS }, (_, k) => {
			const rung = new Highlight();
			rung.priority = 1;
			CSS.highlights.set(`tmr-fade-${k}`, rung);
			return rung;
		});
	}
	return fadeLadder;
}

interface AiDefaults {
	/** Provider id used by default for new conversations. Null = no AI
	 *  configured yet (Conversations tab still works for displaying past
	 *  exchanges; new turns are blocked with an "configure AI provider"
	 *  notice). */
	primaryProviderId: string | null;
}

interface ThirdMindReaderSettings {
	tmrMode: "obsidian" | "3c";
	tmrTheme: "light" | "dark";
	/** Per-book memory, keyed by vault path. `Partial` because a PDF's entry has
	 *  no epub position to store — only the page fraction (`pct`) and the
	 *  right-rail tab; every reader read of a field already falls back. */
	bookPositions: Record<string, Partial<ReaderPosition>>;
	aiProviders: AiProvider[];
	aiDefaults: AiDefaults;
	/** Master switch for the AI surface. When off, the GlossBar shows only the
	 *  Emphasise tile (Lite) and the Highlights pane hides its tab bar; when on,
	 *  the AI Gloss modes + Conversations pane are available. Auto-enabled when
	 *  the first provider is added; default off. */
	aiFeaturesEnabled: boolean;
	/** Stream AI responses token-by-token (local openai-compatible providers
	 *  only — cloud kinds always buffer). On by default; surfaces a
	 *  "Loading model…" → "Thinking…" → live-text progression in the chat. */
	streaming: boolean;
	/** Show AI-mode callouts in the Conversations list even when the user
	 *  submitted no text and no AI turn followed (Exclaim/Enquiry edge cases).
	 *  Toggled per-pane via the chat-box gear popover; off by default. */
	showBareFlaggedConversations: boolean;
	/** Mobile only: queue every AI submission into the companion doc for a
	 *  desktop session to answer, even when a provider *is* reachable from the
	 *  phone. Off by default — queueing is otherwise automatic and only happens
	 *  when there is no provider to call. See the Mobile spec, Tier 1. */
	deferAiToDesktop: boolean;
	/** Edited system-prompt templates per AI Gloss mode; a missing mode uses the
	 *  default. `{book}` is substituted with the book title; the selected passage
	 *  is appended automatically by `buildAiSystemPrompt`. */
	systemPrompts: Partial<Record<string, string>>;
	glossbar: GlossHostSettings["glossbar"];
	/** Per-book display overrides for title/author, keyed by vault path. The
	 *  epub file is never modified — these only change how the Library renders
	 *  (e.g. trimming a junk suffix baked into the OPF metadata). */
	libraryOverrides: Record<string, LibraryOverride>;
	/** User-defined order for Library collection tabs (excludes "Everything",
	 *  which is always pinned leftmost). Also lets a freshly added but still-empty
	 *  folder appear as a tab. */
	libraryCollectionOrder: string[];
	libraryCards: LibraryCardStyle;
	/** Vault folder holding the user's books. Everything else the Library shows
	 *  — collection tabs, imports — hangs off this. */
	libraryRoot: string;
	/** Where new companion docs are written. Empty means "derive from
	 *  `libraryRoot`"; existing docs are found by their `source:` link wherever they sit. */
	annotationsFolder: string;
	/** Name for new companion docs, with `{{title}}` for the book's title. Empty means the default. */
	annotationsNoteName: string;
	/** Which one-shot prompts this vault has already seen, keyed by
	 *  {@link OneTimeKey}. Written through `markSeen`, which persists before the
	 *  prompt is shown — an in-memory-only flag re-fires after a crash. */
	seenOnce: Record<string, boolean>;
	/** Lite mode: a selection opens the Emphasise input directly. Split per platform
	 *  because data.json syncs — a phone must not inherit the desktop's choice. */
	quickHighlight: { desktop: boolean; touch: boolean };
	/** Reader body text size in px, or `null` to follow Obsidian's own
	 *  Appearance → Font size (the default). A sentinel rather than a number
	 *  that happens to match: someone who sets 20 here and later moves the app
	 *  to 22 should be able to get back to tracking without remembering what
	 *  the app's value used to be. */
	readerFontSize: number | null;
	readerFont: ReaderFont;
	/** The rest of Appearance follows the same rule as `readerFontSize`: `null`
	 *  means "use the default", so retuning a default reaches everyone who never
	 *  moved the slider. Line width and margins are scale factors, not lengths,
	 *  because data.json syncs between a desktop and a phone. */
	readerLineHeight: number | null;
	readerParagraphSpacing: number | null;
	readerLineWidth: number | null;
	readerMargins: number | null;
	/** How the neighbouring pages that bleed into the side margins are drawn.
	 *  Desktop only: touch layouts always clip them. */
	readerAdjacentPages: "visible" | "muted" | "hidden";
	/** Phones have room for one line. What's left in the chapter and the book page
	 *  take turns; this says which one shows while reading. */
	phoneReadingLine: "left" | "page";
	chapterLeft: "turns" | "time";
	capitalsMode: CapitalMode;
	/** The style used in "one" mode: "classic", "off" or a family id from initials-styles. */
	chapterInitials: CapitalChoice;
	capitalsByBook: Record<string, CapitalChoice>;
	/** Families left out of the rotation. */
	capitalsExcluded: string[];
	/** 3C dark lets Obsidian's Translucent window show through. Off keeps it solid. */
	translucent3c: boolean;
	annotationsExpanded: boolean;
}

/** `family: null` is the reader's own default: Labrada in 3C mode, Obsidian's
 *  text font otherwise. */
const READER_FONTS = {
	default: { label: "Reader default", family: null },
	obsidian: { label: "Obsidian's text font", family: "var(--font-text)" },
	labrada: { label: "Labrada", family: "\"Labrada\", serif" },
	rosarivo: { label: "Rosarivo", family: "\"Rosarivo\", serif" },
	serif: { label: "System serif", family: "ui-serif, Georgia, serif" },
	sans: { label: "System sans-serif", family: "system-ui, -apple-system, sans-serif" },
} as const;
type ReaderFont = keyof typeof READER_FONTS;

/** Keep in sync with the fallbacks in styles.css (`--tmr-line-height`,
 *  `--tmr-para-spacing`). */
const APPEARANCE_DEFAULTS = {
	lineHeight: 1.65,
	paragraphSpacing: 1.1,
	lineWidth: 1,
	margins: 1,
};

/** The CSS variables the reader's appearance settings drive. `null` leaves the
 *  stylesheet's default in force. */
function appearanceVars(settings: ThirdMindReaderSettings): Record<string, string | null> {
	const num = (n: number | null, unit = ""): string | null => (n === null ? null : `${n}${unit}`);
	return {
		"--tmr-font-size": num(settings.readerFontSize, "px"),
		"--tmr-body-font": READER_FONTS[settings.readerFont]?.family ?? null,
		"--tmr-line-height": num(settings.readerLineHeight),
		"--tmr-para-spacing": num(settings.readerParagraphSpacing, "em"),
		"--tmr-line-width-scale": num(settings.readerLineWidth),
		"--tmr-margin-scale": num(settings.readerMargins),
	};
}

function applyCssVars(el: HTMLElement, vars: Record<string, string | null>): void {
	for (const [name, value] of Object.entries(vars)) {
		if (value === null) el.style.removeProperty(name);
		else el.style.setProperty(name, value);
	}
}

/** Prompts that must fire at most once per vault. */
type OneTimeKey = "help-modal" | "library-setup" | "organise-notes";

const DEFAULT_SETTINGS: ThirdMindReaderSettings = {
	tmrMode: "obsidian",
	tmrTheme: "dark",
	bookPositions: {},
	aiProviders: [],
	aiDefaults: { primaryProviderId: null },
	aiFeaturesEnabled: false,
	streaming: true,
	showBareFlaggedConversations: false,
	deferAiToDesktop: false,
	systemPrompts: {},
	glossbar: {},
	libraryOverrides: {},
	libraryCollectionOrder: [],
	libraryCards: "both",
	libraryRoot: DEFAULT_LIBRARY_ROOT,
	annotationsFolder: "",
	annotationsNoteName: "",
	seenOnce: {},
	quickHighlight: { desktop: true, touch: true },
	readerFontSize: null,
	readerFont: "default",
	readerLineHeight: null,
	readerParagraphSpacing: null,
	readerLineWidth: null,
	readerMargins: null,
	readerAdjacentPages: "muted",
	phoneReadingLine: "page",
	chapterLeft: "turns",
	capitalsMode: "fresh",
	chapterInitials: CAPITAL_FAMILIES[0].id,
	capitalsByBook: {},
	capitalsExcluded: [],
	translucent3c: true,
	annotationsExpanded: false,
};

/** Bounds of the reader text-size override. Wider than Obsidian's own slider at
 *  the top end: a two-page spread at 28px is a legitimate large-print layout,
 *  and single-page mode catches it when the columns get too narrow. */
const READER_FONT_MIN = 12;
const READER_FONT_MAX = 28;

/** Obsidian's Appearance → Font size, in px, clamped to the override's range.
 *  Read from the live CSS variable rather than `appearance.json` so it tracks
 *  pinch-to-zoom and Ctrl+scroll, which change it without touching the file. */
function appTextSize(): number {
	const raw = getComputedStyle(document.body).getPropertyValue("--font-text-size");
	const size = parseFloat(raw);
	const px = Number.isFinite(size) && size > 0 ? Math.round(size) : 16;
	return Math.min(READER_FONT_MAX, Math.max(READER_FONT_MIN, px));
}

/** Page-turns after a large jump before the return anchor expires and the
 *  "Back" pill and its dot both go. Counted in either direction — see
 *  `registerReadingTurn` for why. */
const BACK_PILL_COMMIT_TURNS = 3;
const ADJACENT_MOUNT_DELAY_MS = 300;
const STORED_MEASURE_BUCKETS = 6;
const IMAGE_WAIT_CAP_MS = 1500;
/** Counting chapters holds the window up, so it waits this long after the reader last did anything. */
const COUNT_AFTER_TOUCH_MS = 400;
const STORE_COUNTS_EVERY_MS = 2000;
const HIDDEN_RELEASE_DELAY_MS = 60_000;

interface SectionCount {
	spreads: number;
	columns: number;
}

interface StoredMeasures {
	stamp: string;
	buckets: Record<string, Record<string, [number, number, SectionExtras?]>>;
	/** Undefined until the book has been searched for printed page markers. */
	print?: PrintPages | null;
}

/** Read off a chapter while it is laid out for counting. */
interface SectionExtras {
	words: number;
	/** Page of each contents entry that points inside the chapter, from the chapter's start. */
	toc: Record<string, number>;
}

/** Kept on the device: a phone page and a desktop spread are read at different speeds. */
const READING_PACE_KEY = "tmr-reading-pace";
const READING_TICK_MS = 1_000;
const ANCHOR_MEASURE_DELAY_MS = 350;

/** Inline SVG for the 3C logo (from Hipst3r-DLS/3CLibrary.pen, node 0goli).
 *  Exported so the Library's 3C-mode toggle reuses the exact same mark. */
export const LOGO_3C_SVG =
	// width/height as well as viewBox: WebKit (iPad, iPhone — Obsidian mobile is
	// a WKWebView, not Chromium) gives a viewBox-only inline SVG no intrinsic
	// size, so as a flex item it can collapse instead of taking the size CSS
	// asked for. Desktop Electron sizes it from the viewBox alone and never
	// showed the problem. CSS still decides the rendered size.
	'<svg viewBox="0 0 116 106" width="116" height="106" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">' +
	'<path d="M93.18848 28.23926c13.49923 6.5209 22.81152 20.33795 22.81152 36.3291-0.00023 22.27106-18.06232 40.32514-40.34277 40.32519-8.60221 0-16.57421-2.69321-23.12207-7.27929 15.27594-1.13094 28.59509-9.2851 36.74804-21.24317-3.99014 4.82665-10.02286 7.90332-16.77441 7.90332-12.01438-0.00017-21.75391-9.74046-21.75391-21.75488 0.00017-12.01427 9.73963-21.75373 21.75391-21.7539 12.01442 0 21.75471 9.73953 21.75488 21.7539 0 2.69022-0.48997 5.26622-1.38281 7.64453 3.11907-6.43531 4.86914-13.65764 4.86914-21.28906-0.00001-7.37464-1.63689-14.36607-4.56152-20.63574z m-44.31348-28.23926c19.61829 0 36.53326 11.56047 44.31348 28.23926-5.30147-2.56091-11.24851-3.99705-17.53125-3.99707-22.28064 0-40.34277 18.05488-40.34278 40.32617 0.00014 13.67252 6.80903 25.75362 17.22071 33.0459-1.20835 0.08946-2.42894 0.13574-3.66016 0.13574-26.99292-0.00004-48.875-21.88206-48.875-48.875 0.00004-26.9929 21.8821-48.87496 48.875-48.875z"/>' +
	'</svg>';

interface ReaderSection {
	id: string;
	label: string;
	startSpine: number;
	endSpine: number;
}

/** The book's sections from its TOC, one per spine item a TOC entry starts.
 *  Shared by the reader and the headless note organiser so their headings agree. */
function bookSections(book: Pick<EpubBook, "toc" | "spine">): ReaderSection[] {
	// Walk ALL TOC items (parents and leaves) so that part dividers and
	// other parent-only entries with their own spine item become sections
	// instead of being silently absorbed into the preceding section.
	const tocItems: { label: string; href: string }[] = [];
	const walkAll = (items: EpubTocItem[]): void => {
		for (const item of items) {
			tocItems.push({ label: item.label.trim() || "Untitled", href: item.href });
			if (item.children.length > 0) walkAll(item.children);
		}
	};
	walkAll(book.toc);

	const rawSections: { label: string; startSpine: number }[] = [];
	const seenSpines = new Set<number>();
	for (const entry of tocItems) {
		const path = entry.href.split("#", 1)[0];
		const idx = book.spine.findIndex((s) => s.href === path);
		if (idx >= 0 && !seenSpines.has(idx)) {
			seenSpines.add(idx);
			rawSections.push({ label: entry.label, startSpine: idx });
		}
	}

	if (rawSections.length === 0) {
		for (let i = 0; i < book.spine.length; i++) {
			rawSections.push({ label: `Section ${i + 1}`, startSpine: i });
		}
	}

	rawSections.sort((a, b) => a.startSpine - b.startSpine);
	const sections = rawSections.map((s, i) => {
		const nextStart = rawSections[i + 1]?.startSpine ?? book.spine.length;
		return {
			id: `sec-${i}`,
			label: s.label,
			startSpine: s.startSpine,
			endSpine: Math.max(s.startSpine, nextStart - 1),
		};
	});
	const firstStart = sections[0]?.startSpine ?? 0;
	if (firstStart > 0) {
		sections.unshift({ id: FRONT_SECTION_ID, label: "Front matter", startSpine: 0, endSpine: firstStart - 1 });
	}
	return sections;
}

/** One registerable block of the book-search index. `paraId` is predicted to
 *  match what prepareUnit stamps at mount (same walk, same filter), so a hit
 *  can ride the saved-highlight jump path. */
interface BookSearchEntry {
	paraId: string;
	sectionIdx: number;
	text: string;
	textLower: string;
}

interface BookSearchHit {
	entry: BookSearchEntry;
	start: number;
	end: number;
}

interface RenderUnit {
	sectionIds: string[];
	sectionOffsets: number[];
	startSpine: number;
	endSpine: number;
	spreadCount: number;
	/** True when this unit holds a single short section that couldn't be paired
	 *  with an adjacent section. Renders as a centered single-column page
	 *  rather than in the left column of an empty two-column spread. */
	singlePage?: boolean;
}

interface ReaderPosition {
	unitIndex: number;
	spread: number;
	/** How many pages the unit had when `spread` was saved. A page with no text to
	 *  anchor to is found again by its share of the unit. */
	pages?: number;
	/** Last-active right-rail tab for this book. Persisted across sessions
	 *  so re-opening a book whose user was last on Conversations restores
	 *  there. Optional for backward compat — Phase 2 stored positions
	 *  without this field. */
	pane?: "annotations" | "conversations";
	/** Cached reading fraction (0..1), written on every position-save. The Library
	 *  card reads this directly for its progress bar and never recomputes it.
	 *  Optional for backward compat — books last read before Phase D lack it
	 *  (the Library treats absent as "Unread"). */
	pct?: number;
	/** The page was saved before the book was counted, so `pct` is still behind it. */
	pctDue?: boolean;
	/** Epoch ms of the last position change, written alongside `pct`. Sorts the
	 *  Library shelf most-recent-first. Absent on books never opened *and* on
	 *  everything read before this shipped — both sort to the alphabetical tail,
	 *  which is the pre-existing order, so no backfill is needed. */
	lastRead?: number;
	/** Where the page is in the text. Outranks `unitIndex`/`spread`, which only
	 *  mean something at the layout they were saved under. */
	anchor?: PositionAnchor;
	/** Set on every save since front matter became a section. Without it, `unitIndex`
	 *  counts units from the first ToC entry and `legacyStart` translates it. */
	frontMatter?: boolean;
	/** First file of the unit. `unitIndex` alone can shift once the chapters before it are counted. */
	spine?: number;
}

/** `char` is the first character on the page, in the same offset space as
 *  highlight anchors, so a page that is all one paragraph's tail lands right. */
interface PositionAnchor {
	para: string;
	prefix: string;
	char: number;
}

type StartPosition = Pick<ReaderPosition, "unitIndex" | "spread" | "pages" | "anchor" | "frontMatter" | "spine">;
const FRONT_SECTION_ID = "sec-front";

type LayoutMode = "spread" | "single";
/** Kept on the device, so a phone's choice never syncs to the desktop. */
const PAGE_FLOW_KEY = "tmr-page-flow";

function verticalPagesOn(app: App): boolean {
	return Platform.isPhone && app.loadLocalStorage(PAGE_FLOW_KEY) !== "paged";
}

/** Desktop keeps its two-page spreads and turns them upwards instead of sideways. */
function stackedSpreadsOn(app: App): boolean {
	return !Platform.isMobile && app.loadLocalStorage(PAGE_FLOW_KEY) === "vertical";
}

/** Persisted reader leaf state (getState/setState round-trip). Obsidian
 *  sometimes hands the state back nested one level deep on tab restore,
 *  hence the recursive `state` field. */
interface ReaderViewState extends Record<string, unknown> {
	file?: string;
	unitIndex?: number;
	spread?: number;
	state?: ReaderViewState;
}

/** A cheat-sheet row: a keycap, an optional colour-flagged mode label, and a
 *  description. Recreated from the `HelpPopoup` component in the 3C Pencil DLS. */
/** A row's leading chip is either a keycap (desktop) or the icon of the control
 *  that does the same job (touch), never both — there are no keys to press on a
 *  phone, and the icon is what the reader actually shows. */
interface HelpRow {
	key?: string;
	icon?: string;
	label?: { text: string; color: string };
	desc: string;
}

const GLOSS_HELP_DESC: Record<string, string> = {
	emphasise: "Plain highlight with annotation",
	exclaim: "Capture a reaction as first AI turn",
	explain: "Ask AI to clarify",
	examine: "Ask the AI to explore, with citations",
	enquiry: "Open back-and-forth conversation with AI",
};

/** Built from `barModes` rather than restated, so the help sheet cannot list
 *  a mode, colour, icon or order the GlossBar doesn't have. The numeric keys are
 *  positional for the same reason — `1`–`5` are bound by tile index. */
function glossHelpRows(touch: boolean, settings: GlossHostSettings): HelpRow[] {
	return [
		{ key: "Select Text", desc: "Surfaces the Gloss toolbar over your selection" },
		...barModes(settings).map((m, i) => ({
			...(touch ? { icon: m.icon } : { key: String(i + 1) }),
			// Exclaim's tile fill (#7d2e2e) is a dark maroon meant to sit *behind*
			// white text; as a label colour on the dark sheet it reads as a smudge,
			// so it borrows the brighter icon token instead.
			label: { text: m.label, color: modeTextColour(settings, m.id) },
			desc: GLOSS_HELP_DESC[m.id] ?? "Your own prompt",
		})),
	];
}

/** Touch drops the keycaps entirely: page turns are tap zones (covered by the
 *  intro copy), Escape has no equivalent, and the four remaining actions are
 *  chrome buttons — so each row shows that button's own icon. Icon names come
 *  from the controls themselves (`table-of-contents`, `tmr-icon-book-search`,
 *  `BOOKMARK_MODE.icon`, `pencil-line`). */
function helpGroups(touch: boolean, settings: GlossHostSettings): { heading: string; rows: HelpRow[] }[] {
	return [
		{
			heading: "Reading",
			rows: touch
				? [
					{ icon: "table-of-contents", desc: "Table Of Contents" },
					{ icon: "tmr-icon-book-search", desc: "Search in book" },
					{ icon: BOOKMARK_MODE.icon, desc: "Bookmark Current Page" },
					{ icon: "pencil-line", desc: "Highlights & Annotations" },
				]
				: [
					{ key: "← / →", desc: "Previous / Next Page" },
					{ key: "t", desc: "Table Of Contents" },
					{ key: "h", desc: "Highlights & Annotations" },
					{ key: "b", desc: "Create or Remove Bookmark" },
					{ key: "s", desc: "Search in book" },
					{ key: "Esc", desc: "Close a panel or dismiss the Gloss toolbar" },
				],
		},
		{ heading: "Annotating – Select Text, Then Press", rows: glossHelpRows(touch, settings) },
	];
}

/** "How to use the Reader" — a keyboard/action cheat sheet recreated from the
 *  3C DLS `HelpPopoup` component. Auto-opens once on first book open (gated by
 *  `seenOnce["help-modal"]`); re-openable any time from the help button beside the
 *  ToC toggle. Pure presentation — reads no plugin state. */
/** Vault-folder autocomplete for the library-path inputs. */
class FolderSuggest extends AbstractInputSuggest<TFolder> {
	constructor(app: App, private input: HTMLInputElement) {
		super(app, input);
	}

	protected getSuggestions(query: string): TFolder[] {
		const q = query.trim().toLowerCase();
		const annotations = annotationsFolderPath();
		const folders = this.app.vault.getAllFolders()
			.filter((f) => f.path !== annotations && !f.path.startsWith(`${annotations}/`));
		return folders.filter((f) => f.path.toLowerCase().includes(q)).slice(0, 50);
	}

	renderSuggestion(folder: TFolder, el: HTMLElement): void {
		el.setText(folder.path);
	}

	selectSuggestion(folder: TFolder): void {
		this.input.value = folder.path;
		this.input.dispatchEvent(new Event("input"));
		this.close();
	}
}

/** Fires before the Library folder is created, so an existing epub folder can be
 *  named instead of getting a second one. Dismissing accepts the default. */
class LibrarySetupModal extends Modal {
	private value = DEFAULT_LIBRARY_ROOT;
	private submitted = false;

	constructor(app: App, private onChoose: (folder: string) => Promise<void>) {
		super(app);
	}

	onOpen(): void {
		const { contentEl } = this;
		this.setTitle("Where do you keep your books?");
		contentEl.createEl("p", {
			text: "Third Mind Reader shows the EPUBs and PDFs in one vault folder. Point it at a folder you already use, or keep the default and it will be created for you.",
		});

		new Setting(contentEl).setName("Library folder").addText((t) => {
			t.setPlaceholder(DEFAULT_LIBRARY_ROOT)
				.setValue(this.value)
				.onChange((v) => (this.value = v));
			new FolderSuggest(this.app, t.inputEl);
			t.inputEl.addEventListener("keydown", (e) => {
				if (e.key === "Enter") {
					e.preventDefault();
					void this.submit();
				}
			});
		});

		new Setting(contentEl).addButton((b) => {
			b.setButtonText("Use this folder").setCta().onClick(() => void this.submit());
			// Modal focuses the first input on open, which pops the folder list
			// straight over this button; start on the button instead.
			window.setTimeout(() => b.buttonEl.focus(), 0);
		});
	}

	private async submit(): Promise<void> {
		if (this.submitted) return;
		this.submitted = true;
		this.close();
		await this.onChoose(this.value);
	}

	onClose(): void {
		this.contentEl.empty();
		if (!this.submitted) {
			this.submitted = true;
			void this.onChoose(DEFAULT_LIBRARY_ROOT);
		}
	}
}

/** Closing without choosing declines, because the folder has already changed by
 *  the time this opens. */
class MoveAnnotationsModal extends Modal {
	private decided = false;

	constructor(
		app: App,
		private from: string,
		private to: string,
		private onDecide: (move: boolean) => Promise<void>,
	) {
		super(app);
	}

	onOpen(): void {
		const { contentEl } = this;
		this.setTitle("Move your annotations too?");
		contentEl.createEl("p", {
			text: `Your notes for each book live in ${this.from}. Move them to ${this.to}, or leave them where they are — either way nothing is lost.`,
		});
		new Setting(contentEl)
			.addButton((b) => b.setButtonText("Leave them").onClick(() => this.decide(false)))
			.addButton((b) => b.setButtonText("Move them").setCta().onClick(() => this.decide(true)));
	}

	private decide(move: boolean): void {
		if (this.decided) return;
		this.decided = true;
		this.close();
		void this.onDecide(move);
	}

	onClose(): void {
		this.contentEl.empty();
		this.decide(false);
	}
}

class HelpModal extends Modal {
	constructor(app: App, private glossSettings: GlossHostSettings) { super(app); }

	onOpen(): void {
		const { modalEl, contentEl } = this;
		modalEl.addClass("tmr-help-modal");
		// Body-scoped like the gloss floaters, so it needs the same stamp to reach
		// the DLS mode colours rather than Obsidian's theme reds and greens.
		applyGlossTheme(modalEl, this.glossSettings);
		contentEl.empty();

		const touch = Platform.isMobile;
		modalEl.toggleClass("tmr-help-modal-touch", touch);

		const header = contentEl.createDiv({ cls: "tmr-help-header" });
		header.createEl("h2", { cls: "tmr-help-title", text: "How to use the Reader" });
		header.createEl("p", {
			cls: "tmr-help-intro",
			text: touch
				? "Third Mind Reader has been adapted to work on Mobile & Tablet Devices. Scroll/Tap on either side to navigate, tap the centre to reveal the panel buttons."
				: "Third Mind Reader is keyboard-first. Hover over the page to reveal the panel buttons, everything else is a keystroke away.",
		});

		for (const group of helpGroups(touch, this.glossSettings)) {
			const section = contentEl.createDiv({ cls: "tmr-help-section" });
			section.createDiv({ cls: "tmr-help-group", text: group.heading });
			for (const row of group.rows) {
				const rowEl = section.createDiv({ cls: "tmr-help-row" });
				const keycol = rowEl.createDiv({ cls: "tmr-help-keycol" });
				if (row.icon) {
					const chip = keycol.createSpan({ cls: "tmr-help-iconcap" });
					setIcon(chip, row.icon);
					// Mode rows tint the glyph; chrome rows stay muted, matching the
					// buttons they stand for.
					if (row.label) chip.style.color = row.label.color;
				} else {
					keycol.createSpan({ cls: "tmr-help-keycap", text: row.key });
				}
				const desc = rowEl.createDiv({ cls: "tmr-help-desc" });
				if (row.label) {
					const lbl = desc.createSpan({ cls: "tmr-help-mode", text: row.label.text });
					lbl.style.color = row.label.color;
				}
				desc.createSpan({ cls: "tmr-help-action", text: row.desc });
			}
		}

		contentEl.createEl("p", {
			cls: "tmr-help-foot",
			text: touch
				? "AI modes are opt-in and need a provider configured in settings."
				: "Gloss shortcuts (1-5) only trigger while text is selected and toolbar is showing. AI modes need a provider configured in settings.",
		});
	}

	onClose(): void {
		this.contentEl.empty();
	}
}

/** The slice of Capacitor's native StatusBar plugin the reader uses. Obsidian
 *  bundles Capacitor for its mobile app and it registers itself on the global
 *  scope; none of this is part of the Obsidian plugin API, so everything that
 *  touches it is optional and failure is always "the status bar stays visible". */
interface CapacitorStatusBar {
	hide?: () => Promise<void>;
	show?: () => Promise<void>;
}

interface CapacitorGlobal {
	Plugins?: { StatusBar?: CapacitorStatusBar };
	registerPlugin?: (name: string) => CapacitorStatusBar;
}

// ─── REGION: ReaderView — Fields ────────────────────────────────────────────
export class ReaderView extends ItemView {
	private currentFile: TFile | null = null;
	private popoutGuardEl: HTMLElement | null = null;
	/** Owns every listener `renderShell` adds: on the view itself they would hold each old page until the tab closes. */
	private shell = this.addChild(new Component());
	private book: EpubBook | null = null;

	private spineIndex = 0;
	private currentSpread = 0;
	private currentUnitIndex = 0;
	private totalSpreads = 1;
	/** Durable "where the user is" anchor — section index + in-section spread
	 *  offset + that section's spread count — captured on every goToSpread,
	 *  when the unit model is guaranteed valid. handleResize re-seeks from
	 *  this instead of re-deriving from live model state: a resize pass can
	 *  run while another pass holds this.units mid-rebuild (transiently
	 *  empty), and deriving the section from an empty model fabricated
	 *  "section 0" — the post-reload yank back to the cover. */
	/** Where the last jump was headed, until the reader goes anywhere else. */
	private landing: { page: () => number; record: boolean } | null = null;
	private posAnchor: { sectionIdx: number; offset: number; count: number } | null = null;
	private tocAnchorPageMap: Array<{ spreadOffset: number; href: string }> = [];
	private adjacentRanges: Range[] = [];
	private pageRange: Range | null = null;
	private fadingRanges: Range[] = [];
	private muteTextCache = new WeakMap<Element, Text[]>();
	private fadeFrame: number | null = null;

	/** Last `appearanceSignature()` applied; empty before the first call. Guards
	 *  the repaginate so unrelated settings saves are free. */
	private appliedAppearance = "";

	private tocOpen = false;

	private resizeObserver: ResizeObserver | null = null;
	private statusBarObserver: ResizeObserver | null = null;
	private resizeTimer: number | null = null;
	private chromeHideTimer: number | null = null;
	/** Holds the phone caption's wording change until it has finished travelling
	 *  — see `renderMobilePages`. */
	private mobilePagesTimer: number | null = null;
	/** Chrome state the caption's *current wording* was written for, which lags
	 *  the class during the move. */
	private mobilePagesChromeUp = false;
	/** Where the current pointer gesture began, so the click that ends it can be
	 *  classified as a tap or discarded as a drag. Null between gestures. */
	private tapStart: { x: number; y: number; t: number } | null = null;
	/** Set at `pointerdown`: iOS has collapsed the selection by the time `click` runs. */
	private tapDismisses = false;
	/** The footnote or citation whose floater a first tap has raised, so the next
	 *  tap on it is understood as "follow it" rather than "show it again". Null
	 *  whenever no reference floater is up. Touch only. */
	private referenceTapEl: Element | null = null;
	private isDraggingProgress = false;
	private selectingFromSpread = false;
	private dragPoints: Point[] = [];
	private progressTooltipRaf: number | null = null;
	private pendingProgressMouseEvent: MouseEvent | null = null;

	private tooltipEl: HTMLElement | null = null;
	private linkPreviewCache = new Map<string, EpubLinkPreview | null>();
	private linkPreviewPending = new Map<string, Promise<EpubLinkPreview | null>>();
	private hoveredLinkPreviewKey: string | null = null;
	private previousPosition: ReaderPosition | null = null;
	/** Page-turns since the current anchor was set, in either direction — see
	 *  {@link BACK_PILL_COMMIT_TURNS}. */
	private turnsSinceAnchor = 0;

	private spreadEl: HTMLElement | null = null;
	private contentNode: HTMLElement | null = null;
	private cacheHost: HTMLElement | null = null;
	private prevHost: HTMLElement | null = null;
	private nextHost: HTMLElement | null = null;
	private tocListEl: HTMLElement | null = null;
	private tocTitleEl: HTMLElement | null = null;
	/** Phone toolbar centre pill — the two labels that cross-fade in place:
	 *  chapter while reading, book title while the chrome is up. Null on
	 *  desktop in effect (the plate is `display: none` there), but built
	 *  unconditionally so there's no platform branch in renderShell. */
	private toolbarChapterEl: HTMLElement | null = null;
	private toolbarBookEl: HTMLElement | null = null;
	private progressBarEl: HTMLElement | null = null;
	private progressTipEl: HTMLElement | null = null;
	private globalPageEl: HTMLElement | null = null;
	private localPageEl: HTMLElement | null = null;
	/** Phone progress bar — one chapter-scoped track in place of the desktop
	 *  segmented bar, plus the line of copy under it. See layoutMobileProgress. */
	private mobileFillEl: HTMLElement | null = null;
	private mobilePagesEl: HTMLElement | null = null;
	private mobileLocalPage = 1;
	private mobilePagesLeft = 0;
	private bookPage: { at: string; of: string } | null = null;
	private chapterMinutes: number | null = null;

	private measurementSpreadEl: HTMLElement | null = null;
	private measurementContentEl: HTMLElement | null = null;
	private measurementBucketKey = "";

	private sections: ReaderSection[] = [];
	private units: RenderUnit[] = [];
	private sectionIndexById = new Map<string, number>();
	private sectionIndexBySpine: number[] = [];
	private unitIndexBySection = new Map<string, number>();
	private sectionSpreadCounts: number[] = [];
	private sectionColumnCounts: number[] = [];
	private sectionStartSpreads: number[] = [];
	private unitStartSpreads: number[] = [];
	// Keyed `sectionId@geometryBucket`; persists across resizes (values are only
	// valid for their own bucket by construction). Cleared on book change.
	private spreadMeasureCache = new Map<string, SectionCount>();
	/** Counts taken while the pane was between sizes, good only until the pass that follows. */
	private looseCounts = new Map<string, SectionCount>();
	/** Every chapter is counted at the model's size. Until then the uncounted ones stand in as
	 *  one page each, so nothing that adds up the whole book may be shown or saved. */
	private countsReady = false;
	/** Bumped to call off the counting under way. */
	private countingId = 0;
	private measuring: Promise<unknown> = Promise.resolve();
	private urgentCounts = 0;
	private lastTouched = 0;
	private sectionExtras = new Map<string, SectionExtras>();
	/** Contents entry href → page within its render unit, for the current layout. */
	private tocOffsets = new Map<string, number>();
	private pace: ReadingPace | null = null;
	private printPages: PrintPages | null | undefined;
	/** Printed page markers in the mounted unit. */
	private printMarks: PlacedMark[] = [];
	private measureStamp = "";
	private capitalLayout: CapitalLayout = "ornate";
	private capitalFamily: CapitalFamily | null = null;
	private keptCapital: { path: string; family: CapitalFamily | null } | null = null;
	private capitalWatcher: CapitalWatcher | null = null;
	private storedMeasuresUnverified = false;
	// Exact position per committed geometry bucket, saved when a resize leaves
	// it. Fractional spread⇄page count ratios (7 spreads ⇄ 15 pages) make the
	// scaled remap drift by one on round-trips; returning to a known bucket
	// restores the exact spot instead. Cleared on book change.
	private lastPositionByBucket = new Map<string, { sectionIdx: number; offset: number }>();
	/** The place the book opened at, until the reader moves. */
	private restoredAnchor: PositionAnchor | null = null;
	/** Where a book opened out of sight belongs, until it has a page to be put on. */
	private unplaced: StartPosition | null = null;

	// Unit DOM is geometry-independent (pretext prepares offsets from font
	// metrics; pagination is CSS columns re-applied at mount), so the cache is
	// keyed by spine range and survives resize rebuilds — only book load clears it.
	private unitDomCache = new Map<string, HTMLElement>();
	private mountedUnitKeys = { prev: "", next: "" };
	private renderToken = 0;
	private adjacentMountTimer: number | null = null;
	private pageFlow: PageFlow = PAGED;
	private stacked = false;
	private slide: SpreadSlide | null = null;
	private pageSettler: PageSettler | null = null;
	private cutObserver: ResizeObserver | null = null;
	private hiddenReleaseTimer: number | null = null;
	private released = false;
	private restoring: Promise<void> | null = null;
	private queuedExchangesRunning = false;
	/** Monotonic id for queued layout passes; a pass whose id is stale by the
	 *  time it reaches the front of the chain is skipped (a newer one follows). */
	private layoutPassId = 0;
	/** Spread height captured just before the on-screen keyboard opens, held so
	 *  the reading column's multicol box can't be re-flowed by the shrinking
	 *  layout viewport. See freezeSpreadHeight. */
	private frozenSpreadH = 0;
	/** Serializes geometry passes (initial load + resize rebuilds) so they never
	 *  interleave on the shared pagination model / measurement DOM. */
	private layoutChain: Promise<void> = Promise.resolve();
	private offsetMap = new OffsetMap();
	private layoutMode: LayoutMode = "spread";

	/** The shared GlossBar / input / tooltip floaters. Constructed in `onOpen`
	 *  and added as a child component, so its DOM and listeners die with the
	 *  view. The PDF controller drives an identical instance. */
	private glossSurface!: GlossSurface;
	/** The right-rail Annotations / Conversations pane. Constructed in the
	 *  constructor and added as a child component, so its DOM, listeners and
	 *  in-flight AI stream die with the view. */
	private pane!: HighlightsPane;
	private highlightOverlayEl: HTMLElement | null = null;
	private bookmarkToggleEl: HTMLElement | null = null;
	/** Does the current spread carry a bookmark. Cached by `updateBookmarkButton`
	 *  so the phone caption can read the answer rather than re-measuring every
	 *  bookmark's rect a second time per navigation. */
	private spreadBookmarked = false;
	// Book search (see In-Book Search feature spec). The index promise is the
	// lazy cache: built on first use per book, dropped in resetViewState.
	private searchOpen = false;
	private searchBarEl: HTMLElement | null = null;
	private searchInputEl: HTMLInputElement | null = null;
	private searchResultsEl: HTMLElement | null = null;
	private searchQuery = "";
	private searchDebounce: number | null = null;
	private searchIndexPromise: Promise<BookSearchEntry[]> | null = null;
	private searchHits: BookSearchHit[] = [];
	/** Keyboard-focused result row (combobox pattern — DOM focus stays in the
	 *  input; ↑/↓ move this index, Enter jumps). −1 = nothing focused. */
	private searchActiveIdx = -1;
	// Esc interception — a keymap Scope pushed while this reader is the active
	// leaf, so layer dismissal preempts app/plugin hotkeys (see onOpen).
	private escScope: Scope | null = null;
	private escScopePushed = false;
	private activeHighlight: CursorRange | null = null;
	private activeSelectionText: string | null = null;
	private activeSelectionRect: DOMRect | null = null;
	/** Anchored cross-page selection. While `isExtending`, the start boundary is
	 *  frozen in `extendAnchor` (a live DOM point — valid as long as the unit's
	 *  DOM persists, i.e. within-unit page turns), the selection survives
	 *  navigation, and the next reader click sets the far endpoint. */
	private isExtending = false;
	private extendAnchor: { node: Node; offset: number; endNode: Node; endOffset: number } | null = null;
	private extendHintEl: HTMLElement | null = null;
	private savedHighlights: SavedHighlight[] = [];
	/** Shared hover-preview floater for saved highlights. Child component, so
	 *  its DOM dies with the view; the PDF controller drives its own instance. */
	private annotationPreview!: AnnotationPreview;
	/** Saved-highlight index whose note the open gloss input is editing, or null
	 *  when the input belongs to a live selection. */
	private editingNoteIdx: number | null = null;

	/** Path is captured at schedule time: by the time a book switch flushes,
	 *  `currentFile` already names the incoming book. */
	private pendingPositionSave: {
		path: string;
		timer: number;
		anchorTimer: number;
		anchor: PositionAnchor | null;
		measured: boolean;
	} | null = null;

	private static readonly GAP = 48;
	private static readonly SINGLE_PAGE_HYSTERESIS = 32;
	/** Mobile width changes only in one discrete jump, on rotation, so desktop's
	 *  anti-flap band becomes a liability: an iPad Air landscape (candidate 1045)
	 *  sits inside the desktop band [1024, 1088], making the layout depend on
	 *  whether you opened in landscape or rotated into it. A narrow band keeps
	 *  orientation deterministic. */
	private static readonly SINGLE_PAGE_MOBILE_HYSTERESIS = 8;
	private static readonly SINGLE_PAGE_BREAK_RATIO = 0.72;
	/** Minimum column measure for a mobile spread, in **em**, so it scales with
	 *  Obsidian's text-size setting. Deliberately not the desktop breakpoint's
	 *  `--file-line-width`, which is a *width* preference: on a device the
	 *  question is whether two columns of readable measure fit at the text size
	 *  chosen, so a reader on large type should get one column exactly where a
	 *  reader on small type gets two. 25.5em is roughly 50 characters, a
	 *  paperback measure; raise it toward that to push the iPad Mini back to
	 *  single-page. */
	private static readonly SINGLE_PAGE_MOBILE_MIN_COL_EM = 24;
	private static readonly SINGLE_PAGE_MIN_SPREAD_COL = 420;
	private static readonly SINGLE_PAGE_MAX_SPREAD_COL = 560;
	/** How long the touch chrome reveal lingers before fading back out. Long
	 *  enough to read the page counters and find a toggle, short enough that
	 *  the buttons don't become permanent furniture over the text.
	 *
	 *  Held open for as long as a pane or the search bar is up — see
	 *  `syncChromeHold`. */
	private static readonly CHROME_AUTOHIDE_MS = 6000;
	/** Mirrors `--tmr-chrome-delay` and the two `--tmr-chrome-move` values in
	 *  styles.css, which own the phone progress bar's reveal. Summon and dismiss
	 *  run at different lengths on purpose — see the note on the tokens.
	 *
	 *  Duplicated rather than read back from the computed style: this fires on
	 *  every chrome toggle and the read would cost a style resolve to learn a
	 *  constant. If the caption's wording changes before it lands, they've
	 *  drifted. */
	private static readonly MOBILE_CAPTION_DELAY_MS = 100;
	private static readonly MOBILE_CAPTION_MOVE_IN_MS = 140;
	private static readonly MOBILE_CAPTION_MOVE_OUT_MS = 240;
	private static readonly COUNTER_GAP_PX = 8;
	private static readonly COUNTER_MARGIN_PX = 68;
	/** How far a finger may travel and how long it may rest before the gesture
	 *  stops counting as a tap. Generous on both axes: a thumb reaching the far
	 *  edge of a phone rolls several px, and a tap that misses becomes a page
	 *  turn the reader didn't ask for. Drags fall through to selection. */
	private static readonly TAP_SLOP_PX = 12;
	private static readonly TAP_MAX_MS = 600;
	/** Share of the reader's width each page-turn strip owns, leaving the middle
	 *  third for the chrome toggle. See `tapZoneEdges`. */
	private static readonly TAP_ZONE_SHARE = 1 / 3;
	private static readonly TOOLTIP_MAX_CHARS = 900;
	private static readonly TOOLTIP_MARGIN = 16;
	private static readonly TOOLTIP_OFFSET_X = 14;
	private static readonly TOOLTIP_OFFSET_Y = 18;

	// ─── REGION: Lifecycle ───────────────────────────────────────────────────
	constructor(leaf: WorkspaceLeaf, private plugin: ThirdMindReader) {
		super(leaf);
		// Built here rather than in onOpen so `applyAiFeaturesState` (which
		// `saveSettings` fans out to every open view) can never race ahead of it.
		this.glossSurface = new GlossSurface({
			app: this.app,
			settings: () => this.plugin.settings,
			sourcePath: () => this.getCompanionDoc()?.path ?? companionDocPath(this.companionDocTitle()),
			onExtend: () => this.beginExtend(),
			onSubmit: (mode, text) => this.onGlossSubmit(mode, text),
			onDismiss: () => this.dismissGloss(),
			onInputOpen: () => this.syncScrim(),
		});
		this.addChild(this.glossSurface);
		this.annotationPreview = new AnnotationPreview(
			() => this.plugin.settings,
			(idx) => this.beginAddNote(idx),
		);
		this.addChild(this.annotationPreview);
		this.pane = new HighlightsPane(this.paneHost());
		this.addChild(this.pane);
	}

	/** The book-shaped seam the Highlights pane reads the reader through: the
	 *  saved-highlight list, spine-section grouping, navigation, and where the
	 *  companion doc lives. A PDF host supplies the same shape with pages. */
	private paneHost(): HighlightsPaneHost {
		return {
			app: this.app,
			settings: () => this.plugin.settings,
			saveSettings: () => this.plugin.saveSettings(),
			savedHighlights: () => this.savedHighlights,
			companionDoc: () => this.getCompanionDoc(),
			sectionOf: (saved) => {
				const match = /^s(\d+)-p(\d+)$/.exec(saved.paraIdHint);
				const spineIdx = match ? parseInt(match[1], 10) : 0;
				const paraIdx = match ? parseInt(match[2], 10) : 0;
				const section = this.sections[this.sectionIndexBySpine[spineIdx] ?? 0];
				return { id: section?.id ?? "", label: section?.label ?? "—", spineIdx, paraIdx };
			},
			repaintHighlights: () => this.renderSavedHighlights(),
			jumpToSource: (idx, closePanel) => void this.jumpToHighlight(idx, closePanel),
			buildAiSystemPrompt: (saved) => this.buildAiSystemPrompt(saved),
			persistTab: (tab) => this.persistPaneTab(tab),
			restoreTab: () => {
				const path = this.currentFile?.path;
				return path ? this.plugin.settings.bookPositions[path]?.pane : undefined;
			},
			showCitationTooltip: (text, e) => this.renderTooltip({ kind: "text", text }, e),
			hideCitationTooltip: () => this.hideTooltip(),
			onPanelToggle: (open) => {
				// The panel slides over the bookmark toggle's corner, and the
				// toggle outranks it on z-index (25 vs 20) — so it has to be
				// hidden explicitly, the same way the pane hides its own toggle.
				this.bookmarkToggleEl?.toggleClass("tmr-chrome-btn-hidden", open);
				// The bar lives in the opposite corner now and stays put. This
				// covers the one route that opens the pane without a click:
				// the palette command driven purely by keyboard, which leaves an
				// open results card (z-index 24) floating over the panel (20).
				// Every other route goes through a click, and the document
				// mousedown handler has already collapsed the search by then.
				if (open && this.searchOpen) this.toggleBookSearch(false);
				this.syncPaneOpen();
			},
			makeResizable: (panel, edge) => this.makePaneResizable(panel, edge),
		};
	}

	getViewType(): string {
		return READER_VIEW_TYPE;
	}

	getDisplayText(): string {
		return this.currentFile?.basename ?? "Third Mind Reader";
	}

	getIcon(): string {
		return "book-open";
	}

	async onOpen(): Promise<void> {
		this.resizeObserver = new ResizeObserver(() => {
			this.syncFrameClearance();
			if (this.resizeTimer !== null) window.clearTimeout(this.resizeTimer);
			this.resizeTimer = window.setTimeout(() => {
				this.resizeTimer = null;
				this.queueResize();
			}, 250);
		});

		const statusBar = document.querySelector<HTMLElement>(".status-bar");
		if (statusBar) {
			this.statusBarObserver = new ResizeObserver(() => {
				const h = statusBar.getBoundingClientRect().height;
				this.containerEl.style.setProperty("--status-bar-height", `${h}px`);
			});
			this.statusBarObserver.observe(statusBar);
			// Seed immediately so panels have the correct value on first render.
			this.containerEl.style.setProperty(
				"--status-bar-height",
				`${statusBar.getBoundingClientRect().height}px`
			);
		}

		const touched = (e: Event) => {
			if (!(e instanceof PointerEvent) || e.type !== "pointermove" || e.buttons) this.lastTouched = performance.now();
		};
		for (const type of ["pointerdown", "pointermove", "pointerup", "touchmove", "wheel", "scroll", "keydown"] as const) {
			this.registerDomEvent(this.contentEl, type, touched, { capture: true, passive: true });
		}

		this.renderShell();
		this.pace = new ReadingPace(
			() => readSamples(this.app.loadLocalStorage(READING_PACE_KEY)),
			(samples) => this.app.saveLocalStorage(READING_PACE_KEY, samples),
		);
		this.registerInterval(window.setInterval(() => {
			if (this.timesChapters) this.pace?.tick(Date.now(), this.isReading());
		}, READING_TICK_MS));
		this.registerEvent(this.app.workspace.on("layout-change", () => {
			this.syncPopoutGuard();
			this.syncFrameClearance();
		}));
		this.registerEvent(this.app.workspace.on("css-change", () => this.syncFrameClearance()));
		this.syncPopoutGuard();
		this.syncFrameClearance();

		this.registerDomEvent(document, "mouseup", (e: MouseEvent) => {
			this.isDraggingProgress = false;
			const fromSpread = this.selectingFromSpread;
			this.selectingFromSpread = false;
			if (fromSpread && !this.spreadEl?.contains(e.target as Node)) {
				this.dragPoints.push({ x: e.clientX, y: e.clientY });
				this.raiseGlossForSelection(true);
			}
		});

		this.registerDomEvent(document, "selectionchange", () => {
			if (this.contentNode) tintCapitals(this.contentNode);
		});

		// iOS can kill a backgrounded app without closing its views, so `onClose`
		// never runs; this is the last moment a pending save can still land.
		this.registerDomEvent(document, "visibilitychange", () => {
			if (document.visibilityState === "hidden") this.flushPositionSave();
		});

		// Touch selection has no usable mouseup — see `registerTouchSelectionRaise`,
		// which owns the debounce and is shared with the PDF host.
		registerTouchSelectionRaise(this, this.glossSurface, () => this.raiseGlossForSelection());

		if (Platform.isMobile) {
			// Anything taking text focus is about to raise the keyboard and shrink
			// the layout viewport out from under the reading column. Freeze first:
			// `focusin` beats the keyboard animation, whereas the resize that
			// follows is already measuring the collapsed box.
			this.registerDomEvent(document, "focusin", () => {
				if (isTextInputFocused()) this.freezeSpreadHeight();
				this.syncPaneChrome();
				this.syncScrim();
			});
			// focusout fires before focus lands anywhere, so the settled state is
			// only readable a tick later.
			this.registerDomEvent(document, "focusout", () => {
				window.setTimeout(() => this.syncPaneChrome(), 0);
			});
		}

		// Escape must beat app/plugin hotkeys, and a DOM listener can never win
		// that race — Obsidian's keymap listens on `window` in the CAPTURE phase,
		// registered at boot. So go through the keymap itself: a Scope pushed
		// while this reader is the active leaf. The handler is a CATCH-ALL (null
		// key) on purpose — a specific-key registration terminates the scope
		// chain even when it declines, swallowing Esc app-wide while reading.
		// Dismissal runs one layer per press, in transience order, and fires even
		// while a panel input has focus (scope follows the leaf, not DOM focus).
		this.escScope = new Scope(this.app.scope);
		this.escScope.register(null, null, (_evt, ctx) => {
			if (ctx.key !== "Escape") return;
			if (this.isGlossActive()) this.dismissGloss();
			else if (this.pane.closeNoteEditor()) return false;
			else if (this.searchOpen) this.toggleBookSearch(false);
			else if (this.tocOpen) this.toggleToc();
			else if (this.pane.isOpen) this.pane.toggle();
			else return;
			return false; // consumed — keymap preventDefaults and stops here
		});
		this.registerEvent(this.app.workspace.on("layout-change", () => this.scheduleVisibilitySync()));
		this.registerEvent(this.app.workspace.on("css-change", () => this.paintCapitals()));
		this.registerEvent(this.app.workspace.on("active-leaf-change", () => {
			this.scheduleVisibilitySync();
			this.syncEscScope();
			// The immersive class lives on the body, so switching to a note must
			// hand the navbar back rather than leave it hidden over someone else's
			// view. syncMobileChrome checks whether this reader is still active.
			this.syncMobileChrome();
		}));
		this.syncEscScope();

		// Reader bare-key shortcuts (t / h / s / 1–5 / ← / →) are handled HERE,
		// scoped to this view, and deliberately NOT as Obsidian commands: command
		// hotkeys are global, so a bare key (especially an arrow) would steal the
		// keystroke from the editor app-wide. Only modifier combos are safe as
		// commands — those live in `addReaderCommands`.
		this.registerDomEvent(document, "keydown", (e: KeyboardEvent) => {
			if (this.app.workspace.getActiveViewOfType(ReaderView) !== this) return;
			// While a text field (gloss input, note editor, chat box, search…) has
			// focus, keystrokes belong to it: navigation and shortcuts yield.
			const typing = isTextInputFocused();
			// GlossBar numeric shortcuts (1–5): only over a live selection.
			if (
				!typing &&
				!e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey &&
				/^[1-5]$/.test(e.key)
			) {
				const mode = this.glossShortcutMode(parseInt(e.key, 10));
				if (mode) {
					e.preventDefault();
					e.stopPropagation();
					this.openGlossInput(mode);
					return;
				}
			}
			if (!typing && e.key === "ArrowRight") void this.advance();
			if (!typing && e.key === "ArrowLeft") void this.retreat();
			if (!typing && this.stacked) this.turnByKey(e);
			if (!typing && (e.key === "t" || e.key === "h" || e.key === "s" || e.key === "b")
				&& !e.ctrlKey && !e.metaKey && !e.altKey) {
				// preventDefault matters for `s`: the toggle focuses the search
				// input, and without it this same keystroke's default action
				// types an "s" into the field it just opened.
				e.preventDefault();
				if (e.key === "t") this.toggleToc();
				else if (e.key === "h") this.pane.toggle();
				else if (e.key === "b") void this.toggleBookmark();
				else this.toggleBookSearch();
			}
		});

		// Touch two-step for saved highlights: a tap on a rect raises the preview,
		// a tap on the preview opens the conversation, anything else puts it away.
		// Bound on document because the floater lives on document.body, outside
		// the reader's tree, and document is the last stop in the bubble path.
		// The `defaultPrevented` guard stops the raise undoing itself — the tap
		// that raises the preview lands on a paragraph, not on the preview.
		if (Platform.isMobile) {
			this.registerDomEvent(document, "click", (e: MouseEvent) => {
				if (e.defaultPrevented) return;
				if ((e.target as Element | null)?.closest(".tmr-annotation-preview")) {
					this.openConversationFromPreview();
				} else {
					this.hideAnnotationPreview();
					this.hideTooltip();
				}
			});
		}

		this.registerDomEvent(document, "mousedown", (e: MouseEvent) => {
			// Book search: a click outside the bar and the results card
			// collapses both.
			if (this.searchOpen) {
				const t = e.target as Node;
				if (!this.searchBarEl?.contains(t) && !this.searchResultsEl?.contains(t)) {
					this.toggleBookSearch(false);
				}
			}
			// The end-click of an extend is resolved on mouseup — never dismiss it.
			if (this.isExtending) return;
			// Shift-click extends the live selection (browser handles the range
			// growth); dismissing here would wipe it before it can extend.
			if (e.shiftKey) return;
			if (!this.isGlossActive()) return;
			const target = e.target as Node;
			if (this.glossSurface.containsNode(target)) return;
			// The wikilink popover lives on document.body, outside the panel —
			// a click there is a suggestion pick, not an outside click.
			if (
				this.glossSurface.suggestOpen &&
				target.instanceOf(Element) &&
				target.closest(".suggestion-container")
			)
				return;
			this.dismissGloss();
		});
	}

	/** Push/pop the Esc scope so it's active exactly while this reader is the
	 *  active leaf. `popScope` tolerates out-of-order removal (drops the scope
	 *  from the stack even when it isn't on top), so overlapping reader tabs
	 *  can't corrupt the keymap stack. */
	private syncEscScope(): void {
		if (!this.escScope) return;
		const active = this.app.workspace.getActiveViewOfType(ReaderView) === this;
		if (active === this.escScopePushed) return;
		this.escScopePushed = active;
		if (active) this.app.keymap.pushScope(this.escScope);
		else this.app.keymap.popScope(this.escScope);
	}

	async onClose(): Promise<void> {
		if (this.escScopePushed && this.escScope) this.app.keymap.popScope(this.escScope);
		this.escScopePushed = false;
		this.escScope = null;
		this.pane.abortActiveStream();
		this.clearAdjacentMute();
		this.resizeObserver?.disconnect();
		this.resizeObserver = null;
		this.cutObserver?.disconnect();
		this.cutObserver = null;
		this.capitalWatcher?.disconnect();
		this.capitalWatcher = null;
		this.statusBarObserver?.disconnect();
		this.statusBarObserver = null;
		if (this.resizeTimer !== null) window.clearTimeout(this.resizeTimer);
		if (this.adjacentMountTimer !== null) window.clearTimeout(this.adjacentMountTimer);
		this.adjacentMountTimer = null;
		if (this.hiddenReleaseTimer !== null) window.clearTimeout(this.hiddenReleaseTimer);
		this.hiddenReleaseTimer = null;
		if (this.chromeHideTimer !== null) window.clearTimeout(this.chromeHideTimer);
		this.chromeHideTimer = null;
		if (this.mobilePagesTimer !== null) window.clearTimeout(this.mobilePagesTimer);
		this.mobilePagesTimer = null;
		this.tapStart = null;
		this.tapDismisses = false;
		// Leaving the reader must never strand the user in a view with no navbar —
		// and now that the hidden state is a body class we own outright, nothing
		// else will ever take it off. Restored unconditionally rather than via
		// syncMobileChrome(), which reads our chrome class and would do precisely
		// the wrong thing on the way out.
		this.contentEl.removeClass("tmr-chrome-visible");
		if (Platform.isMobile) {
			document.body.removeClass("tmr-immersive");
			const active = this.app.workspace.getActiveViewOfType(ReaderView);
			if (!active || active === this) ReaderView.clearNavbarFill();
			// Unconditional, not phone-gated: a no-op where we never hid it, and
			// the one place a stuck status bar could outlive the reader.
			ReaderView.setStatusBarHidden(false);
		}
		if (this.book) revokeImageUrls(this.book);
		this.linkPreviewCache.clear();
		this.linkPreviewPending.clear();
		this.hoveredLinkPreviewKey = null;
		this.tooltipEl?.remove();
		this.extendHintEl?.remove();
		this.extendHintEl = null;
		this.isExtending = false;
		this.extendAnchor = null;
		this.annotationPreview.hide();
		this.clearHighlightOverlay();
		if (this.progressTooltipRaf !== null) window.cancelAnimationFrame(this.progressTooltipRaf);
		this.progressTooltipRaf = null;
		this.flushPositionSave();
		this.contentEl.empty();
	}

	/** Visibility settles after the workspace event that changes it. */
	private scheduleVisibilitySync(): void {
		window.requestAnimationFrame(() => this.syncHiddenRelease());
	}

	/** A tab hidden for HIDDEN_RELEASE_DELAY_MS gives back its book, and reopens
	 *  through the normal load path (stored page counts, saved anchor) when shown. */
	private syncHiddenRelease(): void {
		if (this.containerEl.isShown()) {
			if (this.hiddenReleaseTimer !== null) window.clearTimeout(this.hiddenReleaseTimer);
			this.hiddenReleaseTimer = null;
			if (this.released) void this.restoreReleased();
			return;
		}
		if (!this.book || this.released || this.hiddenReleaseTimer !== null) return;
		this.hiddenReleaseTimer = window.setTimeout(() => {
			this.hiddenReleaseTimer = null;
			void this.runLayoutPass(async () => this.releaseHidden());
		}, HIDDEN_RELEASE_DELAY_MS);
	}

	private canReleaseHidden(): boolean {
		return !!this.book && !!this.currentFile && this.units.length > 0 && !this.released
			&& !this.containerEl.isShown() && !this.isGlossActive() && !this.pane.isOpen
			&& this.pane.activeConversationIdx === -1 && !this.queuedExchangesRunning
			&& !this.savedHighlights.some((h) => h.livePhase);
	}

	private releaseHidden(): void {
		if (!this.canReleaseHidden()) {
			if (this.book && !this.released) this.syncHiddenRelease();
			return;
		}
		const book = this.book;
		this.resetViewState();
		if (book) revokeImageUrls(book);
		this.book = null;
		this.released = true;
		this.renderShell();
	}

	private restoreReleased(): Promise<void> {
		const file = this.currentFile;
		if (this.restoring) return this.restoring;
		if (!this.released || !file) return Promise.resolve();
		this.released = false;
		this.restoring = this.loadFile(file, this.savedStart(file.path))
			.finally(() => { this.restoring = null; });
		return this.restoring;
	}

	async setState(state: unknown, result: ViewStateResult): Promise<void> {
		const s = (state ?? {}) as ReaderViewState;
		const filePath = s.state?.file ?? s.file;
		if (filePath && (this.released || this.restoring) && this.currentFile?.path === filePath) {
			await this.restoreReleased();
			await super.setState(state, result);
			return;
		}
		if (filePath) {
			const incomingUnit = s.state?.unitIndex ?? s.unitIndex;
			const incomingSpread = s.state?.spread ?? s.spread;
			const storedPos = this.plugin.settings.bookPositions[filePath];
			// bookPositions outranks the leaf's serialized position. The workspace
			// snapshot goes stale the moment a page turns (page turns never
			// requestSaveLayout), and on plugin reload/update Obsidian rebuilds the
			// leaf from that snapshot — trusting its defined-but-stale zeros sent
			// readers back to the cover on every update. bookPositions is flushed
			// within 800ms of every turn and again on close, so it is always at
			// least as fresh as anything the layout can hand us.
			const savedUnitIndex: number = storedPos?.unitIndex ?? incomingUnit ?? 0;
			const savedSpread: number = storedPos?.spread ?? incomingSpread ?? 0;

			// Tab-restore: this view already has the same epub loaded.
			// Just seek to the saved position — no reload, no new-tab redirect.
			const alreadyLoaded = this.book !== null && this.currentFile?.path === filePath;
			if (alreadyLoaded) {
				// If the restore state doesn't carry a real position, keep the
				// live position rather than remounting at spread 0. Obsidian
				// sometimes hands us a bare { file } state on tab activation
				// — trusting the ?? 0 fallback there would throw the reader
				// back to the cover after the user has navigated into the book.
				const hasPosition = incomingUnit !== undefined || incomingSpread !== undefined;
				if (hasPosition && this.units.length) {
					await this.mountPlace({ ...storedPos, unitIndex: savedUnitIndex, spread: savedSpread, frontMatter: true });
				}
				await super.setState(state, result);
				return;
			}

			// First open (Obsidian opened the epub, not us). Two cases:
			if (!this.plugin._openingEpub) {
				// Undocumented but stable leaf-internal history — the only way to
				// know whether this leaf held content before the epub landed in it.
				const hist = (this.leaf as unknown as { history?: { back?: { state: ViewState }[] } }).history;
				if (hist?.back?.length) {
					// The leaf already holds content the user navigated to (e.g. Cmd+O
					// replacing the active tab). Don't clobber it: open the book in a
					// dedicated tab and revert this leaf to where it was.
					const originatingLeaf = this.leaf;
					const restoreState = hist.back[hist.back.length - 1].state;
					void this.plugin.openEpubInNewTab(filePath);
					window.setTimeout(() => {
						void originatingLeaf.setViewState(restoreState);
					}, 0);
					return;
				}
				// Otherwise this is a fresh, history-less leaf (Shift+Cmd+T restore or
				// new-tab open): nothing to preserve, so load in place. Redirecting
				// to a new tab instead races under rapid restores, stranding an
				// orphaned "Opening…" tab.
			}

			const node = this.app.vault.getAbstractFileByPath(filePath);
			if (node instanceof TFile) {
				this.currentFile = node;
				await this.loadFile(node, { unitIndex: savedUnitIndex, spread: savedSpread, pages: storedPos?.pages, anchor: storedPos?.anchor, frontMatter: storedPos?.frontMatter, spine: storedPos?.spine });
			}
		}
		await super.setState(state, result);
	}

	getState(): ReaderViewState {
		return {
			file: this.currentFile?.path,
			unitIndex: this.currentUnitIndex,
			spread: this.currentSpread,
		};
	}

	// ─── REGION: Theme ───────────────────────────────────────────────────────
	/** Push the Appearance settings onto the view root as CSS variables.
	 *  Repaginates only when the resulting layout inputs actually moved: this runs
	 *  from `saveSettings`, which fires for every settings change, and rebuilding a
	 *  book because someone toggled streaming would be absurd. */
	applyReaderAppearance(): void {
		applyCssVars(this.contentEl, appearanceVars(this.plugin.settings));
		const adjacent = this.plugin.settings.readerAdjacentPages;
		this.contentEl.toggleClass("tmr-adjacent-muted", adjacent === "muted");
		this.contentEl.toggleClass("tmr-adjacent-hidden", adjacent === "hidden");
		this.updateAdjacentMute();
		const signature = this.appearanceSignature();
		if (signature === this.appliedAppearance) return;
		const first = this.appliedAppearance === "";
		this.appliedAppearance = signature;
		// No book on screen yet (renderShell) — the load that follows measures at
		// the new values anyway, so a layout pass here would be wasted work.
		if (!first) this.queueResize();
	}

	/** Everything Appearance changes that decides how much text fits a page. Text
	 *  size is measured rather than read from settings, so switching the override
	 *  off at the app's own size is correctly a no-op, and pinch-zoom counts. */
	private appearanceSignature(): string {
		const s = this.plugin.settings;
		return [
			Math.round(this.getSpreadFontSize()),
			s.readerFont,
			s.readerLineHeight,
			s.readerParagraphSpacing,
			s.readerLineWidth,
			s.readerMargins,
		].join("|");
	}

	applyThemeClasses(): void {
		const root = this.contentEl;
		if (!root.classList.contains("tmr-root")) return;
		applyGlossTheme(root, this.plugin.settings);
		// Body-scoped floaters stamped once at creation also need to track later
		// mode/theme flips — the extend hint in particular is created lazily and
		// then cached for the life of the view.
		applyGlossTheme(this.tooltipEl, this.plugin.settings);
		applyGlossTheme(this.extendHintEl, this.plugin.settings);
		this.glossSurface.syncTheme();
		this.annotationPreview.syncTheme();
		this.pane.syncTheme();
		this.updateTocFooter();
		window.requestAnimationFrame(() => this.renderSavedHighlights());
		this.paintCapitals();
	}

	private bookCapitals(path: string) {
		const s = this.plugin.settings;
		const kept = this.keptCapital?.path === path ? this.keptCapital.family : null;
		const capitals = resolveCapitals(s.capitalsByBook[path], s, path, kept);
		this.keptCapital = { path, family: capitals.family };
		return capitals;
	}

	private adoptCapitals(): void {
		const { layout, family } = this.bookCapitals(this.currentFile?.path ?? "");
		this.capitalLayout = layout;
		this.capitalFamily = family;
		this.contentEl.toggleClass("tmr-caps-off", layout === "off");
		this.capitalWatcher?.disconnect();
		this.capitalWatcher = null;
	}

	/** A family change only repaints; a layout change moves line breaks, so the book reloads at its saved place. */
	syncCapitals(): void {
		const file = this.currentFile;
		if (!file) return;
		const next = this.bookCapitals(file.path);
		if (next.layout === this.capitalLayout) {
			if (next.family !== this.capitalFamily) {
				this.capitalFamily = next.family;
				this.paintCapitals();
			}
			return;
		}
		if (!this.book || this.released || this.restoring) {
			this.adoptCapitals();
			return;
		}
		this.reloadInPlace(file);
	}

	syncPageFlow(): void {
		this.syncStacked();
		const file = this.currentFile;
		if (!file || !this.book || this.released || this.restoring) return;
		if (verticalPagesOn(this.app) !== this.verticalPages) this.reloadInPlace(file);
	}

	private syncStacked(): void {
		const stacked = stackedSpreadsOn(this.app);
		if (stacked === this.stacked) return;
		this.stacked = stacked;
		this.contentEl.toggleClass("tmr-stacked", stacked);
		this.syncSlide();
		this.updateAdjacentMute();
	}

	private syncSlide(): void {
		if (this.slide) this.removeChild(this.slide);
		this.slide = this.stacked && this.spreadEl && this.contentNode
			? this.addChild(new SpreadSlide(this.spreadEl, this.contentNode))
			: null;
		this.slide?.prepare();
	}

	private reloadInPlace(file: TFile): void {
		this.flushPositionSave();
		void this.loadFile(file, this.savedStart(file.path));
	}

	private savedStart(path: string): StartPosition {
		const pos = this.plugin.settings.bookPositions[path];
		return { unitIndex: pos?.unitIndex ?? 0, spread: pos?.spread ?? 0, pages: pos?.pages, anchor: pos?.anchor, frontMatter: pos?.frontMatter, spine: pos?.spine };
	}

	private paintCapitals(): void {
		const family = this.capitalFamily;
		const path = this.currentFile?.path;
		if (this.capitalLayout !== "ornate" || !family || !path) return;
		const { tmrMode, tmrTheme } = this.plugin.settings;
		const mode = tmrMode === "3c" ? "3c" : "theme";
		const theme = mode === "3c" ? tmrTheme : document.body.hasClass("theme-light") ? "light" : "dark";
		const styleFor = (span: HTMLElement) => {
			const spine = span.closest<HTMLElement>(".tmr-spine-item")?.dataset.spineIndex;
			return capitalStyleFor(family, path, Number(spine ?? 0));
		};
		for (const host of [this.contentNode, this.prevHost, this.nextHost]) {
			if (host) void paintCapitals(host, { renderer: capitalRenderer(), styleFor, theme, mode });
		}
		if (this.contentNode) {
			this.capitalWatcher ??= new CapitalWatcher(this.spreadEl ?? null);
			this.capitalWatcher.watch(this.contentNode);
		}
	}

	private updateTocFooter(): void {
		const modeBtn = this.contentEl.querySelector<HTMLElement>(".tmr-toc-mode-btn");
		const themeBtn = this.contentEl.querySelector<HTMLElement>(".tmr-toc-theme-btn");
		if (!modeBtn || !themeBtn) return;
		const { tmrMode, tmrTheme } = this.plugin.settings;
		modeBtn.toggleClass("tmr-toc-footer-btn-active", tmrMode === "3c");
		modeBtn.ariaLabel = tmrMode === "3c" ? "3C mode (on)" : "3C mode (off)";
		themeBtn.toggleClass("tmr-hidden", tmrMode !== "3c");
		themeBtn.empty();
		setIcon(themeBtn, tmrTheme === "dark" ? "sun" : "moon");
		themeBtn.ariaLabel = tmrTheme === "dark" ? "Switch to light mode" : "Switch to dark mode";
	}

	// ─── REGION: Shell & TOC ─────────────────────────────────────────────────
	private renderShell(): void {
		this.tocOpen = false;
		const root = this.contentEl;
		root.empty();
		this.removeChild(this.shell);
		this.shell = this.addChild(new Component());
		this.measurementSpreadEl = null;
		this.measurementContentEl = null;
		root.addClass("tmr-root");
		// Before the first paint, so the book is measured at its final text size
		// rather than laid out at Obsidian's and repaginated a frame later.
		this.applyReaderAppearance();
		// Survive `empty()` — the controls they hide are about to be rebuilt.
		root.removeClass("tmr-pane-open");
		root.removeClass("tmr-search-open");
		root.createDiv({ cls: "tmr-loading", text: "Opening…" });

		// Phone toolbar. Deliberately a sibling, not a wrapper: the four corner
		// controls keep their own absolute positions, and this is only the plate
		// filling the strip between them. Being a sibling also leaves the search
		// bar's morph and the pane's toggle mounting untouched. Created before
		// the controls so it sits under them in paint order as well as z-index,
		// and it's `pointer-events: none` — never a tap target.
		const toolbar = root.createDiv({ cls: "tmr-toolbar" });
		const toolbarTitle = toolbar.createDiv({ cls: "tmr-toolbar-title" });
		this.toolbarChapterEl = toolbarTitle.createSpan({ cls: "tmr-toolbar-chapter" });
		this.toolbarBookEl = toolbarTitle.createSpan({ cls: "tmr-toolbar-book" });

		const tocToggle = root.createEl("button", { cls: "tmr-toc-toggle" });
		setIcon(tocToggle, "table-of-contents");
		tocToggle.ariaLabel = "Table of contents";
		this.shell.registerDomEvent(tocToggle, "click", () => this.toggleToc());

		// Paired with the Highlights toggle in the right corner: a bookmark is
		// an annotation, so it belongs beside the annotation surface rather
		// than beside Book search. `updateBookmarkButton` owns its active state.
		const bookmarkToggle = root.createEl("button", { cls: "tmr-bookmark-toggle" });
		setIcon(bookmarkToggle, BOOKMARK_MODE.icon);
		bookmarkToggle.ariaLabel = "Bookmark this page";
		this.shell.registerDomEvent(bookmarkToggle, "click", () => void this.toggleBookmark());
		this.bookmarkToggleEl = bookmarkToggle;

		// Page-turn affordances: floating chevrons at the far edges, revealed on
		// reader hover (same idiom as the panel toggles). advance()/retreat()
		// no-op at the boundaries, so no disabled state is needed.
		const prevPage = root.createEl("button", { cls: "tmr-page-nav tmr-page-nav-prev" });
		setIcon(prevPage, "chevron-left");
		prevPage.ariaLabel = "Previous page";
		this.shell.registerDomEvent(prevPage, "click", () => void this.retreat());

		const nextPage = root.createEl("button", { cls: "tmr-page-nav tmr-page-nav-next" });
		setIcon(nextPage, "chevron-right");
		nextPage.ariaLabel = "Next page";
		this.shell.registerDomEvent(nextPage, "click", () => void this.advance());
		// A clicked button keeps focus, and turnByKey leaves a focused button its keys.
		// `detail` is 0 when the click came from the keyboard, whose place must hold.
		this.shell.registerDomEvent(root, "click", (e: MouseEvent) => {
			if (e.detail) (e.target as Element).closest<HTMLElement>(".tmr-root > button")?.blur();
		});

		const tocPanel = root.createDiv({ cls: "tmr-toc" });
		// Closed slide-in panels are translated off-canvas but stay rendered
		// and focusable; inert keeps Tab out of them. Without it, focusing a
		// hidden control makes the browser scroll .view-content sideways to
		// reveal it, shoving the whole reader (overflow:hidden doesn't stop
		// focus-scroll). Synced in toggleToc / toggleHighlightsPanel.
		tocPanel.inert = true;
		const tocHeader = tocPanel.createDiv({ cls: "tmr-toc-header" });
		this.tocTitleEl = tocHeader.createSpan({ cls: "tmr-toc-title", text: "Contents" });
		const tocClose = tocHeader.createEl("button", { cls: "tmr-pane-hdr-btn tmr-toc-close" });
		setIcon(tocClose, "x");
		this.shell.registerDomEvent(tocClose, "click", () => this.toggleToc());
		this.tocListEl = tocPanel.createDiv({ cls: "tmr-toc-list" });

		const tocFooter = tocPanel.createDiv({ cls: "tmr-toc-footer" });
		// Leftmost by design: the theme button hides itself outside 3C mode, so
		// anything to its right would shift position whenever 3C is toggled.
		const helpBtn = tocFooter.createEl("button", { cls: "tmr-toc-help-btn" });
		setIcon(helpBtn, "circle-help");
		helpBtn.ariaLabel = "How to use the reader";
		this.shell.registerDomEvent(helpBtn, "click", () => new HelpModal(this.app, this.plugin.settings).open());
		const modeBtn = tocFooter.createEl("button", { cls: "tmr-toc-mode-btn" });
		modeBtn.appendChild(sanitizeHTMLToDom(LOGO_3C_SVG));
		this.shell.registerDomEvent(modeBtn, "click", () => void this.toggleTmrMode());
		const themeBtn = tocFooter.createEl("button", { cls: "tmr-toc-theme-btn" });
		this.shell.registerDomEvent(themeBtn, "click", async () => {
			this.plugin.settings.tmrTheme = this.plugin.settings.tmrTheme === "dark" ? "light" : "dark";
			await this.plugin.saveSettings();
		});

		this.makePaneResizable(tocPanel, "right");

		const tocBackdrop = root.createDiv({ cls: "tmr-toc-backdrop" });
		this.shell.registerDomEvent(tocBackdrop, "click", () => this.toggleToc());

		// Book search — one morphing element (the library-search pattern): a
		// ghost icon button beside the Highlights toggle that expands leftward
		// into the field on open (right-anchored, so width growth IS leftward
		// expansion). Results drop into a separate card beneath it. See the
		// In-Book Search spec + BookSearchButton components.
		const searchBar = root.createDiv({ cls: "tmr-search-bar" });
		searchBar.ariaLabel = "Search in book";
		const searchIcon = searchBar.createSpan({ cls: "tmr-search-bar-icon" });
		setIcon(searchIcon, "tmr-icon-book-search");
		this.searchInputEl = searchBar.createEl("input", {
			cls: "tmr-book-search-input",
			attr: { type: "text", placeholder: "Reveal a passage…", spellcheck: "false" },
		});
		// Collapsed to width 0 but still in the DOM — keep it out of the tab
		// order until the bar opens (same focus-leak family as the blur() on
		// close). Synced in toggleBookSearch.
		this.searchInputEl.tabIndex = -1;
		const searchClear = searchBar.createEl("button", { cls: "tmr-book-search-clear" });
		setIcon(searchClear, "x");
		searchClear.ariaLabel = "Clear search";
		this.searchResultsEl = root.createDiv({ cls: "tmr-book-search tmr-hidden" });
		this.searchBarEl = searchBar;
		this.searchOpen = false;
		this.searchQuery = "";
		this.searchHits = [];
		this.shell.registerDomEvent(searchBar, "click", () => {
			if (!this.searchOpen) this.toggleBookSearch(true);
		});
		this.shell.registerDomEvent(this.searchInputEl, "input", () => {
			const value = this.searchInputEl?.value ?? "";
			if (this.searchDebounce !== null) window.clearTimeout(this.searchDebounce);
			this.searchDebounce = window.setTimeout(() => {
				this.searchDebounce = null;
				this.searchQuery = value;
				void this.renderSearchResults();
			}, 200);
		});
		// Result-list keyboard navigation, combobox-style: focus never leaves
		// the field; ↑/↓ move a virtual active row, Enter jumps to it (first
		// result when nothing is focused yet). preventDefault keeps the arrows
		// from moving the text caret.
		this.shell.registerDomEvent(this.searchInputEl, "keydown", (e: KeyboardEvent) => {
			if (e.key === "ArrowDown" || e.key === "ArrowUp") {
				e.preventDefault();
				this.moveSearchActive(e.key === "ArrowDown" ? 1 : -1);
			} else if (e.key === "Enter") {
				e.preventDefault();
				const hit = this.searchHits[Math.max(0, this.searchActiveIdx)];
				if (hit) void this.jumpToSearchHit(hit);
			}
		});
		// The × clears a non-empty query; on an empty one it collapses the bar
		// (the mock's × is the expanded bar's only affordance).
		this.shell.registerDomEvent(searchClear, "click", (e: MouseEvent) => {
			e.stopPropagation();
			// On touch the × is the only way out of search, and clear-then-close
			// spends the first tap on something that looks like nothing happened.
			// One tap closes, always; the query survives to the next open. Desktop
			// keeps clear-first — Escape already closes the bar there.
			if (Platform.isMobile || !this.searchInputEl?.value) {
				this.toggleBookSearch(false);
				return;
			}
			this.searchInputEl.value = "";
			this.searchQuery = "";
			void this.renderSearchResults();
			this.searchInputEl.focus();
		});
		// Delegated row clicks — rows re-render per keystroke, so a single
		// listener on the host instead of one per row.
		this.shell.registerDomEvent(this.searchResultsEl, "click", (e: MouseEvent) => {
			const row = (e.target as Element).closest<HTMLElement>(".tmr-book-search-row");
			const idx = row ? parseInt(row.dataset.hitIdx ?? "", 10) : NaN;
			const hit = Number.isNaN(idx) ? undefined : this.searchHits[idx];
			if (hit) void this.jumpToSearchHit(hit);
		});

		// Highlights navigation panel — the pane builds its own toggle, panel and
		// backdrop into the shell root, in that order.
		this.pane.mount(root);
		this.applyAiFeaturesState();

		this.spreadEl = root.createDiv({ cls: "tmr-spread tmr-hidden" });
		this.contentNode = this.spreadEl.createDiv({ cls: "tmr-content" });
		this.syncSpreadLayoutMode(this.spreadEl);
		if (this.pageSettler) this.removeChild(this.pageSettler);
		this.pageSettler = this.verticalPages
			? this.addChild(new PageSettler(this.spreadEl, this.contentNode, {
				selecting: () => !this.isExtending && this.holdsSelection(),
				page: () => this.currentSpread,
				canTurn: (direction) => this.canTurn(direction),
				turn: (direction) => {
					this.clearAfterSwipe();
					void (direction > 0 ? this.advance() : this.retreat());
				},
				arrive: (page) => this.arriveAtPage(page),
				scrolledOn: () => {
					if (!this.glossSurface.inputOpen || this.glossSurface.inputAwaitingFocus) this.raiseGlossForSelection();
				},
				wordAfter: (range) => this.rectAfterSelectionEnd(range),
			}))
			: null;

		this.syncSlide();

		this.cacheHost = root.createDiv({ cls: "tmr-hidden" });
		this.prevHost = this.cacheHost.createDiv();
		this.nextHost = this.cacheHost.createDiv();

		this.resizeObserver?.disconnect();
		// Observe the BORDER box, not the default content box. The spread's
		// horizontal padding grows with pane width (gutters), pinning the content
		// box at the line-width cap — a default observer is blind to the pane
		// widening past it, and never fires when a sidebar closes.
		if (this.spreadEl) this.resizeObserver?.observe(this.spreadEl, { box: "border-box" });
		// The root as well, and it has to be: `tmr-kbd-frozen` pins the spread's
		// height, so while the keyboard is up the spread reports no size change
		// at all — observing it alone, nothing would ever see the viewport grow
		// back and the freeze would never lift. The root keeps resizing either
		// way. Re-observing the same element on a later book open is a no-op.
		this.resizeObserver?.observe(this.contentEl, { box: "border-box" });

		// Pointer only — on touch the same floater is raised by the first tap of
		// the reference two-step (handleReferenceTap), so leaving this registered
		// would race it with a synthesised hover.
		if (!Platform.isMobile) {
			this.shell.registerDomEvent(this.spreadEl, "mouseover", (e: MouseEvent) => {
				this.showReferenceTooltip(e);
			});
			this.shell.registerDomEvent(this.spreadEl, "mouseout", (e: MouseEvent) => {
				const to = e.relatedTarget as Element | null;
				const leavingLink = (e.target as Element | null)?.closest("a[href]") as HTMLAnchorElement | null;
				if (leavingLink && to?.closest("a[href]") === leavingLink) return;
				const leavingCite = (e.target as Element | null)?.closest(".tmr-citation");
				if (leavingCite && to?.closest(".tmr-citation") === leavingCite) return;
				this.hoveredLinkPreviewKey = null;
				if (!to?.closest(".tmr-tooltip")) this.hideTooltip();
			});
		}

		// Annotation preview on hover. Rects are pointer-events: none so text
		// under a highlight stays selectable, so we hit-test ourselves against
		// their bounding boxes on every mousemove. Cost is a few dozen rect
		// compares per frame — negligible versus the cost of losing selection.
		// Pointer only. Touch synthesises mousemove on tap, which would raise the
		// preview under the finger and then strand it there — mouseleave never
		// fires without a pointer to leave with. The tap grammar replaces it:
		// see handleHighlightClick.
		if (!Platform.isMobile) {
			this.shell.registerDomEvent(this.spreadEl, "mousemove", (e: MouseEvent) => {
				this.handleAnnotationHover(e);
			});
			this.shell.registerDomEvent(this.spreadEl, "mouseleave", () => {
				this.hideAnnotationPreview();
			});
		}

		this.shell.registerDomEvent(this.spreadEl, "click", (e: MouseEvent) => {
			if (Platform.isMobile && this.isExtending) {
				e.preventDefault();
				return;
			}
			// Saved-highlight rects sit at z-index: 0 with pointer-events: none,
			// so the click target is the underlying paragraph. Hit-test the
			// pointer against the rendered rects: if it lands on an AI-bearing
			// highlight, open the Conversations tab and expand its card.
			if (this.handleHighlightClick(e)) {
				e.preventDefault();
				return;
			}
			// Footnotes and citations preview before they navigate on touch.
			if (Platform.isMobile && this.handleReferenceTap(e)) {
				e.preventDefault();
				return;
			}
			if (this.handleImageClick(e)) {
				e.preventDefault();
				return;
			}
			const anchor = (e.target as Element).closest("a[href]");
			if (!anchor) return;
			const href = anchor.getAttribute("href") ?? "";
			if (href.startsWith("#")) {
				e.preventDefault();
				const t = this.findTarget(href.slice(1));
				if (t) {
					this.savePosition();
					this.scrollToTarget(t);
				}
			} else if (href.startsWith("http")) {
				e.preventDefault();
				window.open(href, "_blank");
			} else if (this.book) {
				e.preventDefault();
				void this.navigateToHref(href);
			}
		});
		// Trackpad two-finger horizontal swipe → page turn, exactly one page per
		// physical swipe. Accumulate horizontal delta and fire once past a
		// threshold, then DISARM. Re-arming is magnitude-based: the momentum tail
		// decays but stays above SWIPE_REARM_FLOOR for its whole duration, so it's
		// ignored; only once the gesture physically settles (near-zero delta) does
		// the next swipe become possible. To page repeatedly, swipe in succession.
		// Vertical-dominant scroll (plain mouse wheel) stays inert.
		const SWIPE_THRESHOLD = 45;
		const SWIPE_IDLE_RESET_MS = 150;
		let swipeAccum = 0;
		let swipeArmed = true;
		let swipeIdleTimer: number | null = null;
		this.shell.registerDomEvent(this.spreadEl, "wheel", (e: WheelEvent) => {
			if (this.verticalPages) return;
			// Keep navigation transform-driven; native wheel scrolling causes horizontal drift.
			e.preventDefault();
			if (this.stacked) return;
			if (Math.abs(e.deltaX) <= Math.abs(e.deltaY)) return;
			// Full stop resets everything (belt-and-braces with the floor re-arm).
			if (swipeIdleTimer !== null) window.clearTimeout(swipeIdleTimer);
			swipeIdleTimer = window.setTimeout(() => {
				swipeAccum = 0;
				swipeArmed = true;
				swipeIdleTimer = null;
			}, SWIPE_IDLE_RESET_MS);
			// While disarmed, swallow every event (the momentum tail keeps resetting
			// the idle timer above) and only re-arm once the wheel stream has fully
			// stopped for SWIPE_IDLE_RESET_MS. Re-arming on a momentary low-delta dip
			// instead would catch the lull at the gesture→momentum handoff and let the
			// inertial tail fire a second page turn — one physical flick, two pages.
			if (!swipeArmed) return;
			// Reversed direction: start counting the new direction fresh.
			if (swipeAccum !== 0 && Math.sign(e.deltaX) !== Math.sign(swipeAccum)) swipeAccum = 0;
			swipeAccum += e.deltaX;
			if (Math.abs(swipeAccum) < SWIPE_THRESHOLD) return;
			swipeArmed = false;
			const dir = swipeAccum;
			swipeAccum = 0;
			if (dir > 0) void this.advance();
			else void this.retreat();
		});
		const spread = this.spreadEl;
		const wheel = new WheelTurns(() => this.getZoomFactor());
		// On the root, so nothing over the text swallows part of a swipe.
		this.shell.registerDomEvent(root, "wheel", (e: WheelEvent) => {
			if (!this.stacked || this.spreadEl !== spread || e.ctrlKey) return;
			if (e.target !== root && !spread.contains(e.target as Node)) return;
			const direction = wheel.read(e);
			if (direction) void (direction > 0 ? this.advance() : this.retreat());
		}, { passive: true });
		this.shell.registerDomEvent(this.spreadEl, "mousedown", (e: MouseEvent) => {
			this.selectingFromSpread = e.button === 0;
			this.dragPoints = [{ x: e.clientX, y: e.clientY }];
		});
		this.shell.registerDomEvent(this.spreadEl, "mouseup", (e: MouseEvent) => {
			this.dragPoints.push({ x: e.clientX, y: e.clientY });
			this.raiseGlossForSelection();
		});
		if (Platform.isMobile) this.shell.registerDomEvent(this.spreadEl, "dblclick", (e: MouseEvent) => selectCapitalWord(e.target));

		// Touch page-turn zones (Phase C). Two full-height strips at the left and
		// right edges turn pages; everything between them toggles the chrome.
		// The strips are the *columns* the chevrons sit in, run from the top of
		// the screen to the bottom — being level with the button is the most
		// obvious way to hit one, not the only way.
		//
		// Hit-tested from the pointer position rather than given their own
		// elements. Overlay divs would sit above the text and swallow the drag
		// that starts a selection, and the whole gloss grammar depends on
		// selection working everywhere; nothing is added to the DOM, so nothing
		// can intercept a gesture it shouldn't. Bound on `root` rather than the
		// spread so the strips genuinely reach the screen edges, and it fires on
		// `click` (not `pointerup`) so the spread's own handler below has
		// already claimed link and highlight taps via preventDefault.
		this.shell.registerDomEvent(root, "pointerdown", (e: PointerEvent) => {
			this.tapStart = { x: e.clientX, y: e.clientY, t: Date.now() };
			const sel = window.getSelection();
			this.tapDismisses = this.glossSurface.barVisible || !!(sel && !sel.isCollapsed);
		});
		this.shell.registerDomEvent(root, "click", (e: MouseEvent) => {
			const start = this.tapStart;
			const dismissing = this.tapDismisses;
			this.tapStart = null;
			this.tapDismisses = false;
			if (!Platform.isMobile || !start || (e.defaultPrevented && !this.isExtending)) return;
			if (Date.now() - start.t > ReaderView.TAP_MAX_MS) return;
			if (Math.abs(e.clientX - start.x) > ReaderView.TAP_SLOP_PX) return;
			if (Math.abs(e.clientY - start.y) > ReaderView.TAP_SLOP_PX) return;
			if (this.isExtending) {
				this.extendTap(e);
				return;
			}
			// After the drag tests: a selection-handle drag is discarded, not consumed.
			if (dismissing) return;
			this.handleReaderTap(e);
		});

		const footer = root.createDiv({ cls: "tmr-footer" });
		this.localPageEl = footer.createSpan({ cls: "tmr-page-info" });
		this.progressBarEl = footer.createDiv({ cls: "tmr-progress-bar" });
		// Phone track: one chapter-scoped bar where desktop has a segment per
		// section. Lives inside `.tmr-progress-bar` so it shares a coordinate
		// space with the back pill and its marker, which carry over unchanged.
		const mobileTrack = this.progressBarEl.createDiv({ cls: "tmr-mobile-progress" });
		this.mobileFillEl = mobileTrack.createDiv({ cls: "tmr-mobile-progress-fill" });
		const backMarker = this.progressBarEl.createDiv({ cls: "tmr-progress-back-marker tmr-hidden" });
		// The dot marks the return point on the bar and clicking it returns there.
		// It lives and dies with the pill (see registerReadingTurn) — there is no
		// state where one is on screen without the other.
		this.shell.registerDomEvent(backMarker, "click", (e) => {
			e.stopPropagation();
			void this.goBack();
		});
		const backBtn = this.progressBarEl.createEl("button", { cls: "tmr-progress-back tmr-hidden" });
		const backIcon = backBtn.createSpan({ cls: "tmr-progress-back-icon" });
		setIcon(backIcon, "redo-2");
		backBtn.createSpan({ cls: "tmr-progress-back-label", text: "Back" });
		this.shell.registerDomEvent(backBtn, "click", (e) => {
			e.stopPropagation();
			void this.goBack();
		});
		this.progressTipEl = this.progressBarEl.createDiv({ cls: "tmr-progress-tooltip tmr-hidden" });
		this.shell.registerDomEvent(this.progressBarEl, "mousedown", (e) => this.onProgressMouseDown(e));
		this.shell.registerDomEvent(this.progressBarEl, "mousemove", (e) => this.onProgressMouseMove(e));
		this.shell.registerDomEvent(this.progressBarEl, "mouseleave", () => {
			this.progressTipEl?.addClass("tmr-hidden");
		});
		this.globalPageEl = footer.createSpan({ cls: "tmr-global-page" });
		// Hangs off the root, not the footer: the footer *is* the bar on a phone
		// and moves and resizes with it, while this line has to hold still
		// relative to the screen (above the bar, then below the navbar).
		this.mobilePagesEl = root.createSpan({ cls: "tmr-mobile-pages" });

		this.applyThemeClasses();
	}

	/** Drag-to-resize for this view's slide-in panes (TOC and Highlights).
	 *  The reader's `contentEl` is the bound the pane must stay inside. */
	private makePaneResizable(panel: HTMLElement, edge: "left" | "right"): void {
		makePaneResizable(this.shell, panel, edge, this.contentEl);
	}

	toggleToc(): void {
		this.tocOpen = !this.tocOpen;
		const toc = this.contentEl.querySelector<HTMLElement>(".tmr-toc");
		const backdrop = this.contentEl.querySelector(".tmr-toc-backdrop");
		const toggle = this.contentEl.querySelector(".tmr-toc-toggle");
		if (toc) toc.inert = !this.tocOpen;
		if (this.tocOpen) {
			toc?.addClass("tmr-toc-open");
			backdrop?.addClass("tmr-toc-backdrop-visible");
			toggle?.addClass("tmr-chrome-btn-hidden");
			// The search bar shares this corner and outranks the panel on
			// z-index (25 vs 20), so it would float on top of it rather than be
			// covered. No need to *close* an open search here as well: every
			// route into this method either fires a document mousedown first
			// (the three click handlers) or can't run while the search input has
			// focus (`t` is gated on `!typing`, and Escape closes the search
			// before it reaches the ToC).
			this.searchBarEl?.addClass("tmr-search-bar-hidden");
			if (this.tocListEl) revealActiveTocRows(this.tocListEl);
			window.requestAnimationFrame(() => {
				const active = this.contentEl.querySelector(".tmr-toc-item.tmr-toc-active");
				active?.scrollIntoView({ block: "center", behavior: "smooth" });
			});
		} else {
			toc?.removeClass("tmr-toc-open");
			backdrop?.removeClass("tmr-toc-backdrop-visible");
			toggle?.removeClass("tmr-chrome-btn-hidden");
			this.searchBarEl?.removeClass("tmr-search-bar-hidden");
		}
		this.syncPaneOpen();
	}

	/** One class for "a slide-in pane owns the screen", driven by both panes.
	 *  Phone-only in effect: a full-width pane covers the toolbar, but every
	 *  control underneath keeps its 44px hit area *above* the pane, so the
	 *  buttons stay tappable while invisible, so closing the ToC also opens the
	 *  Highlights pane. Retiring the whole bar for the
	 *  duration (Mobile/ToC, Mobile/Annotations) is one rule instead of a
	 *  fourth per-button hidden-state family. */
	private syncPaneOpen(): void {
		this.contentEl.toggleClass("tmr-pane-open", this.tocOpen || this.pane.isOpen);
		this.syncChromeHold();
	}

	/** An open pane or search bar holds the chrome up for as long as it owns the
	 *  screen, and hands it a fresh dwell on the way out.
	 *
	 *  Without the hold the timer keeps running underneath, so dismissing a
	 *  long-open search finds the chrome already expired — taking the bar's own
	 *  close animation with it. Re-revealing on close, rather than only
	 *  re-arming, covers a chrome that expired before the pane was opened.
	 *
	 *  Deliberately does not *add* the visible class while held: on a phone that
	 *  class also drives Obsidian's navbar (`syncMobileChrome`), so forcing it on
	 *  behind a full-screen pane would pull the navbar back into view. Holding
	 *  means "stop the clock", not "turn it on" — and for a pane, which owns the
	 *  whole screen, `syncMobileChrome` takes the navbar and status bar down. */
	private syncChromeHold(): void {
		if (!Platform.isMobile) return;
		if (this.tocOpen || this.pane.isOpen || this.searchOpen) {
			if (this.chromeHideTimer !== null) window.clearTimeout(this.chromeHideTimer);
			this.chromeHideTimer = null;
			this.syncMobileChrome();
		} else {
			this.revealChrome();
		}
	}

	/** Re-run the chrome sync on focus changes, but only while a pane owns the
	 *  screen: that is the one state where the keyboard guard flips the navbar
	 *  back over a chat box, and it has to flip back when the field blurs. */
	private syncPaneChrome(): void {
		if (this.tocOpen || this.pane.isOpen) this.syncMobileChrome();
	}

	private renderToc(): void {
		if (!this.book || !this.tocListEl) return;
		this.tocListEl.empty();
		if (this.tocTitleEl) this.tocTitleEl.setText(this.book.title);
		this.toolbarBookEl?.setText(this.book.title);
		renderTocTree(this.shell, this.tocListEl, this.book.toc, (href) => {
			void this.navigateToTocHref(href);
			this.toggleToc();
		});
		this.paintTocPages();
		this.updateTocActive();
	}

	// ─── Book search (Phase 5 — see In-Book Search feature spec) ─────────────

	toggleBookSearch(force?: boolean): void {
		const open = force ?? !this.searchOpen;
		if (open === this.searchOpen) return;
		this.searchOpen = open;
		this.searchBarEl?.toggleClass("tmr-search-bar-open", open);
		// Root-level twin of the bar's own class: on a phone the open search is
		// the only chrome on screen (Mobile/BookSearch), so the toolbar and the
		// other three controls stand down for the duration. The bar's class is
		// on the bar itself and can't reach its siblings.
		this.contentEl.toggleClass("tmr-search-open", open);
		this.searchResultsEl?.toggleClass("tmr-hidden", !open);
		if (this.searchInputEl) this.searchInputEl.tabIndex = open ? 0 : -1;
		this.syncScrim();
		if (open) {
			// One transient layer at a time: opening search over a live gloss
			// bar/input dismisses it (mirrors the Escape ordering).
			if (this.isGlossActive()) this.dismissGloss();
			// Kick the lazy index and repaint (instant on later opens — the
			// promise is cached per book; last query persists for the session).
			void this.renderSearchResults();
			this.searchInputEl?.focus();
		} else {
			// A collapsed bar must not keep keyboard focus: the typing guard
			// would swallow the reader hotkeys (s to reopen, t/h, arrows) while
			// every keystroke kept typing into the hidden field.
			this.searchInputEl?.blur();
		}
		this.syncChromeHold();
	}

	private getSearchIndex(): Promise<BookSearchEntry[]> {
		this.searchIndexPromise ??= this.buildSearchIndex();
		return this.searchIndexPromise;
	}

	/** Build the full-book text index from the raw spine XHTML — the same
	 *  source renderSpineRange reads, parsed with DOMParser (nothing rendered
	 *  or mounted). The walk mirrors prepareUnit (same block selector, same
	 *  isRegisterableBlock filter, paraCount reset per spine item) so the
	 *  predicted paraIds line up with the mounted DOM. */
	private async buildSearchIndex(): Promise<BookSearchEntry[]> {
		const book = this.book;
		if (!book) return [];
		const index: BookSearchEntry[] = [];
		const parser = new DOMParser();
		for (let sectionIdx = 0; sectionIdx < this.sections.length; sectionIdx++) {
			const section = this.sections[sectionIdx];
			for (let spine = section.startSpine; spine <= section.endSpine; spine++) {
				const item = book.spine[spine];
				if (!item) continue;
				let raw: string;
				try {
					const filePath = book.opfDir + item.href;
					raw = await book.zip.file(filePath)!.async("string");
				} catch { continue; }
				// Same self-closing-tag repair renderSpineRange applies, for the same
				// reason the strip below exists: this walk has to see the DOM the
				// mounted one sees, or the predicted paraIds drift from it.
				const body = parser
					.parseFromString(expandSelfClosingTags(raw), "text/html")
					.querySelector("body");
				if (!body) continue;
				// Mirror renderSpineRange's strip — style/script text must not
				// leak into textContent or offsets drift from the rendered DOM.
				body.querySelectorAll("style, script").forEach((el) => el.remove());
				let paraCount = 0;
				for (const el of Array.from(body.querySelectorAll<HTMLElement>(REGISTERABLE_BLOCK_SELECTOR))) {
					if (!isRegisterableBlock(el)) continue;
					const text = el.textContent ?? "";
					index.push({
						paraId: `s${spine}-p${paraCount}`,
						sectionIdx,
						text,
						textLower: text.toLocaleLowerCase(),
					});
					paraCount++;
				}
			}
		}
		return index;
	}

	private runBookSearch(index: BookSearchEntry[], query: string): BookSearchHit[] {
		const q = query.trim().toLocaleLowerCase();
		if (q.length < SEARCH_MIN_CHARS) return [];
		const hits: BookSearchHit[] = [];
		for (const entry of index) {
			let from = 0;
			let at: number;
			while ((at = entry.textLower.indexOf(q, from)) !== -1) {
				hits.push({ entry, start: at, end: at + q.length });
				from = at + q.length;
				if (hits.length >= SEARCH_MAX_HITS) return hits;
			}
		}
		return hits;
	}

	private async renderSearchResults(): Promise<void> {
		const host = this.searchResultsEl;
		if (!host) return;
		const query = this.searchQuery;
		const index = await this.getSearchIndex();
		// Stale-render guard: query changed or shell rebuilt while indexing.
		if (this.searchResultsEl !== host || this.searchQuery !== query) return;
		host.empty();
		this.searchHits = [];
		this.searchActiveIdx = -1;
		if (query.trim().length < SEARCH_MIN_CHARS) return;
		const hits = this.runBookSearch(index, query);
		this.searchHits = hits;
		if (hits.length === 0) {
			host.createDiv({ cls: "tmr-book-search-empty", text: "No matches" });
			return;
		}
		const hlRanges = this.savedHighlights.length > 0
			? this.buildSearchHighlightRanges(index)
			: null;
		hits.slice(0, SEARCH_RENDER_CAP).forEach((hit, i) => {
			const row = host.createDiv({ cls: "tmr-book-search-row" });
			row.dataset.hitIdx = String(i);
			// Hits inside a saved highlight re-add the annotation card's accent
			// bar + mode icon slots; plain hits stay bare.
			const overlap = hlRanges?.get(hit.entry.paraId)
				?.find((r) => hit.start < r.end && hit.end > r.start);
			if (overlap) {
				row.dataset.glossMode = overlap.mode;
				const iconEl = row.createSpan({ cls: "tmr-book-search-row-icon" });
				setIcon(iconEl, annotationMode(this.plugin.settings, overlap.mode).icon);
			}
			const rowBody = row.createDiv({ cls: "tmr-book-search-row-body" });
			rowBody.createDiv({
				cls: "tmr-book-search-row-section",
				text: this.sections[hit.entry.sectionIdx]?.label ?? "—",
			});
			const snippet = rowBody.createDiv({ cls: "tmr-book-search-row-snippet" });
			const parts = this.searchSnippet(hit);
			snippet.appendText(parts.before);
			snippet.createEl("strong", { text: parts.match });
			snippet.appendText(parts.after);
		});
		if (hits.length > SEARCH_RENDER_CAP) {
			const capped = hits.length >= SEARCH_MAX_HITS;
			host.createDiv({
				cls: "tmr-book-search-more",
				text: `${hits.length - SEARCH_RENDER_CAP}${capped ? "+" : ""} more — refine your search`,
			});
		}
	}

	/** Move the keyboard-focused result row by `delta`, clamped to the rendered
	 *  rows (searchHits can exceed SEARCH_RENDER_CAP; navigation stays within
	 *  what's on screen). Row order matches searchHits order, so the index is
	 *  valid for both styling and the Enter-to-jump lookup. */
	private moveSearchActive(delta: number): void {
		const rows = this.searchResultsEl?.querySelectorAll<HTMLElement>(".tmr-book-search-row");
		if (!rows || rows.length === 0) return;
		const next = Math.max(0, Math.min(rows.length - 1, this.searchActiveIdx + delta));
		if (next === this.searchActiveIdx) return;
		this.searchActiveIdx = next;
		rows.forEach((row, i) => row.toggleClass("tmr-book-search-row-active", i === next));
		rows[next].scrollIntoView({ block: "nearest" });
	}

	/** ±~50 chars of context around the match, snapped to word boundaries. */
	private searchSnippet(hit: BookSearchHit): { before: string; match: string; after: string } {
		const text = hit.entry.text;
		let s = Math.max(0, hit.start - 50);
		let e = Math.min(text.length, hit.end + 50);
		if (s > 0) {
			const sp = text.indexOf(" ", s);
			if (sp !== -1 && sp < hit.start) s = sp + 1;
		}
		if (e < text.length) {
			const sp = text.lastIndexOf(" ", e);
			if (sp > hit.end) e = sp;
		}
		return {
			before: (s > 0 ? "…" : "") + text.slice(s, hit.start),
			match: text.slice(hit.start, hit.end),
			after: text.slice(hit.end, e) + (e < text.length ? "…" : ""),
		};
	}

	/** Char-range highlight coverage per index paragraph, resolved against the
	 *  live savedHighlights[] at render time (they can change mid-session).
	 *  Start paragraphs resolve the way the overlay painter does: paraId hint
	 *  verified against the stored prefix, full scan as fallback; end paragraphs
	 *  are taken from the hint verbatim (same as renderSavedHighlights).
	 *  Cross-paragraph highlights fully cover the paragraphs between their
	 *  boundaries. */
	private buildSearchHighlightRanges(
		index: BookSearchEntry[],
	): Map<string, { mode: string; start: number; end: number }[]> {
		const norm = (s: string) => s.replace(/\s+/g, " ").trim();
		const byId = new Map(index.map((e) => [e.paraId, e] as const));
		const ranges = new Map<string, { mode: string; start: number; end: number }[]>();
		const add = (paraId: string, mode: string, start: number, end: number) => {
			let list = ranges.get(paraId);
			if (!list) ranges.set(paraId, (list = []));
			list.push({ mode, start, end });
		};
		for (const saved of this.savedHighlights) {
			// A bookmark covers no characters, so it must never mark a search
			// hit as "highlighted" — its -1 offsets would otherwise register as
			// a range starting before the paragraph.
			if (saved.mode === BOOKMARK_MODE.id) continue;
			let startEntry = byId.get(saved.paraIdHint) ?? null;
			const needle = norm(saved.prefix);
			if (needle && (!startEntry || !norm(startEntry.text).startsWith(needle))) {
				startEntry = index.find((e) => norm(e.text).startsWith(needle)) ?? startEntry;
			}
			if (!startEntry) continue;
			const endId = saved.endParaIdHint;
			if (!endId || endId === startEntry.paraId) {
				add(startEntry.paraId, saved.mode, saved.startChar, saved.endChar);
				continue;
			}
			add(startEntry.paraId, saved.mode, saved.startChar, startEntry.text.length);
			add(endId, saved.mode, 0, saved.endChar);
			const s = /^s(\d+)-p(\d+)$/.exec(startEntry.paraId);
			const e = /^s(\d+)-p(\d+)$/.exec(endId);
			if (s && e && s[1] === e[1]) {
				for (let p = parseInt(s[2], 10) + 1; p < parseInt(e[2], 10); p++) {
					const mid = byId.get(`s${s[1]}-p${p}`);
					if (mid) add(mid.paraId, saved.mode, 0, mid.text.length);
				}
			}
		}
		return ranges;
	}

	/** Mirror of jumpToHighlight for a search hit — mount the section's unit,
	 *  resolve the paragraph (prefix match with the predicted paraId as hint),
	 *  scroll it into the visible spread. The popover stays open by design. */
	private async jumpToSearchHit(hit: BookSearchHit): Promise<void> {
		const match = /^s(\d+)-p(\d+)$/.exec(hit.entry.paraId);
		if (!match) return;
		const spineIdx = parseInt(match[1], 10);
		const sectionIdx = this.sectionIndexBySpine[spineIdx] ?? -1;
		const section = this.sections[sectionIdx];
		if (!section) return;
		this.savePosition();
		if (!(await this.mountSection(sectionIdx))) return;
		const prefix = hit.entry.text.slice(0, 48);
		const resolvedId = this.offsetMap.findParaIdByPrefix(prefix, hit.entry.paraId) ?? hit.entry.paraId;
		const entry = this.offsetMap.get(resolvedId);
		// The match's own first line box, not the paragraph's: a paragraph split
		// across the column boundary reports the union of its fragments, whose
		// `left` is always the page it *starts* on — so a hit in the tail landed
		// a page before the word it had just found.
		await this.land(() => this.rectsForCharRange(resolvedId, hit.start, hit.end)[0] ?? entry?.element.getBoundingClientRect());
		// Flash on the next frame so the rects measure against settled layout
		// (same reason renderSavedHighlights paints in rAF after a mount).
		window.requestAnimationFrame(() => this.flashSearchMatch(resolvedId, hit));
		// Keep the walk-every-mention flow: focus returns to the field so the
		// next keystroke refines the query instead of firing a reader hotkey.
		this.searchInputEl?.focus();
	}

	/** Temporary overlay over the jumped-to match (spec: match flash) — without
	 *  it, landing on a dense spread means visually grepping the page. Rides
	 *  the selection-overlay pipeline: char offsets → CursorRange → client
	 *  rects inside .tmr-content. CSS fades the rects; the overlay node is
	 *  removed after the animation (or, under reduced motion, the same timeout
	 *  ends a static flash). */
	private flashSearchMatch(paraId: string, hit: BookSearchHit): void {
		if (!this.contentNode) return;
		this.contentNode.querySelectorAll(".tmr-search-flash-overlay").forEach((n) => n.remove());
		const overlay = createDiv();
		overlay.className = "tmr-search-flash-overlay";
		const contentRect = this.contentNode.getBoundingClientRect();
		for (const r of this.rectsForCharRange(paraId, hit.start, hit.end)) {
			const rectEl = createDiv();
			rectEl.className = "tmr-search-flash-rect";
			rectEl.style.left = `${r.left - contentRect.left}px`;
			rectEl.style.top = `${r.top - contentRect.top}px`;
			rectEl.style.width = `${r.width}px`;
			rectEl.style.height = `${r.height}px`;
			overlay.appendChild(rectEl);
		}
		if (overlay.childElementCount === 0) return;
		this.contentNode.appendChild(overlay);
		window.setTimeout(() => overlay.remove(), 4600);
	}

	/** Reflect the AI-features master switch across this view: the GlossBar
	 *  collapses to the lone Emphasise tile (Lite) and the Highlights pane hides
	 *  its Annotations/Conversations tab bar, showing only the Annotations list.
	 *  Public so `saveSettings` can fan it out to open views on a toggle. */
	applyAiFeaturesState(): void {
		this.glossSurface.syncModeState();
		this.pane.applyAiFeaturesState();
	}

	/** Toggle the right-rail pane. Public so the plugin's command can reach it
	 *  without knowing the pane exists. */
	toggleHighlightsPane(): void {
		this.pane.toggle();
	}

	/** Open this book's companion annotation doc. Delegates to the pane, which
	 *  owns the header button that does the same thing; exposed here for the
	 *  "Open annotation notes" command. */
	openCompanionDoc(): Promise<void> {
		return this.pane.openCompanionDoc();
	}

	/** Persist the active pane tab into the per-book position record so
	 *  re-opening the book lands on the same tab. Mirrors
	 *  `schedulePositionSave`'s write but is fire-and-forget (debounce-less)
	 *  because tab toggles are user-paced, not stream-of-events. */
	private persistPaneTab(tab: PaneTab): void {
		const path = this.currentFile?.path;
		if (!path) return;
		const existing = this.plugin.settings.bookPositions[path] ?? {
			unitIndex: this.currentUnitIndex,
			spread: this.currentSpread,
		};
		this.plugin.settings.bookPositions[path] = { ...existing, pane: tab };
		void this.plugin.persistSettings();
	}

	/** Mode-specific system prompt for this book. The template logic is shared
	 *  with the PDF host; only the title differs. */
	private buildAiSystemPrompt(saved: SavedHighlight): string {
		const book = this.book?.title ?? this.currentFile?.basename ?? "the current book";
		return buildGlossSystemPrompt(this.plugin.settings, book, saved);
	}

	/** Mount the unit hosting the highlight, then scroll the paragraph into
	 *  the visible spread. Resolves paraId via prefix so drift-recovered
	 *  highlights still land correctly. */
	private async jumpToHighlight(idx: number, closeHighlightsPanel = true): Promise<void> {
		const saved = this.savedHighlights[idx];
		if (!saved) return;
		const match = /^s(\d+)-p(\d+)$/.exec(saved.paraIdHint);
		if (!match) return;
		const spineIdx = parseInt(match[1], 10);
		const sectionIdx = this.sectionIndexBySpine[spineIdx] ?? -1;
		const section = this.sections[sectionIdx];
		if (!section) return;
		this.savePosition();
		if (!(await this.mountSection(sectionIdx))) return;

		// After mount, resolve the paragraph by prefix (fall back to hint) and
		// scroll the highlight into the visible spread.
		const resolvedId = saved.prefix
			? this.offsetMap.findParaIdByPrefix(saved.prefix, saved.paraIdHint)
			: saved.paraIdHint;
		if (resolvedId) {
			// The highlight's own first line box, not the paragraph's box: a
			// paragraph that splits across the column boundary reports the union
			// of its fragments, which always points at the page it *starts* on.
			// A highlight in the tail therefore landed a page early.
			const entry = this.offsetMap.get(resolvedId);
			await this.land(() => this.savedHighlightRects(saved, resolvedId)[0] ?? entry?.element.getBoundingClientRect());
		}
		if (closeHighlightsPanel && this.pane.isOpen) this.pane.toggle();
	}

	private async loadFile(file: TFile, initialPos?: StartPosition): Promise<void> {
		this.resetViewState();
		this.pageFlow = verticalPagesOn(this.app) ? VERTICAL : PAGED;
		this.syncStacked();
		this.renderShell();
		this.adoptCapitals();
		if (READER_EXTENSIONS.includes(file.extension)) {
			await this.loadEpub(async () => parseBook(await this.app.vault.readBinary(file), file.extension), initialPos);
		} else {
			this.showError(`Unsupported file type: .${file.extension}`);
		}
	}

	private resetViewState(): void {
		this.flushPositionSave();
		this.sections = [];
		this.units = [];
		this.sectionIndexById.clear();
		this.sectionIndexBySpine = [];
		this.unitIndexBySection.clear();
		this.sectionSpreadCounts = [];
		this.sectionColumnCounts = [];
		this.sectionStartSpreads = [];
		this.unitStartSpreads = [];
		this.countingId++;
		this.countsReady = false;
		this.looseCounts.clear();
		this.spreadMeasureCache.clear();
		this.sectionExtras.clear();
		this.tocOffsets.clear();
		this.printPages = undefined;
		this.printMarks = [];
		this.pace?.forgetPlace();
		this.unitDomCache.clear();
		this.lastPositionByBucket.clear();
		this.currentSpread = 0;
		this.currentUnitIndex = 0;
		this.totalSpreads = 1;
		this.posAnchor = null;
		this.restoredAnchor = null;
		this.unplaced = null;
		this.previousPosition = null;
		this.measurementBucketKey = "";
		this.mountedUnitKeys.prev = "";
		this.mountedUnitKeys.next = "";
		this.offsetMap.clear();
		this.savedHighlights = [];
		// Drops collapsed-chapter state, the open-note editor, the tab, and any
		// open chat screen (whose dataset idx points into the old book's list).
		this.pane.reset();
		this.layoutMode = "spread";
		this.linkPreviewCache.clear();
		this.linkPreviewPending.clear();
		this.hoveredLinkPreviewKey = null;
		// Book search: index and query are per-book; the popover DOM itself is
		// rebuilt by renderShell right after this.
		this.searchIndexPromise = null;
		this.searchQuery = "";
		this.searchHits = [];
	}

	private async loadEpub(parse: () => Promise<EpubBook>, initialPos?: StartPosition): Promise<void> {
		try {
			if (this.book) revokeImageUrls(this.book);
			this.book = await parse();
			await this.loadStoredMeasures();
			if (this.printPages === undefined) this.printPages = await findPrintPages(this.book);
			// Remove loading element before measuring so the spread gets full
			// flex height — otherwise .tmr-loading (also flex:1) steals half
			// the vertical space, inflating measured spread counts.
			this.contentEl.querySelector(".tmr-loading")?.remove();
			// Ensure body font is loaded before any canvas-based text measurement.
			await loadCyrillicFaces();
			await document.fonts.ready;
			// Important: keep spread in layout while measuring section pagination.
			this.spreadEl?.removeClass("tmr-hidden");
			// Let layout settle so spread width/height are valid for measurement.
			// Single rAF is not enough when the reader pane is still animating
			// (e.g. hover-peek sidebar plugins that open/close on hover mid-open).
			// Measuring mid-animation yields bad section spread counts that get
			// cached against the final width bucket and survive recovery.
			// The initial build runs through the same serial chain as resize
			// rebuilds, so a sidebar toggle during load queues behind it instead
			// of interleaving with it.
			await this.runLayoutPass(async () => {
				// The segments change the progress bar's height, so they must exist
				// before the bucket is read or the open measures the book twice.
				this.buildSectionIndex();
				this.buildProgressSegments();
				// So does the room the phone's bar takes under the page.
				this.layoutMobileProgress();
				this.layoutMode = this.resolveLayoutMode();
				this.syncSpreadLayoutMode(this.spreadEl);
				// Only the reader's own chapter is counted before the page shows, so a pane still
				// moving costs little: it ends in a resize pass like any other.
				if (!this.hasSize()) await this.waitForStableGeometry();
				const start = initialPos ?? { unitIndex: 0, spread: 0 };
				for (let settled = false; ; settled = true) {
					// The pass can resume long after it started (rAF suspends while
					// the window is occluded) — the view may have been torn down in
					// the meantime. Building against a dead DOM yields NaN geometry.
					if (!this.spreadEl?.isConnected) return;
					this.layoutMode = this.resolveLayoutMode();
					this.syncSpreadLayoutMode(this.spreadEl);
					this.measurementBucketKey = this.getLayoutBucketKey();
					this.looseCounts.clear();
					await this.countPlace(start);
					if (settled || this.getLayoutBucketKey() === this.measurementBucketKey) break;
					await this.waitForStableGeometry();
				}
				this.assembleUnits();
				if (this.countsReady) this.storeMeasures(this.measurementBucketKey);
				await this.loadSavedHighlights();
				this.pane.restoreTab();
				if (!this.spreadEl?.isConnected) return; // torn down mid-build
				this.restoredAnchor = start.anchor ?? null;
				if (start.anchor && await this.mountAtAnchor(start.anchor)) return;
				this.restoredAnchor = null;
				if (!this.hasSize()) this.unplaced = start;
				await this.mountPlace(start);
			});
			this.renderToc();
			this.buildProgressSegments();
			this.updateProgress();
			this.showSpread();
			void this.countRest();
			// Not awaited: answering a queued exchange is a network round-trip,
			// and the book is already readable. It repaints itself when it lands.
			void this.processQueuedExchanges();
			// First book open ever: surface the cheat sheet once, then remember.
			// Left unmarked while setup is showing, so the next book open shows it.
			if (!this.plugin.hasSeen("help-modal") && !this.plugin.librarySetupPending) {
				void this.plugin.markSeen("help-modal");
				new HelpModal(this.app, this.plugin.settings).open();
			}
		} catch (err) {
			// DRM is a known limitation, not a failure — state it plainly and skip
			// the console noise, since there's nothing here to debug.
			if (err instanceof EpubDrmError) {
				this.showError(err.message);
				return;
			}
			console.error("[ThirdMindReader] epub parse error", err);
			this.showError(`Failed to open epub: ${(err as Error).message}`);
		}
	}

	// ─── REGION: Section & Unit Modeling ─────────────────────────────────────
	/** Page counts survive between opens in this device's local storage, keyed by
	 *  layout bucket. The stamp ties them to this exact book file and plugin build. */
	private measureStorageKey(path: string): string {
		return `tmr-measures:${path}`;
	}

	private async measurementStamp(): Promise<string> {
		const file = this.currentFile;
		if (!file) return "";
		const dir = this.plugin.manifest.dir;
		const adapter = this.app.vault.adapter;
		const mtime = async (name: string) => (dir ? (await adapter.stat(`${dir}/${name}`))?.mtime ?? 0 : 0);
		return [this.plugin.manifest.version, await mtime("main.js"), await mtime("styles.css"), file.stat.mtime, file.stat.size, this.capitalLayout].join(":");
	}

	private readStoredMeasures(path: string): StoredMeasures | null {
		const stored = this.app.loadLocalStorage(this.measureStorageKey(path)) as StoredMeasures | null;
		return stored && typeof stored.stamp === "string" && stored.buckets ? stored : null;
	}

	private async loadStoredMeasures(): Promise<void> {
		this.storedMeasuresUnverified = false;
		this.measureStamp = await this.measurementStamp().catch(() => "");
		const path = this.currentFile?.path;
		const stored = path && this.measureStamp ? this.readStoredMeasures(path) : null;
		if (!stored || stored.stamp !== this.measureStamp) return;
		this.printPages = stored.print;
		for (const [bucket, sections] of Object.entries(stored.buckets)) {
			for (const [id, [spreads, columns, extras]] of Object.entries(sections)) {
				if (extras) this.sectionExtras.set(`${id}@${bucket}`, extras);
				if (isMeasureCount(spreads) && isMeasureCount(columns)) this.spreadMeasureCache.set(`${id}@${bucket}`, { spreads, columns });
			}
		}
		this.storedMeasuresUnverified = this.spreadMeasureCache.size > 0;
	}

	private hasSize(): boolean {
		return !!this.spreadEl?.isConnected && this.spreadEl.clientWidth > 0 && this.spreadEl.clientHeight > 0;
	}

	/** Chapters not counted yet are left out, and counted when the book is next opened. */
	private storeMeasures(bucket: string): void {
		const path = this.currentFile?.path;
		if (!path || !this.measureStamp || !bucket || this.getLayoutBucketKey() !== bucket) return;
		const sections: StoredMeasures["buckets"][string] = {};
		for (const section of this.sections) {
			const measured = this.spreadMeasureCache.get(`${section.id}@${bucket}`);
			if (!measured || !isMeasureCount(measured.spreads) || !isMeasureCount(measured.columns)) continue;
			sections[section.id] = [measured.spreads, measured.columns, this.sectionExtras.get(`${section.id}@${bucket}`)];
		}
		const stored = this.readStoredMeasures(path);
		const buckets = stored?.stamp === this.measureStamp ? stored.buckets : {};
		delete buckets[bucket];
		buckets[bucket] = sections;
		const names = Object.keys(buckets);
		for (const name of names.slice(0, Math.max(0, names.length - STORED_MEASURE_BUCKETS))) delete buckets[name];
		this.app.saveLocalStorage(this.measureStorageKey(path), { stamp: this.measureStamp, buckets, print: this.printPages });
	}

	/** The first mounted unit is checked against a live count. A mismatch drops
	 *  that unit's sections for this bucket; the rebuild re-measures and re-stores them. */
	private async verifyStoredMeasures(unit: RenderUnit, token: number): Promise<void> {
		if (!this.spreadEl || !this.contentNode || unit.singlePage || this.spreadEl.clientWidth <= 0) return;
		this.storedMeasuresUnverified = false;
		await this.waitForImages(this.contentNode, IMAGE_WAIT_CAP_MS);
		if (token !== this.renderToken || !this.spreadEl || !this.contentNode) {
			this.storedMeasuresUnverified = true;
			return;
		}
		const { innerWidth, gap } = this.applyPagination(this.spreadEl, this.contentNode);
		if (this.getSpreadCountForContent(this.contentNode, innerWidth, gap) === unit.spreadCount) return;
		const bucket = this.measurementBucketKey;
		for (const id of unit.sectionIds) this.spreadMeasureCache.delete(`${id}@${bucket}`);
		this.measurementBucketKey = "";
		this.queueResize();
	}

	private async waitForImages(root: HTMLElement, capMs?: number): Promise<void> {
		const pending = Array.from(root.querySelectorAll("img")).filter((img) => !img.complete);
		if (!pending.length) return;
		const settled = Promise.all(pending.map((img) => new Promise<void>((resolve) => {
			img.addEventListener("load", () => resolve(), { once: true });
			img.addEventListener("error", () => resolve(), { once: true });
		})));
		await (capMs === undefined ? settled : Promise.race([settled, new Promise<void>((resolve) => window.setTimeout(resolve, capMs))]));
	}

	private buildSectionIndex(): void {
		if (!this.book) return;
		this.sections = bookSections(this.book);

		this.sectionIndexById.clear();
		this.sectionIndexBySpine = new Array<number>(this.book.spine.length).fill(0);
		this.sections.forEach((section, idx) => {
			this.sectionIndexById.set(section.id, idx);
			for (let s = section.startSpine; s <= section.endSpine; s++) this.sectionIndexBySpine[s] = idx;
		});
	}

	// Geometry key encodes everything pagination actually depends on: the
	// spread's CONTENT-box width/height (clientWidth minus the gutter padding —
	// past the line-width cap extra pane width becomes padding and layout is
	// genuinely unchanged, so above-cap resizes short-circuit instead of
	// triggering a full rebuild), the layout mode, and the column gap (single
	// mode derives its gap from the padding, which varies at equal content box).
	private getLayoutBucketKey(): string {
		if (!this.spreadEl) return "";
		const cs = getComputedStyle(this.spreadEl);
		const rawW = this.spreadEl.clientWidth > 0 ? this.spreadEl.clientWidth : this.contentEl.clientWidth;
		const rawH = this.spreadEl.clientHeight > 0 ? this.spreadEl.clientHeight : this.contentEl.clientHeight;
		const w = rawW - (parseFloat(cs.paddingLeft) || 0) - (parseFloat(cs.paddingRight) || 0);
		const h = rawH - (parseFloat(cs.paddingTop) || 0) - (parseFloat(cs.paddingBottom) || 0);
		const mode = this.resolveLayoutMode();
		const flow = this.verticalPages ? "vertical" : mode;
		const gap = Math.round(this.getColumnGap(mode));
		// Appearance belongs in the key: text size, font and spacing change how much
		// fits in a column without changing the pane, so without it every section
		// would serve its stale spread count from the cache.
		const appearance = this.appearanceSignature();
		return `${Math.max(0, Math.round(w))}x${Math.max(0, Math.round(h))}@${flow}:${gap}:${appearance}`;
	}

	// Wait until the spread element's width and height remain unchanged for
	// `minStableFrames` consecutive animation frames AND at least `minElapsedMs`
	// of wall time has passed. The elapsed floor is what catches animations
	// that start *after* the wait begins (e.g. sidebar auto-collapses once the
	// new epub tab activates) — without it, stability can "prove" too early
	// against the pre-animation geometry, then the animation fires, then the
	// measurement cache holds values that were wrong all along.
	private async waitForStableGeometry(
		minStableFrames = 6,
		maxFrames = 90,
		minElapsedMs = 400,
	): Promise<void> {
		if (!this.spreadEl) return;
		const start = performance.now();
		let stableFrames = 0;
		let lastW = -1;
		let lastH = -1;
		for (let i = 0; i < maxFrames; i++) {
			await new Promise<void>((r) => window.requestAnimationFrame(() => r()));
			if (!this.spreadEl) return;
			const w = this.spreadEl.clientWidth;
			const h = this.spreadEl.clientHeight;
			if (w > 0 && h > 0 && w === lastW && h === lastH) {
				stableFrames++;
				if (stableFrames >= minStableFrames && performance.now() - start >= minElapsedMs) return;
			} else {
				stableFrames = 0;
				lastW = w;
				lastH = h;
			}
		}
	}

	private ensureMeasurementNodes(): void {
		if (!this.contentEl || this.measurementSpreadEl) return;
		const spread = this.contentEl.createDiv({ cls: "tmr-spread tmr-measure-host" });
		const content = spread.createDiv({ cls: "tmr-content" });
		this.measurementSpreadEl = spread;
		this.measurementContentEl = content;
	}

	/** `--tmr-side-pad`'s `100%` resolves against the containing block, which for the
	 *  absolutely positioned host is the root's padding box, not the live spread's. */
	private matchLivePadding(host: HTMLElement): void {
		if (!this.spreadEl) return;
		const cs = getComputedStyle(this.spreadEl);
		host.style.paddingLeft = cs.paddingLeft;
		host.style.paddingRight = cs.paddingRight;
		host.style.paddingTop = cs.paddingTop;
		host.style.paddingBottom = cs.paddingBottom;
	}

	private applyPagination(
		spread: HTMLElement,
		content: HTMLElement,
		mode: LayoutMode = this.layoutMode,
	): { innerWidth: number; colWidth: number; gap: number } {
		const cs = getComputedStyle(spread);
		const fallbackWidth = this.spreadEl ? this.layoutWidth(this.spreadEl) : this.contentEl.clientWidth;
		const spreadWidth = spread.clientWidth > 0 ? this.layoutWidth(spread) : fallbackWidth;
		const innerWidth = Math.max(100, spreadWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight));
		const gap = this.getColumnGap(mode, spread);
		if (this.verticalPages) {
			this.cutVerticalPages(spread, content);
			return { innerWidth, colWidth: innerWidth, gap };
		}
		// `innerWidth` comes from float padding math and can run a sub-pixel wider
		// than the pixel-snapped `.tmr-content` box the columns actually live in
		// (this divergence only shows up at fractional UI zoom). Compute the column
		// width against the real box so two columns are guaranteed to fit.
		const usableInner = content.clientWidth > 0 ? Math.min(innerWidth, this.layoutWidth(content)) : innerWidth;
		const colWidth = Math.max(100, mode === "single" ? usableInner : (usableInner - gap) / 2);
		// CSS `column-width` is a *minimum*: if the applied value rounds up even a
		// hair past what fits, multicol drops from two columns to one full-width
		// column and the right page is clipped by `overflow: clip`. Apply a value
		// just under the true column width as the minimum so two columns always
		// fit; the returned `colWidth` stays the true rendered width so stride and
		// column-count measurement remain exact.
		const cssColWidth = mode === "single" ? colWidth : Math.max(100, Math.floor(colWidth) - 1);
		content.style.columnWidth = `${cssColWidth}px`;
		content.style.columnGap = `${gap}px`;
		return { innerWidth, colWidth, gap };
	}

	private get verticalPages(): boolean {
		return this.pageFlow === VERTICAL;
	}

	private cutVerticalPages(spread: HTMLElement, content: HTMLElement): boolean {
		const cs = getComputedStyle(spread);
		const top = parseFloat(cs.paddingTop) || 0;
		const bottom = parseFloat(cs.paddingBottom) || 0;
		// A last line that only just misses the page may hang a little into the margin below it.
		const lineHeight = parseFloat(getComputedStyle(content).lineHeight) || 0;
		const foot = bottom - Math.min(bottom / 5, lineHeight * 0.35);
		const height = spread.clientHeight - top - foot;
		spread.style.setProperty("--tmr-page-top", `${top}px`);
		spread.style.setProperty("--tmr-page-bottom", `${foot}px`);
		spread.style.setProperty("--tmr-page-height", `${Math.max(0, height)}px`);
		return this.pageFlow.cut(content, height);
	}

	/** Late images and fonts move lines after the pages were cut. */
	private recutPages(): void {
		const unit = this.getCurrentUnit();
		// Between chapters the text on screen is not the current unit's.
		if (!this.cutObserver) return;
		if (!this.verticalPages || !this.spreadEl || !this.contentNode || !unit || this.spreadEl.clientHeight <= 0) return;
		// A different bucket means a resize pass is on its way, and it rebuilds everything.
		const bucket = this.measurementBucketKey;
		if (this.getLayoutBucketKey() !== bucket) return;
		const moved = this.cutVerticalPages(this.spreadEl, this.contentNode);
		const count = this.pageFlow.pageCount(this.contentNode, 0);
		if (!moved && count === unit.spreadCount) return;
		if (count !== unit.spreadCount) {
			const sectionIdx = this.sectionIndexById.get(unit.sectionIds[0]) ?? 0;
			const columns = count > 1 ? 2 : 1;
			unit.spreadCount = count;
			this.sectionSpreadCounts[sectionIdx] = count;
			this.spreadMeasureCache.set(`${unit.sectionIds[0]}@${bucket}`, { spreads: count, columns });
			this.rebuildOffsets();
			this.storeMeasures(bucket);
		}
		this.buildTocAnchorPageMap();
		if (!this.holdsSelection() && !this.reland()) this.goToSpread(this.currentSpread, false);
		this.renderSavedHighlights();
		this.pageSettler?.refresh();
	}

	private watchPageCuts(unitEl: HTMLElement): void {
		this.cutObserver?.disconnect();
		if (!this.verticalPages) return;
		this.cutObserver = new ResizeObserver(() => this.recutPages());
		this.cutObserver.observe(unitEl);
	}

	private holdsSelection(): boolean {
		if (this.isGlossActive()) return true;
		const sel = window.getSelection();
		return !!sel && !sel.isCollapsed && !!this.spreadEl?.contains(sel.anchorNode);
	}

	private turnByKey(e: KeyboardEvent): void {
		if (e.ctrlKey || e.metaKey || e.altKey || (e.shiftKey && e.key !== " ")) return;
		if (e.target instanceof Element && e.target.closest("button, a, select, summary")) return;
		const direction = e.key === "ArrowDown" || e.key === "PageDown" ? 1
			: e.key === "ArrowUp" || e.key === "PageUp" ? -1
			: e.key === " " ? (e.shiftKey ? -1 : 1)
			: 0;
		if (!direction) return;
		e.preventDefault();
		void (direction > 0 ? this.advance() : this.retreat());
	}

	private clearAfterSwipe(): void {
		this.hideAnnotationPreview();
		this.hideTooltip();
		if (!this.searchOpen && this.contentEl.hasClass("tmr-chrome-visible")) this.hideChrome();
	}

	private canTurn(direction: 1 | -1): boolean {
		const unit = this.getCurrentUnit();
		if (!unit) return false;
		return direction > 0
			? this.currentSpread < unit.spreadCount - 1 || this.currentUnitIndex < this.units.length - 1
			: this.currentSpread > 0 || this.currentUnitIndex > 0;
	}

	/** A selection drag has carried the reader to another page. */
	private arriveAtPage(page: number): void {
		const unit = this.getCurrentUnit();
		if (!unit || page === this.currentSpread || page >= unit.spreadCount) return;
		this.recordSpread(page, true);
		this.registerReadingTurn();
	}

	private getSpreadCountForContent(content: HTMLElement, pageWidth: number, gap: number): number {
		const stride = pageWidth + gap;
		if (stride <= 0) return 1;
		return this.pageFlow.pageCount(content, stride);
	}

	private getColumnCountForContent(content: HTMLElement, colWidth: number): number {
		// Ink-extent probe, read from the REAL multicol layout. The old probe
		// compared the content's natural height (reflowed as one flat 700px
		// block) against the column height — but fragmentation makes real
		// column consumption exceed flat height: a `break-inside: avoid-column`
		// block that would straddle the column boundary is pushed whole into
		// column 2 even though the flat total fits column 1. Marginal sections
		// (Myth of Sisyphus ToC) mis-classified as one column, pairing trusted
		// it, and the pair's partner rendered in a clipped, unreachable third
		// column. `.tmr-content` fills sequentially (`column-fill: auto`), so
		// ink past the first column's right edge means content truly fragments
		// there — no height heuristic, no extra reflow.
		const range = document.createRange();
		range.selectNodeContents(content);
		const ink = range.getBoundingClientRect();
		if (ink.width <= 0) return 1;
		const left = content.getBoundingClientRect().left;
		// +1px sub-pixel slack (fractional zoom); the 48px column gap keeps the
		// two outcomes unambiguous.
		return ink.right - left <= colWidth + 1 ? 1 : 2;
	}

	/** One chapter at a time, since they share the measuring column. Null when it was called
	 *  off: by `goOn`, or because another book took this one's place. */
	private measureSection(sectionIdx: number, goOn?: () => Promise<boolean>): Promise<SectionCount | null> {
		const book = this.book;
		const run = this.measuring.then(() => (book && book === this.book ? this.measureNow(book, sectionIdx, goOn) : null));
		this.measuring = run.catch(() => null);
		return run;
	}

	private async measureNow(book: EpubBook, sectionIdx: number, goOn?: () => Promise<boolean>): Promise<SectionCount | null> {
		const section = this.sections[sectionIdx];
		if (!section) return null;
		const bucket = this.getLayoutBucketKey();
		const key = `${section.id}@${bucket}`;
		const cached = this.spreadMeasureCache.get(key);
		if (cached) return cached;

		this.ensureMeasurementNodes();
		const host = this.measurementSpreadEl;
		const content = this.measurementContentEl;
		if (!host || !content) return null;
		const calledOff = async () => book !== this.book || content !== this.measurementContentEl || (goOn ? !(await goOn()) : false);

		// Filled off the page: each frame drawn while a chapter or its pictures arrive
		// would lay the whole chapter out again.
		content.remove();
		const filled = await renderSpineRange(book, section.startSpine, section.endSpine, content, goOn);
		if (!filled) return null;
		this.annotateItalicBlocks(content);
		decorateChapterOpeners(content);
		if (this.capitalLayout !== "ornate") stripCapitals(content);
		await this.waitForImages(content, IMAGE_WAIT_CAP_MS);
		if (await calledOff()) return null;

		const width = (this.spreadEl && this.layoutWidth(this.spreadEl)) || this.contentEl.clientWidth;
		const height = this.spreadEl?.clientHeight || this.contentEl.clientHeight;
		host.style.width = `${Math.max(200, width)}px`;
		host.style.height = `${Math.max(200, height)}px`;
		// The page takes its size before the text goes in, or the text is laid out twice.
		this.syncSpreadLayoutMode(host);
		this.matchLivePadding(host);
		host.appendChild(content);
		const { innerWidth, colWidth, gap } = this.applyPagination(host, content);
		const spreads = this.getSpreadCountForContent(content, innerWidth, gap);
		// Column count only gates pairing/singlePage, which test `=== 1`; a
		// multi-spread section can't be single-column, so skip its ink probe.
		const columns = spreads > 1 ? 2 : this.getColumnCountForContent(content, colWidth);
		// Cache only if geometry held still across the measurement. The cache
		// persists across resizes now, so a value measured mid-animation must
		// not survive keyed against a bucket it doesn't represent.
		if (this.getLayoutBucketKey() === bucket) {
			this.spreadMeasureCache.set(key, { spreads, columns });
			this.sectionExtras.set(key, {
				words: countWords(content.textContent ?? ""),
				toc: this.tocPagesIn(section, content, innerWidth + gap),
			});
		}
		content.empty();
		this.releaseOffscreenImages();
		return { spreads, columns };
	}

	private tocPagesIn(section: ReaderSection, content: HTMLElement, stride: number): Record<string, number> {
		const pages: Record<string, number> = {};
		const pageOf = this.pageFlow.pageOf(content, stride);
		const walk = (items: EpubTocItem[]): void => {
			for (const item of items) {
				const [path, hash] = item.href.split("#", 2);
				const spine = hash ? this.book?.spine.findIndex((s) => s.href === path) ?? -1 : -1;
				if (spine >= section.startSpine && spine <= section.endSpine) {
					const target = content.querySelector(`#${CSS.escape(`s${spine}-${hash}`)}`);
					if (target) pages[item.href] = Math.max(0, pageOf(target.getBoundingClientRect()));
				}
				walk(item.children);
			}
		};
		walk(this.book?.toc ?? []);
		return pages;
	}

	private countOf(sectionIdx: number): SectionCount | undefined {
		const id = this.sections[sectionIdx]?.id;
		return id === undefined ? undefined : this.spreadMeasureCache.get(`${id}@${this.measurementBucketKey}`) ?? this.looseCounts.get(id);
	}

	private async countSection(sectionIdx: number): Promise<SectionCount | undefined> {
		const known = this.countOf(sectionIdx);
		if (known || !this.sections[sectionIdx]) return known;
		this.urgentCounts++;
		try {
			const counted = await this.measureSection(sectionIdx);
			if (counted && !this.countOf(sectionIdx)) this.looseCounts.set(this.sections[sectionIdx].id, counted);
			return counted ?? undefined;
		} finally {
			this.urgentCounts--;
		}
	}

	/** Counts what has to be known before a chapter can be shown: whether it shares a spread,
	 *  and with which other. A chapter that has the page to itself is counted there instead. */
	private async countAround(sectionIdx: number): Promise<void> {
		if (this.layoutMode !== "spread") return;
		const fits = async (i: number) => {
			const count = await this.countSection(i);
			return count?.spreads === 1 && count.columns === 1;
		};
		if (!(await fits(sectionIdx))) return;
		for (let i = sectionIdx - 1; i >= 0 && await fits(i); i--);
		await fits(sectionIdx + 1);
	}

	/** Counts what it takes to know where a saved place is. */
	private async countPlace(pos: StartPosition): Promise<void> {
		const sectionIdx = this.placedSection(pos);
		if (sectionIdx !== null) return this.countAround(sectionIdx);
		// Pairs decide which unit a bare unit number means, so everything before it counts.
		for (let i = 0; i < this.sections.length && this.unitRuns().findIndex((run) => run.includes(i)) <= pos.unitIndex + 1; i++) {
			await this.countAround(i);
			this.assembleUnits();
		}
	}

	private placedSection(pos: StartPosition): number | null {
		const anchored = /^s(\d+)-/.exec(pos.anchor?.para ?? "");
		const spine = anchored ? parseInt(anchored[1], 10) : pos.spine;
		if (spine !== undefined) return this.sectionIndexBySpine[spine] ?? 0;
		const first = !pos.frontMatter && this.sections[0]?.id === FRONT_SECTION_ID ? 1 : 0;
		if (pos.unitIndex > 0 && this.layoutMode === "spread") return null;
		return Math.max(0, Math.min(first + pos.unitIndex, this.sections.length - 1));
	}

	/** Goes to a saved page number, scaled when the chapter has another number of pages now. */
	private async mountPlace(pos: StartPosition): Promise<void> {
		await this.countPlace(pos);
		this.assembleUnits();
		const start = pos.spine === undefined ? this.legacyStart(pos)
			: { ...pos, unitIndex: this.unitIndexBySection.get(this.sections[this.sectionIndexBySpine[pos.spine] ?? 0]?.id) ?? 0 };
		const startUnit = Math.min(start.unitIndex, Math.max(0, this.units.length - 1));
		await this.mountCurrentUnit(startUnit, (pages) => (start.pages ? Math.round((start.spread * pages) / start.pages) : start.spread), false);
	}

	/** Goes to a page of a chapter, whether or not it has been counted. False when the reader has gone
	 *  somewhere else in the meantime. */
	private async mountSection(sectionIdx: number, record = true, pageOf: (pages: number) => number = () => 0): Promise<boolean> {
		const section = this.sections[sectionIdx];
		if (!section) return false;
		if (!this.countsReady) {
			const token = ++this.renderToken;
			await this.countAround(sectionIdx);
			if (token !== this.renderToken || this.sections[sectionIdx] !== section) return false;
			this.assembleUnits();
		}
		const unitIdx = this.unitIndexBySection.get(section.id) ?? 0;
		await this.mountCurrentUnit(unitIdx, pageOf, record);
		return true;
	}

	/** Counts the chapters the open left out, nearest the reader first. */
	private async countRest(): Promise<void> {
		const id = ++this.countingId;
		if (this.countsReady || !this.sections.length) return;
		const going = () => id === this.countingId && !!this.book && !!this.spreadEl?.isConnected;
		// Counting for a size the pane is about to leave would be thrown away.
		await this.waitForStableGeometry();
		const bucket = this.measurementBucketKey;
		const goOn = async () => {
			while (going() && !this.urgentCounts) {
				const wait = this.lastTouched + COUNT_AFTER_TOUCH_MS - performance.now();
				if (wait <= 0) break;
				await new Promise<void>((r) => window.setTimeout(r, Math.max(50, wait)));
			}
			// A frame callback alone runs before the frame is drawn, and would hold it back.
			await new Promise<void>((r) => window.requestAnimationFrame(() => window.setTimeout(r, 0)));
			return going() && !this.urgentCounts;
		};
		let stored = performance.now();
		while (going()) {
			if (!this.hasSize()) return;
			if (this.getLayoutBucketKey() !== bucket) return this.queueResize();
			const next = this.nextUncounted();
			if (next < 0) return this.finishCounting();
			await this.measuring;
			if (!(await goOn())) continue;
			await this.measureSection(next, goOn).catch((err) => {
				console.error("[ThirdMindReader] chapter could not be counted", err);
				this.looseCounts.set(this.sections[next]?.id ?? "", { spreads: 1, columns: 2 });
			});
			if (going() && performance.now() - stored > STORE_COUNTS_EVERY_MS) {
				this.storeMeasures(bucket);
				stored = performance.now();
			}
		}
	}

	private nextUncounted(): number {
		const here = this.getCurrentSectionIndex();
		const open = (i: number) => i >= 0 && i < this.sections.length && !this.countOf(i);
		for (let away = 0; away < this.sections.length; away++) {
			if (open(here + away)) return here + away;
			if (open(here - away)) return here - away;
		}
		return -1;
	}

	private finishCounting(): void {
		this.assembleUnits();
		this.storeMeasures(this.measurementBucketKey);
		this.buildProgressSegments();
		this.paintTocPages();
		this.updateProgress();
		if (this.plugin.settings.bookPositions[this.currentFile?.path ?? ""]?.pctDue) this.schedulePositionSave();
	}

	/** Builds the units from the counts there are. The chapter on screen stays on screen. */
	private assembleUnits(): void {
		const place = (unitIndex: number) => this.units[unitIndex]?.sectionIds[0];
		const current = place(this.currentUnitIndex);
		const previous = this.previousPosition ? place(this.previousPosition.unitIndex) : undefined;
		const counts = this.sections.map((_, i) => this.countOf(i));
		this.countsReady = counts.length > 0 && counts.every((count) => !!count);
		this.sectionSpreadCounts = counts.map((count) => count?.spreads ?? 1);
		this.sectionColumnCounts = counts.map((count) => count?.columns ?? 2);
		this.units = [];
		this.unitIndexBySection.clear();
		this.tocOffsets.clear();
		for (const section of this.sections) {
			const extras = this.sectionExtras.get(`${section.id}@${this.measurementBucketKey}`);
			for (const [href, page] of Object.entries(extras?.toc ?? {})) this.tocOffsets.set(href, page);
		}

		for (const run of this.unitRuns()) {
			const [a, b] = run.map((i) => this.sections[i]);
			const unitIdx = this.units.length;
			for (const section of [a, b]) if (section) this.unitIndexBySection.set(section.id, unitIdx);
			const aCount = this.sectionSpreadCounts[run[0]];
			this.units.push(b ? {
				sectionIds: [a.id, b.id],
				sectionOffsets: [0, 0],
				startSpine: a.startSpine,
				endSpine: b.endSpine,
				spreadCount: 1,
			} : {
				sectionIds: [a.id],
				sectionOffsets: [0],
				startSpine: a.startSpine,
				endSpine: a.endSpine,
				spreadCount: aCount,
				// Short section that couldn't pair with a neighbour: flag for
				// centered single-column rendering instead of half-empty spread.
				singlePage: aCount === 1 && (this.sectionColumnCounts[run[0]] ?? 1) === 1,
			});
		}
		this.rebuildOffsets();
		if (current !== undefined) this.currentUnitIndex = this.unitIndexBySection.get(current) ?? 0;
		if (this.previousPosition && previous !== undefined) {
			this.previousPosition.unitIndex = this.unitIndexBySection.get(previous) ?? 0;
		}
	}

	/** Positions saved before front matter became a section count units from the
	 *  first ToC entry; map one onto the unit and spread of the same section now. */
	private legacyStart(pos: StartPosition): StartPosition {
		if (pos.frontMatter || this.sections[0]?.id !== FRONT_SECTION_ID) return pos;
		const runs = this.unitRuns(1);
		const run = runs[Math.min(pos.unitIndex, runs.length - 1)];
		const section = run ? this.sections[run[0]] : null;
		const unitIndex = section ? this.unitIndexBySection.get(section.id) : undefined;
		if (!section || unitIndex === undefined) return pos;
		return { unitIndex, spread: this.getSpreadOffsetInUnitBySectionId(this.units[unitIndex], section.id) + pos.spread };
	}

	/** Section indices per render unit, from `from` on: two one-spread, one-column
	 *  sections share a spread in spread mode; every other section is its own unit. */
	private unitRuns(from = 0): number[][] {
		const fits = (i: number) => this.sectionSpreadCounts[i] === 1 && (this.sectionColumnCounts[i] ?? 1) === 1;
		const runs: number[][] = [];
		for (let i = from; i < this.sections.length; i++) {
			if (this.layoutMode === "spread" && i + 1 < this.sections.length && fits(i) && fits(i + 1)) {
				runs.push([i, i + 1]);
				i++;
			} else {
				runs.push([i]);
			}
		}
		return runs;
	}

	private rebuildOffsets(): void {
		let unitAcc = 0;
		this.unitStartSpreads = this.units.map((u) => {
			const v = unitAcc;
			unitAcc += u.spreadCount;
			return v;
		});
		this.totalSpreads = Math.max(1, unitAcc);

		this.sectionStartSpreads = new Array<number>(this.sections.length).fill(0);
		this.units.forEach((unit, unitIdx) => {
			const base = this.unitStartSpreads[unitIdx] ?? 0;
			unit.sectionIds.forEach((id, idx) => {
				const sectionIdx = this.sectionIndexById.get(id);
				if (sectionIdx === undefined) return;
				const offset = unit.sectionOffsets[idx] ?? 0;
				this.sectionStartSpreads[sectionIdx] = base + offset;
			});
		});
	}

	/** Cache key for a unit's rendered DOM. Spine range, not unit index: unit
	 *  indices shift when pairing changes across rebuilds, but the same spine
	 *  range always renders the same DOM. */
	private unitDomKey(unit: RenderUnit): string {
		return `${unit.startSpine}-${unit.endSpine}`;
	}

	private async getUnitDom(unitIdx: number): Promise<HTMLElement | null> {
		if (!this.book) return null;
		const unit = this.units[unitIdx];
		if (!unit) return null;
		const key = this.unitDomKey(unit);
		const existing = this.unitDomCache.get(key);
		if (existing) return existing;

		const node = createDiv();
		node.className = "tmr-unit";
		await renderSpineRange(this.book, unit.startSpine, unit.endSpine, node);
		this.annotateItalicBlocks(node);
		this.offsetMap.prepareUnit(node);
		if (this.capitalLayout !== "ornate") stripCapitals(node);
		this.unitDomCache.set(key, node);
		return node;
	}

	/** Takes the count of a chapter from the page it is already laid out on. */
	private countOnPage(sectionIdx: number): void {
		const section = this.sections[sectionIdx];
		if (!section || !this.spreadEl || !this.contentNode) return;
		const stride = this.getPageWidth() + this.getColumnGap(this.layoutMode, this.spreadEl);
		const spreads = this.pageFlow.pageCount(this.contentNode, stride);
		const count = { spreads, columns: spreads > 1 ? 2 : 1 };
		const bucket = this.getLayoutBucketKey();
		if (bucket !== this.measurementBucketKey) this.looseCounts.set(section.id, count);
		else {
			this.spreadMeasureCache.set(`${section.id}@${bucket}`, count);
			this.sectionExtras.set(`${section.id}@${bucket}`, {
				words: countWords(this.contentNode.textContent ?? ""),
				toc: this.tocPagesIn(section, this.contentNode, stride),
			});
		}
		this.assembleUnits();
	}

	private async mountCurrentUnit(unitIdx: number, pageOf: (pages: number) => number, record = true): Promise<void> {
		if (this.isGlossActive()) this.dismissGloss();
		const token = ++this.renderToken;
		this.currentUnitIndex = Math.max(0, Math.min(unitIdx, this.units.length - 1));
		let unit = this.units[this.currentUnitIndex];
		this.cutObserver?.disconnect();
		this.cutObserver = null;
		if (!unit || !this.contentNode) return;

		const sectionIdx = this.sectionIndexById.get(unit.sectionIds[0]) ?? 0;
		const uncounted = !this.countsReady && !this.countOf(sectionIdx);
		if (uncounted) this.urgentCounts++;
		let currentDom: HTMLElement | null;
		try {
			currentDom = await this.getUnitDom(this.currentUnitIndex);
			// A picture without its size yet would leave the chapter short.
			if (uncounted && currentDom) await this.waitForImages(currentDom, IMAGE_WAIT_CAP_MS);
		} finally {
			if (uncounted) this.urgentCounts--;
		}
		if (token !== this.renderToken || !currentDom || !this.contentNode) return;

		this.contentNode.empty();
		this.contentNode.appendChild(currentDom);
		this.applyContentLayout(unit);
		if (uncounted) {
			this.countOnPage(sectionIdx);
			unit = this.getCurrentUnit() ?? unit;
		}
		const spread = pageOf(unit.spreadCount);
		if (this.verticalPages) {
			// The observer's first report checks a stored count against the live one.
			this.storedMeasuresUnverified = false;
			this.watchPageCuts(currentDom);
		}
		if (this.storedMeasuresUnverified) void this.verifyStoredMeasures(unit, token);
		this.preloadLinkPreviewsForUnit(currentDom);
		this.buildTocAnchorPageMap();
		this.currentSpread = Math.max(0, Math.min(spread, unit.spreadCount - 1));
		if (this.verticalPages) this.pageFlow.moveTo(this.contentNode, this.pageFlow.pageStart(this.contentNode, 0, this.currentSpread), true);
		this.goToSpread(this.currentSpread, record);
		this.landing = { page: () => spread, record };
		void this.settleImages(token);
		this.renderSavedHighlights();
		this.paintCapitals();
		this.hideAnnotationPreview();
		this.updateProgress();
		this.updateTocActive();
		this.scheduleAdjacentMount(token);
		this.slide?.prepare();
	}

	/** Neighbours are prepared after the page-turn slide has finished, so building
	 *  the next chapter never competes with the turn itself. */
	private scheduleAdjacentMount(token: number): void {
		if (this.adjacentMountTimer !== null) window.clearTimeout(this.adjacentMountTimer);
		this.adjacentMountTimer = window.setTimeout(() => {
			this.adjacentMountTimer = null;
			if (token === this.renderToken) void this.mountAdjacentUnits(token);
		}, ADJACENT_MOUNT_DELAY_MS);
	}

	private async mountAdjacentUnits(token: number): Promise<void> {
		if (!this.prevHost || !this.nextHost) return;
		const prevIdx = this.currentUnitIndex - 1;
		const nextIdx = this.currentUnitIndex + 1;

		const prevKey = this.units[prevIdx] ? this.unitDomKey(this.units[prevIdx]) : "";
		const nextKey = this.units[nextIdx] ? this.unitDomKey(this.units[nextIdx]) : "";

		if (prevIdx >= 0) {
			const prevDom = await this.getUnitDom(prevIdx);
			if (token !== this.renderToken) return;
			if (prevDom && this.mountedUnitKeys.prev !== prevKey) {
				this.prevHost.empty();
				this.prevHost.appendChild(prevDom);
				this.mountedUnitKeys.prev = prevKey;
			}
		} else if (this.mountedUnitKeys.prev !== "") {
			this.prevHost.empty();
			this.mountedUnitKeys.prev = "";
		}

		if (nextIdx < this.units.length) {
			const nextDom = await this.getUnitDom(nextIdx);
			if (token !== this.renderToken) return;
			if (nextDom && this.mountedUnitKeys.next !== nextKey) {
				this.nextHost.empty();
				this.nextHost.appendChild(nextDom);
				this.mountedUnitKeys.next = nextKey;
			}
		} else if (this.mountedUnitKeys.next !== "") {
			this.nextHost.empty();
			this.mountedUnitKeys.next = "";
		}

		this.paintCapitals();

		const currentUnit = this.units[this.currentUnitIndex];
		const keep = new Set(
			[currentUnit, this.units[prevIdx], this.units[nextIdx]]
				.filter((u): u is RenderUnit => !!u)
				.map((u) => this.unitDomKey(u)),
		);
		for (const [key, node] of Array.from(this.unitDomCache.entries())) {
			if (!keep.has(key)) {
				node.remove();
				this.offsetMap.forgetUnit(node);
				this.unitDomCache.delete(key);
			}
		}
		this.releaseOffscreenImages();
	}

	private releaseOffscreenImages(): void {
		if (this.book) releaseImages(this.book, [...this.unitDomCache.values(), this.measurementContentEl, this.tooltipEl]);
	}

	// ─── REGION: Navigation ──────────────────────────────────────────────────
	private getCurrentUnit(): RenderUnit | null {
		return this.units[this.currentUnitIndex] ?? null;
	}

	private getCurrentSectionIndex(): number {
		const unit = this.getCurrentUnit();
		if (!unit) return 0;
		for (let i = 0; i < unit.sectionIds.length; i++) {
			const id = unit.sectionIds[i];
			const idx = this.sectionIndexById.get(id);
			if (idx === undefined) continue;
			const count = this.sectionSpreadCounts[idx] ?? 1;
			const start = unit.sectionOffsets[i] ?? 0;
			if (this.currentSpread >= start && this.currentSpread < start + count) return idx;
		}
		const first = unit.sectionIds[0];
		return this.sectionIndexById.get(first) ?? 0;
	}

	private getSpreadOffsetWithinUnit(sectionIdx: number): number {
		const unit = this.getCurrentUnit();
		if (!unit) return 0;
		for (let i = 0; i < unit.sectionIds.length; i++) {
			const idx = this.sectionIndexById.get(unit.sectionIds[i]);
			if (idx === sectionIdx) return unit.sectionOffsets[i] ?? 0;
		}
		return 0;
	}

	private getGlobalSpread(): number {
		return (this.unitStartSpreads[this.currentUnitIndex] ?? 0) + this.currentSpread;
	}

	async advance(): Promise<void> {
		await this.turn(1, () => this.nextSpread());
	}

	async retreat(): Promise<void> {
		await this.turn(-1, () => this.previousSpread());
	}

	private async turn(direction: 1 | -1, go: () => Promise<void>): Promise<void> {
		if (this.slide && this.canTurn(direction)) await this.slide.run(direction, go);
		else await go();
	}

	private async nextSpread(): Promise<void> {
		const unit = this.getCurrentUnit();
		if (!unit) return;
		// While extending, keep the selection alive across the turn so the far
		// endpoint can be set on a later spread.
		if (this.isGlossActive() && !this.isExtending) this.dismissGloss();
		if (this.currentSpread < unit.spreadCount - 1) {
			this.goToSpread(this.currentSpread + 1);
			this.registerReadingTurn();
			return;
		}
		if (this.currentUnitIndex < this.units.length - 1) {
			const next = this.units[this.currentUnitIndex + 1].sectionIds[0];
			if (!(await this.mountSection(this.sectionIndexById.get(next) ?? 0))) return;
			this.pageSettler?.unveil();
			this.registerReadingTurn();
		}
	}

	private async previousSpread(): Promise<void> {
		if (this.isGlossActive() && !this.isExtending) this.dismissGloss();
		if (this.currentSpread > 0) {
			this.goToSpread(this.currentSpread - 1);
			this.registerReadingTurn();
			return;
		}
		if (this.currentUnitIndex > 0) {
			const previous = this.units[this.currentUnitIndex - 1].sectionIds.slice(-1)[0];
			if (!(await this.mountSection(this.sectionIndexById.get(previous) ?? 0, true, (pages) => pages - 1))) return;
			this.pageSettler?.unveil();
			this.registerReadingTurn();
		}
	}

	/** Tally reader-driven page-turns and expire the return anchor after
	 *  {@link BACK_PILL_COMMIT_TURNS} of them.
	 *
	 *  Direction-agnostic: counting only turns *away* and resetting on a turn
	 *  back lets ordinary back-and-forth reading keep the pill alive
	 *  indefinitely. Any three turns is enough evidence the reader has moved on.
	 *
	 *  Expiring the anchor outright, rather than just fading the pill, also
	 *  retires the dot — which has no way to stay inside the progress bar once
	 *  the bar expands under the mobile chrome.
	 *
	 *  Seeks and jumps bypass this (they don't route through advance/retreat),
	 *  which is intended: only linear reading counts as moving on. */
	private registerReadingTurn(): void {
		if (!this.previousPosition) return;
		if (++this.turnsSinceAnchor < BACK_PILL_COMMIT_TURNS) return;
		this.previousPosition = null;
		this.turnsSinceAnchor = 0;
		this.updateBackMarker();
	}

	/** Every page move ends here, so this is where the position is saved. Restores
	 *  and layout passes pass `record = false`: they re-place the reader without
	 *  the reader moving, and must not overwrite the stored position. */
	private goToSpread(n: number, record = true): void {
		const unit = this.getCurrentUnit();
		if (!this.contentNode || !unit) return;
		const clamped = Math.max(0, Math.min(n, unit.spreadCount - 1));
		const stride = this.getNavigationStride();
		const previousSpread = this.currentSpread;
		// Far jumps snap instead of sliding. Animating thousands of px in
		// 250ms reads as a blur at best — and on translucent themes the
		// compositor leaves every intermediate frame as a trail over the
		// transparent backdrop (the conversation-jump "smear"). Only
		// adjacent page turns keep the transition.
		const target = this.pageFlow.pageStart(this.contentNode, stride, clamped);
		const far = this.pageFlow.pageSize(this.contentNode, stride) * 1.5;
		const snaps = this.stacked || (this.verticalPages && !record) || Math.abs(this.pageFlow.position(this.contentNode) - target) > far;
		const turned = !snaps && clamped !== previousSpread;
		if (snaps) {
			this.contentNode.addClass("tmr-no-transition");
			this.pageFlow.moveTo(this.contentNode, target, true);
			void this.contentNode.offsetWidth; // commit without transition
			this.contentNode.removeClass("tmr-no-transition");
		} else {
			this.pageFlow.moveTo(this.contentNode, target, false);
		}
		this.recordSpread(clamped, turned, record);
	}

	private recordSpread(spread: number, turned: boolean, record = true): void {
		this.currentSpread = spread;
		this.landing = null;
		const sectionIdx = this.getCurrentSectionIndex();
		this.spineIndex = this.sections[sectionIdx]?.startSpine ?? 0;
		this.posAnchor = {
			sectionIdx,
			offset: spread - this.getSpreadOffsetWithinUnit(sectionIdx),
			count: Math.max(1, this.sectionSpreadCounts[sectionIdx] ?? 1),
		};
		this.updateProgress();
		this.updateTocActive();
		this.updateAdjacentMute(turned);
		if (record) {
			this.restoredAnchor = null;
			this.schedulePositionSave();
		}
	}

	/** Muted neighbouring pages: the unit's text before the current spread's first
	 *  character and from the next spread's first character on. */
	private updateAdjacentMute(animate = false): void {
		const leaving = animate ? this.pageRange : null;
		this.clearAdjacentMute();
		const content = this.contentNode;
		if (!content || this.stacked || Platform.isMobile || this.plugin.settings.readerAdjacentPages !== "muted") return;
		const pageOf = this.readPages();
		if (!pageOf) return;
		const spreadOf = (rect: DOMRect | undefined) => (rect ? pageOf(rect) : -1);

		const nodes = this.muteTextNodes(content);
		const probe = document.createRange();
		const lastSpread = (node: Text) => {
			probe.selectNodeContents(node);
			const rects = probe.getClientRects();
			return spreadOf(rects[rects.length - 1]);
		};
		const firstSpreadFrom = (node: Text, offset: number) => {
			probe.setStart(node, offset);
			probe.setEnd(node, node.length);
			return spreadOf(probe.getClientRects()[0]);
		};
		const firstCharOn = (spread: number): [Text, number] | null => {
			let lo = 0;
			let hi = nodes.length;
			while (lo < hi) {
				const mid = (lo + hi) >> 1;
				if (lastSpread(nodes[mid]) >= spread) hi = mid;
				else lo = mid + 1;
			}
			const node = nodes[lo];
			if (!node) return null;
			let a = 0;
			let b = node.length - 1;
			while (a < b) {
				const mid = (a + b) >> 1;
				if (firstSpreadFrom(node, mid) >= spread) b = mid;
				else a = mid + 1;
			}
			return [node, a];
		};

		const start = firstCharOn(this.currentSpread);
		const end = firstCharOn(this.currentSpread + 1);
		// Only the spreads either side can be on screen, so the muted ranges stop
		// there instead of covering the whole chapter.
		const beforeFrom = this.currentSpread > 0 ? firstCharOn(this.currentSpread - 1) : null;
		const afterTo = end ? firstCharOn(this.currentSpread + 2) : null;
		const before = document.createRange();
		before.selectNodeContents(content);
		if (beforeFrom) before.setStart(beforeFrom[0], beforeFrom[1]);
		if (start) before.setEnd(start[0], start[1]);
		this.adjacentRanges.push(before);
		if (end) {
			const after = document.createRange();
			after.selectNodeContents(content);
			after.setStart(end[0], end[1]);
			if (afterTo) after.setEnd(afterTo[0], afterTo[1]);
			this.adjacentRanges.push(after);
		}
		if (!adjacentHighlight) {
			adjacentHighlight = new Highlight();
			CSS.highlights.set("tmr-adjacent", adjacentHighlight);
		}
		for (const range of this.adjacentRanges) adjacentHighlight.add(range);
		content.querySelectorAll("img, svg").forEach((el) => {
			el.toggleClass("tmr-adjacent-dim", spreadOf(el.getBoundingClientRect()) !== this.currentSpread);
		});
		if (!start) return;
		const page = document.createRange();
		page.selectNodeContents(content);
		page.setStart(start[0], start[1]);
		if (end) page.setEnd(end[0], end[1]);
		this.pageRange = page;
		if (animate) this.runAdjacentFade(leaving && content.contains(leaving.commonAncestorContainer) ? leaving : null, page);
	}

	/** The chapter's non-blank text nodes, walked once per mounted unit. */
	private muteTextNodes(content: HTMLElement): Text[] {
		const unitRoot = content.firstElementChild;
		const cached = unitRoot ? this.muteTextCache.get(unitRoot) : undefined;
		if (cached && cached.every((n) => n.isConnected)) return cached;
		const nodes: Text[] = [];
		const walker = document.createTreeWalker(content, NodeFilter.SHOW_TEXT);
		for (let n = walker.nextNode(); n; n = walker.nextNode()) {
			if (/\S/.test(n.nodeValue ?? "")) nodes.push(n as Text);
		}
		if (unitRoot) this.muteTextCache.set(unitRoot, nodes);
		return nodes;
	}

	/** The arriving page lights up in 60% of the slide, with a fast attack; the leaving
	 *  page dims over all of it. */
	private runAdjacentFade(leaving: Range | null, arriving: Range): void {
		if (!this.contentNode) return;
		const ladder = adjacentFadeLadder();
		const slide = parseFloat(getComputedStyle(this.contentNode).transitionDuration) * 1000;
		if (!(slide > 0)) return;
		this.fadingRanges = leaving ? [arriving, leaving] : [arriving];
		const place = (range: Range, muted: number, show: boolean) => {
			for (const rung of ladder) rung.delete(range);
			if (show) ladder[Math.round(muted * (ladder.length - 1))].add(range);
		};
		const started = performance.now();
		const tick = (now: number) => {
			// A frame's timestamp can predate `started`, which would push the rung index out of range.
			const easeOut = (span: number) => 1 - (1 - Math.max(0, Math.min(1, (now - started) / span))) ** 2;
			const lit = easeOut(slide * 0.6);
			const dimmed = easeOut(slide);
			place(arriving, 1 - lit, lit < 1);
			if (leaving) place(leaving, dimmed, dimmed < 1);
			this.fadeFrame = dimmed < 1 ? window.requestAnimationFrame(tick) : null;
		};
		tick(started);
	}

	private clearAdjacentMute(): void {
		for (const range of this.adjacentRanges) adjacentHighlight?.delete(range);
		this.adjacentRanges = [];
		if (this.fadeFrame !== null) window.cancelAnimationFrame(this.fadeFrame);
		this.fadeFrame = null;
		for (const range of this.fadingRanges) for (const rung of fadeLadder) rung.delete(range);
		this.fadingRanges = [];
		this.pageRange = null;
	}

	private getPageWidth(): number {
		if (!this.spreadEl) return 0;
		const cs = getComputedStyle(this.spreadEl);
		return this.layoutWidth(this.spreadEl) - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
	}

	/** Columns lay out at the fractional width (common on Android) while `clientWidth`
	 *  rounds, so a stride built from it drifts by the rounding error on every page. */
	private layoutWidth(el: HTMLElement): number {
		return parseFloat(getComputedStyle(el).width) || el.clientWidth;
	}

	private paginateVisibleContent(): void {
		if (!this.spreadEl || !this.contentNode) return;
		this.applyPagination(this.spreadEl, this.contentNode);
	}

	/** Apply the correct column layout for the given unit.
	 *  Single-page units get a centered narrow column; all others get the
	 *  standard two-column spread layout. */
	private applyContentLayout(unit: RenderUnit): void {
		if (!this.contentNode) return;
		this.syncSpreadLayoutMode(this.spreadEl);
		if (this.layoutMode === "single") {
			this.contentNode.removeClass("tmr-single-page");
			this.paginateVisibleContent();
			return;
		}
		if (unit.singlePage) {
			// Clear inline column styles so the CSS class takes over
			this.contentNode.style.removeProperty("column-width");
			this.contentNode.style.removeProperty("column-gap");
			this.contentNode.addClass("tmr-single-page");
		} else {
			this.contentNode.removeClass("tmr-single-page");
			this.paginateVisibleContent();
		}
	}

	/** Append a geometry pass to the serial chain. Passes never overlap — a
	 *  rebuild in flight finishes before the next starts — which is the whole
	 *  point: concurrent passes interleave on the shared section arrays,
	 *  measurement caches, and measurement DOM node. */
	private runLayoutPass(fn: () => Promise<void>): Promise<void> {
		const run = this.layoutChain.then(fn).catch((err) => {
			console.error("[ThirdMindReader] layout pass failed", err);
		});
		this.layoutChain = run;
		return run;
	}

	/** True while the on-screen keyboard is up. `Platform.mobileSoftKeyboardVisible`
	 *  is Obsidian's own flag — it gates their navbar auto-hide the same way — but
	 *  it isn't in the public typings, so it's read defensively and backed by the
	 *  question it stands in for: does one of our own fields have focus. Either
	 *  alone would do most of the time; together they cover a stale flag and a
	 *  keyboard raised by something other than a tap. */
	/** Pin the spread to its current height before the on-screen keyboard opens,
	 *  so the multicol box it wraps keeps its geometry when the layout viewport
	 *  shrinks underneath it. Driven from `focusin`, which lands before the
	 *  keyboard animates in — measuring after the resize would already be
	 *  measuring the collapsed box. Released by the next resize pass that runs
	 *  with the keyboard down (see queueResize). */
	private freezeSpreadHeight(): void {
		const spread = this.spreadEl;
		if (!Platform.isMobile || !spread) return;
		const h = spread.clientHeight;
		if (h > 0) this.frozenSpreadH = h;
		this.applyFrozenHeight();
	}

	/** Re-assert the pin from the stored height. Separate from the measurement
	 *  so a layout pass or remount that lands between focus and the keyboard
	 *  can't lose it — re-measuring at that point would capture the collapsed
	 *  box and pin the reader to it. */
	private applyFrozenHeight(): void {
		if (this.frozenSpreadH <= 0) return;
		this.contentEl.style.setProperty("--tmr-frozen-h", `${this.frozenSpreadH}px`);
		this.contentEl.addClass("tmr-kbd-frozen");
	}

	onSheetKeyboard(up: boolean): void {
		if (up) this.freezeSpreadHeight();
		else this.queueResize();
	}

	private softKeyboardUp(): boolean {
		if (!Platform.isMobile) return false;
		const flagged = (Platform as unknown as { mobileSoftKeyboardVisible?: boolean })
			.mobileSoftKeyboardVisible;
		return flagged === true || sheetKeyboardUp() || isTextInputFocused();
	}

	/** Debounced ResizeObserver entry point. Coalesces: only the newest queued
	 *  pass runs; a pass superseded while waiting in the chain is skipped, and
	 *  one superseded mid-rebuild bails early via the staleness probe. */
	private queueResize(): void {
		// The on-screen keyboard shrinks Obsidian's own app container on mobile, so
		// opening it fires a resize and the book repaginates into the ~130px strip
		// left above it — the whole spread crushed into a few lines, then rebuilt
		// again on dismissal. Skip the pass
		// entirely. Dismissing the keyboard grows the container back, which fires
		// the observer again, so the deferred pass arrives on its own. (Note the
		// *layout* viewport does not shrink with it — a `position: fixed` floater
		// still measures against the full screen; see `layoutDockedInput`.)
		//
		// Skipping our pass is only half of it, and the half that was missing
		// until device testing: `.tmr-content` is `height: 100%` of a `flex: 1`
		// spread, so a shorter root re-flows the *CSS multicol* on its own, with
		// no JS involved — the text redistributes into more columns while our
		// translateX still points at the old ones, which is why the page came
		// back blank with the odd stranded line. `tmr-kbd-frozen` pins the
		// spread's height so the column box never changes size and there is
		// nothing to reflow; the shorter root just clips it, under the keyboard.
		if (this.softKeyboardUp()) {
			this.applyFrozenHeight();
			return;
		}
		this.contentEl.removeClass("tmr-kbd-frozen");
		const id = ++this.layoutPassId;
		void this.runLayoutPass(async () => {
			if (id !== this.layoutPassId) return;
			await this.handleResize(() => id !== this.layoutPassId);
		});
	}

	private async handleResize(isStale?: () => boolean): Promise<void> {
		if (!this.book || !this.spreadEl) {
			this.paginateVisibleContent();
			this.goToSpread(this.currentSpread, false);
			return;
		}

		// If the leaf is hidden (background tab, collapsed split, minimised
		// window) the spread element's client dimensions drop to 0. Running
		// the rebuild path here measures against zero-sized geometry and
		// poisons the pagination model — symptoms are NaN page counters and
		// a dead progress bar once the view is brought back to the front.
		// Defer entirely; the next resize fired while visible will recover.
		if (this.spreadEl.clientWidth <= 0 || this.spreadEl.clientHeight <= 0) {
			return;
		}

		// Ensure the pane has stopped animating before reading geometry.
		// Without this, a hover-peek sidebar closing mid-debounce can fire
		// handleResize while clientWidth is still in motion, and we either
		// rebuild against the wrong bucket or skip the rebuild entirely.
		await this.waitForStableGeometry();

		// Re-check visibility after the wait — the view could have been
		// hidden during the stability window (e.g. user tabbed away).
		if (!this.spreadEl || this.spreadEl.clientWidth <= 0 || this.spreadEl.clientHeight <= 0) {
			return;
		}
		this.layoutMobileProgress();
		this.layoutMode = this.resolveLayoutMode();
		this.syncSpreadLayoutMode(this.spreadEl);

		// Re-seek from the durable anchor, not from live model state — this
		// pass may run while another has this.units mid-rebuild (see posAnchor).
		const anchor = this.posAnchor;
		const oldSectionIdx = anchor?.sectionIdx ?? this.getCurrentSectionIndex();
		const oldSectionSpreadOffset = anchor?.offset ?? (this.currentSpread - this.getSpreadOffsetWithinUnit(oldSectionIdx));
		const oldSectionCount = anchor?.count ?? Math.max(1, this.sectionSpreadCounts[oldSectionIdx] ?? 1);
		const bucket = this.getLayoutBucketKey();
		if (bucket === this.measurementBucketKey) {
			const unit = this.getCurrentUnit();
			if (unit) this.applyContentLayout(unit);
			else this.paginateVisibleContent();
			this.goToSpread(this.currentSpread, false);
			// The one resize path that doesn't reach `mountCurrentUnit`, and so
			// the one that used to leave the highlight overlay behind: the rects
			// are absolute boxes measured off `getClientRects()` at paint time,
			// so anything that re-lays-out the column box without repainting
			// them strands them at their old coordinates. Same bucket means the
			// geometry *should* be identical and the repaint a no-op — but
			// "should" is doing the work there, and an orphaned highlight is a
			// a real risk. Repainting unconditionally costs one
			// pass over the saved list and removes the doubt.
			this.renderSavedHighlights();
			// The pane went to another size and came back, so these belong to neither.
			if (this.looseCounts.size) {
				this.looseCounts.clear();
				this.countsReady = false;
			}
			void this.countRest();
			return;
		}

		// Remember exactly where we are in the bucket we're leaving, so a
		// round-trip back restores this spot instead of re-deriving it.
		if (this.measurementBucketKey) {
			this.lastPositionByBucket.set(this.measurementBucketKey, { sectionIdx: oldSectionIdx, offset: oldSectionSpreadOffset });
		}

		// Caches are NOT cleared here: measurement entries are keyed by geometry
		// bucket and unit DOM is geometry-independent, so both stay valid across
		// resizes. Returning to a previously-seen pane size is all cache hits.
		this.countingId++;
		this.measurementBucketKey = bucket;
		this.looseCounts.clear();
		await this.countAround(oldSectionIdx);
		if (isStale?.()) {
			// Blank the key so the successor pass can't short-circuit against a
			// size that was never laid out.
			this.measurementBucketKey = "";
			return;
		}
		this.assembleUnits();
		if (this.countsReady) this.storeMeasures(bucket);
		if (this.countsReady) this.buildProgressSegments();
		await this.returnToPlace(bucket, oldSectionIdx, oldSectionSpreadOffset, oldSectionCount);
		void this.countRest();
	}

	private async returnToPlace(bucket: string, oldSectionIdx: number, oldSectionSpreadOffset: number, oldSectionCount: number): Promise<void> {
		if (this.restoredAnchor && await this.mountAtAnchor(this.restoredAnchor)) return;
		const unplaced = this.unplaced;
		this.unplaced = null;
		if (unplaced) return this.mountPlace(unplaced);

		const section = this.sections[oldSectionIdx];
		if (!section) {
			// Can't resolve the section — clamp to the nearest valid unit
			// instead of teleporting to the cover.
			await this.mountCurrentUnit(Math.min(this.currentUnitIndex, this.units.length - 1), () => 0, false);
			return;
		}

		const memo = this.lastPositionByBucket.get(bucket);
		await this.mountSection(oldSectionIdx, false, (pages) => {
			// Scale the in-section offset by the count ratio so a mode flip lands on
			// the equivalent position: spread→single hits the LEFT page of the old
			// spread (s → 2s), single→spread the spread containing the old page
			// (p → ⌊p/2⌋). Same-mode rebuilds scale 1:1 and behave as before.
			const scaled = Math.max(0, Math.min(Math.floor((oldSectionSpreadOffset * pages) / oldSectionCount), pages - 1));
			// Round-trip restore: trust the page this bucket was left on only when the
			// scaled estimate lands on or one spread below it — that window is precisely
			// the floor()'s drift, so real navigation while away (≥1 spread the other way)
			// wins instead.
			return memo?.sectionIdx === oldSectionIdx && memo.offset === scaled + 1 ? memo.offset : scaled;
		});
	}

	private getSpreadOffsetInUnitBySectionId(unit: RenderUnit | undefined, sectionId: string): number {
		if (!unit) return 0;
		for (let i = 0; i < unit.sectionIds.length; i++) {
			if (unit.sectionIds[i] === sectionId) return unit.sectionOffsets[i] ?? 0;
		}
		return 0;
	}

	private findTarget(id: string): Element | null {
		if (!id || !this.contentNode) return null;
		try {
			return this.contentNode.querySelector(`#${CSS.escape(id)}`);
		} catch {
			return null;
		}
	}

	/** Turns to a passage in the chapter just mounted. Images still loading above it
	 *  would push it onto a later page, so its place is read once they are in. */
	private async land(rectOf: () => DOMRect | undefined, record = true): Promise<boolean> {
		const token = this.renderToken;
		const mounted = this.landing;
		if (this.contentNode) await this.waitForImages(this.contentNode, IMAGE_WAIT_CAP_MS);
		if (token !== this.renderToken || (mounted && !this.landing)) return true;
		this.recutPages();
		this.landing = {
			page: () => {
				const rect = rectOf();
				return rect ? this.readPages()?.(rect) ?? -1 : -1;
			},
			record,
		};
		return this.reland();
	}

	private reland(): boolean {
		const landing = this.landing;
		const page = landing?.page() ?? -1;
		if (!landing || page < 0) return false;
		if (page !== this.currentSpread || this.verticalPages) this.goToSpread(page, landing.record);
		this.landing = landing;
		return true;
	}

	/** Slow images can outlast the wait in `land`, and they move whatever was drawn over the text. */
	private async settleImages(token: number): Promise<void> {
		const content = this.contentNode;
		if (!content || Array.from(content.querySelectorAll("img")).every((img) => img.complete)) return;
		await this.waitForImages(content);
		if (token !== this.renderToken || !this.contentNode) return;
		this.recutPages();
		if (!this.holdsSelection()) this.reland();
		if (this.verticalPages) return;
		this.buildTocAnchorPageMap();
		this.renderSavedHighlights();
	}

	private scrollToTarget(target: Element): void {
		this.showPageOf(target.getBoundingClientRect());
	}

	/** Bring the spread that `rect` sits on into view.
	 *
	 *  Split out from `scrollToTarget` because an *element's* rect is the wrong
	 *  input for anything smaller than the element: `getBoundingClientRect`
	 *  returns the union of a fragmented paragraph's pieces, so its `left` is
	 *  always the page the paragraph starts on. Callers that know a finer
	 *  position — a highlight's own line boxes — pass that instead. */
	private showPageOf(rect: DOMRect): void {
		if (this.getPageWidth() <= 0) return;
		const spread = this.readPages()?.(rect) ?? -1;
		const unit = this.getCurrentUnit();
		if (unit && spread >= 0 && spread < unit.spreadCount) this.goToSpread(spread);
	}

	/** Reads the base token and the scale separately: `--tmr-line-width` itself is
	 *  a `calc()`, which a custom property's computed value leaves unevaluated. */
	private getReadableLineWidth(): number {
		const raw = getComputedStyle(this.contentEl).getPropertyValue("--tmr-line-width-base").trim();
		const width = parseFloat(raw);
		const base = Number.isFinite(width) && width > 0 ? width : 680;
		return base * this.cssScale(this.contentEl, "--tmr-line-width-scale");
	}

	private cssScale(el: HTMLElement, name: string): number {
		const value = parseFloat(getComputedStyle(el).getPropertyValue(name));
		return Number.isFinite(value) && value > 0 ? value : 1;
	}

	/** The spread's computed body size in px — Obsidian's own text-size setting
	 *  flows through to this, so anything measuring "how much text fits" must
	 *  scale by it rather than assuming a fixed px budget. */
	private getSpreadFontSize(spread: HTMLElement | null = this.spreadEl): number {
		if (!spread) return 16;
		const fontSize = parseFloat(getComputedStyle(spread).fontSize);
		return Number.isFinite(fontSize) && fontSize > 0 ? fontSize : 16;
	}

	/** The floor of `--tmr-side-pad`, resolved to px. Reads the
	 *  `--tmr-side-pad-min` token rather than restating its value, so a media
	 *  query that narrows the gutter (phones do) moves the layout breakpoint
	 *  with it instead of silently desynchronising the two.
	 *  `getComputedStyle` does not resolve custom properties to px, so the unit
	 *  is converted here: rem against the document root, em against the spread. */
	private getMinSidePaddingPx(spread: HTMLElement | null = this.spreadEl): number {
		if (!spread) return 72;
		return this.getBaseSidePaddingPx(spread) * this.cssScale(spread, "--tmr-margin-scale");
	}

	private getBaseSidePaddingPx(spread: HTMLElement): number {
		const raw = getComputedStyle(spread).getPropertyValue("--tmr-side-pad-min").trim();
		const value = parseFloat(raw);
		if (!Number.isFinite(value)) return this.getSpreadFontSize(spread) * 4.5;
		if (raw.endsWith("rem")) {
			const rootSize = parseFloat(getComputedStyle(document.documentElement).fontSize);
			return value * (Number.isFinite(rootSize) && rootSize > 0 ? rootSize : 16);
		}
		if (raw.endsWith("em")) return value * this.getSpreadFontSize(spread);
		return value; // already px
	}

	private getLayoutCandidateWidth(spread: HTMLElement | null = this.spreadEl): number {
		if (!spread) return 0;
		return Math.max(100, spread.clientWidth - this.getMinSidePaddingPx(spread) * 2);
	}

	/** Electron UI-zoom factor (Cmd +/-): 1 at the default scale, >1 zoomed in,
	 *  <1 zoomed out. Falls back to 1 if unavailable.
	 *
	 *  Gated rather than left to the catch: mobile has no `require`, and this
	 *  runs on every layout pass, so the throw meant a ReferenceError plus an
	 *  Obsidian log line on every resize.
	 *
	 *  isMobile, not isDesktopApp: this feeds `resolveLayoutMode`, gated the
	 *  same way, and under `emulateMobile` the mobile layout path is what we
	 *  want. A device has no webFrame zoom, so 1 is the right answer there
	 *  rather than a fallback. */
	private getZoomFactor(): number {
		if (Platform.isMobile) return 1;
		try {
			// eslint-disable-next-line @typescript-eslint/no-require-imports, no-undef -- Electron's webFrame is only reachable via require() in Obsidian's renderer.
			const { webFrame } = require("electron") as { webFrame: { getZoomFactor: () => number } };
			const factor = webFrame.getZoomFactor();
			return Number.isFinite(factor) && factor > 0 ? factor : 1;
		} catch {
			return 1;
		}
	}

	private resolveLayoutMode(
		candidateWidth = this.getLayoutCandidateWidth(),
		previous: LayoutMode = this.layoutMode,
	): LayoutMode {
		if (this.verticalPages) return "single";
		// Decide on the *physical* pane width. `clientWidth` is reported in CSS
		// pixels that shrink as UI zoom (Cmd +/-) rises, but the breakpoint is
		// anchored to the fixed `--tmr-line-width`; comparing the two frames let
		// a non-default UI scale collapse a comfortably-wide window into
		// single-page. Multiplying by the zoom factor ties the decision to the
		// physical window size, so the spread is stable across UI scales (and
		// identical to the old behaviour at the default scale, where factor = 1).
		const physicalWidth = candidateWidth * this.getZoomFactor();
		const readableWidth = this.getReadableLineWidth();
		// Layout decision, so this keys off isMobile (UX) rather than
		// isDesktopApp (capability) — under `emulateMobile` we want the tablet
		// behaviour, which is the whole point of being able to emulate it.
		const mobile = Platform.isMobile;
		const minSpreadCol = mobile
			? ReaderView.SINGLE_PAGE_MOBILE_MIN_COL_EM * this.getSpreadFontSize()
			: Math.max(
				ReaderView.SINGLE_PAGE_MIN_SPREAD_COL,
				Math.min(ReaderView.SINGLE_PAGE_MAX_SPREAD_COL, readableWidth * ReaderView.SINGLE_PAGE_BREAK_RATIO),
			);
		const breakpoint = minSpreadCol * 2 + ReaderView.GAP;
		// Mobile width changes only in one discrete jump, on rotation, so the
		// desktop anti-flap band is a liability here — see the constant's doc.
		const hysteresis = mobile
			? ReaderView.SINGLE_PAGE_MOBILE_HYSTERESIS
			: ReaderView.SINGLE_PAGE_HYSTERESIS;
		if (previous === "single") {
			return physicalWidth > breakpoint + hysteresis ? "spread" : "single";
		}
		return physicalWidth < breakpoint - hysteresis ? "single" : "spread";
	}

	private syncSpreadLayoutMode(spread: HTMLElement | null, mode: LayoutMode = this.layoutMode): void {
		if (!spread) return;
		spread.toggleClass("tmr-layout-single", mode === "single");
		spread.toggleClass("tmr-vertical", this.verticalPages);
		// Mirrored onto the root so the footer's `--tmr-side-pad` tracks the
		// spread's — the progress bar spans the reading column, not the pane.
		this.contentEl.toggleClass("tmr-layout-single", mode === "single");
	}

	private getColumnGap(mode: LayoutMode = this.layoutMode, spread: HTMLElement | null = this.spreadEl): number {
		return mode === "single" ? this.getSinglePageGap(spread) : ReaderView.GAP;
	}

	/** Null while nothing is mounted or the pane has no size. */
	private readPages(): PageOf | null {
		const stride = this.getNavigationStride();
		return this.contentNode && stride > 0 ? this.pageFlow.pageOf(this.contentNode, stride) : null;
	}

	private getNavigationStride(): number {
		return this.getPageWidth() + this.getColumnGap();
	}

	private getSinglePageGap(spread: HTMLElement | null = this.spreadEl): number {
		if (!spread) return this.getMinSidePaddingPx(spread);
		const cs = getComputedStyle(spread);
		const left = parseFloat(cs.paddingLeft);
		const right = parseFloat(cs.paddingRight);
		const gap = Math.min(
			Number.isFinite(left) ? left : this.getMinSidePaddingPx(spread),
			Number.isFinite(right) ? right : this.getMinSidePaddingPx(spread),
		);
		return Math.max(this.getMinSidePaddingPx(spread), gap);
	}

	/** Raise whatever floater the pointer sits over — a citation's own text, a
	 *  cross-document link preview, or an in-document cross-reference. Returns the
	 *  element the floater belongs to, or null when the position resolves to
	 *  nothing worth showing. Shared by the desktop hover path and the touch tap
	 *  path so the two can't drift apart. */
	private showReferenceTooltip(e: MouseEvent): Element | null {
		const target = e.target as Element;
		const cite = target.closest<HTMLElement>(".tmr-citation");
		const anchor = target.closest<HTMLAnchorElement>("a[href]");
		const ridEl = target.closest<HTMLElement>("[data-rid]");

		if (cite) {
			const text = cite.dataset.citeText;
			if (!text) return null;
			this.renderTooltip(this.buildInlineTextPreview(text), e);
			return cite;
		}
		if (anchor) {
			// Only claim the anchor if a floater actually went up. Reporting a
			// tooltip that never rendered is what makes the touch two-step eat a
			// tap and show nothing for it.
			return this.handleLinkHover(anchor, e) ? anchor : null;
		}
		if (ridEl?.dataset.rid) {
			const targetEl = this.findTarget(ridEl.dataset.rid);
			if (!targetEl) return null;
			this.showTooltip(targetEl, e);
			return ridEl;
		}
		return null;
	}

	/** Touch two-step for footnotes and citations: the first tap raises the same
	 *  floater a mouse gets on hover, the second follows the reference. Without it
	 *  a footnote marker is pure navigation on a phone — you are moved to the note
	 *  before you can read it, which is the opposite of what a footnote is for.
	 *
	 *  Scoped to references that resolve *inside* the book. An external link has
	 *  no preview to show, so a two-step there would be a tax with nothing bought;
	 *  those still open on the first tap.
	 *
	 *  "Inside the book" is any in-book anchor, not just a same-document one:
	 *  books whose footnotes live in a separate notes file don't match
	 *  `a[href^="#"]`, and would navigate on the first tap while previewing fine
	 *  on desktop hover. Which references are previewable is
	 *  showReferenceTooltip's call, not the selector's.
	 *
	 *  Returns true when the tap was spent raising the floater. */
	private handleReferenceTap(e: MouseEvent): boolean {
		const ref = (e.target as Element).closest<HTMLElement>(
			".tmr-citation, [data-rid], a[href]"
		);
		if (!ref) return false;
		// Second tap on the same marker follows it — fall through to the caller's
		// navigation, having put the floater away first.
		if (this.referenceTapEl === ref) {
			this.hideTooltip();
			return false;
		}
		if (!this.showReferenceTooltip(e)) return false;
		this.referenceTapEl = ref;
		return true;
	}

	/** Returns whether a floater was raised (or is certain to be, once an
	 *  in-flight preview resolves). The touch two-step reads it to decide
	 *  whether the tap was spent; the desktop hover path ignores it. */
	private handleLinkHover(anchor: HTMLAnchorElement, e: MouseEvent): boolean {
		const href = anchor.getAttribute("href")?.trim() ?? "";
		if (!href || href.startsWith("http") || href.startsWith("mailto:")) return false;

		if (href.startsWith("#")) {
			const targetEl = this.findTarget(href.slice(1));
			if (!targetEl) return false;
			this.showTooltip(targetEl, e);
			return true;
		}

		const key = this.getLinkPreviewKey(anchor);
		if (!key) return false;

		this.hoveredLinkPreviewKey = key;
		const cached = this.linkPreviewCache.get(key);
		if (cached) {
			this.showTooltipPreview(cached, e);
			return true;
		}
		// Cached as null = already looked, nothing there. Follow it on the first
		// tap rather than charging one for an empty floater.
		if (this.linkPreviewCache.has(key)) return false;

		// Uncached is rare — preloadLinkPreviewsForUnit warms every cross-document
		// anchor when the unit mounts — so claim the tap and let it land late.
		void this.ensureLinkPreview(anchor).then((preview) => {
			if (this.hoveredLinkPreviewKey !== key) return;
			if (!preview) {
				// Nothing to show after all: hand the reference back so the next
				// tap follows it instead of waiting on a floater that isn't coming.
				if (this.referenceTapEl === anchor) this.referenceTapEl = null;
				return;
			}
			this.showTooltipPreview(preview, e);
		});
		return true;
	}

	private preloadLinkPreviewsForUnit(unitRoot: HTMLElement): void {
		const seen = new Set<string>();
		unitRoot.querySelectorAll("a[href]").forEach((anchorEl) => {
			const anchor = anchorEl as HTMLAnchorElement;
			const key = this.getLinkPreviewKey(anchor);
			if (!key || seen.has(key)) return;
			seen.add(key);
			void this.ensureLinkPreview(anchor);
		});
	}

	private getLinkPreviewKey(anchor: HTMLAnchorElement): string | null {
		const href = anchor.getAttribute("href")?.trim() ?? "";
		if (!href || href.startsWith("#") || /^[a-z][a-z0-9+.-]*:/i.test(href) || href.startsWith("//")) {
			return null;
		}
		const baseHref = this.getAnchorSourceHref(anchor);
		if (!baseHref) return null;
		return resolveEpubHref(baseHref, href)?.resolvedHref ?? null;
	}

	private getAnchorSourceHref(anchor: HTMLAnchorElement): string | null {
		if (!this.book) return null;
		const spineHost = anchor.closest<HTMLElement>(".tmr-spine-item");
		const spineIndex = parseInt(spineHost?.dataset.spineIndex ?? "", 10);
		if (Number.isFinite(spineIndex) && this.book.spine[spineIndex]) {
			return this.book.spine[spineIndex].href;
		}
		return this.book.spine[this.spineIndex]?.href ?? null;
	}

	private ensureLinkPreview(anchor: HTMLAnchorElement): Promise<EpubLinkPreview | null> {
		if (!this.book) return Promise.resolve(null);
		const href = anchor.getAttribute("href")?.trim() ?? "";
		const baseHref = this.getAnchorSourceHref(anchor);
		const key = baseHref ? this.getLinkPreviewKey(anchor) : null;
		if (!href || !baseHref || !key) return Promise.resolve(null);

		if (this.linkPreviewCache.has(key)) {
			return Promise.resolve(this.linkPreviewCache.get(key) ?? null);
		}

		const pending = this.linkPreviewPending.get(key);
		if (pending) return pending;

		const task = extractLinkPreview(this.book, baseHref, href)
			.then((preview) => {
				this.linkPreviewCache.set(key, preview);
				this.linkPreviewPending.delete(key);
				return preview;
			})
			.catch(() => {
				this.linkPreviewCache.set(key, null);
				this.linkPreviewPending.delete(key);
				return null;
			});
		this.linkPreviewPending.set(key, task);
		return task;
	}

	private async navigateToHref(href: string): Promise<void> {
		if (!this.book) return;
		this.savePosition();
		const target = resolveEpubHref(this.book.spine[this.spineIndex]?.href ?? "", href);
		if (!target) return;
		const targetSpine = this.book.spine.findIndex((s) => s.href === target.path);
		if (targetSpine < 0) return;
		await this.jumpToSpine(targetSpine, target.fragment);
	}

	private async navigateToTocHref(href: string): Promise<void> {
		if (!this.book) return;
		this.savePosition();
		const [path, fragment] = href.split("#", 2);
		const targetSpine = this.book.spine.findIndex((s) => s.href === path);
		if (targetSpine < 0) return;
		await this.jumpToSpine(targetSpine, fragment ?? null);
	}

	private async jumpToSpine(targetSpine: number, fragment: string | null): Promise<void> {
		if (!(await this.mountSpine(targetSpine))) return;
		if (fragment) {
			const namespacedId = `s${targetSpine}-${fragment}`;
			await this.land(() => this.findTarget(namespacedId)?.getBoundingClientRect());
		}
	}

	/** Mount the unit holding a spine item, at the first page of its section. */
	private async mountSpine(spine: number, record = true): Promise<boolean> {
		const section = this.sections[this.sectionIndexBySpine[spine] ?? 0];
		if (!section) return false;
		return this.mountSection(this.sectionIndexBySpine[spine] ?? 0, record);
	}

	private updateTocActive(): void {
		if (!this.book) return;
		const currentHref = this.book.spine[this.spineIndex]?.href;
		if (!currentHref) return;
		const allItems = Array.from(this.contentEl.querySelectorAll<HTMLElement>(".tmr-toc-item"));
		allItems.forEach((el) => el.removeClass("tmr-toc-active"));

		// Find the deepest ToC anchor at or before the current spread.
		let activeSubHref: string | null = null;
		for (let i = this.tocAnchorPageMap.length - 1; i >= 0; i--) {
			if (this.tocAnchorPageMap[i].spreadOffset <= this.currentSpread) {
				activeSubHref = this.tocAnchorPageMap[i].href;
				break;
			}
		}
		// Discard map hit if it belongs to a different spine doc than what's visible.
		if (activeSubHref && activeSubHref.split("#")[0] !== currentHref) activeSubHref = null;

		let subActivated = false;
		let level0Activated = false;
		let firstSubEl: HTMLElement | null = null;
		for (const el of allItems) {
			const elHref = el.dataset.href ?? "";
			if (elHref.split("#")[0] !== currentHref) continue;
			if (el.dataset.level === "0") {
				el.addClass("tmr-toc-active");
				level0Activated = true;
			} else if (!subActivated && (!activeSubHref || elHref === activeSubHref)) {
				el.addClass("tmr-toc-active");
				subActivated = true;
				firstSubEl = el;
			}
		}
		// Sub-item active but structural parent (level-0) lives in a different spine doc —
		// walk backwards to the nearest preceding level-0 item and give it the card state.
		if (subActivated && !level0Activated && firstSubEl) {
			const idx = allItems.indexOf(firstSubEl);
			for (let i = idx - 1; i >= 0; i--) {
				if (allItems[i].dataset.level === "0") {
					allItems[i].addClass("tmr-toc-active");
					break;
				}
			}
		}
	}

	private buildTocAnchorPageMap(): void {
		this.tocAnchorPageMap = [];
		if (!this.book) return;
		const pageOf = this.readPages();
		if (!pageOf) return;
		const entries: Array<{ spreadOffset: number; href: string }> = [];
		const walk = (items: EpubTocItem[]): void => {
			for (const item of items) {
				const sepIdx = item.href.indexOf("#");
				if (sepIdx !== -1) {
					const path = item.href.slice(0, sepIdx);
					const hash = item.href.slice(sepIdx + 1);
					// IDs in the rendered DOM are namespaced as `s${spineIdx}-${originalId}`
					// (see epub.ts renderSpineRange). Resolve the spine index to build the key.
					const spineIdx = this.book!.spine.findIndex((s) => s.href === path);
					if (spineIdx !== -1) {
						const target = this.findTarget(`s${spineIdx}-${hash}`);
						if (target) {
							const spreadOffset = Math.max(0, pageOf(target.getBoundingClientRect()));
							entries.push({ spreadOffset, href: item.href });
						}
					}
				}
				if (item.children.length > 0) walk(item.children);
			}
		};
		walk(this.book.toc);
		entries.sort((a, b) => a.spreadOffset - b.spreadOffset);
		this.tocAnchorPageMap = entries;
		this.placePrintMarks(pageOf);
		this.paintTocPages();
	}

	private placePrintMarks(pageOf: PageOf): void {
		this.printMarks = [];
		const pages = this.printPages;
		if (!pages || !this.contentNode) return;
		for (const file of Array.from(this.contentNode.querySelectorAll<HTMLElement>(".tmr-spine-item"))) {
			const spine = Number(file.dataset.spineIndex);
			const fileScreen = pageOf(file.getClientRects()[0] ?? file.getBoundingClientRect());
			(pages.bySpine[spine] ?? []).forEach(([id, label], i) => {
				const el = !id ? file : file.querySelector(`#${CSS.escape(`s${spine}-${id}`)}, [name="${CSS.escape(id)}"]`);
				// A hidden marker has no box of its own, so its container stands in.
				const rect = el?.getClientRects()[0] ?? el?.parentElement?.getClientRects()[0];
				if (!rect) return;
				const screen = Math.max(0, pageOf(rect));
				this.printMarks.push({ label, screen, opensFile: i === 0 && screen === fileScreen });
			});
		}
	}

	/** Place in the printed copy when the book records its pages, and the count of
	 *  screens when it doesn't. Null until those are counted. */
	private currentBookPage(globalSpread: number): { at: string; of: string } | null {
		const pages = this.printPages;
		if (!pages) return this.countsReady ? { at: String(globalSpread + 1), of: String(Math.max(1, this.totalSpreads)) } : null;
		const at = pageAtTop(this.printMarks, this.currentSpread) ?? lastLabelBefore(pages, this.getCurrentUnit()?.startSpine ?? 0);
		return { at: at ?? "", of: String(pages.last ?? "") };
	}

	private bookPageText(form: "short" | "margin" | "full"): string {
		if (!this.bookPage) return "";
		const { at, of } = this.bookPage;
		if (!at) return `Before page ${this.printPages?.first ?? "1"}`;
		if (form === "short") return at;
		const place = of ? `${at} of ${of}` : at;
		return form === "margin" ? place : `Page ${place}`;
	}

	private paintTocPages(): void {
		if (!this.tocListEl || !this.book) return;
		for (const entry of this.tocAnchorPageMap) this.tocOffsets.set(entry.href, entry.spreadOffset);
		const spines = new Map(this.book.spine.map((item, i) => [item.href, i]));
		paintTocPages(this.tocListEl, (href) => {
			const spine = spines.get(href.split("#", 1)[0]);
			const section = spine === undefined ? undefined : this.sections[this.sectionIndexBySpine[spine]];
			const unit = section && this.unitIndexBySection.get(section.id);
			if (unit === undefined) return null;
			if (this.printPages) return this.printPages.toc[href] ?? null;
			if (!this.countsReady) return null;
			return String((this.unitStartSpreads[unit] ?? 0) + (this.tocOffsets.get(href) ?? 0) + 1);
		});
	}

	private annotateItalicBlocks(container: HTMLElement): void {
		const allBlocks = Array.from(container.querySelectorAll("p, div"));
		const candidates = allBlocks.filter((el) => {
			if (el.querySelector("p, div, blockquote, section, article")) return false;
			return (el.textContent?.trim() ?? "").length > 0;
		});

		const italic = candidates.map((el) => this.isItalicElement(el as HTMLElement));
		let i = 0;
		while (i < candidates.length) {
			if (!italic[i]) {
				i++;
				continue;
			}
			let end = i;
			while (end < candidates.length && italic[end]) end++;
			if (end - i >= 3) {
				for (let j = i; j < end; j++) candidates[j].classList.add("tmr-italic-block");
			}
			i = end;
		}

		for (let k = 0; k < candidates.length; k++) {
			const el = candidates[k] as HTMLElement;
			if (el.classList.contains("tmr-italic-block")) continue;
			// A single italic leaf block counts as verse once it spans more than
			// one line (≥1 explicit <br>). The old ≥2 bar boxed 3-line poems but
			// dropped 2-line couplets, which the source encodes identically —
			// purely a line-count artifact. One <br> in an italic block is almost
			// always verse, so this keeps couplets consistent with longer poems.
			if (italic[k] && el.querySelectorAll("br").length >= 1) el.classList.add("tmr-italic-block");
		}
	}

	private isItalicElement(el: HTMLElement): boolean {
		const text = el.textContent?.trim() ?? "";
		if (!text) return false;
		let italicLen = 0;
		el.querySelectorAll("em, i").forEach((child) => {
			italicLen += child.textContent?.length ?? 0;
		});
		return italicLen / text.length >= 0.8;
	}

	// ─── REGION: Gloss UI ────────────────────────────────────────────────────

	/** A note being added to a saved highlight counts: it has no live selection
	 *  behind it, but outside clicks, Escape and page turns must still close it. */
	private isGlossActive(): boolean {
		return this.activeHighlight !== null || this.editingNoteIdx !== null;
	}

	/** The gloss mode a numeric shortcut (1–5) maps to right now, or null if the
	 *  shortcut isn't currently actionable: the GlossBar is hidden, a mode input
	 *  panel is open (the number belongs to that field), or the mode is suppressed
	 *  in Lite mode. Mirrors the GlossBar tile order. Used by the gloss commands'
	 *  checkCallback so `1`–`5` only fire over a live selection. */
	glossShortcutMode(slot: number): string | null {
		return this.glossSurface.shortcutMode(slot);
	}

	/** Flip 3C mode on/off. Shared by the TOC footer button and the
	 *  "Toggle 3C mode" command. Snaps the 3C theme to Obsidian's current colour
	 *  scheme when turning on so the user needn't switch manually after. */
	async toggleTmrMode(): Promise<void> {
		const newMode = this.plugin.settings.tmrMode === "3c" ? "obsidian" : "3c";
		this.plugin.settings.tmrMode = newMode;
		if (newMode === "3c") {
			this.plugin.settings.tmrTheme = document.body.classList.contains("theme-light") ? "light" : "dark";
		}
		await this.plugin.saveSettings();
	}

	/** Resolve whatever is selected right now into a raised GlossBar. Reached from
	 *  mouseup on desktop and from settled `selectionchange` on touch, hence the
	 *  input-agnostic name. */
	private raiseGlossForSelection(releasedOutside = false): void {
		const sel = window.getSelection();
		// A click while extending sets the far endpoint of the anchored range.
		if (this.isExtending) {
			if (!sel || releasedOutside || sel.rangeCount === 0) return;
			const end = sel.getRangeAt(0);
			// A tap that turns the page also clears the selection, or leaves it as it was.
			const untouched = end.endContainer === this.extendAnchor?.endNode && end.endOffset === this.extendAnchor.endOffset;
			if (Platform.isMobile && (sel.isCollapsed || untouched)) return;
			this.finishExtend(sel, end);
			return;
		}
		if (!Platform.isMobile && sel) this.takeInCapital(sel);
		if (!sel || sel.isCollapsed || sel.rangeCount === 0) return;
		const range = sel.getRangeAt(0);
		if (!this.spreadEl || !this.spreadEl.contains(range.startContainer)) return;
		// Released off the page, the browser may snap the far end to a page that isn't showing.
		if (releasedOutside && !this.rangeOnVisiblePage(range)) return;
		this.finalizeSelection(sel, range.getBoundingClientRect(), Platform.isMobile ? this.trimmedToPage(range) : null);
	}

	private trimmedToPage(range: Range): Range | null {
		const content = this.contentNode;
		const pageOf = this.readPages();
		if (!content || !pageOf) return null;
		if (this.verticalPages) return trimToPage(range, content, sideOnScreen(content), this.pageSettler?.moved ?? { start: true, end: true });
		return trimToPage(range, content, (rect) => Math.sign(pageOf(rect) - this.currentSpread) as -1 | 0 | 1, { start: true, end: true });
	}

	/** Widens a mouse selection that stopped just short of a capital it was drawn over. */
	private takeInCapital(sel: Selection): void {
		const [from, to] = this.dragPoints;
		if (!this.contentNode || !from || !to || sel.rangeCount === 0) return;
		if (sel.isCollapsed) {
			const crossed = capitalCrossed(this.contentNode, from, to);
			if (crossed) sel.setBaseAndExtent(crossed, 0, crossed, crossed.length);
			return;
		}
		const range = sel.getRangeAt(0);
		const letter = capitalLeftOut(range, this.dragPoints);
		if (!letter) return;
		const backward = sel.focusNode === range.startContainer && sel.focusOffset === range.startOffset;
		if (backward) sel.setBaseAndExtent(range.endContainer, range.endOffset, letter, 0);
		else sel.setBaseAndExtent(letter, 0, range.endContainer, range.endOffset);
	}

	private rangeOnVisiblePage(range: Range): boolean {
		if (!this.spreadEl) return false;
		if (this.verticalPages) return true;
		const view = this.spreadEl.getBoundingClientRect();
		const cs = getComputedStyle(this.spreadEl);
		const left = view.left + (parseFloat(cs.paddingLeft) || 0);
		const right = view.right - (parseFloat(cs.paddingRight) || 0);
		return Array.from(range.getClientRects()).every((r) => r.left < right && r.right > left);
	}

	/** Resolve a native selection to a stored `CursorRange`, paint the active
	 *  overlay, and raise the GlossBar at `anchorRect`. Shared by the ordinary
	 *  selection path (mouseup / settled `selectionchange`) and the anchored
	 *  cross-page extend. `anchorRect` is ignored when the bar docks. */
	private finalizeSelection(sel: Selection, anchorRect: DOMRect, trimmed: Range | null = null): void {
		// On touch the handles own the native selection, so only the stored range is trimmed or widened.
		const whole = sel.getRangeAt(0);
		const range = (trimmed ?? whole).cloneRange();
		const text = trimmed ? keptText(sel.toString(), whole, trimmed) : sel.toString();
		const letter = Platform.isMobile ? capitalLeftOut(range, []) : null;
		if (letter) range.setStart(letter, 0);
		const cursorRange = this.offsetMap.selectionToCursors(sel, range);
		if (!cursorRange) return;
		this.clearHighlightOverlay();
		this.activeHighlight = cursorRange;
		this.activeSelectionText = (letter?.data ?? "") + text;
		this.activeSelectionRect = anchorRect;
		this.renderHighlightOverlay(cursorRange);
		this.glossSurface.hideInput();
		// The bar still wins at the page end — extend is the only cross-boundary path.
		const canExtend = this.selectionReachesSpreadEnd(sel);
		if (quickHighlightOn(this.plugin.settings) && !canExtend) {
			this.glossSurface.openQuickHighlight(anchorRect);
			return;
		}
		this.glossSurface.showBar(anchorRect, canExtend);
	}

	/** True when the selection ends on the last visible line of the spread —
	 *  i.e. the next run of text flows onto a further spread in this unit. This
	 *  is the only case where "Extend across pages" is useful, so the tile is
	 *  gated on it to keep the bar uncluttered during normal selection. Column-
	 *  count-agnostic: it asks whether the following text is off the visible
	 *  viewport, which holds for both single- and two-page layouts. */
	private selectionReachesSpreadEnd(sel: Selection): boolean {
		// Dragging the selection scrolls vertical pages on, so there is nothing to offer.
		if (this.verticalPages || !this.spreadEl || !this.contentNode || sel.rangeCount === 0) return false;
		const next = this.rectAfterSelectionEnd(sel.getRangeAt(0));
		// No following text in this unit → nothing to extend into.
		if (!next) return false;

		// Compare against the usable reading box, not spreadEl's outer rect: the
		// spread carries large side padding, and in two-page view the next
		// spread's column begins *inside* that right padding (just past the
		// visible columns). Comparing to the padded edge — plus a margin from the
		// column gap so a glyph at the rightmost column's own edge can't trigger —
		// is what makes this work in both single- and two-page layouts.
		const view = this.spreadEl.getBoundingClientRect();
		const sCs = getComputedStyle(this.spreadEl);
		const padR = parseFloat(sCs.paddingRight) || 0;
		const padB = parseFloat(sCs.paddingBottom) || 0;
		const gap = parseFloat(getComputedStyle(this.contentNode).columnGap) || 0;
		const margin = Math.max(8, gap / 2);
		const rightEdge = view.right - padR;
		const bottomEdge = view.bottom - padB;

		// Following text sits in a further column (past the visible reading area)
		// or below the visible bottom → the selection reached the page's last line.
		return next.left >= rightEdge + margin || next.top >= bottomEdge;
	}

	/** Where the next word after a range's end sits. The rest of the word it ends in,
	 *  and any punctuation, count as reached. Null at the end of the unit's content. */
	private rectAfterSelectionEnd(range: Range): DOMRect | null {
		const node = range.endContainer;
		const rest = node.nodeType === Node.TEXT_NODE ? /^\S{0,30}\s*/.exec((node.textContent ?? "").slice(range.endOffset)) : null;
		const offset = range.endOffset + (rest?.[0].length ?? 0);
		const probe = document.createRange();
		if (node.nodeType === Node.TEXT_NODE && offset < (node.textContent?.length ?? 0)) {
			probe.setStart(node, offset);
			probe.setEnd(node, offset + 1);
			const r = probe.getBoundingClientRect();
			if (r.width || r.height) return r;
		}
		const nextNode = this.nextTextNode(node);
		if (!nextNode) return null;
		probe.setStart(nextNode, 0);
		probe.setEnd(nextNode, Math.min(1, nextNode.textContent?.length ?? 0));
		const r = probe.getBoundingClientRect();
		return r.width || r.height ? r : null;
	}

	/** Next non-whitespace text node after `from` in document order, scoped to
	 *  the content node. */
	private nextTextNode(from: Node): Text | null {
		const root = this.contentNode;
		if (!root || !root.contains(from)) return null;
		const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
		walker.currentNode = from;
		let n = walker.nextNode();
		while (n) {
			// Skip descendants of `from`: when the selection ends on an element
			// boundary, the walker would otherwise dive back into the just-
			// selected text and report an on-screen rect.
			if (!from.contains(n) && (n.textContent?.trim().length ?? 0) > 0) return n as Text;
			n = walker.nextNode();
		}
		return null;
	}

	/** Arm anchored cross-page selection: freeze the current selection's start
	 *  as the anchor, keep the selection alive, hide the bar, and surface a hint.
	 *  The next reader click (`finishExtend`) sets the far endpoint. */
	private beginExtend(): void {
		const sel = window.getSelection();
		if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return;
		const range = sel.getRangeAt(0);
		if (!this.spreadEl?.contains(range.startContainer)) return;
		this.extendAnchor = {
			node: range.startContainer, offset: range.startOffset,
			endNode: range.endContainer, endOffset: range.endOffset,
		};
		this.isExtending = true;
		this.glossSurface.hideBar();
		this.pageSettler?.refresh();
		this.showExtendHint();
	}

	/** Complete an anchored selection: span from the frozen anchor to the just-
	 *  clicked point (ordered into document order), then run the standard
	 *  finalize pipeline. Aborts cleanly if either boundary has left the DOM
	 *  (e.g. the reader crossed a unit boundary or relayed out mid-gesture). */
	private finishExtend(sel: Selection, endRange: Range): void {
		const anchor = this.extendAnchor;
		this.isExtending = false;
		this.extendAnchor = null;
		this.hideExtendHint();
		if (!anchor) return;

		const endNode = endRange.endContainer;
		const endOffset = endRange.endOffset;
		const sp = this.spreadEl;
		if (!sp || !sp.contains(anchor.node) || !sp.contains(endNode)) return;

		// Order the two boundary points so setStart/setEnd never go backwards.
		const probe = document.createRange();
		probe.setStart(anchor.node, anchor.offset);
		probe.setEnd(anchor.node, anchor.offset);
		let rel: number;
		try { rel = probe.comparePoint(endNode, endOffset); } catch { return; }

		const full = document.createRange();
		try {
			if (rel >= 0) {
				full.setStart(anchor.node, anchor.offset);
				full.setEnd(endNode, endOffset);
			} else {
				full.setStart(endNode, endOffset);
				full.setEnd(anchor.node, anchor.offset);
			}
		} catch { return; }
		if (full.collapsed) return;

		// Position the bar at the click (the visible endpoint); the full range's
		// own rect would reach off-screen onto the anchor's page.
		const clickRect = endRange.getBoundingClientRect();
		const rect = clickRect.width || clickRect.height || clickRect.top || clickRect.left
			? clickRect
			: full.getBoundingClientRect();

		sel.removeAllRanges();
		sel.addRange(full);
		this.finalizeSelection(sel, rect);
	}

	/** Touch: the edge strips still turn the page, and a tap anywhere else on the text
	 *  ends the highlight at the word under it. */
	private extendTap(e: MouseEvent): void {
		if ((e.target as Element | null)?.closest("button, input, textarea, .tmr-footer, .tmr-toc, .tmr-highlights-panel")) return;
		const zone = this.tapZoneEdges();
		if (e.clientX <= zone.left) {
			void this.retreat();
			return;
		}
		if (e.clientX >= zone.right) {
			void this.advance();
			return;
		}
		const sel = window.getSelection();
		const end = document.caretRangeFromPoint(e.clientX, e.clientY);
		if (!sel || !end || !this.contentNode?.contains(end.endContainer)) return;
		if (end.endContainer.instanceOf(Text)) {
			const rest = /^[\p{L}\p{N}\p{M}'’-]*/u.exec(end.endContainer.data.slice(end.endOffset))?.[0] ?? "";
			end.setEnd(end.endContainer, end.endOffset + rest.length);
		}
		this.finishExtend(sel, end);
	}

	private ensureExtendHint(): HTMLElement {
		if (this.extendHintEl) return this.extendHintEl;
		const el = document.body.createDiv({ cls: "tmr-extend-hint tmr-hidden" });
		applyGlossTheme(el, this.plugin.settings);
		this.extendHintEl = el;
		return el;
	}

	private showExtendHint(): void {
		const el = this.ensureExtendHint();
		el.setText(!Platform.isMobile
			? "Turn the page, then click where the highlight should end · Esc to cancel"
			: "Tap the side to turn the page, then tap where the highlight should end");
		el.removeClass("tmr-hidden");
	}

	private hideExtendHint(): void {
		this.extendHintEl?.addClass("tmr-hidden");
	}

	openGlossInput(modeId: string): void {
		if (!this.activeHighlight || !this.activeSelectionRect) return;
		this.glossSurface.openInput(modeId, this.activeSelectionRect);
	}

	/** A gloss tile was submitted. `text` is already trimmed and validated by the
	 *  surface (only Emphasise may be empty). */
	private async onGlossSubmit(mode: string, userText: string): Promise<void> {
		if (this.editingNoteIdx !== null) {
			await this.pane.commitNoteEdit(this.editingNoteIdx, userText);
			this.dismissGloss();
			return;
		}
		const highlight = this.activeHighlight;
		if (!highlight) return;
		const quote = this.activeSelectionText ?? "";
		try {
			await this.persistGloss(mode, userText, quote, highlight);
		} catch (err) {
			console.error("persistGloss failed", err);
			new Notice("Third Mind Reader: failed to save annotation");
			return;
		}
		// All AI modes open the Conversations tab immediately on submit so
		// the user lands in the chat surface without manual navigation, then the
		// initial AI call is fired into the now-open chat's live log so the first
		// turn streams token-by-token like every follow-up.
		if (isAiMode(mode)) {
			if (!this.pane.isOpen) this.pane.toggle();
			this.pane.setTab("conversations");
			const idx = this.savedHighlights.length - 1;
			this.pane.openConversation(idx);
			const saved = this.savedHighlights[idx];
			if (saved) this.pane.runInitialExchange(saved);
		}
		this.dismissGloss();
	}

	private async persistGloss(
		modeId: string,
		userText: string,
		quote: string,
		highlight: CursorRange,
	): Promise<void> {
		const createdAt = Date.now();
		const callout = this.buildCallout(modeId, userText, quote, highlight, createdAt);
		const file = await this.ensureCompanionDoc();
		if (!file) return;
		await fileCallout(this.app, file, callout, this.noteSectionForPara(highlight.paraId));

		const chars = this.offsetMap.cursorRangeToChars(highlight);
		const entry = this.offsetMap.get(highlight.paraId);
		const prefix = entry ? entry.text.replace(/\s+/g, " ").trim().slice(0, ANCHOR_PREFIX_LEN) : "";
		// Synthesise the in-memory record so the freshly saved highlight is
		// renderable without a re-parse. AI-bearing modes get a `pending`
		// state because `buildCallout` writes the pending marker for them.
		const aiMode = isAiMode(modeId);
		this.savedHighlights.push({
			mode: modeId,
			paraIdHint: highlight.paraId,
			endParaIdHint: highlight.endParaId,
			startChar: chars?.startChar ?? -1,
			endChar: chars?.endChar ?? -1,
			prefix,
			createdAt,
			userText,
			quote,
			turns: [],
			aiState: aiMode ? "pending" : "complete",
		});
		this.renderSavedHighlights();
		if (aiMode) void this.pane.syncAiPendingFlag();
		new Notice(`${annotationMode(this.plugin.settings, modeId).label} saved`);
		// The initial AI call for AI-bearing modes is fired by `onGlossSubmit`
		// once the Conversations card is open, so the first turn streams into the
		// live log just like every follow-up turn.
	}

	/** Parse the companion doc on book load so prior-session highlights are
	 *  re-rendered in the reader. Missing file = empty list (silent). */
	private async loadSavedHighlights(): Promise<void> {
		this.savedHighlights = [];
		try {
			const file = this.getCompanionDoc();
			if (!file) return;
			const content = await this.app.vault.cachedRead(file);
			this.savedHighlights = parseSavedHighlights(content);
		} catch (err) {
			console.error("[ThirdMindReader] loadSavedHighlights failed", err);
		} finally {
			// Companion-doc existence is now resolved for this book — sync the
			// note button (it may not exist yet for a never-annotated book).
			this.pane.refreshCompanionDocButton();
		}
	}

	// ─── Bookmarks ───────────────────────────────────────────────────────────
	/** Opening text of the anchored paragraph, stored as the callout's quote.
	 *  Long enough to recognise the passage in the Annotations list, short
	 *  enough not to dump a paragraph into the companion doc. */
	private static readonly BOOKMARK_QUOTE_LEN = 180;

	/** The paragraph the current spread opens on — what a bookmark anchors to.
	 *
	 *  The inverse of `scrollToTarget`, which turns an element into a spread
	 *  index the same way. One pass handles both cases: a paragraph spanning two
	 *  spreads reports the union of its fragments, so its `left` sits on the
	 *  *earlier* one, and a page made entirely of such a tail would match
	 *  nothing. Keeping the last paragraph at or before the current spread lands
	 *  on the one the page's first line actually belongs to either way. */
	private firstParaIdOnSpread(): string | null {
		const pageOf = this.readPages();
		if (!this.contentNode || !pageOf) return null;
		let fallback: string | null = null;
		for (const el of Array.from(this.contentNode.querySelectorAll<HTMLElement>("[data-para-id]"))) {
			const spread = pageOf(el.getBoundingClientRect());
			// Document order means offsets only increase — nothing later can match.
			if (spread > this.currentSpread) break;
			if (spread === this.currentSpread) return el.dataset.paraId ?? null;
			fallback = el.dataset.paraId ?? fallback;
		}
		return fallback;
	}

	/** The current page as a place in the text, or null when the page carries no
	 *  paragraph text of its own (an image or heading-only page). */
	private positionAnchorOnSpread(): PositionAnchor | null {
		const para = this.firstParaIdOnSpread();
		const entry = para ? this.offsetMap.get(para) : null;
		if (!para || !entry) return null;
		const len = this.offsetMap.charLength(para);
		const onPage = (c: number) => (this.spreadOfChar(para, c, len) ?? -1) >= this.currentSpread;
		if (len === 0 || !onPage(len - 1)) return null;
		let lo = 0;
		let hi = len - 1;
		while (lo < hi) {
			const mid = (lo + hi) >> 1;
			if (onPage(mid)) hi = mid;
			else lo = mid + 1;
		}
		const prefix = entry.text.replace(/\s+/g, " ").trim().slice(0, ANCHOR_PREFIX_LEN);
		return { para, prefix, char: lo };
	}

	/** Measures `char..end` rather than the one character, which can be a
	 *  zero-width space at a line end. */
	private spreadOfChar(paraId: string, char: number, end: number): number | null {
		const rect = this.rectsForCharRange(paraId, char, end)[0];
		return rect ? this.readPages()?.(rect) ?? null : null;
	}

	/** False when the paragraph can't be found, leaving the caller to fall back
	 *  to the stored page number. */
	private async mountAtAnchor(anchor: PositionAnchor): Promise<boolean> {
		const spine = /^s(\d+)-/.exec(anchor.para);
		if (!spine || !(await this.mountSpine(parseInt(spine[1], 10), false))) return false;
		const para = this.offsetMap.findParaIdByPrefix(anchor.prefix, anchor.para);
		const entry = para ? this.offsetMap.get(para) : null;
		if (!para || !entry || !this.contentNode?.contains(entry.element)) return false;
		const len = this.offsetMap.charLength(para);
		return this.land(() => this.rectsForCharRange(para, Math.min(anchor.char, Math.max(0, len - 1)), len)[0], false);
	}

	/** Every spread an element's rendered fragments land on — two, for a
	 *  paragraph that splits across the column boundary.
	 *
	 *  `getBoundingClientRect` cannot answer this: it returns the *union* of the
	 *  fragments, so its `left` is always the earlier spread. Exact only while
	 *  `break-inside: avoid-column` keeps paragraphs atomic — once they may
	 *  fragment, a page made entirely of continuation text anchors its bookmark
	 *  to the page before it, and no tap on that page can clear it.
	 *
	 *  Range rects are per line box, so this sees each fragment separately. */
	private spreadsForElement(el: HTMLElement, pageOf: PageOf): Set<number> {
		const spreads = new Set<number>();
		const range = document.createRange();
		range.selectNodeContents(el);
		for (const rect of Array.from(range.getClientRects())) {
			if (rect.width <= 0 && rect.height <= 0) continue;
			spreads.add(pageOf(rect));
		}
		// Nothing rendered (empty paragraph, or an element the range can't
		// measure) — fall back to the union so it still maps somewhere rather
		// than dropping out of bookmark detection entirely.
		if (spreads.size === 0) {
			spreads.add(pageOf(el.getBoundingClientRect()));
		}
		return spreads;
	}

	/** Index of a bookmark whose paragraph is visible on the current spread, or
	 *  -1. Deliberately "visible on", not "anchors the page": it is what lights
	 *  the button up when you arrive at a bookmarked page from either
	 *  direction, and what stops a page collecting a second bookmark when a
	 *  reflow moves which paragraph opens it. */
	private bookmarkIndexOnSpread(): number {
		const pageOf = this.readPages();
		if (!this.contentNode || !pageOf) return -1;
		for (let idx = 0; idx < this.savedHighlights.length; idx++) {
			const saved = this.savedHighlights[idx];
			if (saved.mode !== BOOKMARK_MODE.id) continue;
			const resolvedId = saved.prefix
				? this.offsetMap.findParaIdByPrefix(saved.prefix, saved.paraIdHint)
				: saved.paraIdHint;
			if (!resolvedId) continue;
			const entry = this.offsetMap.get(resolvedId);
			// The offsetMap holds adjacent units too, so presence isn't presence
			// on screen — same check the overlay painter makes.
			if (!entry || !this.contentNode.contains(entry.element)) continue;
			if (this.spreadsForElement(entry.element, pageOf).has(this.currentSpread)) return idx;
		}
		return -1;
	}

	/** Sync the chrome button with whether this page carries a bookmark. Driven
	 *  from `renderSavedHighlights`, which already runs after every mount and
	 *  every persist — the two things that can change the answer. */
	private updateBookmarkButton(): void {
		const marked = this.bookmarkIndexOnSpread() !== -1;
		// Set before the early return: on a phone the caption carries this state
		// with the chrome down, when the button itself is not on screen.
		this.spreadBookmarked = marked;
		const el = this.bookmarkToggleEl;
		if (!el) return;
		el.toggleClass("tmr-bookmark-active", marked);
		el.ariaLabel = marked ? "Remove bookmark" : "Bookmark this page";
	}

	/** Set or clear a bookmark on the current page. */
	async toggleBookmark(): Promise<void> {
		if (!this.book) return;
		const existing = this.bookmarkIndexOnSpread();
		if (existing !== -1) {
			// No confirmation: the same button that made it unmakes it.
			await this.pane.deleteHighlightAt(existing, false);
			this.updateBookmarkButton();
			this.renderMobilePages();
			return;
		}

		const paraId = this.firstParaIdOnSpread();
		if (!paraId) {
			new Notice("Third Mind Reader: nothing on this page to bookmark");
			return;
		}
		const createdAt = Date.now();
		const built = this.buildBookmarkCallout(paraId, createdAt);
		if (!built) return;

		const file = await this.ensureCompanionDoc();
		if (!file) return;
		await fileCallout(this.app, file, built.callout, this.noteSectionForPara(paraId));

		// Synthesise the in-memory record so the pane and the button update
		// without a re-parse. -1 offsets are the rangeless marker.
		this.savedHighlights.push({
			mode: BOOKMARK_MODE.id,
			paraIdHint: paraId,
			startChar: -1,
			endChar: -1,
			prefix: built.prefix,
			createdAt,
			userText: "",
			quote: built.quote,
			turns: [],
			aiState: "complete",
		});
		this.renderSavedHighlights();
		// The caption only redraws on navigation otherwise, and setting a
		// bookmark is the one thing that changes it while standing still.
		this.renderMobilePages();
		this.pane.renderActivePane();
		// No Notice: the button's active state (and the phone caption's glyph)
		// already say it happened, and on a phone the toast lands over the
		// toolbar it is reporting on.
	}

	/** The callout for a bookmark: an anchor with no `chars:` field, and the
	 *  anchored paragraph's opening as the quote. Nothing was selected, so that
	 *  quote is context rather than a quotation — but it is the only thing that
	 *  identifies the page in the Annotations list, and it keeps the companion
	 *  doc readable on its own. */
	private buildBookmarkCallout(
		paraId: string,
		createdAt: number,
	): { callout: string; prefix: string; quote: string } | null {
		const match = /^s(\d+)-p(\d+)$/.exec(paraId);
		if (!match) return null;
		const spineIdx = parseInt(match[1], 10);
		const paraIdx = parseInt(match[2], 10);
		const sectionLabel = this.sections[this.sectionIndexBySpine[spineIdx] ?? 0]?.label ?? "";
		const entry = this.offsetMap.get(paraId);
		const text = entry ? entry.text.replace(/\s+/g, " ").trim() : "";
		const prefix = text.slice(0, ANCHOR_PREFIX_LEN);
		const max = ReaderView.BOOKMARK_QUOTE_LEN;
		const quote = text.length > max ? text.slice(0, max).trimEnd() + "…" : text;
		const anchor =
			`<!-- tmr-anchor spine:${spineIdx} para:${paraId} ` +
			`prefix:"${encodeURIComponent(prefix)}" at:${createdAt} -->`;
		return {
			callout: buildCallout({
				modeId: BOOKMARK_MODE.id,
				header: calloutHeader(quote, sectionLabel, `¶${paraIdx}`),
				anchor,
				quote,
				userText: "",
				expanded: this.plugin.settings.annotationsExpanded,
			}),
			prefix,
			quote,
		};
	}

	/** Re-read the companion doc and repaint everything that renders from it.
	 *  Used after the queue processor rewrites callouts underneath a book that
	 *  is already open. */
	async reloadAnnotations(): Promise<void> {
		await this.loadSavedHighlights();
		this.renderSavedHighlights();
		this.pane.renderActivePane();
	}

	/** Answer any exchanges this book's companion doc has queued (Mobile spec,
	 *  Tier 1 — "auto on book open").
	 *
	 *  Fires after the companion parse, which has already resolved `aiState`, so
	 *  the check costs nothing when there is nothing queued — the overwhelmingly
	 *  common case. Silent by design: no provider, no queue, or a failure all
	 *  leave the reader exactly as it was, and a failed exchange keeps its error
	 *  marker for the pane to show. The palette command is the loud path. */
	private async processQueuedExchanges(): Promise<void> {
		if (Platform.isMobile) return;
		if (!this.savedHighlights.some((h) => h.aiState === "pending")) return;
		const file = this.getCompanionDoc();
		const provider = activeProvider(this.plugin.settings);
		if (!file || !provider) return;
		this.queuedExchangesRunning = true;
		try {
			const res = await processPendingInFile(this.app, file, this.plugin.settings, provider);
			if (res.resolved || res.failed) await this.reloadAnnotations();
		} catch (err) {
			console.error("[ThirdMindReader] processQueuedExchanges failed", err);
		} finally {
			this.queuedExchangesRunning = false;
		}
	}

	// ─── REGION: Highlights & Annotations ───────────────────────────────────
	/** Paint all saved highlights that land inside the currently-mounted unit.
	 *  Called after every mount (DOM gets wiped by `contentNode.empty()`, so we
	 *  rebuild the overlay from scratch) and after a successful persist. */
	/** The highlight's own client rects — one per line box — in the live DOM.
	 *  Empty when it has no geometry to speak of: a bookmark (anchored to a
	 *  paragraph, selecting nothing), a legacy anchor with -1 char offsets, or a
	 *  selection whose end paragraph isn't in this unit.
	 *
	 *  Shared by the overlay painter and the pane's jump so "where is this
	 *  highlight" has exactly one answer. The *paragraph* element can't serve:
	 *  its bounding rect is the union of its fragments, so a highlight in a
	 *  paragraph's tail would land one page early. */
	private savedHighlightRects(saved: SavedHighlight, resolvedId: string): DOMRect[] {
		if (saved.mode === BOOKMARK_MODE.id) return [];
		if (saved.startChar < 0 || saved.endChar < 0) return [];
		const entry = this.offsetMap.get(resolvedId);
		if (!entry || !this.contentNode?.contains(entry.element)) return [];
		// Cross-paragraph selections need their end paragraph in this unit too;
		// a cross-unit one has nothing to measure.
		const endParaId = saved.endParaIdHint;
		if (endParaId && endParaId !== resolvedId) {
			const endEntry = this.offsetMap.get(endParaId);
			if (!endEntry || !this.contentNode.contains(endEntry.element)) return [];
		}
		return this.rectsForCharRange(resolvedId, saved.startChar, saved.endChar, endParaId);
	}

	/** Client rects — one per line box — for a character range in a paragraph.
	 *  The single place the offset model becomes geometry: the saved-highlight
	 *  overlay, the search-match flash and both jumps read it, so "where is this
	 *  text on screen" has one answer rather than three copies that can drift. */
	private rectsForCharRange(paraId: string, start: number, end: number, endParaId?: string): DOMRect[] {
		const cursorRange = this.offsetMap.charRangeToCursorRange(paraId, start, end, endParaId);
		if (!cursorRange) return [];
		const rects: DOMRect[] = [];
		for (const range of this.offsetMap.cursorsToRanges(cursorRange)) {
			rects.push(...textRects(range));
		}
		return rects;
	}

	private renderSavedHighlights(): void {
		// Runs on every unit mount + after each annotation submit, so it's the
		// natural place to refresh the note button once the first save creates
		// the companion doc.
		this.pane.refreshCompanionDocButton();
		if (!this.contentNode) return;
		// Covers the persist case — a bookmark added or removed without any
		// navigation. Page turns are handled by `updateProgress`, which is the
		// one thing that runs on a spread change *within* a mounted unit; this
		// method does not (the overlay rides the translateX transform, so it
		// has nothing to repaint until the unit changes).
		this.updateBookmarkButton();
		this.contentNode.querySelectorAll(".tmr-saved-highlight-overlay").forEach((n) => n.remove());
		if (this.savedHighlights.length === 0) return;

		const overlay = createDiv();
		overlay.className = "tmr-saved-highlight-overlay";
		const contentRect = this.contentNode.getBoundingClientRect();

		for (let idx = 0; idx < this.savedHighlights.length; idx++) {
			const saved = this.savedHighlights[idx];
			// Bookmarks anchor to a paragraph but select no text, so there is
			// nothing to paint. Explicit rather than relying on the -1 char
			// offsets to fall through — that path happens to no-op today, and
			// a stray rect is exactly the kind of bug that ships silently.
			if (saved.mode === BOOKMARK_MODE.id) continue;
			// Resolve paraId via prefix — recovers from paragraph-index drift
			// if the source epub's paragraph count shifts (split/merge). Falls
			// back to the hint when no prefix is stored (legacy anchors).
			const resolvedId = saved.prefix
				? this.offsetMap.findParaIdByPrefix(saved.prefix, saved.paraIdHint)
				: saved.paraIdHint;
			if (!resolvedId) continue;
			const entry = this.offsetMap.get(resolvedId);
			// Only render if the paragraph lives in the *current* unit's DOM —
			// prepareUnit populates paraIds for adjacent units too, so presence in
			// the offsetMap alone doesn't mean the paragraph is on screen.
			if (!entry || !this.contentNode.contains(entry.element)) continue;

			for (const r of this.savedHighlightRects(saved, resolvedId)) {
				const rectEl = createDiv();
				rectEl.className = "tmr-saved-highlight-rect";
				if (idx === this.pane.activeConversationIdx) {
					rectEl.classList.add("tmr-saved-highlight-rect-active");
				}
				rectEl.dataset.mode = saved.mode;
				rectEl.dataset.highlightIdx = String(idx);
				rectEl.style.left = `${r.left - contentRect.left}px`;
				rectEl.style.top = `${r.top - contentRect.top}px`;
				rectEl.style.width = `${r.width}px`;
				rectEl.style.height = `${r.height}px`;
				overlay.appendChild(rectEl);
			}
		}
		this.contentNode.appendChild(overlay);
	}

	/** Hit-test the pointer against rendered highlight rects. On enter, surface
	 *  a body-scoped preview with the annotation's user text; on exit, hide it.
	 *  The shared preview tracks its own index so the DOM isn't rebuilt as the
	 *  pointer moves across rects belonging to the same highlight. */
	private handleAnnotationHover(e: MouseEvent): void {
		// Footnote refs, citations and links summon their own floater via the
		// spread's mouseover handler — give that one priority instead of
		// stacking the annotation preview beneath it (both fire when the ref
		// sits inside a saved highlight's rect).
		const hoverEl = e.target instanceof Element ? e.target : null;
		const overlay = this.contentNode?.querySelector(".tmr-saved-highlight-overlay");
		if (
			hoverEl?.closest(".tmr-citation, a[href], [data-rid]") ||
			!overlay ||
			this.savedHighlights.length === 0
		) {
			this.hideAnnotationPreview();
			return;
		}

		const matchedIdx = hitTestHighlightRects(overlay, e.clientX, e.clientY);
		const saved = matchedIdx === -1 ? null : this.savedHighlights[matchedIdx];
		if (!saved) {
			this.hideAnnotationPreview();
			return;
		}
		this.annotationPreview.showFor(matchedIdx, saved, e.clientX, e.clientY);
	}

	/** Hit-test the click against rendered highlight rects. If the pointer
	 *  lands on a rect for an AI-bearing highlight, open the Conversations
	 *  tab and expand its card; returns true so the caller can stop other
	 *  handlers (anchor navigation etc.) from firing. Non-AI highlights and
	 *  empty hits return false. */
	private handleHighlightClick(e: MouseEvent): boolean {
		if (!this.contentNode || this.savedHighlights.length === 0) return false;
		const overlay = this.contentNode.querySelector(".tmr-saved-highlight-overlay");
		if (!overlay) return false;

		const matchedIdx = hitTestHighlightRects(overlay, e.clientX, e.clientY);
		if (matchedIdx === -1) return false;

		const saved = this.savedHighlights[matchedIdx];
		if (!saved) return false;

		// Touch has no hover, so the preview desktop gets for free needs a tap of
		// its own — and that tap is the whole interaction here. Opening the
		// Conversations pane straight from the first tap would hijack the read
		// every time a thumb landed on an old highlight, so the pane is behind a
		// second tap *on the preview*. Emphasise highlights, which have no click
		// behaviour at all on desktop, get the preview too: it's the only way to
		// read their note on a phone.
		if (Platform.isMobile) {
			this.annotationPreview.showFor(matchedIdx, saved, e.clientX, e.clientY);
			return true;
		}

		if (saved.mode === "emphasise" && !saved.userText.trim()) {
			this.beginAddNote(matchedIdx, new DOMRect(e.clientX, e.clientY, 0, 0));
			return true;
		}

		return this.openConversationForHighlight(matchedIdx, saved);
	}

	/** Second half of the touch two-step: the reader tapped the preview itself.
	 *  The preview is body-scoped, so this is reached from a document listener
	 *  rather than the spread's own click handler. */
	private openConversationFromPreview(): void {
		const idx = this.annotationPreview.hoveredIdx;
		const saved = idx === -1 ? null : this.savedHighlights[idx];
		this.hideAnnotationPreview();
		if (saved) this.openConversationForHighlight(idx, saved);
	}

	/** Raise the Conversations tab on a saved highlight, if it has anything to
	 *  show. False means "nothing to open" — a plain Emphasise, or a bare-flagged
	 *  callout the pane is currently filtering out (Exclaim/Enquiry with no prompt
	 *  and no AI turn only list when that quick-setting is on, so expanding one
	 *  would scroll to a card that isn't there). */
	private openConversationForHighlight(idx: number, saved: SavedHighlight): boolean {
		if (!isAiMode(saved.mode)) return false;
		if (this.pane.isBareFlagged(saved) && !this.plugin.settings.showBareFlaggedConversations) {
			return false;
		}
		if (!this.pane.isOpen) this.pane.toggle();
		this.pane.setTab("conversations");
		this.pane.openConversation(idx);
		return true;
	}

	private hideAnnotationPreview(): void {
		if (this.annotationPreview.hoveredIdx === -1) return;
		this.annotationPreview.hide();
	}

	/** Note input for a note-less Emphasise highlight: a desktop click on it, or
	 *  the touch preview's "+ Add a note". `editingNoteIdx` is what routes the
	 *  submit to that highlight instead of to a live selection. */
	private beginAddNote(idx: number, fallback?: DOMRect): void {
		if (!this.savedHighlights[idx]) return;
		// A click can arrive with no preview raised, whose rect then measures zero.
		const anchor = this.annotationPreview.anchorRect;
		const rect = anchor.width || !fallback ? anchor : fallback;
		this.annotationPreview.hide();
		this.editingNoteIdx = idx;
		this.glossSurface.openInput("emphasise", rect, true);
	}

	capitalBook(): { path: string; title: string } | null {
		return this.currentFile && this.book ? { path: this.currentFile.path, title: this.companionDocTitle() } : null;
	}

	private companionDocTitle(): string {
		return this.book?.title || this.currentFile?.basename || "Book";
	}

	private getCompanionDoc(): TFile | null {
		return this.currentFile ? findCompanionDoc(this.currentFile, this.companionDocTitle()) : null;
	}

	private async ensureCompanionDoc(): Promise<TFile | null> {
		return this.currentFile ? ensureCompanionDoc(this.app, this.currentFile, this.companionDocTitle()) : null;
	}

	private noteSectionForPara(paraId: string): NoteSection | null {
		const spine = /^s(\d+)-/.exec(paraId);
		return spine ? this.noteSectionForSpine(parseInt(spine[1], 10)) : null;
	}

	private noteSectionForSpine(spine: number): NoteSection | null {
		return spineNoteSection(this.sections, spine);
	}

	async organiseCompanionDoc(): Promise<void> {
		const rewritten = await this.pane.organiseCompanionDoc((key) => this.noteSectionForSpine(key[0]));
		if (rewritten) await this.reloadAnnotations();
	}

	async reloadReorganisedNote(): Promise<void> {
		this.pane.closeOpenConversation();
		await this.reloadAnnotations();
	}

	hasCompanionDoc(): boolean {
		return this.getCompanionDoc() !== null;
	}

	private buildCallout(
		modeId: string,
		userText: string,
		quote: string,
		highlight: CursorRange,
		createdAt: number,
	): string {
		const match = /^s(\d+)-p(\d+)$/.exec(highlight.paraId);
		const spineIdx = match ? parseInt(match[1], 10) : 0;
		const paraIdx = match ? parseInt(match[2], 10) : 0;
		const sectionIdx = this.sectionIndexBySpine[spineIdx] ?? 0;
		const sectionLabel = this.sections[sectionIdx]?.label ?? "";

		const header = calloutHeader(quote, sectionLabel, `¶${paraIdx}`);

		// CFI-style anchor: absolute char offsets within the paragraph's text
		// (segment-agnostic) + a URL-encoded text prefix for drift recovery.
		// Legacy cursor fields dropped — parser still handles old format.
		const chars = this.offsetMap.cursorRangeToChars(highlight);
		const entry = this.offsetMap.get(highlight.paraId);
		const prefixRaw = entry ? entry.text.replace(/\s+/g, " ").trim().slice(0, ANCHOR_PREFIX_LEN) : "";
		const prefix = encodeURIComponent(prefixRaw);
		let anchor: string;
		if (!chars) {
			anchor = `<!-- tmr-anchor spine:${spineIdx} para:${highlight.paraId} prefix:"${prefix}" at:${createdAt} -->`;
		} else if (highlight.endParaId) {
			// Cross-paragraph: endChars holds the end offset within endParaId.
			// chars:S,-1 is a sentinel so old plugin versions skip this anchor cleanly.
			anchor =
				`<!-- tmr-anchor spine:${spineIdx} para:${highlight.paraId} ` +
				`chars:${chars.startChar},-1 endPara:"${highlight.endParaId}" ` +
				`endChars:${chars.endChar} prefix:"${prefix}" at:${createdAt} -->`;
		} else {
			anchor =
				`<!-- tmr-anchor spine:${spineIdx} para:${highlight.paraId} ` +
				`chars:${chars.startChar},${chars.endChar} prefix:"${prefix}" at:${createdAt} -->`;
		}

		return buildCallout({ modeId, header, anchor, quote, userText, expanded: this.plugin.settings.annotationsExpanded });
	}

	private renderHighlightOverlay(cursorRange: CursorRange): void {
		if (!this.contentNode) return;
		const ranges = this.offsetMap.cursorsToRanges(cursorRange);
		if (ranges.length === 0) return;

		const overlay = createDiv();
		overlay.className = "tmr-highlight-overlay";
		const contentRect = this.contentNode.getBoundingClientRect();
		for (const range of ranges) {
			for (const r of textRects(range)) {
				const rectEl = createDiv();
				rectEl.className = "tmr-highlight-rect";
				rectEl.style.left = `${r.left - contentRect.left}px`;
				rectEl.style.top = `${r.top - contentRect.top}px`;
				rectEl.style.width = `${r.width}px`;
				rectEl.style.height = `${r.height}px`;
				overlay.appendChild(rectEl);
			}
		}
		this.contentNode.appendChild(overlay);
		this.highlightOverlayEl = overlay;
	}

	private clearHighlightOverlay(): void {
		this.highlightOverlayEl?.remove();
		this.highlightOverlayEl = null;
		this.activeHighlight = null;
	}

	private dismissGloss(): void {
		this.glossSurface.hide();
		this.editingNoteIdx = null;
		this.activeSelectionText = null;
		this.activeSelectionRect = null;
		// Tear down any armed extend (Escape-cancel, outside-click, or a unit
		// boundary all route here).
		this.isExtending = false;
		this.extendAnchor = null;
		this.hideExtendHint();
		this.clearHighlightOverlay();
		window.getSelection()?.removeAllRanges();
		this.syncScrim();
		this.pageSettler?.refresh();
	}

	// ── Footnote / cross-reference tooltip ─────────────────────────────────────

	private ensureTooltipNode(): HTMLElement {
		if (this.tooltipEl) return this.tooltipEl;
		const el = document.body.createDiv({ cls: "tmr-tooltip tmr-hidden" });
		this.tooltipEl = el;
		applyGlossTheme(el, this.plugin.settings);
		return el;
	}

	private showTooltip(target: Element, e: MouseEvent): void {
		// Calibre-style epubs use empty <a id="..."> bookmarks before content — step forward
		let el: Element = target;
		if (!el.textContent?.trim()) {
			let sib = el.nextElementSibling;
			while (sib && !sib.textContent?.trim()) sib = sib.nextElementSibling;
			if (sib) el = sib;
		}
		const img = el.querySelector("img");
		if (img) {
			const caption = el.querySelector("figcaption, .caption, p");
			this.renderTooltip(
				{
					kind: "image",
					imageHref: img.getAttribute(IMAGE_ATTR) ?? undefined,
					caption: caption?.textContent?.trim() || undefined,
				},
				e,
			);
		} else {
			const text = (el.textContent ?? "").trim().replace(/^\d+[.)]\s*/, "");
			if (!text) return;
			this.renderTooltip(this.buildInlineTextPreview(text), e);
		}
	}

	private showTooltipPreview(preview: EpubLinkPreview, e: MouseEvent): void {
		this.renderTooltip(preview, e);
	}

	private renderTooltip(preview: EpubLinkPreview, e: MouseEvent): void {
		const tooltip = this.ensureTooltipNode();
		tooltip.empty();
		if (preview.kind === "image" && preview.imageHref && this.book) {
			const img = tooltip.createEl("img", { attr: { [IMAGE_ATTR]: preview.imageHref } });
			void imageUrl(this.book, preview.imageHref).then((url) => {
				if (url) img.src = url;
			});
			if (preview.caption?.trim()) {
				tooltip.createEl("p", { cls: "tmr-tooltip-caption", text: preview.caption.trim() });
			}
		} else {
			tooltip.createEl("p", {
				cls: "tmr-tooltip-text",
				text: (preview.text ?? "").trim(),
			});
		}

		tooltip.setCssProps({ left: "0px", top: "0px", visibility: "hidden" });
		tooltip.removeClass("tmr-hidden");

		const rect = tooltip.getBoundingClientRect();
		const safe = getSafeViewport();
		const maxLeft = Math.max(safe.left + ReaderView.TOOLTIP_MARGIN, safe.right - rect.width - ReaderView.TOOLTIP_MARGIN);
		const x = Math.max(
			safe.left + ReaderView.TOOLTIP_MARGIN,
			Math.min(e.clientX + ReaderView.TOOLTIP_OFFSET_X, maxLeft),
		);
		const preferredBelow = e.clientY + ReaderView.TOOLTIP_OFFSET_Y;
		const preferredAbove = e.clientY - rect.height - 12;
		const y = preferredBelow + rect.height <= safe.bottom - ReaderView.TOOLTIP_MARGIN
			? preferredBelow
			: Math.max(
				safe.top + ReaderView.TOOLTIP_MARGIN,
				Math.min(preferredAbove, safe.bottom - rect.height - ReaderView.TOOLTIP_MARGIN),
			);
		tooltip.setCssProps({ left: `${x}px`, top: `${y}px`, visibility: "" });
	}

	private hideTooltip(): void {
		// Cleared here rather than only where the two-step ends, so the "a floater
		// is up" flag can never outlive the floater. Any other route that puts the
		// tooltip away — navigation, the pane's own citation dismissal, a pointer
		// leaving — would otherwise strand it set, and a stranded flag makes every
		// subsequent tap bail out of `handleReaderTap` for the rest of the session.
		this.referenceTapEl = null;
		if (!this.tooltipEl) return;
		this.tooltipEl.setCssProps({ visibility: "" });
		this.tooltipEl.addClass("tmr-hidden");
	}

	private buildInlineTextPreview(text: string): EpubLinkPreview {
		const trimmed = text.trim();
		if (trimmed.length <= ReaderView.TOOLTIP_MAX_CHARS) {
			return { kind: "text", text: trimmed };
		}
		return {
			kind: "text",
			text: trimmed.slice(0, ReaderView.TOOLTIP_MAX_CHARS).trimEnd() + "…",
		};
	}

	// ─── REGION: Progress & Position ─────────────────────────────────────────
	private buildProgressSegments(): void {
		if (!this.progressBarEl) return;
		this.progressBarEl.querySelectorAll(".tmr-progress-segment").forEach((el) => el.remove());
		const backBtn = this.progressBarEl.querySelector(".tmr-progress-back");
		for (let i = 0; i < this.sections.length; i++) {
			const seg = createDiv({ cls: "tmr-progress-segment" });
			seg.dataset.section = String(i);
			seg.dataset.label = this.sections[i].label;
			seg.style.flexGrow = String(this.countsReady ? this.sectionSpreadCounts[i] ?? 1 : this.sourceShare(i));
			seg.createDiv({ cls: "tmr-progress-segment-fill" });
			this.progressBarEl.insertBefore(seg, backBtn);
		}
	}

	/** Stands in for a chapter's page count in the bar, which only needs proportions. */
	private sourceShare(sectionIdx: number): number {
		const { startSpine, endSpine } = this.sections[sectionIdx];
		const files = this.book?.spine.slice(startSpine, endSpine + 1) ?? [];
		return Math.max(1, files.reduce((sum, file) => sum + (file.size ?? 0), 0) / 1500);
	}

	private updateProgress(): void {
		if (!this.book) return;
		// "Is this page bookmarked" is a per-spread answer, and this is the only
		// method that runs on every spread change — `goToSpread` calls it after
		// each turn, and mounting calls it too. Hanging the button off the
		// overlay repaint instead left the state stale until the unit changed,
		// which looked like it fixing itself at a chapter boundary.
		this.updateBookmarkButton();
		const globalSpread = this.getGlobalSpread();
		const total = Math.max(1, this.totalSpreads);

		const currentSectionIdx = this.getCurrentSectionIndex();
		const sectionStart = this.sectionStartSpreads[currentSectionIdx] ?? 0;
		const sectionCount = this.sectionSpreadCounts[currentSectionIdx] ?? 1;
		const localSpread = globalSpread - sectionStart;
		const localPage = Math.max(1, localSpread + 1);
		this.bookPage = this.currentBookPage(globalSpread);
		this.globalPageEl?.setText(this.bookPageText("margin"));
		// The phone toolbar's resting label (Mobile/Default). Rides updateProgress
		// because that already runs on every navigation, and the section index it
		// just resolved is exactly what the label needs.
		this.toolbarChapterEl?.setText(this.sections[currentSectionIdx]?.label ?? "");

		// Phone bar: chapter-scoped, so it renders the same localPage/sectionCount
		// the footer counter already derived — a render variant, not new modelling.
		this.mobileLocalPage = localPage;
		this.mobilePagesLeft = Math.max(0, sectionCount - localPage);
		this.chapterMinutes = this.minutesLeft(currentSectionIdx, globalSpread + 1, total);
		this.renderChapterCounter(localPage, sectionCount);
		if (this.mobileFillEl) {
			this.mobileFillEl.style.width = `${(localPage / Math.max(1, sectionCount)) * 100}%`;
			this.mobileFillEl.toggleClass("tmr-mobile-progress-full", localPage >= sectionCount);
		}
		this.renderMobilePages();
		this.layoutMobileProgress();
		this.syncNavbarFill();

		this.contentEl.querySelectorAll(".tmr-progress-segment").forEach((seg) => {
			const sectionIdx = parseInt((seg as HTMLElement).dataset.section ?? "0", 10);
			const fill = seg.querySelector<HTMLElement>(".tmr-progress-segment-fill");
			if (!fill) return;
			const start = this.sectionStartSpreads[sectionIdx] ?? 0;
			const count = this.sectionSpreadCounts[sectionIdx] ?? 1;
			const end = start + count - 1;
			if (globalSpread > end) {
				fill.setCssProps({ width: "100%" });
				seg.addClass("tmr-progress-complete");
				seg.removeClass("tmr-progress-current");
			} else if (globalSpread >= start) {
				const local = globalSpread - start;
				fill.setCssProps({ width: `${((local + 1) / count) * 100}%` });
				seg.removeClass("tmr-progress-complete");
				seg.addClass("tmr-progress-current");
			} else {
				fill.setCssProps({ width: "0%" });
				seg.removeClass("tmr-progress-complete");
				seg.removeClass("tmr-progress-current");
			}
		});
		this.updateBackMarker();
	}

	private onProgressMouseDown(e: MouseEvent): void {
		// Display-only on touch. The bar is a 16px strip, so every scrub would
		// start with a mis-seek, and the mobile design demotes whole-book jumping
		// anyway — a phone reader wants to know how much of the *chapter* is left,
		// not to navigate by it. The back pill inside the bar is a real button and
		// keeps working; only the seek gesture is withheld.
		if (Platform.isMobile) return;
		if ((e.target as Element).closest(".tmr-progress-back, .tmr-progress-back-marker")) return;
		if (!this.book) return;
		this.isDraggingProgress = true;
		void this.seekToProgressPosition(e);
	}

	private onProgressMouseMove(e: MouseEvent): void {
		// The tooltip it drives is a hover affordance, and touch synthesises
		// mousemove on tap — so without this a tap near the footer would park a
		// tooltip on screen with no pointer to move away and dismiss it.
		if (Platform.isMobile) return;
		this.pendingProgressMouseEvent = e;
		if (this.progressTooltipRaf !== null) return;
		this.progressTooltipRaf = window.requestAnimationFrame(() => {
			this.progressTooltipRaf = null;
			const ev = this.pendingProgressMouseEvent;
			this.pendingProgressMouseEvent = null;
			if (!ev) return;
			this.showProgressTooltip(ev);
			if (this.isDraggingProgress) void this.seekToProgressPosition(ev);
		});
	}

	private showProgressTooltip(e: MouseEvent): void {
		if (!this.progressBarEl || !this.progressTipEl) return;
		const seg = (e.target as Element).closest<HTMLElement>(".tmr-progress-segment");
		if (!seg) {
			this.progressTipEl.addClass("tmr-hidden");
			return;
		}
		const label = seg.dataset.label ?? "";
		if (!label) {
			this.progressTipEl.addClass("tmr-hidden");
			return;
		}
		this.progressTipEl.setText(label);
		this.progressTipEl.removeClass("tmr-hidden");
		const barRect = this.progressBarEl.getBoundingClientRect();
		const x = e.clientX - barRect.left;
		const tipWidth = this.progressTipEl.offsetWidth;
		this.progressTipEl.style.left = `${Math.max(0, Math.min(x - tipWidth / 2, barRect.width - tipWidth))}px`;
	}

	private async seekToProgressPosition(e: MouseEvent): Promise<void> {
		if (!this.progressBarEl || !this.book) return;
		const seg = (e.target as Element).closest<HTMLElement>(".tmr-progress-segment");
		const barRect = this.progressBarEl.getBoundingClientRect();
		let targetSectionIdx = 0;
		let sectionFraction = 0;

		if (seg) {
			targetSectionIdx = parseInt(seg.dataset.section ?? "0", 10);
			const segRect = seg.getBoundingClientRect();
			sectionFraction = Math.max(0, Math.min(1, (e.clientX - segRect.left) / Math.max(1, segRect.width)));
		} else {
			const fraction = Math.max(0, Math.min(1, (e.clientX - barRect.left) / Math.max(1, barRect.width)));
			const scaled = fraction * this.sections.length;
			targetSectionIdx = Math.min(Math.floor(scaled), this.sections.length - 1);
			sectionFraction = Math.max(0, Math.min(1, scaled - targetSectionIdx));
		}

		const section = this.sections[targetSectionIdx];
		if (!section) return;
		await this.mountSection(targetSectionIdx, true, (pages) => Math.min(Math.floor(sectionFraction * pages), pages - 1));
	}

	private savePosition(): void {
		this.previousPosition = { unitIndex: this.currentUnitIndex, spread: this.currentSpread };
		// A fresh jump supersedes any prior anchor: re-arm the pill at the new
		// return point and restart the commit count.
		this.turnsSinceAnchor = 0;
	}

	/** Current reading fraction (0..1) from the global spread index, for the
	 *  Library card progress bar. A single-spread book reports 1 (fully visible);
	 *  0 means the first spread of a multi-spread book, which the Library labels
	 *  "Unread". */
	private getProgressFraction(): number {
		if (this.totalSpreads <= 1) return 1;
		return Math.max(0, Math.min(1, this.getGlobalSpread() / (this.totalSpreads - 1)));
	}

	/** Persist the live reading position for `path`, merging onto any existing
	 *  entry so sibling fields (the right-rail `pane` choice) survive — the old
	 *  bare-object assignment silently dropped them. Caches `pct` for the Library. */
	private writeBookPosition(path: string, anchor: PositionAnchor | null): void {
		// A pass racing a rebuild (or a view torn down mid-load) can hold
		// transient garbage — never persist it.
		if (!Number.isFinite(this.currentUnitIndex) || !Number.isFinite(this.currentSpread)) return;
		const existing = this.plugin.settings.bookPositions[path] ?? {};
		// The share read is unknown until every chapter is counted; the finished
		// count saves it. Genuine one-spread books get 1 on their first save.
		const livePct = this.getProgressFraction();
		const pct = !this.countsReady ? existing.pct : this.totalSpreads > 1 ? livePct : (existing.pct ?? livePct);
		this.plugin.settings.bookPositions[path] = {
			...existing,
			unitIndex: this.currentUnitIndex,
			spread: this.currentSpread,
			spine: this.getCurrentUnit()?.startSpine,
			pages: this.getCurrentUnit()?.spreadCount,
			anchor: anchor ?? undefined,
			frontMatter: true,
			pct,
			pctDue: !this.countsReady || undefined,
			// Activity, not opening: this runs on page turns (and the close flush),
			// so a book left open in a background tab doesn't outrank one actually
			// being read.
			lastRead: Date.now(),
		};
		// Position lives in data.json, not a vault file, so no vault event fires —
		// poke any open Library so its card ticks live as the reader advances.
		if (pct !== undefined) this.plugin.updateLibraryProgress(path, pct);
	}

	private schedulePositionSave(): void {
		const path = this.currentFile?.path;
		if (!path) return;
		if (this.pendingPositionSave) {
			window.clearTimeout(this.pendingPositionSave.timer);
			window.clearTimeout(this.pendingPositionSave.anchorTimer);
		}
		const pending = {
			path,
			timer: window.setTimeout(() => this.flushPositionSave(), 800),
			anchorTimer: 0,
			anchor: null as PositionAnchor | null,
			measured: false,
		};
		// Measured once the turn has settled, not during it, and before `onClose`
		// can flush from a view that may no longer be laid out.
		pending.anchorTimer = window.setTimeout(() => {
			if (this.pendingPositionSave !== pending) return;
			pending.anchor = this.positionAnchorOnSpread();
			pending.measured = true;
		}, ANCHOR_MEASURE_DELAY_MS);
		this.pendingPositionSave = pending;
	}

	private flushPositionSave(): void {
		const pending = this.pendingPositionSave;
		if (!pending) return;
		window.clearTimeout(pending.timer);
		window.clearTimeout(pending.anchorTimer);
		this.pendingPositionSave = null;
		const laidOut = (this.spreadEl?.clientWidth ?? 0) > 0;
		const anchor = pending.measured ? pending.anchor : laidOut ? this.positionAnchorOnSpread() : null;
		this.writeBookPosition(pending.path, anchor);
		void this.plugin.persistSettings();
	}

	private async goBack(): Promise<void> {
		if (!this.previousPosition) return;
		const pos = this.previousPosition;
		this.previousPosition = null;
		this.turnsSinceAnchor = 0;
		const section = this.sectionIndexById.get(this.units[pos.unitIndex]?.sectionIds[0] ?? "");
		if (section !== undefined) await this.mountSection(section, true, () => pos.spread);
	}

	private get timesChapters(): boolean {
		return this.plugin.settings.chapterLeft === "time";
	}

	/** The margin counter by the bar: the page within the chapter, or the time left in it. */
	private renderChapterCounter(page: number, count: number): void {
		const el = this.localPageEl;
		if (!el) return;
		el.toggleClass("tmr-page-info-max", page === count);
		const margin = this.progressBarEl?.offsetLeft ?? 0;
		const tight = margin < ReaderView.COUNTER_MARGIN_PX;
		el.parentElement?.toggleClass("tmr-footer-tight", tight);
		if (this.chapterMinutes === null) {
			el.setText(`${page} / ${count}`);
			return;
		}
		el.setText(timeLeftLabel(this.chapterMinutes));
		if (tight || el.offsetLeft + el.offsetWidth + ReaderView.COUNTER_GAP_PX <= margin) return;
		el.setText(timeLeftLabel(this.chapterMinutes, true));
	}

	/** Includes the page on screen, which has only just been opened. */
	private minutesLeft(sectionIdx: number, page: number, total: number): number | null {
		if (!this.pace || !this.timesChapters) {
			this.pace?.forgetPlace();
			return null;
		}
		const wordsPerTurn = (idx: number) => {
			const chapter = this.sectionExtras.get(`${this.sections[idx]?.id}@${this.measurementBucketKey}`)?.words;
			return chapter === undefined ? undefined : chapter / Math.max(1, this.sectionSpreadCounts[idx] ?? 1);
		};
		const words = wordsPerTurn(sectionIdx);
		if (words === undefined) return null;
		// Two short chapters can share a spread, and both are read before it turns.
		const shared = (this.getCurrentUnit()?.sectionIds ?? []).filter((id) => this.sectionIndexById.get(id) !== sectionIdx);
		const onScreen = shared.reduce((sum, id) => sum + (wordsPerTurn(this.sectionIndexById.get(id) ?? -1) ?? 0), words);
		this.pace.moveTo({ page, total, words: onScreen }, this.isReading());
		return ((this.mobilePagesLeft + 1) * words) / this.pace.wordsPerMinute;
	}

	/** The clock stops for anything that isn't reading: selecting, annotating, typing,
	 *  an open pane, another tab or app. */
	private isReading(): boolean {
		const { workspace } = this.app;
		const selection = window.getSelection();
		// A phone or tablet drawer covers the page, unless it's pinned beside it.
		const beside = (split: { collapsed: boolean; isPinned?: boolean }) =>
			!Platform.isMobile || split.collapsed || split.isPinned === true;
		return !document.hidden
			&& workspace.getActiveViewOfType(ReaderView) === this
			&& (Platform.isMobile || document.hasFocus())
			&& beside(workspace.leftSplit) && beside(workspace.rightSplit)
			&& !this.isGlossActive() && !this.isExtending
			&& !this.pane.isOpen && !this.tocOpen && !this.searchOpen
			&& (!selection || selection.isCollapsed)
			&& !isTextInputFocused()
			&& !document.querySelector(".modal-container");
	}

	refreshChapterPlace(): void {
		if (this.sections.length) this.updateProgress();
		else this.renderMobilePages();
	}

	/** Copy under the phone bar. Two triggers, hence its own method: navigating
	 *  changes the numbers, revealing the chrome changes which of them is shown.
	 *  One state gets the book page and the other what's left in the chapter, in
	 *  turns or in time; `phoneReadingLine` says which shows while reading.
	 *
	 *  On a chrome toggle the wording waits for the caption to finish travelling,
	 *  behind a cross-fade: written immediately it reads as two events in the
	 *  wrong order — words changing in place, *then* the caption sliding across.
	 *  The fade isn't decoration either. The two states say different things, so
	 *  the swap is a hard cut wherever it lands; after the travel it lands in
	 *  stillness, fully exposed. `.tmr-caption-swapping` takes the caption to
	 *  zero for the length of the move, so the change happens off screen.
	 *
	 *  Navigation (chrome state unchanged) still writes at once and never fades,
	 *  so page turns stay instant. */
	private renderMobilePages(): void {
		const el = this.mobilePagesEl;
		if (!el) return;
		const chromeUp = this.contentEl.hasClass("tmr-chrome-visible");
		const write = () => {
			const left = this.mobilePagesLeft;
			const showsBookPage = chromeUp !== (this.plugin.settings.phoneReadingLine === "page");
			// Resting state only (Mobile/Default/BookmarkActive): with the chrome
			// up, the toolbar's own button carries the bookmark.
			const marked = !chromeUp && this.spreadBookmarked;
			el.empty();
			el.toggleClass("tmr-mobile-pages-marked", marked);
			if (marked) {
				setIcon(el.createSpan({ cls: "tmr-mobile-pages-icon" }), BOOKMARK_MODE.icon);
			}
			el.createSpan({
				text: showsBookPage
					? this.bookPageText(chromeUp ? "full" : "short")
					: left === 0
						? "Chapter complete"
						: this.chapterMinutes !== null
						? timeLeftLabel(this.chapterMinutes)
						: `${left} ${this.verticalPages ? "scroll" : "tap"}${left === 1 ? "" : "s"} left in chapter`,
			});
			this.mobilePagesChromeUp = chromeUp;
		};

		if (this.mobilePagesTimer !== null) {
			window.clearTimeout(this.mobilePagesTimer);
			this.mobilePagesTimer = null;
		}
		if (chromeUp === this.mobilePagesChromeUp) {
			// Also the landing spot for a toggle that reversed mid-swap: the
			// wording never changed, so drop the fade and leave it visible.
			el.removeClass("tmr-caption-swapping");
			write();
			return;
		}
		// Fade out where it stands, travel invisible, fade back in already saying
		// the other thing — the cut itself is never on screen.
		el.addClass("tmr-caption-swapping");
		// Expanding waits out the navbar first, then travels short; collapsing has
		// no delay of its own (that token applies under the chrome class only) and
		// travels long. Two different lengths, matching the navbar.
		const travel = chromeUp
			? ReaderView.MOBILE_CAPTION_DELAY_MS + ReaderView.MOBILE_CAPTION_MOVE_IN_MS
			: ReaderView.MOBILE_CAPTION_MOVE_OUT_MS;
		this.mobilePagesTimer = window.setTimeout(() => {
			this.mobilePagesTimer = null;
			write();
			el.removeClass("tmr-caption-swapping");
		}, travel);
	}

	/** Publishes Obsidian's navbar rect to CSS as four custom properties, which
	 *  is the whole of the phone progress-bar geometry: at rest the bar is the
	 *  navbar's *straight run* (width − height, the span between the pill's two
	 *  round caps) sitting on its bottom edge; with the chrome up it fades out
	 *  and takes the navbar's full rect, so the navbar carries the fill.
	 *
	 *  Measured, not hardcoded, because the navbar's size and inset vary by
	 *  device and by the floating-nav setting. `getNavbarSlot()` reports layout
	 *  geometry (`offsetTop`/`offsetHeight`), which is what makes this work at
	 *  all: the navbar auto-hides by *transform*, so its client rect is 86px
	 *  out of position exactly when the bar is at rest and needs the number.
	 *
	 *  Null slot (iPad, which has no navbar) leaves `tmr-navbar-tracked` off and
	 *  the footer keeps its in-flow desktop layout. */
	private layoutMobileProgress(): void {
		if (!Platform.isMobile) return;
		const root = this.contentEl;
		// Obsidian pulls the navbar while the keyboard is up, so the slot reads
		// null and `tmr-navbar-tracked` would come off mid-typing — dropping the
		// whole mobile bar back to the desktop segmented one, which then lays
		// itself out in the middle of the shrunken viewport.
		// Hold the last measurement: nothing it describes
		// has moved, the navbar is only hidden.
		if (this.softKeyboardUp()) return;
		const slot = getNavbarSlot();
		if (!slot) {
			root.removeClass("tmr-navbar-tracked");
			this.updateBackMarker();
			return;
		}
		const rootRect = root.getBoundingClientRect();
		const top = slot.top - rootRect.top;
		root.style.setProperty("--tmr-nav-l", `${slot.left - rootRect.left}px`);
		root.style.setProperty("--tmr-nav-t", `${top}px`);
		root.style.setProperty("--tmr-nav-w", `${slot.width}px`);
		root.style.setProperty("--tmr-nav-h", `${slot.height}px`);
		// Reading area stops above the whole bottom band, not just the navbar.
		root.style.setProperty("--tmr-nav-band", `${Math.max(0, rootRect.height - top)}px`);
		root.addClass("tmr-navbar-tracked");
		// Both of the marker's inputs just moved: which bar it is placed against
		// (this class) and how wide that bar is (the chrome's rest/expanded rects).
		this.updateBackMarker();
	}

	private updateBackMarker(): void {
		const backBtn = this.contentEl.querySelector<HTMLElement>(".tmr-progress-back");
		const marker = this.contentEl.querySelector<HTMLElement>(".tmr-progress-back-marker");
		if (!backBtn) return;
		if (!this.previousPosition || !this.progressBarEl || !this.units[this.previousPosition.unitIndex]) {
			this.contentEl.removeClass("tmr-back-showing");
			backBtn.addClass("tmr-hidden");
			marker?.addClass("tmr-hidden");
			return;
		}
		this.contentEl.addClass("tmr-back-showing");
		// Pill and dot share the anchor's lifetime — both go when it expires,
		// which `previousPosition === null` above has already handled.
		marker?.removeClass("tmr-hidden");
		backBtn.removeClass("tmr-hidden");

		// Coordinate system match the fill bar: each section is a flex segment
		// with equal visual width, so compute x from the segment's actual
		// offsetLeft + a local fraction within it. Falls back to linear spread
		// ratio if segments are not yet laid out.
		const prevGlobalSpread = (this.unitStartSpreads[this.previousPosition.unitIndex] ?? 0) + this.previousPosition.spread;
		const barWidth = this.progressBarEl.clientWidth;
		let x = 0;
		const sectionIdx = this.sectionStartSpreads.findIndex((start, i) => {
			const count = this.sectionSpreadCounts[i] ?? 1;
			return prevGlobalSpread >= start && prevGlobalSpread < start + count;
		});
		const segEl = sectionIdx >= 0
			? this.progressBarEl.querySelector<HTMLElement>(`.tmr-progress-segment[data-section="${sectionIdx}"]`)
			: null;
		// Which bar is on screen, not which platform we are on. The chapter-scoped
		// bar exists only where a navbar was measured to seat it — the same class
		// the stylesheet uses to hide the segments — so the two agree by
		// construction. `Platform.isMobile` was the wrong question and iPad was
		// the case that showed it: no navbar there, so the book-wide segmented bar
		// renders while this took the chapter-scoped branch, and a chapter-local
		// fraction spread across the whole book's width put the return dot far
		// ahead of the page it stood for. Navigation was always correct — only the
		// dot lied.
		if (this.contentEl.hasClass("tmr-navbar-tracked")) {
			// That bar spans the *current chapter*, not the book, so it can place
			// the return point exactly — as long as the return point is in this
			// chapter. It is the cross-chapter case that has nowhere to sit:
			// there the dot parks at whichever end it lies past, which reads as
			// "this takes you out of the chapter, backwards/forwards".
			const start = this.sectionStartSpreads[sectionIdx] ?? 0;
			const count = Math.max(1, this.sectionSpreadCounts[sectionIdx] ?? 1);
			const current = this.getGlobalSpread();
			const sameSection = sectionIdx >= 0 && current >= start && current < start + count;
			if (sameSection) {
				const localFraction = Math.max(0, Math.min(1, (prevGlobalSpread - start + 0.5) / count));
				x = localFraction * barWidth;
			} else {
				x = prevGlobalSpread <= current ? 0 : barWidth;
			}
		} else if (segEl && sectionIdx >= 0) {
			const start = this.sectionStartSpreads[sectionIdx] ?? 0;
			const count = Math.max(1, this.sectionSpreadCounts[sectionIdx] ?? 1);
			const localFraction = Math.max(0, Math.min(1, (prevGlobalSpread - start + 0.5) / count));
			x = segEl.offsetLeft + segEl.offsetWidth * localFraction;
		} else {
			const ratio = this.totalSpreads <= 1 ? 0 : prevGlobalSpread / (this.totalSpreads - 1);
			x = ratio * barWidth;
		}

		// Marker dot sits on the bar at the exact return point.
		if (marker) marker.style.left = `${x}px`;

		// Clamp the pill so it never hangs off the bar edges. The marker dot
		// on the bar still sits at the true return point, making the spatial
		// link legible even near the extremes.
		const btnWidth = backBtn.offsetWidth || 60;
		const half = btnWidth / 2;
		const clampedX = Math.max(half, Math.min(barWidth - half, x));
		backBtn.style.left = `${clampedX}px`;
	}

	private showSpread(): void {
		this.contentEl.querySelector(".tmr-loading")?.remove();
		this.spreadEl?.removeClass("tmr-hidden");
		this.revealChrome();
	}

	/** Dim the page behind whichever keyboard-bearing surface is up — the gloss
	 *  input or book search. Both designed screens (Mobile/Glossbar/Input,
	 *  Mobile/BookSearch) specify it, and on a phone it does real work: the
	 *  keyboard takes half the screen, so what's left of the page reads as
	 *  competing content rather than context. One computed predicate rather than
	 *  a set/clear pair at four call sites, which is how these drift. */
	private syncScrim(): void {
		if (!Platform.isMobile) return;
		const typing = this.glossSurface.inputOpen && !this.glossSurface.inputAwaitingFocus;
		this.contentEl.toggleClass("tmr-scrim", this.searchOpen || typing);
		this.contentEl.toggleClass("tmr-gloss-input-up", this.glossSurface.inputOpen);
	}

	/** Route a confirmed tap: edge strips turn pages, everything else toggles
	 *  the chrome. Bails on anything that already means something — an open
	 *  panel, a live selection, a control — rather than trying to enumerate
	 *  what a page turn is allowed to sit on top of. */
	private handleReaderTap(e: MouseEvent): void {
		if (this.tocOpen || this.pane.isOpen) return;
		// Book search, the gloss input and a raised annotation preview are all
		// transient layers over the page, and the tap that dismisses one must not
		// also turn a page underneath it. The preview's own dismissal happens in
		// the document click handler, one step further up the bubble path.
		if (this.searchOpen || this.glossSurface.inputOpen) return;
		if (this.annotationPreview.hoveredIdx !== -1 || this.referenceTapEl) return;
		const target = e.target as Element | null;
		if (target?.closest("button, a[href], input, textarea, .tmr-capital, .tmr-footer, .tmr-toc, .tmr-highlights-panel")) return;
		// A tap that ends a selection belongs to the gloss grammar — the GlossBar
		// is opening over it and a page turn would yank the text out from under.
		const sel = window.getSelection();
		if (sel && !sel.isCollapsed) return;

		// A page turn deliberately does *not* sync the chrome. It leaves the chrome
		// state untouched, and the navbar needs no re-asserting: `restoreNavigation`
		// early-returns on our behalf (see syncMobileChrome), so Obsidian's tap
		// listener never pulled it back. The sync that used to sit here was a
		// leftover from the hideNavigation-based approach, and it cost a forced
		// layout plus a native status-bar bridge call on every turn.
		const zone = this.tapZoneEdges();
		if (e.clientX <= zone.left) void this.retreat();
		else if (e.clientX >= zone.right) void this.advance();
		else this.toggleChrome();
	}

	/** On touch only the middle third opens an image, so a full-page illustration
	 *  still leaves the edge strips free to turn the page. */
	private handleImageClick(e: MouseEvent): boolean {
		const img = (e.target as Element).closest("img");
		if (!img || img.closest("a[href]") || !this.contentNode) return false;
		if (this.tapDismisses || this.glossSurface.inputOpen) return false;
		const sel = window.getSelection();
		if (sel && !sel.isCollapsed) return false;
		if (Platform.isMobile) {
			const zone = this.tapZoneEdges();
			if (e.clientX <= zone.left || e.clientX >= zone.right) return false;
		}
		// Obsidian's image viewer has no public API: borrow reading view's click
		// handler, and leave the click inert if a later Obsidian drops it.
		const open = (MarkdownPreviewRenderer.prototype as unknown as {
			handleMediaClick?: (this: { sections: { el: HTMLElement }[] }, e: MouseEvent, img: HTMLImageElement) => void;
		}).handleMediaClick;
		if (typeof open !== "function") return false;
		open.call({ sections: [{ el: this.contentNode }] }, e, img);
		return true;
	}

	/** Horizontal extent of the two page-turn strips: a third of the reader's
	 *  width at each edge, leaving the middle third to toggle the chrome.
	 *
	 *  Thirds, not anything derived from the chevron buttons: those give ~45px on
	 *  a phone, narrow enough that taps meant as page turns land in the middle
	 *  and summon the chrome instead.
	 *
	 *  Off the reader's own rect, not the viewport's — they differ under a split
	 *  — and measured per tap, since a pane can be resized under one. */
	private tapZoneEdges(): { left: number; right: number } {
		const root = this.contentEl.getBoundingClientRect();
		const zone = root.width * ReaderView.TAP_ZONE_SHARE;
		return { left: root.left + zone, right: root.right - zone };
	}

	private toggleChrome(): void {
		if (this.contentEl.hasClass("tmr-chrome-visible")) this.hideChrome();
		else this.revealChrome();
	}

	private hideChrome(): void {
		if (!Platform.isMobile) return;
		if (this.chromeHideTimer !== null) window.clearTimeout(this.chromeHideTimer);
		this.chromeHideTimer = null;
		this.contentEl.removeClass("tmr-chrome-visible");
		this.syncMobileChrome();
	}

	/** Drive Obsidian's navbar from our chrome state — without using Obsidian's
	 *  own `hideNavigation()` / `restoreNavigation()`.
	 *
	 *  Those two are wired to a window-level `mousedown` listener registered at
	 *  app start, so *every* tap restores the navbar and fires a native status-bar
	 *  fade-in — re-asserting the hidden state afterwards shows as a flicker on
	 *  every page turn.
	 *
	 *  Instead we own the hidden state. `restoreNavigation` early-returns unless
	 *  `is-hidden-nav` is on the body, so by never setting that class we satisfy
	 *  its own guard: Obsidian's listener still runs on every tap and does
	 *  nothing. No interception, no patching.
	 *
	 *  Hiding the native status bar in step is what we lose by not calling
	 *  `hideNavigation()`, so we do it directly (see `statusBarPlugin`). If that
	 *  is unreachable on device the reader keeps working and the clock stays.
	 *
	 *  Phones only. Hiding the status bar changes the top safe-area inset, so the
	 *  frame resizes whenever the chrome moves — worth it on a phone, where it
	 *  buys a calmer page. On iPad it buys nothing: Obsidian renders no navbar on
	 *  a tablet, so the resize *is* the whole visible effect. Hence the gate on
	 *  form factor rather than `isMobile`. */
	syncMobileChrome(): void {
		if (!Platform.isMobile) return;
		// A full-screen pane owns the phone: the chrome tap that opened it must not
		// leave the navbar floating over its chat box, or the status bar over its
		// header. The keyboard guard and the user's auto-fullscreen setting below
		// still win — with the navbar up, the pane's own clearance lifts its
		// pinned controls clear of it.
		const paneOwnsScreen = this.tocOpen || this.pane.isOpen;
		const keepVisible =
			// A reader that isn't the active leaf must not hold the navbar hidden
			// for whatever the user switched to — this is a body-level class now,
			// not a per-view one.
			this.app.workspace.getActiveViewOfType(ReaderView) !== this
			|| (this.contentEl.hasClass("tmr-chrome-visible") && !paneOwnsScreen)
			// Settings → Appearance → auto fullscreen. Obsidian mirrors it onto
			// the body, so honouring it costs no private config read.
			|| !document.body.hasClass("auto-full-screen")
			// Never pull the navbar out from under an open soft keyboard.
			|| isTextInputFocused();
		document.body.toggleClass("tmr-immersive", !keepVisible);
		if (Platform.isPhone) ReaderView.setStatusBarHidden(!keepVisible);
		// The bar's rest/expanded geometry and the copy under it both hang off
		// the chrome state, and this runs on every change of it.
		this.layoutMobileProgress();
		this.renderMobilePages();
		this.syncNavbarFill();
	}

	/** Paints chapter progress onto Obsidian's navbar, which is opaque and would
	 *  otherwise hide our own bar whenever it is up. Body-level, so only the
	 *  active reader writes it, and only an inactive one with no reader to hand
	 *  over to clears it. */
	private syncNavbarFill(): void {
		if (!Platform.isMobile) return;
		const body = document.body;
		const active = this.app.workspace.getActiveViewOfType(ReaderView);
		if (active !== this) {
			if (!active) ReaderView.clearNavbarFill();
			return;
		}
		const root = this.contentEl;
		if (!root.hasClass("tmr-navbar-tracked")) {
			ReaderView.clearNavbarFill();
			return;
		}
		const width = parseFloat(root.style.getPropertyValue("--tmr-nav-w"));
		const height = parseFloat(root.style.getPropertyValue("--tmr-nav-h"));
		const full = this.mobilePagesLeft === 0;
		const fraction = this.mobileLocalPage / Math.max(1, this.mobileLocalPage + this.mobilePagesLeft);
		const edge = full ? "100%" : `${height / 2 + fraction * Math.max(0, width - height)}px`;
		const color = getComputedStyle(root).getPropertyValue(full ? "--color-success" : "--primary").trim();
		body.style.setProperty("--tmr-navbar-fill-edge", edge);
		body.style.setProperty("--tmr-navbar-fill-color", color);
		body.addClass("tmr-navbar-fill");
	}

	private static clearNavbarFill(): void {
		const body = document.body;
		body.removeClass("tmr-navbar-fill");
		body.style.removeProperty("--tmr-navbar-fill-edge");
		body.style.removeProperty("--tmr-navbar-fill-color");
	}

	/** Capacitor's native StatusBar plugin, or null off-device.
	 *
	 *  Obsidian bundles Capacitor and it installs itself onto the global scope, so
	 *  this is reachable even though it is no part of the plugin API. Resolved
	 *  once and cached because `registerPlugin` logs a warning when a plugin is
	 *  already registered — it returns the existing proxy, so repeated calls work
	 *  but would litter the console. `undefined` means "not looked up yet", `null`
	 *  means "looked up, not there". */
	private static statusBarPlugin: CapacitorStatusBar | null | undefined;

	private static setStatusBarHidden(hidden: boolean): void {
		if (ReaderView.statusBarPlugin === undefined) {
			const cap = (window as unknown as { Capacitor?: CapacitorGlobal }).Capacitor;
			ReaderView.statusBarPlugin =
				cap?.Plugins?.StatusBar ?? cap?.registerPlugin?.("StatusBar") ?? null;
		}
		const bar = ReaderView.statusBarPlugin;
		if (!bar) return;
		// Native bridge calls reject if the plugin isn't implemented on this
		// platform; there is nothing to do about that but carry on reading.
		void (hidden ? bar.hide?.() : bar.show?.())?.catch(() => undefined);
	}

	/** Touch equivalent of hovering the reader: puts `.tmr-chrome-visible` on
	 *  the root, which drives exactly the rules `.tmr-root:hover` drives, then
	 *  fades it back out. Fired on book open so the toggles announce
	 *  themselves once — without it the ToC, search and highlights buttons are
	 *  invisible *and* undiscoverable on a device — and by the centre tap.
	 *  No-ops on desktop, where `:hover` already handles it.
	 *
	 *  isMobile (UX), not isDesktopApp (capability): under `emulateMobile` we
	 *  want the touch behaviour, since that's the only way to test it. */
	private revealChrome(): void {
		if (!Platform.isMobile) return;
		const root = this.contentEl;
		root.addClass("tmr-chrome-visible");
		if (this.chromeHideTimer !== null) window.clearTimeout(this.chromeHideTimer);
		this.chromeHideTimer = window.setTimeout(() => {
			this.chromeHideTimer = null;
			root.removeClass("tmr-chrome-visible");
			this.syncMobileChrome();
		}, ReaderView.CHROME_AUTOHIDE_MS);
		this.syncMobileChrome();
	}

	private showError(msg: string): void {
		const loading = this.contentEl.querySelector(".tmr-loading");
		if (loading) {
			loading.setText(msg);
			loading.addClass("tmr-error");
		}
	}

	/** Pop-out windows are unsupported: the reader's listeners and floaters all
	 *  live on the main window, so a popped-out book is covered rather than left
	 *  half-working. Re-run on layout change, since tabs move between windows. */
	private syncPopoutGuard(): void {
		const poppedOut = this.containerEl.win !== window;
		if (!poppedOut) {
			this.popoutGuardEl?.remove();
			this.popoutGuardEl = null;
			return;
		}
		if (this.popoutGuardEl) return;
		const guard = this.containerEl.createDiv({ cls: "tmr-popout-guard" });
		this.popoutGuardEl = guard;
		guard.createDiv({ cls: "tmr-popout-guard-title", text: "Third Mind Reader only works in the main window" });
		guard.createDiv({
			cls: "tmr-popout-guard-text",
			text: "Pop-out windows aren't supported yet. Move this book back to keep reading.",
		});
		const btn = guard.createEl("button", { cls: "mod-cta", text: "Move to main window" });
		this.registerDomEvent(btn, "click", () => void this.moveToMainWindow());
	}

	private syncFrameClearance(): void {
		this.contentEl.toggleClass("tmr-clear-frame", underWindowButtons(this.contentEl));
	}

	private async moveToMainWindow(): Promise<void> {
		const file = this.currentFile;
		if (!file) return;
		const { workspace } = this.app;
		const mainLeaf = workspace.getMostRecentLeaf(workspace.rootSplit);
		if (mainLeaf) workspace.setActiveLeaf(mainLeaf, { focus: true });
		// Detached first so the position flush on close lands before the new tab reads it.
		this.leaf.detach();
		await workspace.getLeaf("tab").openFile(file);
	}
}

// ─── REGION: ThirdMindReader Plugin ──────────────────────────────────────────
export default class ThirdMindReader extends Plugin {
	_openingEpub = false;
	settings: ThirdMindReaderSettings = { ...DEFAULT_SETTINGS };
	/** True when this load found no data.json — the only reliable "never been
	 *  set up" signal, since every other field has a default. */
	private freshInstall = false;
	/** Paths whose position this session removed. `data.json` still holds them
	 *  until the next write, and the merge in `persistSettings` must not take them back. */
	private droppedPositions = new Set<string>();
	/** Set before any view can open, so a book restored at launch can't stack the
	 *  cheat sheet on top of the setup prompt. */
	librarySetupPending = false;
	private glossbarSheet: CSSStyleSheet | null = null;
	/** Debounce timer collapsing a burst of vault events (e.g. a folder move) into
	 *  a single Library re-scan. */
	private _libraryRefreshTimer: number | null = null;

	/** PDF Gloss manager — desktop only, absent when the platform gate declines.
	 *  Held so settings changes and the pane command can reach attached PDFs. */
	private pdfGloss: PdfGlossManager | null = null;

	async onload(): Promise<void> {
		await this.loadSettings();
		this.applyBodyClasses();
		this.librarySetupPending = !this.hasSeen("library-setup");
		// Obsidian's bundled Lucide set predates `book-search` — register the
		// glyph ourselves (Lucide 24-grid paths scaled onto Obsidian's 100-grid).
		// setIcon stamps this id as a class on the svg, so it must not collide
		// with any element class (`.tmr-book-search` is the results card).
		addIcon(
			"tmr-icon-book-search",
			'<g transform="scale(4.1667)" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H19a1 1 0 0 1 1 1v18a1 1 0 0 1-1 1H6.5a1 1 0 0 1 0-5H20"/><circle cx="10.5" cy="8" r="2.5"/><path d="m13.3 10.8 1.7 1.7"/></g>',
		);
		this.register(addBundledFonts());
		this.registerView(READER_VIEW_TYPE, (leaf) => new ReaderView(leaf, this));
		this.registerView(LIBRARY_VIEW_TYPE, (leaf) => new LibraryView(leaf, this));
		this.registerExtensions(READER_EXTENSIONS, READER_VIEW_TYPE);
		this.addSettingTab(new TmrSettingTab(this.app, this));
		this.addRibbonIcon("library", "Open Library", () => this.activateLibraryView());
		this.addReaderCommands();

		// Layout-ready, so the prompt never races Obsidian's own startup UI.
		this.app.workspace.onLayoutReady(() => void this.runLibrarySetup());

		// Intercept epub clicks so a book always lands in its own tab instead of
		// replacing the active leaf (mirrors Cmd+Click). Two sources: the file
		// explorer, and internal links inside notes — `.internal-link[data-href]`
		// covers reading-view anchors and the rendered `source:` property link on
		// every companion doc, which is the link a reader actually clicks.
		// Runs in capture phase so it fires before Obsidian's own click handler.
		// Modified clicks fall through untouched: Cmd/Alt/Shift already carry
		// their own destination (new tab, split, window) and shouldn't be hijacked.
		this.registerDomEvent(document, "click", (e: MouseEvent) => {
			if (e.button !== 0 || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
			const target = e.target as Element;
			const fileTitle = target.closest<HTMLElement>(".nav-file-title");
			// `a[data-href]` is deliberately narrow — the reader's own ToC rows are
			// `div[data-href]` carrying epub-internal hrefs, not vault paths.
			const link = target.closest<HTMLElement>(".internal-link[data-href], a[data-href]");
			const href =
				fileTitle?.dataset.path ??
				fileTitle?.closest<HTMLElement>(".nav-file")?.dataset.path ??
				link?.dataset.href;
			if (!href) return;
			// Drop any `#heading` / `^block` subpath before the extension test.
			const linkpath = getLinkpath(href);
			if (!READER_EXTENSIONS.some((ext) => linkpath.endsWith(`.${ext}`))) return;
			const file = this.app.metadataCache.getFirstLinkpathDest(
				linkpath,
				this.app.workspace.getActiveFile()?.path ?? "",
			);
			if (!(file instanceof TFile)) return;
			e.preventDefault();
			e.stopImmediatePropagation();
			void this.openEpubInNewTab(file.path);
		}, { capture: true });

		watchCompanionDocs(this);
		registerNoteFoldActions(this);
		this.registerVaultEvents();

		// PDF Gloss: augment Obsidian's native PDF viewer with the same GlossBar.
		// All platforms — the touch grammar the reader worked out is shared, so a
		// PDF gets the docked bar, the keyboard-aware input and the tap two-step
		// without a second implementation. Still internally feature-gated: if the
		// mobile viewer doesn't expose the internals `supportsPdfGloss` checks
		// for, the PDF simply stays native rather than breaking.
		this.pdfGloss = new PdfGlossManager(
			this.app, () => this.settings, () => this.saveSettings(),
			// A PDF's reading position lands in the same `bookPositions` entry an
			// epub's does, so the Library card reads one field for both formats.
			// `persistSettings` rather than `saveSettings`: this fires as the user
			// scrolls, and there's no theme change to fan out to every open view.
			(path, pct) => {
				this.settings.bookPositions[path] = {
					...this.settings.bookPositions[path],
					pct,
					lastRead: Date.now(),
				};
				void this.persistSettings();
				this.updateLibraryProgress(path, pct);
			},
		);
		this.addChild(this.pdfGloss);

		this.app.workspace.onLayoutReady(() => void this.repairCompanionSourceLinks());
		if (Platform.isMobile) this.app.workspace.onLayoutReady(() => this.watchNativeChrome());
	}

	private watchNativeChrome(): void {
		const { workspace } = this.app;
		const reader = (): ReaderView | null => workspace.getActiveViewOfType(ReaderView);
		registerNativeChrome(this, {
			ownsScreen: () => workspace.leftSplit.collapsed && workspace.rightSplit.collapsed
				&& !!(reader() ?? workspace.getActiveViewOfType(LibraryView)),
			sidebarOverView: () => {
				const view = workspace.getMostRecentLeaf(workspace.rootSplit)?.view;
				if (!(view instanceof ReaderView || view instanceof LibraryView)) return false;
				const open = [workspace.leftSplit, workspace.rightSplit].filter((s) => !s.collapsed);
				return open.length > 0 && open.every((s) => {
					const el = (s as unknown as { containerEl?: HTMLElement }).containerEl;
					return !!el && el.ownerDocument !== document;
				});
			},
			onTake: () => reader()?.syncMobileChrome(),
			onSheetKeyboard: (up) => reader()?.onSheetKeyboard(up),
		});
	}

	/** Companion docs created before 2026-07-24 wrote `source:` unquoted, which
	 *  YAML parses as a nested list — the wikilink never resolved, so the note
	 *  had no graph edge to its book. Quote the value wherever the old form
	 *  survives. Runs each load; no-ops once every doc is migrated. */
	private async repairCompanionSourceLinks(): Promise<void> {
		const folder = this.app.vault.getFolderByPath(annotationsFolderPath());
		if (!folder) return;
		for (const child of folder.children) {
			if (!(child instanceof TFile) || child.extension !== "md") continue;
			try {
				const content = await this.app.vault.cachedRead(child);
				const fmEnd = content.indexOf("\n---", 4);
				if (!content.startsWith("---\n") || fmEnd === -1) continue;
				if (!/^source: \[\[.*\]\][ \t]*$/m.test(content.slice(0, fmEnd))) continue;
				await this.app.vault.process(child, (doc) =>
					doc.replace(/^source: (\[\[.*\]\])[ \t]*$/m, 'source: "$1"'),
				);
			} catch (err) {
				console.error("[ThirdMindReader] source-link repair failed", child.path, err);
			}
		}
	}

	/** Marked seen up front: a prompt that reappears because the answer wasn't
	 *  saved is worse than one missed once. */
	private async runLibrarySetup(): Promise<void> {
		if (this.hasSeen("library-setup")) {
			await this.ensureLibraryFolder();
			return;
		}
		await this.markSeen("library-setup");
		new LibrarySetupModal(this.app, (folder) => {
			this.librarySetupPending = false;
			return this.applyLibraryRoot(folder);
		}).open();
	}

	/** Companion docs follow the root by default, so any already under the old one
	 *  need a decision before they're left behind. */
	async applyLibraryRoot(next: string): Promise<void> {
		const target = normalizePath(next.trim() || DEFAULT_LIBRARY_ROOT);
		const previousAnnotations = annotationsFolderPath();
		const derived = this.settings.annotationsFolder === "";
		this.settings.libraryRoot = target;
		await this.saveSettings();
		await this.ensureLibraryFolder();
		invalidateMetaCache();
		this.refreshLibraryViews();

		if (!derived) return;
		const nextAnnotations = annotationsFolderPath();
		if (nextAnnotations === previousAnnotations) return;
		const existing = this.app.vault.getFolderByPath(previousAnnotations);
		if (!existing || existing.children.length === 0) return;
		new MoveAnnotationsModal(this.app, previousAnnotations, nextAnnotations, (move) =>
			this.resolveAnnotationsMove(move, previousAnnotations, nextAnnotations)).open();
	}

	private async resolveAnnotationsMove(move: boolean, from: string, to: string): Promise<void> {
		const pinToOldLocation = async (notice?: string): Promise<void> => {
			this.settings.annotationsFolder = from;
			await this.saveSettings();
			if (notice) new Notice(notice);
		};
		if (!move) return pinToOldLocation();

		const folder = this.app.vault.getFolderByPath(from);
		if (!folder) return;
		try {
			if (this.app.vault.getAbstractFileByPath(to)) throw new Error(`${to} already exists`);
			// renameFile, not vault.rename: this one rewrites every link pointing
			// into the folder, including each companion doc's `source:` wikilink.
			await this.app.fileManager.renameFile(folder, to);
			this.refreshLibraryViews();
		} catch (e) {
			await pinToOldLocation(`Couldn't move annotations: ${(e as Error).message}. They're still in ${from}.`);
		}
	}

	/** Blank, or the default path typed out, stores "" so the folder keeps
	 *  following the Library root. */
	async applyAnnotationsFolder(next: string): Promise<void> {
		const previous = annotationsFolderPath();
		const target = next.trim() ? normalizePath(next.trim()) : "";
		this.settings.annotationsFolder = target === defaultAnnotationsPath() ? "" : target;
		await this.saveSettings();
		this.refreshLibraryViews();

		const to = annotationsFolderPath();
		if (to === previous) return;
		const notes = (this.app.vault.getFolderByPath(previous)?.children ?? [])
			.filter((f): f is TFile => isCompanionDoc(f));
		if (!notes.length) return;
		new MoveAnnotationsModal(this.app, previous, to, async (move) => {
			if (move) await this.moveCompanionDocs(notes, previous, to);
		}).open();
	}

	/** Books whose companion note still has callouts outside any chapter heading. */
	async findUnorganisedNotes(books: LibraryBook[]): Promise<{ book: TFile; note: TFile }[]> {
		const found: { book: TFile; note: TFile }[] = [];
		for (const entry of books) {
			const book = this.app.vault.getFileByPath(entry.path);
			const note = book && findCompanionDoc(book, entry.rawTitle);
			if (book && note && needsOrganising(await this.app.vault.cachedRead(note))) found.push({ book, note });
		}
		return found;
	}

	async organiseNotes(targets: { book: TFile; note: TFile }[]): Promise<void> {
		const n = targets.length;
		const plural = n === 1 ? "" : "s";
		if (!await confirmAction(
			this.app,
			`Organise ${n} annotation note${plural}?`,
			"Annotations are moved under chapter headings, in book order. Your own text and headings stay where they are.",
			"Organise",
		)) return;
		await this.markSeen("organise-notes");
		const progress = new Notice(`Organising annotation notes… 0 of ${n}`, 0);
		const failed: string[] = [];
		for (const [i, { book, note }] of targets.entries()) {
			progress.setMessage(`Organising annotation notes… ${i} of ${n}`);
			try {
				const sectionFor = await this.noteSectionsFor(book);
				await this.app.vault.process(note, (doc) => organiseNote(doc, (key) => sectionFor(key[0])));
			} catch (err) {
				console.error("[ThirdMindReader] organise failed", note.path, err);
				failed.push(book.basename);
			}
		}
		progress.hide();
		new Notice(failed.length
			? `Organised ${n - failed.length} of ${n} notes. Couldn't read: ${failed.join(", ")}`
			: `Organised ${n} annotation note${plural}.`);

		const paths = new Set(targets.map((t) => t.book.path));
		for (const leaf of this.app.workspace.getLeavesOfType(READER_VIEW_TYPE)) {
			const view = leaf.view;
			const file = view instanceof ReaderView ? view.getState().file : undefined;
			if (view instanceof ReaderView && file && paths.has(file)) void view.reloadReorganisedNote();
		}
		this.refreshLibraryViews();
	}

	/** Heading lookup by a callout key's first element, for a book that isn't open. */
	private async noteSectionsFor(book: TFile): Promise<(first: number) => NoteSection | null> {
		if (book.extension === "pdf") return pdfNoteSections(this.app, book);
		const parsed = await parseBook(await this.app.vault.readBinary(book), book.extension);
		revokeImageUrls(parsed);
		const sections = bookSections(parsed);
		return (spine) => spineNoteSection(sections, spine);
	}

	private async moveCompanionDocs(notes: TFile[], from: string, to: string): Promise<void> {
		if (!this.app.vault.getFolderByPath(to)) {
			try {
				await this.app.vault.createFolder(to);
			} catch (e) {
				new Notice(`Couldn't create ${to}: ${(e as Error).message}`);
				return;
			}
		}
		const skipped: string[] = [];
		for (const note of notes) {
			const dest = normalizePath(`${to}/${note.name}`);
			if (this.app.vault.getAbstractFileByPath(dest)) {
				skipped.push(note.name);
				continue;
			}
			try {
				await this.app.fileManager.renameFile(note, dest);
			} catch {
				skipped.push(note.name);
			}
		}
		const old = this.app.vault.getFolderByPath(from);
		if (old && old.children.length === 0) await this.app.fileManager.trashFile(old);
		this.refreshLibraryViews();
		new Notice(skipped.length
			? `Moved ${notes.length - skipped.length} of ${notes.length} notes to ${to}. Left in ${from}, because the name is taken or the move failed: ${skipped.join(", ")}`
			: `Moved ${notes.length} note${notes.length === 1 ? "" : "s"} to ${to}.`);
	}

	/** Create the `Library/` root on load if it's missing, so a fresh install
	 *  has the folder the empty-state prompt tells users to drop epubs into.
	 *  Idempotent and tolerant of a parallel creation race. */
	private async ensureLibraryFolder(): Promise<void> {
		if (this.app.vault.getFolderByPath(libraryRootPath())) return;
		try {
			await this.app.vault.createFolder(libraryRootPath());
		} catch {
			// Already created (race or pre-existing) — nothing to do.
		}
	}

	/** Live Library upkeep. Keeps reading position (and the display override)
	 *  attached to a book as it moves between collections, keeps the
	 *  metadata/marks caches honest, and refreshes any open Library view when its
	 *  `Library/` contents change — no manual reload needed. */
	private registerVaultEvents(): void {
		const inLibrary = (p: string) => p === libraryRootPath() || p.startsWith(libraryRootPath() + "/");

		this.registerEvent(
			this.app.vault.on("rename", (file, oldPath) => {
				const newPath = file.path;
				let changed = false;
				// The one move-survival casualty: reading position is path-keyed.
				if (this.settings.bookPositions[oldPath]) {
					this.settings.bookPositions[newPath] = this.settings.bookPositions[oldPath];
					delete this.settings.bookPositions[oldPath];
					this.droppedPositions.add(oldPath);
					this.droppedPositions.delete(newPath);
					changed = true;
				}
				// The display override is path-keyed too — carry it along.
				if (this.settings.libraryOverrides[oldPath]) {
					this.settings.libraryOverrides[newPath] = this.settings.libraryOverrides[oldPath];
					delete this.settings.libraryOverrides[oldPath];
					changed = true;
				}
				const capitals = this.settings.capitalsByBook[oldPath];
				if (capitals) {
					this.settings.capitalsByBook[newPath] = capitals;
					delete this.settings.capitalsByBook[oldPath];
					changed = true;
				}
				if (changed) void this.persistSettings();
				invalidateMetaCache(oldPath);
				invalidateMetaCache(newPath);
				if (inLibrary(oldPath) || inLibrary(newPath)) this.refreshLibraryViews();
			})
		);

		this.registerEvent(
			this.app.vault.on("create", (file) => {
				if (inLibrary(file.path)) this.refreshLibraryViews();
			})
		);

		this.registerEvent(
			this.app.vault.on("delete", (file) => {
				invalidateMetaCache(file.path);
				if (inLibrary(file.path)) this.refreshLibraryViews();
			})
		);

		this.registerEvent(
			this.app.vault.on("modify", (file) => {
				// A companion-doc edit changes a book's mark count; an epub re-save
				// changes its metadata. Companion docs can live outside Library/.
				if (!inLibrary(file.path) && !isCompanionDoc(file)) return;
				invalidateMetaCache(file.path);
				this.refreshLibraryViews();
			})
		);
	}

	/** Re-scan + repaint every open Library view, debounced so a burst of vault
	 *  events (a folder move emits many) collapses into a single refresh. */
	private refreshLibraryViews(): void {
		if (this._libraryRefreshTimer !== null) window.clearTimeout(this._libraryRefreshTimer);
		this._libraryRefreshTimer = window.setTimeout(() => {
			this._libraryRefreshTimer = null;
			this.app.workspace.getLeavesOfType(LIBRARY_VIEW_TYPE).forEach((leaf) => {
				const view = leaf.view;
				if (view instanceof LibraryView) void view.refresh();
			});
		}, 150);
	}

	/** Surgically update one book's progress on any open Library — fill bar +
	 *  label only, no re-scan/repaint — so it's cheap enough to call on every
	 *  reader position-save (gives a live tick when the Library shares a split). */
	updateLibraryProgress(path: string, pct: number): void {
		this.app.workspace.getLeavesOfType(LIBRARY_VIEW_TYPE).forEach((leaf) => {
			const view = leaf.view;
			if (view instanceof LibraryView) view.updateBookProgress(path, pct);
		});
	}

	onunload(): void {
		disposeCapitals();
		invalidateMetaCache();
		document.body.removeClass("tmr-3c-opaque");
	}

	private applyBodyClasses(): void {
		document.body.toggleClass("tmr-3c-opaque", !this.settings.translucent3c);
		this.applyGlossbarCss();
	}

	/** The reader view of the currently-active leaf, or null. Reader commands
	 *  gate on this so their hotkeys only act while a book is in focus (and fall
	 *  through to other handlers otherwise). */
	private activeReaderView(): ReaderView | null {
		return this.app.workspace.getActiveViewOfType(ReaderView);
	}

	/** Register reader actions as commands. ONLY modifier-combo / no-default
	 *  hotkeys live here — Obsidian command hotkeys are global, and a bare key
	 *  (t / h / 1–5 / ← / →) would steal the keystroke from the editor app-wide.
	 *  Those bare keys are handled instead by a view-scoped keydown listener in
	 *  `ReaderView.onOpen`, so they only act while the reader is the active leaf.
	 *  Each command gates on `activeReaderView()` via `checkCallback` so it does
	 *  nothing from another pane; users can rebind any of these in Settings →
	 *  Hotkeys. */
	private addReaderCommands(): void {
		this.addCommand({
			id: "open-library",
			name: "Open Library",
			callback: () => this.activateLibraryView(),
		});
		this.addCommand({
			// Unscoped, unlike every other reader command: the way back in must not
			// require a book already open.
			id: "show-reader-help",
			name: "How to use the reader",
			callback: () => new HelpModal(this.app, this.settings).open(),
		});
		this.addCommand({
			id: "choose-chapter-initials",
			name: "Choose chapter initials for this book",
			checkCallback: (checking) => {
				const book = this.activeReaderView()?.capitalBook();
				if (!book) return false;
				if (!checking) new CapitalPickerModal(this.app, this, book).open();
				return true;
			},
		});
		this.addCommand({
			id: "open-annotations",
			name: "Open annotation notes",
			checkCallback: (checking) => {
				const v = this.activeReaderView();
				if (!v) return false;
				if (!checking) void v.openCompanionDoc();
				return true;
			},
		});
		this.addCommand({
			// No default hotkey: `s` toggles it from inside the reader (see the
			// view-scoped keydown listener); the command exists so users can
			// bind their own combo — including Cmd+F, which we deliberately
			// don't claim by default (it would shadow Obsidian's own search).
			id: "search-in-book",
			name: "Search in book",
			checkCallback: (checking) => {
				const v = this.activeReaderView();
				if (!v) return false;
				if (!checking) v.toggleBookSearch();
				return true;
			},
		});
		this.addCommand({
			// No default hotkey: `h` toggles it from inside the reader and from a
			// PDF (both view-scoped keydown listeners); the command exists so the
			// pane is reachable by a bindable combo, and it is the only affordance
			// users of a customised PDF toolbar may have.
			id: "toggle-highlights-pane",
			name: "Toggle highlights & annotations pane",
			checkCallback: (checking) => {
				const reader = this.activeReaderView();
				const pdf = this.pdfGloss?.activeController() ?? null;
				if (!reader && !pdf) return false;
				if (!checking) {
					if (reader) reader.toggleHighlightsPane();
					else pdf?.togglePane();
				}
				return true;
			},
		});
		this.addCommand({
			// No default hotkey: `b` toggles it from inside the reader (see the
			// view-scoped keydown listener); the command exists so users can
			// bind their own combo.
			id: "toggle-bookmark",
			name: "Bookmark this page",
			checkCallback: (checking) => {
				const v = this.activeReaderView();
				if (!v) return false;
				if (!checking) void v.toggleBookmark();
				return true;
			},
		});
		this.addCommand({
			id: "organise-annotation-note",
			name: "Organise annotation note by chapter",
			checkCallback: (checking) => {
				const host = this.activeReaderView() ?? this.pdfGloss?.activeController() ?? null;
				if (!host?.hasCompanionDoc()) return false;
				if (!checking) void host.organiseCompanionDoc();
				return true;
			},
		});
		this.addCommand({
			id: "import-pdf-highlights",
			name: "Import highlights saved in this PDF",
			checkCallback: (checking) => {
				const pdf = this.pdfGloss?.activeController();
				if (!pdf) return false;
				if (!checking) void pdf.importHighlights();
				return true;
			},
		});
		this.addCommand({
			// No default hotkey: 3C-mode toggling is the least-used reader action
			// and Shift+Mod+3 clashes with the macOS screenshot shortcut. Exposed
			// for users to bind to a combo of their choosing.
			id: "toggle-3c-mode",
			name: "Toggle 3C mode",
			checkCallback: (checking) => {
				const v = this.activeReaderView();
				if (!v) return false;
				if (!checking) void v.toggleTmrMode();
				return true;
			},
		});
		this.addCommand({
			// Desktop-only by intent, not capability: this is what a phone's
			// queued exchanges are waiting for, so offering it on the phone would
			// just re-attempt the calls that were deferred in the first place.
			id: "process-pending-ai",
			name: "Process pending AI requests",
			checkCallback: (checking) => {
				if (Platform.isMobile) return false;
				if (!checking) void this.processPendingAiRequests();
				return true;
			},
		});
	}

	/** Drain every companion doc flagged with pending exchanges (Mobile spec,
	 *  Tier 1). Vault-wide and book-agnostic — the docs are found through
	 *  `metadataCache`, so nothing has to be open. */
	private async processPendingAiRequests(): Promise<void> {
		const provider = activeProvider(this.settings);
		if (!provider) {
			new Notice("No AI provider configured — open plugin settings.");
			return;
		}
		const docs = findFlaggedDocs(this.app);
		if (!docs.length) {
			new Notice("No pending AI requests.");
			return;
		}
		const notice = new Notice(`Processing ${docs.length} document${docs.length === 1 ? "" : "s"}…`, 0);
		let resolved = 0;
		let failed = 0;
		let rateLimited = false;
		for (const file of docs) {
			const res = await processPendingInFile(this.app, file, this.settings, provider);
			resolved += res.resolved;
			failed += res.failed;
			// The limit is per account, not per document, so the next doc would
			// hit it too. Stop and keep the rest queued.
			if (res.rateLimited) { rateLimited = true; break; }
		}
		notice.hide();
		const done = `Processed ${resolved} request${resolved === 1 ? "" : "s"}`;
		new Notice(
			rateLimited
				? `${done} — rate limited, the rest stay queued. Run again later.`
				: failed
					? `${done}, ${failed} failed.`
					: `${done}.`,
		);
		// Any open reader is now showing stale callouts.
		for (const leaf of this.app.workspace.getLeavesOfType(READER_VIEW_TYPE)) {
			const view = leaf.view;
			if (view instanceof ReaderView) void view.reloadAnnotations();
		}
	}

	private applyGlossbarCss(): void {
		// Before iOS 16.4 there are no constructed sheets; options keep their default colours there.
		if (!("adoptedStyleSheets" in document)) return;
		if (!this.glossbarSheet) {
			const sheet = this.glossbarSheet = new CSSStyleSheet();
			document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
			this.register(() => { document.adoptedStyleSheets = document.adoptedStyleSheets.filter((s) => s !== sheet); });
		}
		this.glossbarSheet.replaceSync(glossbarCss(this.settings));
	}

	/** Open a Library book in its own tab, in whichever viewer owns its format:
	 *  the reader for `.epub`, Obsidian's native viewer (which PDF Gloss then
	 *  attaches to) for `.pdf`. Both dedup onto an already-open tab, so a second
	 *  card click reveals rather than duplicates. */
	async openBookInNewTab(filePath: string): Promise<void> {
		if (!filePath.toLowerCase().endsWith(".pdf")) {
			await this.openEpubInNewTab(filePath);
			return;
		}
		const file = this.app.vault.getFileByPath(filePath);
		if (!file) return;
		const existing = this.app.workspace
			.getLeavesOfType("pdf")
			.find((leaf) => (leaf.view as { file?: TFile }).file?.path === filePath);
		if (existing) {
			await this.app.workspace.revealLeaf(existing);
			return;
		}
		const leaf = this.app.workspace.getLeaf("tab");
		await leaf.openFile(file);
		await this.app.workspace.revealLeaf(leaf);
	}

	async openEpubInNewTab(filePath: string): Promise<void> {
		// Dedup: if this book is already open in a reader tab, reveal it rather than
		// spawning a duplicate (mirrors the companion-doc dedup, and makes Library
		// card clicks idempotent). `getState().file` is the live path.
		const existing = this.app.workspace.getLeavesOfType(READER_VIEW_TYPE).find((leaf) => {
			const view = leaf.view;
			return view instanceof ReaderView && view.getState()?.file === filePath;
		});
		if (existing) {
			await this.app.workspace.revealLeaf(existing);
			return;
		}
		this._openingEpub = true;
		const leaf = this.app.workspace.getLeaf("tab");
		await leaf.setViewState({
			type: READER_VIEW_TYPE,
			active: true,
			state: { file: filePath },
		});
		await this.app.workspace.revealLeaf(leaf);
		this._openingEpub = false;
	}

	async loadSettings(): Promise<void> {
		const data = (await this.loadData()) as Partial<ThirdMindReaderSettings> | null;
		this.settings = Object.assign({}, DEFAULT_SETTINGS, data);
		this.freshInstall = data === null;
		this.settings.seenOnce = { ...this.settings.seenOnce };
		this.settings.bookPositions = { ...this.settings.bookPositions };
		this.settings.capitalsByBook = { ...this.settings.capitalsByBook };
		this.settings.capitalsExcluded = [...this.settings.capitalsExcluded];
		if (!isCapitalChoice(this.settings.chapterInitials)) this.settings.chapterInitials = DEFAULT_SETTINGS.chapterInitials;
		configureLibraryPaths(this.settings.libraryRoot, this.settings.annotationsFolder, this.settings.annotationsNoteName);
		this.settings.systemPrompts = { ...this.settings.systemPrompts };
		this.settings.glossbar = { ...this.settings.glossbar };
		let needsPersist = this.migrateApiKeysToSecretStorage();
		// Migration: prompts used to be saved in full whether edited or not, which
		// froze untouched ones at the default of the day. Unedited copies go.
		const prompts = this.settings.systemPrompts;
		for (const mode of Object.keys(DEFAULT_SYSTEM_PROMPTS) as AiPromptMode[]) {
			const text = prompts[mode];
			if (text !== undefined && isStockSystemPrompt(mode, text)) {
				delete prompts[mode];
				needsPersist = true;
			}
		}
		// Migration: the model used to fall back to a hardcoded id per kind when
		// `defaultModel` was unset, so an Anthropic/OpenAI provider added before
		// this could be saved without one and still work. That fallback is gone
		// — the model is now exactly what the picker shows — so stamp the same
		// id onto anything that relied on it. Local providers are skipped: they
		// had no fallback to lose, and their model list is the server's.
		for (const provider of this.settings.aiProviders) {
			if (provider.defaultModel) continue;
			const starter = starterModel(provider.kind);
			if (!starter) continue;
			provider.defaultModel = starter;
			needsPersist = true;
		}
		// Migration: installs predating the AI master switch that already have a
		// provider configured come up with AI on, so they don't silently drop to
		// Lite (matches the "auto-on with provider" rule for new providers).
		if (data && data.aiFeaturesEnabled === undefined && this.settings.aiProviders.length > 0) {
			this.settings.aiFeaturesEnabled = true;
			needsPersist = true;
		}
		// Migration: "default" named the visible option until Muted became the
		// default. Every install stores it, so it can't mean anyone chose it.
		if ((this.settings.readerAdjacentPages as string) === "default") {
			this.settings.readerAdjacentPages = "muted";
			needsPersist = true;
		}
		if (this.adoptQuickHighlight(data?.quickHighlight)) needsPersist = true;
		// Object.assign copies unknown stored keys onto settings, so the migrated
		// booleans have to be deleted after reading or they persist forever.
		const legacy = (data ?? {}) as Record<string, unknown>;
		const stored = this.settings as unknown as Record<string, unknown>;
		if ("phoneChapterLeft" in stored) {
			if (stored.phoneChapterLeft === "time") this.settings.chapterLeft = "time";
			delete stored.phoneChapterLeft;
			needsPersist = true;
		}
		if (legacy.helpShown === true) { this.settings.seenOnce["help-modal"] = true; needsPersist = true; }
		if ("feedbackHintShown" in stored || "helpShown" in stored) {
			delete stored.feedbackHintShown;
			delete stored.helpShown;
			needsPersist = true;
		}
		// An install that already has settings on disk has been through setup, so
		// the first-run folder prompt must never fire retroactively.
		if (!this.freshInstall && !this.settings.seenOnce["library-setup"]) {
			this.settings.seenOnce["library-setup"] = true;
			needsPersist = true;
		}
		if (needsPersist) await this.persistSettings();
	}

	/** `mobile` was stored as off on every install, chosen or not, so its off says nothing.
	 *  An off on desktop was chosen, and stands for both. */
	private adoptQuickHighlight(stored: { desktop?: boolean; touch?: boolean; mobile?: boolean } | undefined): boolean {
		const defaults = DEFAULT_SETTINGS.quickHighlight;
		const desktop = stored?.desktop ?? defaults.desktop;
		const touch = stored?.touch ?? (stored?.mobile || desktop);
		this.settings.quickHighlight = { desktop, touch };
		return stored !== undefined && (stored.touch === undefined || stored.mobile !== undefined);
	}

	/** Whether this prompt has already fired in this vault. */
	hasSeen(key: OneTimeKey): boolean {
		return this.settings.seenOnce[key] === true;
	}

	/** Record a one-shot prompt as fired. Awaited *before* the prompt is shown,
	 *  so a crash between showing and saving can't resurrect it. */
	async markSeen(key: OneTimeKey): Promise<void> {
		if (this.settings.seenOnce[key]) return;
		this.settings.seenOnce[key] = true;
		await this.persistSettings();
	}

	/** Move any legacy plaintext API keys out of data.json and into Obsidian's
	 *  encrypted secret storage, then resolve every provider's runtime
	 *  `apiKey` from storage. Returns true if a migration write occurred. */
	private migrateApiKeysToSecretStorage(): boolean {
		let migrated = false;
		for (const provider of this.settings.aiProviders) {
			if (provider.apiKey && !provider.apiKeyId) {
				const id = `tmr-apikey-${this.randomSecretId()}`;
				this.app.secretStorage.setSecret(id, provider.apiKey);
				provider.apiKeyId = id;
				migrated = true;
			}
			provider.apiKey = provider.apiKeyId
				? (this.app.secretStorage.getSecret(provider.apiKeyId) ?? undefined)
				: undefined;
		}
		return migrated;
	}

	private randomSecretId(): string {
		return (Math.random().toString(36) + Math.random().toString(36))
			.replace(/[^a-z0-9]/g, "")
			.slice(0, 16);
	}

	/** Write settings to disk with resolved API keys stripped — only the
	 *  `apiKeyId` reference is persisted, never the key itself. */
	async persistSettings(): Promise<void> {
		await this.adoptNewerPositions();
		configureLibraryPaths(this.settings.libraryRoot, this.settings.annotationsFolder, this.settings.annotationsNoteName);
		const data: ThirdMindReaderSettings = {
			...this.settings,
			aiProviders: this.settings.aiProviders.map((p) => {
				const copy = { ...p };
				delete copy.apiKey;
				return copy;
			}),
		};
		await this.saveData(data);
	}

	async onExternalSettingsChange(): Promise<void> {
		await this.adoptNewerPositions();
	}

	/** Take every book whose position on disk is newer than ours, so writing a
	 *  stale in-memory copy of data.json can never roll a book back. */
	private async adoptNewerPositions(): Promise<void> {
		const disk = (await this.loadData().catch(() => null)) as Partial<ThirdMindReaderSettings> | null;
		for (const [path, pos] of Object.entries(disk?.bookPositions ?? {})) {
			if (this.droppedPositions.has(path)) continue;
			const ours = this.settings.bookPositions[path];
			if (ours && (pos.lastRead ?? 0) <= (ours.lastRead ?? 0)) continue;
			this.settings.bookPositions[path] = pos;
			if (pos.pct !== undefined) this.updateLibraryProgress(path, pos.pct);
		}
	}

	async saveSettings(): Promise<void> {
		await this.persistSettings();
		this.applyBodyClasses();
		this.app.workspace.getLeavesOfType(READER_VIEW_TYPE).forEach((leaf) => {
			const view = leaf.view;
			if (view instanceof ReaderView) {
				view.syncPageFlow();
				view.syncCapitals();
				view.applyThemeClasses();
				view.applyAiFeaturesState();
				view.applyReaderAppearance();
				view.refreshChapterPlace();
			}
		});
		this.app.workspace.getLeavesOfType(LIBRARY_VIEW_TYPE).forEach((leaf) => {
			const view = leaf.view;
			if (view instanceof LibraryView) view.applyThemeClasses();
		});
		this.pdfGloss?.applySettings();
	}

	/** Open (or reveal) the Library home view, reusing an already-open Library
	 *  leaf rather than spawning duplicates. */
	private async activateLibraryView(): Promise<void> {
		const { workspace } = this.app;
		let leaf = workspace.getLeavesOfType(LIBRARY_VIEW_TYPE)[0];
		if (!leaf) {
			leaf = workspace.getLeaf("tab");
			await leaf.setViewState({ type: LIBRARY_VIEW_TYPE, active: true });
		}
		await workspace.revealLeaf(leaf);
	}
}

// ─── REGION: Settings Tab ────────────────────────────────────────────────────
/** Plugin settings tab. AI provider configuration only — theme/3C-mode
 *  toggles live in the ToC footer (per-leaf, immediate-effect surface).
 *
 *  Each provider is rendered as an inline editor with a "Test connection"
 *  button (calls `probeProvider()`) and a delete affordance. The default-
 *  model picker selects which provider new conversations use; every mode
 *  falls through to `primaryProviderId`. */
// ─── Feedback form ───────────────────────────────────────────────────────────
// Anonymous Google Form opened in the browser, with plugin/Obsidian/OS versions prefilled.
const KOFI_URL = "https://ko-fi.com/M7I223W2ID";
const FEEDBACK_FORM_BASE =
	"https://docs.google.com/forms/d/e/1FAIpQLSeHKYS9X0lG4ty2ZiRTry5FDBl2GOCbeeBxBBsGbRKdHVBlRg/viewform";
const FEEDBACK_ENTRY = {
	pluginVersion: "entry.1098526630",
	obsidianVersion: "entry.855869142",
	os: "entry.1381515979",
};

function feedbackOsLabel(): string {
	if (Platform.isMacOS) return "macOS";
	if (Platform.isWin) return "Windows";
	if (Platform.isLinux) return "Linux";
	if (Platform.isIosApp) return "iOS";
	if (Platform.isAndroidApp) return "Android";
	return "Unknown";
}

/** Build the prefilled Google Form URL. OS comes from Obsidian's `Platform` (not
 *  `navigator`, which the ESLint plugin flags). Opened in the system browser. */
function buildFeedbackUrl(pluginVersion: string): string {
	const params = new URLSearchParams({ usp: "pp_url" });
	params.set(FEEDBACK_ENTRY.pluginVersion, pluginVersion);
	params.set(FEEDBACK_ENTRY.obsidianVersion, apiVersion);
	params.set(FEEDBACK_ENTRY.os, feedbackOsLabel());
	return `${FEEDBACK_FORM_BASE}?${params.toString()}`;
}

/** Thoreau, Walden (1854). Book prose, not UI copy, so kept out of the
 *  sentence-case lint, which would lowercase every "I". */
const APPEARANCE_SAMPLE = [
	"I went to the woods because I wished to live deliberately, to front only the essential facts of life, and see if I could not learn what it had to teach, and not, when I came to die, discover that I had not lived.",
	"I did not wish to live what was not life, living is so dear; nor did I wish to practise resignation, unless it was quite necessary.",
];

export class TmrSettingTab extends PluginSettingTab {
	constructor(app: App, private plugin: ThirdMindReader) {
		super(app, plugin);
	}

	/** Committed on blur/Enter rather than per keystroke, so a half-typed path
	 *  or name never becomes a real setting. */
	private commitOnBlur(input: HTMLInputElement, commit: (raw: string) => void): void {
		input.addEventListener("blur", () => commit(input.value));
		input.addEventListener("keydown", (e) => {
			if (e.key === "Enter") {
				e.preventDefault();
				input.blur();
			}
		});
	}

	private addFolderInput(setting: Setting, value: string, placeholder: string, commit: (raw: string) => void): void {
		setting.addText((t) => {
			t.setPlaceholder(placeholder).setValue(value);
			new FolderSuggest(this.app, t.inputEl);
			this.commitOnBlur(t.inputEl, commit);
		});
	}

	private renderLibraryFolderSetting(setting: Setting): void {
		setting.setDesc("Vault folder holding your books. Point this at a folder you already keep EPUBs and PDFs in — it will be created if it doesn't exist.");
		this.addFolderInput(setting, this.plugin.settings.libraryRoot, DEFAULT_LIBRARY_ROOT, (raw) => {
			const target = normalizePath(raw.trim() || DEFAULT_LIBRARY_ROOT);
			if (target === this.plugin.settings.libraryRoot) return;
			void this.plugin.applyLibraryRoot(target).then(() => this.update());
		});
	}

	private async organiseAllNotes(): Promise<void> {
		const { settings } = this.plugin;
		const books = await scanLibrary(this.app.vault, settings.libraryOverrides, settings.bookPositions);
		const targets = await this.plugin.findUnorganisedNotes(books);
		if (targets.length) await this.plugin.organiseNotes(targets);
		else new Notice("All annotation notes are already organised by chapter.");
	}

	private renderAnnotationsFolderSetting(setting: Setting): void {
		setting.setDesc(`Where new annotation notes are created. Leave blank to use ${defaultAnnotationsPath()}. Existing notes are found wherever they are, so moving them by hand is safe.`);
		this.addFolderInput(setting, this.plugin.settings.annotationsFolder, defaultAnnotationsPath(), (raw) => {
			if (raw.trim() === this.plugin.settings.annotationsFolder) return;
			void this.plugin.applyAnnotationsFolder(raw).then(() => this.update());
		});
	}

	private renderNoteNameSetting(setting: Setting): void {
		setting.setDesc(`{{title}} stands for the book's title, so the note for Dune will be called "${companionDocName("Dune")}". Existing notes keep their names, and you can rename them yourself without losing the link to the book.`);
		setting.addText((t) => {
			t.setPlaceholder(DEFAULT_NOTE_NAME).setValue(this.plugin.settings.annotationsNoteName);
			this.commitOnBlur(t.inputEl, (raw) => {
				if (raw === this.plugin.settings.annotationsNoteName) return;
				const name = cleanNoteName(raw);
				if (name === null) {
					new Notice("The note name needs {{title}} in it, so each book gets its own note.");
					t.setValue(this.plugin.settings.annotationsNoteName);
					return;
				}
				this.plugin.settings.annotationsNoteName = name;
				void this.plugin.saveSettings().then(() => this.update());
			});
		});
	}

	private appearancePage(): SettingDefinitionPage {
		const fontOptions: Record<string, string> = {};
		for (const [id, font] of Object.entries(READER_FONTS)) fontOptions[id] = font.label;
		const percent = (n: number): string => `${Math.round(n * 100)}%`;
		return {
			type: "page",
			name: "Appearance",
			desc: "Font, text size, spacing and margins for book text.",
			displayValue: () => {
				const settings = this.plugin.settings;
				const font = (READER_FONTS[settings.readerFont] ?? READER_FONTS.default).label;
				return `${font} · ${settings.readerFontSize === null ? "app size" : `${settings.readerFontSize}px`}`;
			},
			items: [
				{
					name: "Preview",
					searchable: false,
					render: (setting) => this.renderSample(setting),
				},
				{
					type: "group",
					heading: "Text",
					items: [
						{
							name: "Font",
							desc: "Reader default is Labrada in 3C mode and Obsidian's text font otherwise.",
							control: { type: "dropdown", key: "readerFont", options: fontOptions },
						},
						{
							type: "page",
							name: "Chapter initials",
							desc: "The ornamental capital that opens each chapter. A book's menu in the Library can pick one for that book alone.",
							displayValue: () => {
								const { capitalsMode, chapterInitials } = this.plugin.settings;
								return capitalsMode === "one" ? CAPITAL_CHOICES[chapterInitials] ?? "" : CAPITAL_MODES[capitalsMode];
							},
							items: [
								{
									name: "Mode",
									desc: "New each open picks a style from the rotation every time you open a book. Vary by book gives each book a style of its own and keeps it. One style uses the same one everywhere.",
									control: { type: "dropdown", key: "capitalsMode", options: CAPITAL_MODES },
								},
								{
									name: "Style",
									searchable: false,
									visible: () => this.plugin.settings.capitalsMode === "one",
									render: (setting) => this.renderCapitalPicker(setting),
								},
								{
									name: "In rotation",
									desc: "Styles with a border are in the rotation. Click one to add or remove it.",
									searchable: false,
									visible: () => this.plugin.settings.capitalsMode !== "one",
									render: (setting) => this.renderCapitalPool(setting),
								},
							],
						},
						{
							name: "Use Obsidian's text size",
							desc: "Book text matches Appearance → Font size, so it changes with the rest of the app. Turn this off to set a size for the reader alone.",
							control: { type: "toggle", key: "followAppTextSize" },
						},
						{
							name: "Reader text size",
							desc: "Size of book text in pixels. Affects the reader only — notes and the rest of Obsidian are untouched.",
							visible: () => this.plugin.settings.readerFontSize !== null,
							render: (setting) => this.renderLiveSlider(setting, {
								min: READER_FONT_MIN,
								max: READER_FONT_MAX,
								step: 1,
								current: this.plugin.settings.readerFontSize ?? appTextSize(),
								format: String,
								resetTooltip: "Match Obsidian's text size",
								save: (n) => { this.plugin.settings.readerFontSize = n ?? appTextSize(); },
								sampleVar: ["--tmr-font-size", "px"],
							}),
						},
						this.appearanceSlider({
							key: "readerLineHeight",
							name: "Line spacing",
							desc: "Height of each line, as a multiple of the text size.",
							fallback: APPEARANCE_DEFAULTS.lineHeight,
							min: 1.2, max: 2.2, step: 0.05,
							format: (n) => n.toFixed(2),
							sampleVar: ["--tmr-line-height", ""],
						}),
						this.appearanceSlider({
							key: "readerParagraphSpacing",
							name: "Paragraph spacing",
							desc: "Gap between paragraphs, as a multiple of the text size.",
							fallback: APPEARANCE_DEFAULTS.paragraphSpacing,
							min: 0, max: 2, step: 0.1,
							format: (n) => n.toFixed(1),
							sampleVar: ["--tmr-para-spacing", "em"],
						}),
					],
				},
				{
					type: "group",
					heading: "Page",
					items: [
						this.appearanceSlider({
							key: "readerLineWidth",
							name: "Line width",
							desc: "Longest a line of text can run, relative to Obsidian's readable line length. Matters most in a wide window.",
							fallback: APPEARANCE_DEFAULTS.lineWidth,
							min: 0.6, max: 1.5, step: 0.05,
							format: percent,
						}),
						this.appearanceSlider({
							key: "readerMargins",
							name: "Margins",
							desc: "Space kept clear at the sides of the page. Matters most in a narrow window or on a phone.",
							fallback: APPEARANCE_DEFAULTS.margins,
							min: 0.5, max: 3, step: 0.1,
							format: percent,
						}),
						{
							name: "Page turns",
							desc: Platform.isPhone
								? "Vertical pages turn with a swipe up, and a selection can run on past the end of the page. Applies to this phone only."
								: "Vertical pages turn with a scroll, ↑ and ↓, or the space bar. Applies to this device only.",
							visible: Platform.isPhone || !Platform.isMobile,
							control: { type: "dropdown", key: "pageFlow", options: { vertical: "Vertical", paged: "Sideways" } },
						},
						{
							name: "Neighbouring pages",
							desc: "The edges of the previous and next pages that show in the side margins on desktop, when pages turn sideways. Phones and tablets always hide them.",
							control: {
								type: "dropdown",
								key: "readerAdjacentPages",
								options: { visible: "Visible", muted: "Muted", hidden: "Hidden" },
							},
						},
						{
							name: "Line under page",
							desc: "What it says while you read. The other one shows when the toolbar is up.",
							visible: Platform.isPhone,
							control: {
								type: "dropdown",
								key: "phoneReadingLine",
								options: { page: "Book page number", left: "Left in chapter" },
							},
						},
						{
							name: "Left in chapter",
							desc: `${Platform.isPhone
								? "Count what's left in scrolls or taps, or in time at your own pace."
								: "Beside the progress bar, show which page of the chapter you're on, or the time left in it at your own pace."} The pace is learned from your page turns on this device, and the clock stops while you select, annotate or type.`,
							control: {
								type: "dropdown",
								key: "chapterLeft",
								options: { turns: Platform.isPhone ? "Scrolls or taps" : "Page count", time: "Time" },
							},
						},
						{
							name: "Translucent background in 3C mode",
							desc: "With Obsidian's Translucent window on, let the desktop show through the reader and Library in 3C dark mode. Off keeps the 3C background solid.",
							visible: Platform.isDesktopApp,
							control: { type: "toggle", key: "translucent3c" },
						},
					],
				},
				{
					type: "group",
					items: [
						{
							name: "Reset appearance",
							desc: "Return everything on this page to its default.",
							action: () => void this.resetAppearance(),
						},
					],
				},
			],
		};
	}

	private appearanceSlider(spec: {
		key: "readerLineHeight" | "readerParagraphSpacing" | "readerLineWidth" | "readerMargins";
		name: string;
		desc: string;
		fallback: number;
		min: number;
		max: number;
		step: number;
		format: (n: number) => string;
		sampleVar?: [name: string, unit: string];
	}): SettingDefinition {
		return {
			name: spec.name,
			desc: spec.desc,
			render: (setting) => this.renderLiveSlider(setting, {
				min: spec.min,
				max: spec.max,
				step: spec.step,
				current: this.plugin.settings[spec.key] ?? spec.fallback,
				format: spec.format,
				resetTooltip: "Restore default",
				// Back at the default counts as "never moved", so a retuned default
				// still reaches this user.
				save: (n) => { this.plugin.settings[spec.key] = n === null || n === spec.fallback ? null : n; },
				sampleVar: spec.sampleVar,
			}),
		};
	}

	/** Previews while dragging and saves on release: every save re-flows the open
	 *  book. `save(null)` is the reset button. */
	private renderLiveSlider(setting: Setting, spec: {
		min: number;
		max: number;
		step: number;
		current: number;
		format: (n: number) => string;
		resetTooltip: string;
		save: (n: number | null) => void;
		sampleVar?: [name: string, unit: string];
	}): void {
		setting.addExtraButton(b => b
			.setIcon("rotate-ccw")
			.setTooltip(spec.resetTooltip)
			.onClick(async () => {
				spec.save(null);
				await this.plugin.saveSettings();
				this.update();
			}));
		setting.addSlider(s => {
			s.setLimits(spec.min, spec.max, spec.step)
				.setDisplayFormat(spec.format)
				.setValue(spec.current)
				.setInstant(false)
				.onChange(async (n) => {
					spec.save(n);
					await this.plugin.saveSettings();
				});
			const { sampleVar } = spec;
			if (!sampleVar) return;
			s.sliderEl.addEventListener("input", () => {
				this.sampleEl?.style.setProperty(sampleVar[0], `${s.sliderEl.value}${sampleVar[1]}`);
			});
		});
	}

	private sampleEl: HTMLElement | null = null;

	private renderSample(setting: Setting): () => void {
		setting.settingEl.addClass("tmr-settings-sample-row");
		const sample = setting.controlEl.createDiv({ cls: "tmr-settings-sample" });
		for (const text of APPEARANCE_SAMPLE) sample.createEl("p", { text });
		this.sampleEl = sample;
		this.styleSample();
		return () => {
			if (this.sampleEl === sample) this.sampleEl = null;
		};
	}

	private renderCapitalPicker(setting: Setting): () => void {
		setting.settingEl.addClass("tmr-settings-capital-row");
		const grid = renderCapitalGrid(setting.settingEl, this.plugin, "A", [
			...CAPITAL_FAMILIES.map((family) => ({ choice: family.id, label: family.name, family })),
			{ choice: "classic", label: CAPITAL_CHOICES.classic, family: null },
			{ choice: "off", label: CAPITAL_CHOICES.off, family: null, look: "plain" as const },
		], (choice) => {
			if (choice !== null) void this.setControlValue("chapterInitials", choice);
		});
		grid.select(this.plugin.settings.chapterInitials);
		return () => grid.el.remove();
	}

	private renderCapitalPool(setting: Setting): () => void {
		setting.settingEl.addClass("tmr-settings-capital-row");
		const settings = this.plugin.settings;
		const showPool = () => grid.select(...capitalPool(settings.capitalsExcluded).map((f) => f.id));
		const grid = renderCapitalGrid(setting.settingEl, this.plugin, "A",
			CAPITAL_FAMILIES.map((family) => ({ choice: family.id, label: family.name, family })),
			(id) => {
				if (id === null) return;
				settings.capitalsExcluded = toggleInPool(settings.capitalsExcluded, id);
				showPool();
				void this.plugin.saveSettings();
			});
		showPool();
		return () => grid.el.remove();
	}

	/** The sample sits outside the reader, so the reader's default font is
	 *  resolved here rather than inherited from its 3C-mode tokens. */
	private styleSample(): void {
		if (!this.sampleEl) return;
		const settings = this.plugin.settings;
		const vars = appearanceVars(settings);
		vars["--tmr-body-font"] ??= settings.tmrMode === "3c"
			? READER_FONTS.labrada.family
			: READER_FONTS.obsidian.family;
		applyCssVars(this.sampleEl, vars);
	}

	private async resetAppearance(): Promise<void> {
		const settings = this.plugin.settings;
		settings.readerFont = DEFAULT_SETTINGS.readerFont;
		settings.readerFontSize = DEFAULT_SETTINGS.readerFontSize;
		settings.readerLineHeight = DEFAULT_SETTINGS.readerLineHeight;
		settings.readerParagraphSpacing = DEFAULT_SETTINGS.readerParagraphSpacing;
		settings.readerLineWidth = DEFAULT_SETTINGS.readerLineWidth;
		settings.readerMargins = DEFAULT_SETTINGS.readerMargins;
		settings.readerAdjacentPages = DEFAULT_SETTINGS.readerAdjacentPages;
		this.app.saveLocalStorage(PAGE_FLOW_KEY, null);
		settings.capitalsMode = DEFAULT_SETTINGS.capitalsMode;
		settings.chapterInitials = DEFAULT_SETTINGS.chapterInitials;
		settings.phoneReadingLine = DEFAULT_SETTINGS.phoneReadingLine;
		settings.chapterLeft = DEFAULT_SETTINGS.chapterLeft;
		settings.translucent3c = DEFAULT_SETTINGS.translucent3c;
		await this.plugin.saveSettings();
		this.update();
	}

	getSettingDefinitions(): SettingDefinitionItem[] {
		return [
			{
				type: "group",
				heading: "Reading",
				items: [
					this.appearancePage(),
					{
						name: "Enable AI features",
						desc: "Master switch for the AI Gloss modes (Explain/Examine/Exclaim/Enquiry) and the Conversations pane. When off, the reader runs Lite: the GlossBar shows only Emphasise and the Highlights pane drops its tab bar. Auto-enables when you add your first provider.",
						control: { type: "toggle", key: "aiFeaturesEnabled" },
					},
					this.aiPage(),
					glossbarPage(this.plugin, this.app, () => this.update()),
					{
						name: "Quick highlight",
						desc: "Selecting text opens the Emphasise note straight away instead of showing the one-tile GlossBar. "
							+ (Platform.isMobile
								? "Send an empty note to just highlight; the keyboard waits until you tap the note. Computers have their own switch."
								: "Press Enter on an empty note to just highlight. Phones and tablets share their own switch."),
						visible: () => !this.plugin.settings.aiFeaturesEnabled,
						control: { type: "toggle", key: "quickHighlight" },
					},
				],
			},
			{
				type: "group",
				heading: "Library",
				items: [
					{
						name: "Library folder",
						desc: "Vault folder holding your books.",
						render: (setting) => this.renderLibraryFolderSetting(setting),
					},
					{
						name: "Book cards",
						desc: "What each book on the shelf shows. A book without cover art gets one set from its title.",
						control: { type: "dropdown", key: "libraryCards", options: LIBRARY_CARD_STYLES },
					},
					{
						type: "page",
						name: "Import books",
						desc: "Copy books and PDFs into your library, one at a time or a folder at once.",
						visible: Platform.isDesktopApp,
						page: () => customSettingPage((el) => this.renderImportSection(el)),
					},
				],
			},
			{
				type: "group",
				heading: "Annotation notes",
				items: [
					{
						name: "Annotations folder",
						desc: "Where new annotation notes are created.",
						render: (setting) => this.renderAnnotationsFolderSetting(setting),
					},
					{
						name: "Note name",
						desc: "What new annotation notes are called.",
						render: (setting) => this.renderNoteNameSetting(setting),
					},
					{
						name: "Annotations start",
						desc: "Whether new annotations are written folded or open in the note. To change the ones already there, use Expand or Collapse all annotations from the note's header or the command palette.",
						control: {
							type: "dropdown",
							key: "annotationsExpanded",
							options: { collapsed: "Collapsed", expanded: "Expanded" },
						},
					},
					{
						name: "Organise by chapter",
						desc: "Move the annotations in older notes under chapter headings, in book order. Notes that are already organised are left as they are, and so is any text you've added.",
						render: (setting) => {
							setting.addButton((b) => b
								.setButtonText("Organise notes")
								.onClick(() => void this.organiseAllNotes()));
						},
					},
				],
			},
			{
				type: "group",
				items: [
					{
						name: "Help and feedback",
						aliases: ["How to use", "Feedback", "Tip jar"],
						render: (setting) => this.renderFooterButtons(setting),
					},
				],
			},
		];
	}

	getControlValue(key: string): unknown {
		const settings = this.plugin.settings;
		switch (key) {
			case "followAppTextSize": return settings.readerFontSize === null;
			case "readerFont": return settings.readerFont;
			case "pageFlow": return verticalPagesOn(this.app) || stackedSpreadsOn(this.app) ? "vertical" : "paged";
			case "readerAdjacentPages": return settings.readerAdjacentPages;
			case "phoneReadingLine": return settings.phoneReadingLine;
			case "chapterLeft": return settings.chapterLeft;
			case "capitalsMode": return settings.capitalsMode;
			case "chapterInitials": return settings.chapterInitials;
			case "annotationsExpanded": return settings.annotationsExpanded ? "expanded" : "collapsed";
			case "libraryCards": return settings.libraryCards;
			case "quickHighlight": return settings.quickHighlight[Platform.isMobile ? "touch" : "desktop"];
			case "primaryProviderId": return settings.aiDefaults.primaryProviderId ?? "";
			case "aiFeaturesEnabled":
			case "streaming":
			case "deferAiToDesktop":
			case "translucent3c":
				return settings[key];
			default: return undefined;
		}
	}

	async setControlValue(key: string, value: unknown): Promise<void> {
		const settings = this.plugin.settings;
		switch (key) {
			case "followAppTextSize":
				// Seeded with the size already on screen, so flipping the switch
				// off changes nothing until the slider moves.
				settings.readerFontSize = value ? null : appTextSize();
				break;
			case "readerFont":
				settings.readerFont = typeof value === "string" && value in READER_FONTS
					? value as ReaderFont
					: "default";
				break;
			case "pageFlow":
				this.app.saveLocalStorage(PAGE_FLOW_KEY, value === "paged" ? "paged" : "vertical");
				break;
			case "readerAdjacentPages":
				settings.readerAdjacentPages = value === "visible" || value === "hidden" ? value : "muted";
				break;
			case "phoneReadingLine":
				settings.phoneReadingLine = value === "left" ? "left" : "page";
				break;
			case "chapterLeft":
				settings.chapterLeft = value === "time" ? "time" : "turns";
				break;
			case "capitalsMode":
				settings.capitalsMode = isCapitalMode(value) ? value : DEFAULT_SETTINGS.capitalsMode;
				break;
			case "chapterInitials":
				settings.chapterInitials = isCapitalChoice(value) ? value : DEFAULT_SETTINGS.chapterInitials;
				break;
			case "annotationsExpanded":
				settings.annotationsExpanded = value === "expanded";
				break;
			case "libraryCards":
				settings.libraryCards = typeof value === "string" && value in LIBRARY_CARD_STYLES
					? value as LibraryCardStyle
					: "both";
				break;
			case "quickHighlight":
				settings.quickHighlight[Platform.isMobile ? "touch" : "desktop"] = value === true;
				break;
			case "primaryProviderId":
				settings.aiDefaults.primaryProviderId = typeof value === "string" && value ? value : null;
				break;
			case "aiFeaturesEnabled":
			case "streaming":
			case "deferAiToDesktop":
			case "translucent3c":
				settings[key] = value === true;
				break;
			default: return;
		}
		// Not the base class's saveData: saveSettings also pushes the change to
		// every open reader, Library and PDF view.
		await this.plugin.saveSettings();
		this.styleSample();
		if (key === "followAppTextSize" || key === "chapterInitials" || key === "capitalsMode") this.update();
	}

	private renderFooterButtons(setting: Setting): void {
		setting.settingEl.addClass("tmr-settings-footer-row");
		const row = setting.controlEl.createDiv({ cls: "tmr-settings-footer" });

		const tile = (label: string, icon: string, onClick: () => void): void => {
			const btn = row.createEl("button", { cls: "tmr-settings-footer-btn" });
			setIcon(btn.createSpan({ cls: "tmr-settings-footer-icon" }), icon);
			btn.createSpan({ cls: "tmr-settings-footer-label", text: label });
			btn.addEventListener("click", onClick);
		};

		tile("How to use", "circle-help", () => new HelpModal(this.app, this.plugin.settings).open());
		tile("Feedback", "message-square", () => {
			window.open(buildFeedbackUrl(this.plugin.manifest.version), "_blank");
		});
		tile("Tip jar", "coffee", () => { window.open(KOFI_URL, "_blank"); });
	}

	private aiPage(): SettingDefinitionPage {
		const settings = this.plugin.settings;
		const primaryOptions: Record<string, string> = { "": "(None)" };
		for (const p of settings.aiProviders) primaryOptions[p.id] = `${p.id} (${p.kind})`;
		return {
			type: "page",
			name: "AI",
			desc: "Providers and the default model.",
			displayValue: () => this.plugin.settings.aiDefaults.primaryProviderId
				?? this.plugin.settings.aiProviders[0]?.id
				?? "No provider",
			visible: () => this.plugin.settings.aiFeaturesEnabled,
			items: [
				{
					type: "list",
					heading: "Providers",
					emptyState: "No providers yet. Local options use an OpenAI-compatible endpoint with the default port prefilled (LM Studio :1234, Ollama :11434). Anthropic, OpenAI, Gemini and OpenRouter need an API key — OpenRouter carries free model variants, which is the cheapest way to run AI on a phone.",
					addItem: { name: "Add provider", action: (el) => this.openAddProviderMenu(el) },
					onDelete: (idx) => void this.removeProvider(idx),
					items: this.providerPages(),
				},
				{
					type: "group",
					heading: "Default model",
					items: [
						{
							name: "Primary provider",
							desc: "Used for new AI conversations unless a per-mode override is set.",
							control: { type: "dropdown", key: "primaryProviderId", options: primaryOptions },
						},
						{
							name: "Stream responses",
							desc: "Show AI replies token-by-token as they generate, with a live "
								+ "\"Loading model…\" → \"Thinking…\" indicator. Applies to local "
								+ "providers (LM Studio, Ollama); cloud providers always buffer."
								+ (Platform.isMobileApp
									// Streaming needs a raw fetch; mobile routes through Obsidian's
									// `requestUrl`, which returns a complete response.
									? " On mobile, replies usually arrive complete rather than streaming."
									: ""),
							control: { type: "toggle", key: "streaming" },
						},
						{
							// Nothing to defer *to* from a desktop session.
							name: "Defer AI to desktop",
							desc: "Queue AI requests into the companion doc instead of calling a "
								+ "provider from this device. A desktop session answers them the "
								+ "next time it opens the book, or via the \"Process pending AI "
								+ "requests\" command. Requests are queued automatically when no "
								+ "provider is reachable, whether or not this is on.",
							visible: Platform.isMobile,
							control: { type: "toggle", key: "deferAiToDesktop" },
						},
					],
				},
			],
		};
	}

	private providerPages(): SettingDefinitionPage[] {
		// Obsidian opens sub-pages by name, so two providers sharing an id would
		// both open the first one.
		const taken = new Set<string>();
		return this.plugin.settings.aiProviders.map((provider) => {
			const base = provider.id || "(unnamed)";
			let name = base;
			for (let n = 2; taken.has(name); n++) name = `${base} (${n})`;
			taken.add(name);
			const runtime = provider.localRuntime === "lm-studio" ? " · LM Studio"
				: provider.localRuntime === "ollama" ? " · Ollama" : "";
			return {
				type: "page",
				name,
				desc: `${provider.kind}${runtime}`,
				page: () => customSettingPage((el, page) => this.renderProviderEditor(el, provider, page)),
			};
		});
	}

	/** Local-first: on-device providers lead the menu. */
	private openAddProviderMenu(anchor: HTMLElement): void {
		const menu = new Menu();
		const option = (title: string, add: () => Promise<void>): void => {
			menu.addItem((item) => item.setTitle(title).onClick(() => void add()));
		};
		option("LM Studio (local)", () => this.addProvider("openai-compatible", "lm-studio"));
		option("Ollama (local)", () => this.addProvider("openai-compatible", "ollama"));
		option("OpenAI-compatible (local)", () => this.addProvider("openai-compatible", "generic"));
		option("Anthropic", () => this.addProvider("anthropic"));
		option("OpenAI", () => this.addProvider("openai"));
		option("Google Gemini", () => this.addProvider("gemini"));
		option("OpenRouter", () => this.addProvider("openai-compatible", "generic", "openrouter"));
		const rect = anchor.getBoundingClientRect();
		menu.showAtPosition({ x: rect.left, y: rect.bottom });
	}

	private async removeProvider(idx: number): Promise<boolean> {
		const settings = this.plugin.settings;
		const provider = settings.aiProviders[idx];
		if (!provider) return false;
		const label = provider.id || `this ${provider.kind} provider`;
		if (!await confirmAction(this.app, "Remove provider?", `Remove ${label} from Third Mind Reader?`, "Remove")) return false;
		const [removed] = settings.aiProviders.splice(idx, 1);
		if (removed && settings.aiDefaults.primaryProviderId === removed.id) {
			// Hand the slot to whoever resolution would have fallen back to anyway,
			// so the dropdown keeps naming the provider actually in use.
			settings.aiDefaults.primaryProviderId = settings.aiProviders[0]?.id ?? null;
		}
		await this.plugin.saveSettings();
		this.update();
		return true;
	}

	private renderProviderEditor(parent: HTMLElement, provider: AiProvider, page: SettingPage): void {
		const group = new SettingGroup(parent);
		const row = (): Setting => {
			let setting!: Setting;
			group.addSetting((s) => { setting = s; });
			return setting;
		};

		row()
			.setName("Identifier")
			.setDesc("User-facing name shown in the model picker.")
			.addText(t => t.setValue(provider.id).onChange(async v => {
				const defaults = this.plugin.settings.aiDefaults;
				if (defaults.primaryProviderId === provider.id) defaults.primaryProviderId = v;
				provider.id = v;
				await this.plugin.saveSettings();
				this.update();
			}));

		if (provider.kind === "openai-compatible") {
			row()
				.setName("Endpoint")
				.setDesc(Platform.isMobileApp
					// A phone has no model server of its own, so the only local
					// provider it can reach is one on the network. Say what that
					// costs up front — the CORS toggle is server-side and is the
					// step people get stuck on (Mobile spec, Tier 3).
					? "Base URL of a model server on your network — e.g. http://192.168.1.20:1234. "
						+ "localhost will not work here: it means this device. The server must "
						+ "also allow cross-origin requests (LM Studio: enable CORS; Ollama: set "
						+ "OLLAMA_ORIGINS=*). The /v1/chat/completions path is appended automatically."
					: "Base URL — e.g. http://localhost:1234 (LM Studio), http://localhost:11434 (Ollama), or a hosted service such as https://openrouter.ai/api. The /v1/chat/completions path is appended automatically.")
				.addText(t => t.setValue(provider.endpoint ?? "").onChange(async v => {
					provider.endpoint = v;
					await this.plugin.saveSettings();
				}));
		}

		{
			// Shown for every kind, including openai-compatible. That kind names
			// a *wire format*, not a location: OpenRouter, Groq and a hosted vLLM
			// all speak it behind a key, and the transport has always sent
			// `Authorization: Bearer` when one is set — only this field was
			// missing, so those services were unconfigurable for no reason.
			const optional = provider.kind === "openai-compatible";
			row()
				.setName("API key")
				.setDesc(
					(optional
						? "Optional — hosted services (OpenRouter, Groq) need one; a local server usually doesn't. "
						: "")
					+ "Held in Obsidian's encrypted secret storage — never written to the plugin's data file.")
				.addComponent(el => new SecretComponent(this.app, el)
					.setValue(provider.apiKeyId ?? "")
					.onChange(async secretId => {
						provider.apiKeyId = secretId || undefined;
						provider.apiKey = secretId
							? (this.app.secretStorage.getSecret(secretId) ?? undefined)
							: undefined;
						await this.plugin.saveSettings();
					}));
		}

		// Where the data goes. Stated on any provider that isn't a machine the
		// user controls — the passage and their own annotation leave the device,
		// and that is worth one plain sentence rather than a buried assumption.
		// The training claim is *only* on free models: Anthropic's and OpenAI's
		// API terms exclude API traffic from training by default, so making the
		// strong claim everywhere would cry wolf and get the notice ignored.
		const isRemote = provider.kind !== "openai-compatible"
			|| !isLocalEndpoint(provider.endpoint);
		if (isRemote) {
			const notice = row().setDesc(createFragment((note) => {
				note.appendText("Remote inference sends the selected passage and your annotation off this device.");
				if ((provider.defaultModel ?? "").endsWith(":free")) {
					note.createEl("br");
					note.appendText("Free models may retain prompts and use them for training — check your provider's data policy.");
				}
			}));
			if (provider.kind === "gemini") {
				// Click as well as hover: touch devices never raise the tooltip.
				const caveats = "Gemini may decline to answer when a reply would closely quote copyrighted text, "
					+ "which can happen with book passages.\n\n"
					+ "On Google's free tier, prompts may be used to improve Google's products. "
					+ "The tier belongs to your key's Google Cloud project, so check its terms.";
				notice.addExtraButton(b => b
					.setIcon("info")
					.setTooltip(caveats)
					.onClick(() => new Notice(caveats, 12000)));
			}
		}

		let modelText: TextComponent | null = null;
		row()
			.setName("Default model")
			.setDesc("Model ID sent in chat requests when this provider is selected. Examples: claude-haiku-4-5-20251001 / gpt-4o-mini / gemini-3.8-flash / llama-3-8b-instruct.")
			.addText(t => {
				modelText = t;
				t.setValue(provider.defaultModel ?? "").onChange(async v => {
					provider.defaultModel = v;
					await this.plugin.saveSettings();
				});
			})
			.addExtraButton(b => b
				.setIcon("list")
				.setTooltip("Browse models from the server")
				.onClick(() => void pickModel(this.app, provider, (model) => {
					provider.defaultModel = model;
					modelText?.setValue(model);
					void this.plugin.saveSettings();
				})));

		if (supportsReasoningEffort(provider)) {
			row()
				.setName("Reasoning effort")
				.setDesc("How long reasoning models think before answering. Higher is slower and costs more. Models that don't reason ignore it.")
				.addDropdown(d => {
					d.addOption("", "Model default");
					for (const effort of REASONING_EFFORTS) d.addOption(effort, effort[0].toUpperCase() + effort.slice(1));
					d.setValue(provider.reasoningEffort ?? "").onChange(async v => {
						provider.reasoningEffort = (v || undefined) as ReasoningEffort | undefined;
						await this.plugin.saveSettings();
					});
				});
		}

		row()
			.setName("Test connection")
			.setDesc("Ask the server which models it offers.")
			.addButton(b => b
				.setButtonText("Test")
				.onClick(async () => {
					b.setDisabled(true).setButtonText("Testing…");
					const result = await probeProvider(provider);
					b.setDisabled(false).setButtonText("Test");
					if (result.available) {
						new Notice(`✓ ${provider.id}: ${result.models.length} models available`);
					} else {
						new Notice(`✗ ${provider.id}: ${result.error ?? "unreachable"}`);
					}
				}));

		row()
			.setName("Remove provider")
			.setDesc("The API key it used stays in Obsidian's Keychain, where other plugins may share it.")
			.addButton(b => b
				.setButtonText("Remove")
				.setDestructive()
				.onClick(async () => {
					const idx = this.plugin.settings.aiProviders.indexOf(provider);
					if (!await this.removeProvider(idx)) return;
					page.titlebarEl.querySelector<HTMLElement>(".setting-page-back-button")?.click();
				}));
	}

	private async addProvider(
		kind: ProviderKind,
		runtime?: LocalRuntime,
		preset?: "openrouter",
	): Promise<void> {
		const idBase = preset === "openrouter" ? "OpenRouter"
			: kind === "anthropic" ? "Anthropic"
			: kind === "openai" ? "OpenAI"
			: kind === "gemini" ? "Gemini"
			: runtime === "lm-studio" ? "LM Studio"
			: runtime === "ollama" ? "Ollama"
			: "Local";
		let id = idBase;
		let n = 2;
		while (this.plugin.settings.aiProviders.some(p => p.id === id)) {
			id = `${idBase} ${n++}`;
		}
		const provider: AiProvider = { id, kind };
		const starter = starterModel(kind);
		if (starter) provider.defaultModel = starter;
		if (preset === "openrouter") {
			// Hosted, so none of the local prefills apply — including on mobile,
			// where this is the *point*: a phone can reach it, and the free model
			// variants cost nothing to test inference against.
			provider.localRuntime = "generic";
			provider.endpoint = "https://openrouter.ai/api";
			// A free variant so the provider works the moment a key is pasted.
			// Deliberately not a reasoning model: those spend the mode's token
			// budget on hidden reasoning and can return no text at all at the
			// explain-mode ceiling. Free ids do churn, and the "Browse
			// models" button repopulates this from the live list — which is the
			// real answer to a stale default.
			provider.defaultModel = "google/gemma-4-26b-a4b-it:free";
		} else if (kind === "openai-compatible") {
			provider.localRuntime = runtime ?? "generic";
			// Ollama defaults to :11434; LM Studio and a bare OpenAI-compatible
			// server both default to :1234 (the user can edit either).
			//
			// No prefill on a phone: `localhost` there is the phone itself, which
			// is running no model server, so the default would be a URL that can
			// never work. The LAN address of a desktop is the only useful value
			// and only the user knows it — an empty field says that, a wrong
			// default just fails to connect (Mobile spec, Tier 3).
			provider.endpoint = Platform.isMobileApp
				? ""
				: runtime === "ollama"
					? "http://localhost:11434"
					: "http://localhost:1234";
		}
		// First provider added flips the AI master switch on, so the full
		// GlossBar + Conversations surface light up without a separate step.
		if (this.plugin.settings.aiProviders.length === 0) {
			this.plugin.settings.aiFeaturesEnabled = true;
		}
		this.plugin.settings.aiProviders.push(provider);
		// ...and becomes the primary if nothing valid holds that slot. Resolution
		// already falls back to the first provider, so this changes no behaviour
		// — it stops the dropdown reading "(None)" while an exchange is quietly
		// being routed to that very provider. Written as "no valid primary"
		// rather than "first provider" so it also repairs the dangling id left
		// behind when the primary is deleted.
		const providers = this.plugin.settings.aiProviders;
		const defaults = this.plugin.settings.aiDefaults;
		if (!providers.some((p) => p.id === defaults.primaryProviderId)) {
			defaults.primaryProviderId = provider.id;
		}
		await this.plugin.saveSettings();
		this.update();
	}

	// ── Book import ──────────────────────────────────────────────────

	private importEntries: ImportEntry[] = [];

	private renderImportSection(container: HTMLElement): void {
		const group = new SettingGroup(container);
		const resultsEl = container.createDiv({ cls: "tmr-settings-import-results" });
		const pick = async (doc: Document, folder: boolean): Promise<void> => {
			const picked = await this.pickBooks(doc, folder);
			if (!picked.length) return;
			const found = await findBooks(picked, (file) => this.vaultPathOf(file));
			for (const name of found.notEpubs) new Notice(`Skipped "${name}" — not an epub folder.`);
			if (found.inLibrary) new Notice(`${found.inLibrary} of those ${found.inLibrary === 1 ? "is" : "are"} already in your library.`);
			this.importEntries = found.entries;
			this.renderImportResults(resultsEl, found.inLibrary > 0);
		};
		group.addSetting((s) => {
			s.setName("Choose books")
				.setDesc(`Takes ${IMPORT_EXTENSIONS.map((ext) => `.${ext}`).join(", ")} files and the unzipped epub folders Apple Books makes. A folder keeps its subfolders, and the top-level ones become collections. Your originals stay where they are.`)
				.addButton(b => b
					.setButtonText("Select files…")
					.onClick(() => void pick(b.buttonEl.doc, false)))
				.addButton(b => b
					.setButtonText("Select folder…")
					.setCta()
					.onClick(() => void pick(b.buttonEl.doc, true)));
		});
	}

	private renderImportResults(container: HTMLElement, alreadyThere: boolean): void {
		container.empty();
		if (this.importEntries.length === 0) {
			if (alreadyThere) return;
			container.createEl("p", {
				cls: "setting-item-description",
				text: "No books found there.",
			});
			return;
		}
		container.createEl("p", {
			cls: "setting-item-description",
			text: `Found ${this.importEntries.length} book${this.importEntries.length === 1 ? "" : "s"}:`,
		});

		for (const entry of this.importEntries) {
			const row = container.createDiv({ cls: "tmr-settings-import-entry" });
			const cb = row.createEl("input");
			cb.type = "checkbox";
			cb.checked = entry.checked;
			cb.addEventListener("change", () => { entry.checked = cb.checked; });
			row.createSpan({ cls: "tmr-settings-import-entry-name", text: entry.name });
			row.createSpan({ cls: "tmr-settings-import-entry-arrow", text: "→" });
			const nameInput = row.createEl("input");
			nameInput.type = "text";
			nameInput.className = "tmr-settings-import-entry-rename";
			nameInput.value = entry.finalName;
			nameInput.addEventListener("input", () => { entry.finalName = nameInput.value; });
			if (entry.folder) row.createSpan({ cls: "tmr-settings-import-entry-name", text: entry.folder, attr: { title: entry.folder } });
		}

		const footer = container.createDiv({ cls: "tmr-settings-import-footer" });
		const statusEl = footer.createDiv({ cls: "tmr-settings-import-status" });
		const btn = footer.createEl("button", { cls: "mod-cta", text: "Import selected" });
		const onImportClick = async () => {
			const toImport = this.importEntries.filter(e => e.checked);
			if (!toImport.length) { new Notice("No books selected."); return; }
			btn.disabled = true;
			btn.textContent = "Importing…";
			const imported = await this.runImport(toImport, statusEl);
			btn.textContent = "Import selected";
			btn.disabled = imported.length > 0;
			this.offerTrashOriginals(imported, statusEl);
		};
		btn.addEventListener("click", () => void onImportClick());
	}

	private async runImport(entries: ImportEntry[], statusEl: HTMLElement): Promise<ImportEntry[]> {
		statusEl.empty();
		const { imported, alreadyThere, failed } = await importBooks(this.plugin.app.vault, entries);
		for (const { name, message } of failed) {
			statusEl.createDiv({
				cls: "tmr-settings-import-status-line tmr-settings-import-err",
				text: `\u2717 ${name}: ${message}`,
			});
		}
		if (alreadyThere) {
			statusEl.createDiv({ cls: "tmr-settings-import-status-line", text: `${alreadyThere} already in your library, skipped.` });
		}
		const count = imported.length;
		if (count > 0) {
			const ok = statusEl.createDiv({ cls: "tmr-settings-import-status-line tmr-settings-import-ok" });
			setIcon(ok.createSpan({ cls: "tmr-settings-import-status-icon" }), "book-check");
			ok.createSpan({ text: `${count} book${count === 1 ? "" : "s"} imported` });
			new Notice(`Import complete \u2014 check ${libraryRootPath()}/ in your vault.`);
		}
		return imported;
	}

	private offerTrashOriginals(imported: ImportEntry[], statusEl: HTMLElement): void {
		const folders = imported
			.map(entry => this.vaultFolderOf(entry))
			.filter((f): f is TFolder => f !== null);
		const n = folders.length;
		if (!n) return;

		const row = statusEl.createDiv({ cls: "tmr-settings-import-status-line" });
		row.createSpan({ text: n === 1 ? "The original folder is still in your vault." : `The ${n} original folders are still in your vault.` });
		const btn = row.createEl("button", { text: "Delete originals" });
		btn.addEventListener("click", () => void (async () => {
			btn.disabled = true;
			let trashed = 0;
			for (const folder of folders) {
				try {
					await this.app.fileManager.trashFile(folder);
					trashed++;
				} catch (e) {
					new Notice(`Couldn't delete ${folder.path}: ${(e as Error).message}`);
				}
			}
			row.empty();
			row.createSpan({ text: `Deleted ${trashed} original folder${trashed === 1 ? "" : "s"}.` });
		})());
	}

	/** Null unless the picked book is a folder inside this vault that still looks
	 *  like an unzipped epub \u2014 originals picked from outside must never be offered. */
	private vaultFolderOf(entry: ImportEntry): TFolder | null {
		const first = Array.from(entry.files)[0];
		if (!entry.exploded || !first) return null;
		const [rel, file] = first;
		const path = this.vaultPathOf(file);
		const suffix = `/${normalizePath(rel.slice(entry.root.length))}`;
		if (!path?.endsWith(suffix)) return null;
		const folder = this.app.vault.getFolderByPath(path.slice(0, path.length - suffix.length));
		return folder && isExplodedEpub(folder) ? folder : null;
	}

	/** A picked file's path within this vault, or null when it came from outside. */
	private vaultPathOf(file: File): string | null {
		const adapter = this.app.vault.adapter;
		if (!(adapter instanceof FileSystemAdapter)) return null;
		let abs: string;
		try {
			// eslint-disable-next-line @typescript-eslint/no-require-imports, no-undef -- Electron's webUtils is only reachable via require() in Obsidian's renderer.
			const { webUtils } = require("electron") as { webUtils: { getPathForFile: (f: File) => string } };
			abs = webUtils.getPathForFile(file).replace(/\\/g, "/");
		} catch {
			return null;
		}
		const base = `${adapter.getBasePath().replace(/\\/g, "/")}/`;
		return abs.startsWith(base) ? normalizePath(abs.slice(base.length)) : null;
	}

	/** A file `<input>` rather than Electron's dialog: the browser hands back
	 *  the files themselves, so importing needs no filesystem access at all.
	 *  The input must belong to the clicked window's document: settings can open
	 *  in its own window, and a file picker only opens on a click in its own window. */
	private pickBooks(doc: Document, folder: boolean): Promise<File[]> {
		return new Promise(resolve => {
			// Obsidian installs createEl on every window's globals but types it only on the main one.
			const input = (doc.win as typeof window).createEl("input", { type: "file" });
			if (folder) input.webkitdirectory = true;
			else input.accept = IMPORT_EXTENSIONS.map((ext) => `.${ext}`).join(",");
			input.multiple = true;
			const settle = (files: File[]): void => {
				input.remove();
				resolve(files);
			};
			input.addEventListener("change", () => settle(Array.from(input.files ?? [])), { once: true });
			input.addEventListener("cancel", () => settle([]), { once: true });
			input.click();
		});
	}
}
