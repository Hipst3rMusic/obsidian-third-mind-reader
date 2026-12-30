import { type App, type CachedMetadata, type Plugin, type TAbstractFile, TFile, TFolder, Vault, getLinkpath, loadPdfJs, normalizePath } from "obsidian";
import { READER_EXTENSIONS, readBookMeta, type EpubMeta } from "./epub";
import { CALLOUT_TYPES } from "./note-layout";

/** Minimal shape the scan needs from `settings.bookPositions[path]`: the cached
 *  reading fraction and timestamp the reader writes on each position-save. */
export interface BookProgress {
	pct?: number;
	lastRead?: number;
}

/** A per-book display override. The epub file is never modified; these values
 *  only change how the Library renders. A field is absent when not overridden. */
export interface LibraryOverride {
	title?: string;
	author?: string;
}

/** What the reader opens a book *with*: the plugin's own reader for epubs,
 *  Obsidian's native viewer (augmented by PDF Gloss) for PDFs. */
export type BookKind = "epub" | "pdf";

/** A single book as surfaced in the Library grid. */
export interface LibraryBook {
	/** Vault-relative path to the single-file .epub or .pdf. */
	path: string;
	/** Which viewer this book opens in, and which format label the card shows. */
	kind: BookKind;
	/** Display title: the override if present, else OPF <dc:title> (or filename). */
	title: string;
	/** Display author: the override if present, else OPF <dc:creator> (may be ""). */
	author: string;
	/** Un-overridden OPF title — pre-fills the edit modal and powers "reset to original". */
	rawTitle: string;
	/** Un-overridden OPF author. */
	rawAuthor: string;
	/** Immediate subfolder under `Library/`, or "" for a root-level book. */
	collection: string;
	/** 0..1 reading fraction, from `settings.bookPositions[path].pct` (0 if unread). */
	progress: number;
	/** Epoch ms of last reading activity; 0 for never-opened books. Sort key for
	 *  the shelf — see `sortForShelf` in library-view.ts. */
	lastRead: number;
	/** Annotation count — `> [!mode]` callout headers in the companion doc, bookmarks excluded. */
	marks: number;
	/** Blob URL of a downscaled cover, or null when the book has none. */
	cover: string | null;
	/** CSS colour sampled from the cover, for the card's tint. */
	accent: string | null;
}

export const DEFAULT_LIBRARY_ROOT = "Library";

let configuredRoot = DEFAULT_LIBRARY_ROOT;
let configuredAnnotations = `${DEFAULT_LIBRARY_ROOT}/Annotations`;
let configuredNoteName = "";

export const DEFAULT_NOTE_NAME = "{{title}}-Annotations";
const NOTE_TITLE_RE = /\{\{\s*title\s*\}\}/gi;

/** A blank value falls back to the default rather than the vault root, which
 *  would sweep every epub in the vault into the Library. */
export function configureLibraryPaths(root: string, annotations: string, noteName = ""): void {
	configuredRoot = normalizePath(root.trim() || DEFAULT_LIBRARY_ROOT);
	configuredAnnotations = annotations.trim() ? normalizePath(annotations.trim()) : defaultAnnotationsPath();
	configuredNoteName = noteName;
}

/** Where companion docs go when the Annotations folder setting is blank. */
export function defaultAnnotationsPath(): string {
	return normalizePath(`${configuredRoot}/Annotations`);
}

export function libraryRootPath(): string {
	return configuredRoot;
}

export function annotationsFolderPath(): string {
	return configuredAnnotations;
}

interface MetaCacheEntry {
	mtime: number;
	title: string;
	author: string;
	cover: Thumb | null;
}

/** Module-level cache keyed by path, validated against file mtime, so re-opening
 *  the Library within a session doesn't re-unzip every OPF. Vault rename/modify
 *  handlers call `invalidateMetaCache` to keep it honest. */
const metaCache = new Map<string, MetaCacheEntry>();

export function invalidateMetaCache(path?: string): void {
	const entries = path ? [metaCache.get(path)] : [...metaCache.values()];
	for (const entry of entries) if (entry?.cover) URL.revokeObjectURL(entry.cover.url);
	if (path) metaCache.delete(path);
	else metaCache.clear();
}

const COVER_THUMB_WIDTH = 360;

interface Thumb {
	url: string;
	accent: string | null;
	blob: Blob;
}

function thumb(blob: Blob, accent: string | null): Thumb {
	return { url: URL.createObjectURL(blob), accent, blob };
}

interface StoredBook {
	path: string;
	mtime: number;
	size: number;
	title: string;
	author: string;
	accent: string | null;
	cover: Blob | null;
}

/** Per-device cache of scanned metadata and covers, so a cold Library open skips unchanged
 *  books. IndexedDB, not the plugin folder: the publish step mirrors that folder wholesale. */
const STORED_BOOKS = "books";
let storedBooksDb: Promise<IDBDatabase | null> | null = null;

function openStoredBooks(vault: Vault): Promise<IDBDatabase | null> {
	storedBooksDb ??= new Promise((resolve) => {
		try {
			const req = indexedDB.open(`tmr-library-${vault.getName()}`, 1);
			req.onupgradeneeded = () => req.result.createObjectStore(STORED_BOOKS, { keyPath: "path" });
			req.onsuccess = () => resolve(req.result);
			req.onerror = () => resolve(null);
		} catch {
			resolve(null);
		}
	});
	return storedBooksDb;
}

function settle<T>(req: IDBRequest<T>): Promise<T | null> {
	return new Promise((resolve) => {
		req.onsuccess = () => resolve(req.result);
		req.onerror = () => resolve(null);
	});
}

async function readStoredBooks(vault: Vault): Promise<Map<string, StoredBook>> {
	const db = await openStoredBooks(vault);
	const all = db ? await settle(db.transaction(STORED_BOOKS).objectStore(STORED_BOOKS).getAll() as IDBRequest<StoredBook[]>) : null;
	return new Map((all ?? []).map((b) => [b.path, b]));
}

async function updateStoredBooks(vault: Vault, put: StoredBook[], remove: string[]): Promise<void> {
	if (!put.length && !remove.length) return;
	const db = await openStoredBooks(vault);
	if (!db) return;
	const store = db.transaction(STORED_BOOKS, "readwrite").objectStore(STORED_BOOKS);
	for (const book of put) store.put(book);
	for (const path of remove) store.delete(path);
}

/** Saturation-weighted mean, so a cover's dominant hue wins over its paper and type. Null for a
 *  blank cover: some converters ship a blank placeholder, and a plate beats a white rectangle. */
function sampleCover(source: CanvasImageSource): { blank: boolean; accent: string | null } {
	const probe = document.createElement("canvas");
	probe.width = 32;
	probe.height = 48;
	const ctx = probe.getContext("2d", { willReadFrequently: true });
	if (!ctx) return { blank: false, accent: null };
	ctx.drawImage(source, 0, 0, probe.width, probe.height);
	const px = ctx.getImageData(0, 0, probe.width, probe.height).data;
	let lo = 255;
	let hi = 0;
	let r = 0;
	let g = 0;
	let b = 0;
	let total = 0;
	for (let i = 0; i < px.length; i += 4) {
		const max = Math.max(px[i], px[i + 1], px[i + 2]);
		const min = Math.min(px[i], px[i + 1], px[i + 2]);
		lo = Math.min(lo, min);
		hi = Math.max(hi, max);
		const weight = 0.05 + ((max - min) / 255) ** 2;
		r += px[i] * weight;
		g += px[i + 1] * weight;
		b += px[i + 2] * weight;
		total += weight;
	}
	const blank = hi - lo < 16;
	return { blank, accent: blank ? null : `rgb(${Math.round(r / total)} ${Math.round(g / total)} ${Math.round(b / total)})` };
}

function canvasBlob(canvas: HTMLCanvasElement, type: string): Promise<Blob | null> {
	return new Promise((resolve) => canvas.toBlob(resolve, type, 0.86));
}

async function coverThumbnail(cover: NonNullable<EpubMeta["cover"]>): Promise<Thumb | null> {
	const original = new Blob([cover.bytes.buffer as ArrayBuffer], { type: cover.mediaType });
	let bitmap: ImageBitmap;
	try {
		bitmap = await createImageBitmap(original);
	} catch {
		// createImageBitmap rejects SVG; the original is small and scales itself.
		return thumb(original, null);
	}
	try {
		const { blank, accent } = sampleCover(bitmap);
		if (blank) return null;
		const scale = COVER_THUMB_WIDTH / bitmap.width;
		if (scale >= 1) return thumb(original, accent);
		const canvas = document.createElement("canvas");
		canvas.width = Math.round(bitmap.width * scale);
		canvas.height = Math.round(bitmap.height * scale);
		canvas.getContext("2d")?.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
		// PNG keeps transparency; JPEG is a tenth of the size for photographic covers.
		return thumb((await canvasBlob(canvas, cover.mediaType === "image/png" ? "image/png" : "image/jpeg")) ?? original, accent);
	} finally {
		bitmap.close();
	}
}

interface PdfJsPage {
	getViewport(params: { scale: number }): { width: number; height: number };
	render(params: { canvasContext: CanvasRenderingContext2D; viewport: unknown }): { promise: Promise<void> };
}

interface PdfJs {
	getDocument(src: { data: Uint8Array }): { promise: Promise<{ getPage(n: number): Promise<PdfJsPage>; destroy(): Promise<void> }> };
}

async function pdfThumbnail(vault: Vault, file: TFile): Promise<Thumb | null> {
	const pdfjs = (await loadPdfJs()) as PdfJs;
	const pdf = await pdfjs.getDocument({ data: new Uint8Array(await vault.readBinary(file)) }).promise;
	try {
		const page = await pdf.getPage(1);
		const viewport = page.getViewport({ scale: COVER_THUMB_WIDTH / page.getViewport({ scale: 1 }).width });
		const canvas = document.createElement("canvas");
		canvas.width = Math.round(viewport.width);
		canvas.height = Math.round(viewport.height);
		const ctx = canvas.getContext("2d");
		if (!ctx) return null;
		await page.render({ canvasContext: ctx, viewport }).promise;
		const { blank, accent } = sampleCover(canvas);
		const blob = blank ? null : await canvasBlob(canvas, "image/jpeg");
		return blob ? thumb(blob, accent) : null;
	} finally {
		await pdf.destroy();
	}
}

/** Make a book title safe for use as a vault file name: illegal filename
 *  characters → `_`, whitespace collapsed, "Book" fallback for empty results.
 *  Single source of truth — the reader, the Library scan, and the importer all
 *  sanitise through here. */
export function sanitizeFileName(raw: string): string {
	return raw.replace(/[\\/:*?"<>|]+/g, "_").replace(/\s+/g, " ").trim() || "Book";
}

/** The Note name setting as stored: "" for the default, null when it has no `{{title}}`. */
export function cleanNoteName(raw: string): string | null {
	const typed = raw.trim().replace(/\.md$/i, "").replace(/^\.+/, "").replace(/[#^[\]]+/g, "_");
	if (!typed) return "";
	if (typed.search(NOTE_TITLE_RE) < 0) return null;
	const name = sanitizeFileName(typed);
	return name === DEFAULT_NOTE_NAME ? "" : name;
}

export function companionDocName(rawTitle: string, noteName = configuredNoteName): string {
	return (noteName || DEFAULT_NOTE_NAME).replace(NOTE_TITLE_RE, () => sanitizeFileName(rawTitle));
}

/** Where a new companion doc is created, from the book's **raw OPF title** (not
 *  the Library display override). Existing docs are found by `findCompanionDoc`. */
export function companionDocPath(rawTitle: string): string {
	const base = `${annotationsFolderPath()}/${companionDocName(rawTitle)}`;
	const path = normalizePath(`${base}.md`);
	if (!configuredNoteName) return path;
	const siblings = companionApp?.vault.getFolderByPath(annotationsFolderPath())?.children ?? [];
	for (let n = 1, candidate = path; ; candidate = normalizePath(`${base} ${++n}.md`)) {
		const existing = siblings.find((f) => f.path.toLowerCase() === candidate.toLowerCase());
		if (!existing) return candidate;
		if (existing instanceof TFile && !belongsElsewhere(existing)) return existing.path;
	}
}

/** A custom name can match one of the user's own notes, or another book's.
 *  A note created a moment ago has no cache entry yet, so it doesn't count. */
function belongsElsewhere(note: TFile): boolean {
	const cache = companionApp?.metadataCache.getFileCache(note);
	return !!cache && (!sourceLink(cache) || isCompanionDoc(note));
}

interface CompanionIndex {
	byBook: Map<string, TFile[]>;
	notes: Set<TFile>;
}

let companionApp: App | null = null;
let companionIndex: CompanionIndex | null = null;
const warnedDuplicates = new Set<string>();

const isBookFile = (file: TAbstractFile): file is TFile =>
	file instanceof TFile && (file.extension === "pdf" || READER_EXTENSIONS.includes(file.extension));

function sourceLink(cache: CachedMetadata | null | undefined) {
	return cache?.frontmatterLinks?.find((l) => l.key === "source");
}

/** Notes are matched to books by their `source:` frontmatter link, so either can
 *  be renamed or moved. The index is dropped when a change could alter a match. */
export function watchCompanionDocs(plugin: Plugin): void {
	const { app } = plugin;
	companionApp = app;
	companionIndex = null;
	const invalidate = () => { companionIndex = null; };
	const isNote = (file: TAbstractFile) => file instanceof TFile && !!companionIndex?.notes.has(file);
	plugin.registerEvent(app.metadataCache.on("changed", (file, _data, cache) => {
		if (isNote(file) || sourceLink(cache)) invalidate();
	}));
	plugin.registerEvent(app.metadataCache.on("deleted", (file) => { if (isNote(file)) invalidate(); }));
	plugin.registerEvent(app.vault.on("create", (file) => { if (isBookFile(file)) invalidate(); }));
	plugin.registerEvent(app.vault.on("delete", (file) => { if (isBookFile(file)) invalidate(); }));
	plugin.registerEvent(app.vault.on("rename", (file) => { if (isBookFile(file) || isNote(file)) invalidate(); }));
}

function companionIndexFor(app: App): CompanionIndex {
	if (companionIndex) return companionIndex;
	const byBook = new Map<string, TFile[]>();
	const notes = new Set<TFile>();
	for (const note of app.vault.getMarkdownFiles()) {
		const link = sourceLink(app.metadataCache.getFileCache(note));
		if (!link) continue;
		const book = app.metadataCache.getFirstLinkpathDest(getLinkpath(link.link), note.path);
		if (!book || !isBookFile(book)) continue;
		const claims = byBook.get(book.path);
		if (claims) claims.push(note);
		else byBook.set(book.path, [note]);
		notes.add(note);
	}
	companionIndex = { byBook, notes };
	return companionIndex;
}

/** The note whose `source:` links to `book`, else the note at the derived path
 *  (covers a metadata cache that hasn't indexed the note yet). */
export function findCompanionDoc(book: TFile, rawTitle: string): TFile | null {
	const app = companionApp;
	if (!app) return null;
	const claims = companionIndexFor(app).byBook.get(book.path);
	const defaultPath = normalizePath(`${annotationsFolderPath()}/${companionDocName(rawTitle, DEFAULT_NOTE_NAME)}.md`);
	if (!claims) return app.vault.getFileByPath(companionDocPath(rawTitle)) ?? app.vault.getFileByPath(defaultPath);
	if (claims.length === 1) return claims[0];
	if (!warnedDuplicates.has(book.path)) {
		warnedDuplicates.add(book.path);
		console.warn(`[ThirdMindReader] ${claims.length} notes claim ${book.path} as their source:`, claims.map((c) => c.path));
	}
	return claims.find((c) => c.path === defaultPath)
		?? claims.reduce((a, b) => (b.stat.mtime > a.stat.mtime ? b : a));
}

export function isCompanionDoc(file: TAbstractFile): boolean {
	return !!companionApp && file instanceof TFile && companionIndexFor(companionApp).notes.has(file);
}

/** Each Gloss entry begins with a `> [!mode]` header line, folded or not (see
 *  `buildCallout`), so counting those headers gives the mark count without parsing anchors. */
const CALLOUT_HEADER_RE = new RegExp(`^>\\s*\\[!(?:${CALLOUT_TYPES})\\]`, "gim");

/** Marks cache keyed by companion-doc path, validated against the doc's mtime so
 *  re-scans (and the live `modify` refresh) only re-read a doc that changed. */
const marksCache = new Map<string, { mtime: number; marks: number }>();

/** Count annotation callouts in a book's companion doc; 0 when it has none or can't be read. */
async function readMarks(vault: Vault, book: TFile, rawTitle: string): Promise<number> {
	const file = findCompanionDoc(book, rawTitle);
	if (!file) return 0;

	const cached = marksCache.get(file.path);
	if (cached && cached.mtime === file.stat.mtime) return cached.marks;

	try {
		const text = await vault.cachedRead(file);
		const marks = text.match(CALLOUT_HEADER_RE)?.length ?? 0;
		marksCache.set(file.path, { mtime: file.stat.mtime, marks });
		return marks;
	} catch {
		return 0;
	}
}

/**
 * Enumerate single-file `.epub` and `.pdf` books under `Library/`, excluding the
 * annotations folder. Exploded `.epub` directories are deliberately not returned
 * — they surface as an import nudge instead.
 *
 * `overrides` (keyed by path) replace the displayed title/author without
 * touching the epub; the raw OPF values are retained for the editor.
 * `positions` (= `settings.bookPositions`) supplies the cached reading fraction;
 * `marks` comes from the book's companion doc (`findCompanionDoc`).
 */
export async function scanLibrary(
	vault: Vault,
	overrides: Record<string, LibraryOverride> = {},
	positions: Record<string, BookProgress> = {}
): Promise<LibraryBook[]> {
	const prefix = libraryRootPath() + "/";
	const annotationsPrefix = annotationsFolderPath() + "/";
	// An annotations folder at or above the Library root would otherwise exclude every book.
	const excludeAnnotations = annotationsPrefix.startsWith(prefix) && annotationsPrefix !== prefix;
	const root = vault.getFolderByPath(libraryRootPath());
	const files: TFile[] = [];
	if (root) {
		Vault.recurseChildren(root, (f) => {
			if (isBookFile(f) && !(excludeAnnotations && f.path.startsWith(annotationsPrefix))) files.push(f);
		});
	}

	const scanned = (file: TFile) => metaCache.get(file.path)?.mtime === file.stat.mtime;
	const stored = files.length > 0 && files.every(scanned) ? new Map<string, StoredBook>() : await readStoredBooks(vault);
	const toStore: StoredBook[] = [];
	const books: LibraryBook[] = [];
	for (const file of files) {
		const kind: BookKind = file.extension === "pdf" ? "pdf" : "epub";
		let title: string;
		let author: string;
		let cover: Thumb | null = null;

		const cached = metaCache.get(file.path);
		const saved = stored.get(file.path);
		if (cached && cached.mtime === file.stat.mtime) {
			title = cached.title;
			author = cached.author;
			cover = cached.cover;
		} else if (saved && saved.mtime === file.stat.mtime && saved.size === file.stat.size) {
			title = saved.title;
			author = saved.author;
			cover = saved.cover ? thumb(saved.cover, saved.accent) : null;
			invalidateMetaCache(file.path);
			metaCache.set(file.path, { mtime: file.stat.mtime, title, author, cover });
		} else if (kind === "pdf") {
			// No OPF to read: the filename is the title (and PDF Gloss names new
			// companion docs from it); the author stays empty until Edit details.
			title = file.basename;
			author = "";
			cover = await pdfThumbnail(vault, file).catch(() => null);
			invalidateMetaCache(file.path);
			metaCache.set(file.path, { mtime: file.stat.mtime, title, author, cover });
			toStore.push({ path: file.path, mtime: file.stat.mtime, size: file.stat.size, title, author, accent: cover?.accent ?? null, cover: cover?.blob ?? null });
		} else {
			let opened = false;
			try {
				const data = await vault.readBinary(file);
				opened = true;
				const meta = await readBookMeta(data, file.extension);
				title = meta.title;
				author = meta.author;
				cover = meta.cover ? await coverThumbnail(meta.cover) : null;
				invalidateMetaCache(file.path);
				metaCache.set(file.path, { mtime: file.stat.mtime, title, author, cover });
				toStore.push({ path: file.path, mtime: file.stat.mtime, size: file.stat.size, title, author, accent: cover?.accent ?? null, cover: cover?.blob ?? null });
			} catch {
				// Malformed / unreadable epub — fall back to the filename so one bad
				// book never breaks the whole scan.
				title = file.basename;
				author = "";
				// A file that couldn't be read at all may only be waiting for its sync.
				if (opened) {
					invalidateMetaCache(file.path);
					metaCache.set(file.path, { mtime: file.stat.mtime, title, author, cover: null });
				}
			}
		}

		const ov = overrides[file.path];
		const marks = await readMarks(vault, file, title);
		const pct = positions[file.path]?.pct;
		const lastRead = positions[file.path]?.lastRead;
		books.push({
			path: file.path,
			kind,
			title: ov?.title ?? title,
			author: ov?.author ?? author,
			rawTitle: title,
			rawAuthor: author,
			collection: collectionOf(file.path),
			progress: typeof pct === "number" ? Math.max(0, Math.min(1, pct)) : 0,
			lastRead: typeof lastRead === "number" ? lastRead : 0,
			marks,
			cover: cover?.url ?? null,
			accent: cover?.accent ?? null,
		});
	}

	const present = new Set(files.map((f) => f.path));
	void updateStoredBooks(vault, toStore, [...stored.keys()].filter((path) => !present.has(path)));

	// Alphabetical baseline only — display order is the view's call
	// (`sortForShelf`). This is the recency sort's stable tie-break.
	books.sort((a, b) => a.title.localeCompare(b.title));
	return books;
}

/** `Library/Eastern/foo.epub` → "Eastern"; `Library/foo.epub` → "" (root). */
function collectionOf(path: string): string {
	const rest = path.slice(libraryRootPath().length + 1);
	const slash = rest.indexOf("/");
	return slash === -1 ? "" : rest.slice(0, slash);
}

/**
 * The collection tabs to show — a pure mirror of the live `Library/` folder tree:
 * every immediate subfolder including empty ones, `Annotations/` excluded, with
 * nothing persisted deciding a tab's existence. "Everything" is prepended by the
 * view and is not part of this list.
 *
 * `order` is only an ordering hint (from drag-to-reorder): folders named in it
 * come first, the rest alphabetically. Names of dead folders are ignored.
 */
export function computeCollections(vault: Vault, order: string[]): string[] {
	const root = vault.getAbstractFileByPath(libraryRootPath());
	const folders = root instanceof TFolder
		? root.children
			.filter((c): c is TFolder =>
				c instanceof TFolder && c.path !== annotationsFolderPath() && !isExplodedEpub(c) && !isNotesFolder(c))
			.map((c) => c.name)
		: [];

	const live = new Set(folders);
	const ordered: string[] = [];
	for (const c of order) if (live.has(c) && !ordered.includes(c)) ordered.push(c);
	const rest = folders
		.filter((c) => !ordered.includes(c))
		.sort((a, b) => a.localeCompare(b));
	return [...ordered, ...rest];
}

/** A former annotations folder left in place when the setting moved on. */
function isNotesFolder(folder: TFolder): boolean {
	return folder.children.some(isCompanionDoc) && !folder.children.some(isBookFile);
}

/** An unzipped book (the Apple Books shape) is a folder, but never a collection. */
export function isExplodedEpub(folder: TFolder): boolean {
	return folder.children.some((c) => c.name === "META-INF" || c.name === "mimetype");
}

/**
 * Find exploded `.epub` directories under `Library/` — unzipped book folders the
 * reader can't open in place (the Apple Books shape), detected by probing for
 * `META-INF/container.xml` or `mimetype`. Recurses into collection folders but
 * never into a detected epub's internals; `Annotations/` is skipped.
 */
export async function detectExplodedEpubs(vault: Vault): Promise<string[]> {
	const adapter = vault.adapter;
	const found: string[] = [];

	const walk = async (dir: string): Promise<void> => {
		let folders: string[];
		try {
			folders = (await adapter.list(dir)).folders;
		} catch {
			return;
		}
		for (const folder of folders) {
			if (folder === annotationsFolderPath() || folder.startsWith(annotationsFolderPath() + "/")) continue;
			const isExploded =
				(await adapter.exists(`${folder}/META-INF/container.xml`)) ||
				(await adapter.exists(`${folder}/mimetype`));
			if (isExploded) found.push(folder);
			else await walk(folder);
		}
	};

	await walk(libraryRootPath());
	return found;
}
