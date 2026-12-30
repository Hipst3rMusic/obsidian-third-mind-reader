import JSZip from "jszip";
import DOMPurify from "dompurify";
import { fb2ToEpubZip } from "./fb2";

// ─── Types ────────────────────────────────────────────────────────────────────

export interface EpubManifestItem {
	id: string;
	href: string;         // path relative to OPF directory
	mediaType: string;
	properties?: string;
	/** Characters of source, for judging a chapter's share of the book before its pages are counted. */
	size?: number;
}

export interface EpubTocItem {
	label: string;
	href: string;
	children: EpubTocItem[];
}

export interface EpubLinkPreview {
	kind: "text" | "image";
	text?: string;
	imageHref?: string;  // manifest href; resolve with imageUrl
	caption?: string;
}

export interface EpubCitation {
	text: string;  // full citation text incl. "[N]" prefix
	href: string;  // navigable target: "<bibliography-spine-href>#tmr-cite-N"
}

export interface EpubBook {
	title: string;
	language: string | null;  // BCP 47 tag from dc:language
	spine: EpubManifestItem[];
	manifest: Record<string, EpubManifestItem>;
	toc: EpubTocItem[];
	/** The printed copy's pages, where the book lists them. */
	pageList: { label: string; href: string }[];
	images: Record<string, string>;  // manifest href → media type
	imageUrls: Map<string, Promise<string | null>>;  // manifest href → live blob URL
	opfDir: string;
	cssCache: Record<string, string>;  // manifest-relative href → css text
	citations: Record<number, EpubCitation>;  // citation number → text + navigable target
	zip: JSZip;  // the book's backing archive — every raw read goes through it
}

export interface ResolvedEpubHref {
	path: string;
	fragment: string | null;
	resolvedHref: string;
}

const previewDocCache = new WeakMap<EpubBook, Map<string, Promise<Document | null>>>();
const PREVIEW_MAX_CHARS = 900;
const PREVIEW_DOC_CACHE_SIZE = 4;
const NOTEISH_PATH_RE = /(note|footnote|endnote|gloss|appendix|backmatter|reference|bibliograph|index)/i;
const NOTEISH_ATTR_RE = /\b(footnote|endnote|gloss|glossary|glossdef|note|fn\d*|rfn\d*)\b/i;
const NOTEISH_MARKER_RE = /^(?:\d+|[*†‡§¶])(?:[.)]|\s)\s*\S/;

export function revokeImageUrls(book: EpubBook): void {
	book.imageUrls.forEach((url) => void url.then((u) => u && URL.revokeObjectURL(u)));
	book.imageUrls.clear();
}

/** Marks an element whose image is drawn from the book; holds the manifest href. */
export const IMAGE_ATTR = "data-tmr-img";
const imageRootsInFlight = new WeakMap<EpubBook, Set<ParentNode>>();

export function imageUrl(book: EpubBook, href: string): Promise<string | null> {
	let url = book.imageUrls.get(href);
	if (!url) {
		const mediaType = book.images[href];
		const file = mediaType ? book.zip.file(book.opfDir + href) : null;
		url = file
			? file.async("arraybuffer").then((bytes) => URL.createObjectURL(new Blob([bytes], { type: mediaType }))).catch(() => null)
			: Promise.resolve(null);
		book.imageUrls.set(href, url);
	}
	return url;
}

export async function attachImages(book: EpubBook, root: ParentNode): Promise<void> {
	let inFlight = imageRootsInFlight.get(book);
	if (!inFlight) imageRootsInFlight.set(book, inFlight = new Set());
	inFlight.add(root);
	try {
		await Promise.all(Array.from(root.querySelectorAll(`[${IMAGE_ATTR}]`)).map(async (el) => {
			const url = await imageUrl(book, el.getAttribute(IMAGE_ATTR) ?? "");
			if (!url) return;
			el.setAttribute(el.localName === "img" ? "src" : "href", url);
		}));
	} finally {
		inFlight.delete(root);
	}
}

/** Revokes every image URL not referenced under `keep` or a render still in flight. */
export function releaseImages(book: EpubBook, keep: Iterable<ParentNode | null | undefined>): void {
	const used = new Set<string>();
	const collect = (root: ParentNode | null | undefined) =>
		root?.querySelectorAll(`[${IMAGE_ATTR}]`).forEach((el) => used.add(el.getAttribute(IMAGE_ATTR) ?? ""));
	for (const root of keep) collect(root);
	imageRootsInFlight.get(book)?.forEach(collect);
	for (const [href, url] of book.imageUrls) {
		if (used.has(href)) continue;
		book.imageUrls.delete(href);
		void url.then((u) => u && URL.revokeObjectURL(u));
	}
}

// ─── Parse from zip (standard .epub file) ────────────────────────────────────

/** The file extensions the reader opens. FB2 arrives as an in-memory EPUB. */
export const READER_EXTENSIONS = ["epub", "fb2", "fbz"];

export async function parseBook(data: ArrayBuffer, extension: string): Promise<EpubBook> {
	return extension === "epub" ? parseEpub(data) : parseEpubZip(await fb2ToEpubZip(data));
}

export async function parseEpub(data: ArrayBuffer): Promise<EpubBook> {
	return parseEpubZip(await JSZip.loadAsync(data));
}

async function parseEpubZip(zip: JSZip): Promise<EpubBook> {
	const fs: EpubFS = {
		readString: (p) => zip.file(p)!.async("string"),
		exists: async (p) => zip.file(p) !== null,
	};
	return { ...await parseWithFS(fs), zip };
}

// ─── Lightweight metadata read (Library scan) ────────────────────────────────

export interface EpubMeta {
	title: string;
	author: string;
	cover: { bytes: Uint8Array; mediaType: string } | null;
}

/** Cheap metadata-only read: decompress just `container.xml` + the OPF and
 *  parse title + author. Unlike `parseEpub`/`parseWithFS` it does NOT decompress
 *  chapters, images, or CSS, and does not scan the spine for citations — so the
 *  Library can scan a whole folder without paying the full-load cost per book. */
export async function readBookMeta(data: ArrayBuffer, extension: string): Promise<EpubMeta> {
	return readEpubMeta(extension === "epub" ? await JSZip.loadAsync(data) : await fb2ToEpubZip(data));
}

async function readEpubMeta(zip: JSZip): Promise<EpubMeta> {
	const containerFile = zip.file("META-INF/container.xml");
	if (!containerFile) throw new Error("readEpubMeta: missing META-INF/container.xml");
	const opfPath = parseContainerXml(await containerFile.async("string"));
	const opfFile = zip.file(opfPath);
	if (!opfFile) throw new Error(`readEpubMeta: missing OPF at ${opfPath}`);
	const { title, author, manifest, coverMeta } = parseOpf(await opfFile.async("string"), "");
	const opfDir = opfPath.includes("/") ? opfPath.substring(0, opfPath.lastIndexOf("/") + 1) : "";
	return { title, author, cover: await readCover(zip, opfDir, manifest, coverMeta) };
}

/** EPUB 3 `properties="cover-image"`, then EPUB 2 `<meta name="cover">` (an id,
 *  or an href in some producers), then any image whose id or href says cover. */
function findCoverItem(manifest: Record<string, EpubManifestItem>, coverMeta: string | null): EpubManifestItem | null {
	const images = Object.values(manifest).filter((i) => i.mediaType.startsWith("image/"));
	return images.find((i) => i.properties?.split(/\s+/).includes("cover-image"))
		?? (coverMeta ? images.find((i) => i.id === coverMeta || i.href === safeDecodeURI(coverMeta)) : undefined)
		?? images.find((i) => /cover/i.test(i.id) || /cover/i.test(i.href))
		?? null;
}

async function readCover(
	zip: JSZip,
	opfDir: string,
	manifest: Record<string, EpubManifestItem>,
	coverMeta: string | null,
): Promise<EpubMeta["cover"]> {
	const item = findCoverItem(manifest, coverMeta);
	if (!item) return null;
	const file = zip.file(resolveRelativePath(opfDir + item.href));
	if (!file) return null;
	return { bytes: await file.async("uint8array"), mediaType: item.mediaType };
}

// ─── DRM detection ────────────────────────────────────────────────────────────

/** Thrown when an epub's content documents are encrypted. Distinguished from a
 *  generic parse failure so the reader can explain the limitation instead of
 *  reporting a bug. */
export class EpubDrmError extends Error {
	constructor(public scheme: string) {
		super(`This epub is protected by ${scheme} and can't be opened. Third Mind Reader only reads DRM-free epubs.`);
		this.name = "EpubDrmError";
	}
}

/** `encryption.xml` algorithms that are NOT DRM: both are font obfuscation
 *  schemes, which plenty of DRM-free epubs (notably InDesign exports) carry.
 *  Treating their presence as DRM would reject readable books. */
const FONT_OBFUSCATION_ALGORITHMS = new Set([
	"http://www.idpf.org/2008/embedding",  // IDPF/EPUB font obfuscation
	"http://ns.adobe.com/pdf/enc#RC",      // Adobe font obfuscation
]);

/** Detect content encryption before parsing. Returns the scheme name, or null
 *  when the book is readable. Deliberately does not treat `encryption.xml`
 *  alone as proof of DRM — see FONT_OBFUSCATION_ALGORITHMS. */
async function detectDrm(fs: EpubFS): Promise<string | null> {
	// License files are unambiguous, and name the scheme precisely.
	if (await fs.exists("META-INF/license.lcpl")) return "Readium LCP DRM";
	if (await fs.exists("META-INF/rights.xml")) return "Adobe DRM";
	if (!await fs.exists("META-INF/encryption.xml")) return null;

	let xml: string;
	try {
		xml = await fs.readString("META-INF/encryption.xml");
	} catch {
		return null;  // unreadable manifest — let the normal parse path fail
	}
	// Namespace prefixes vary across producers (`EncryptionMethod`,
	// `enc:EncryptionMethod`), so match on localName rather than tag name.
	const doc = new DOMParser().parseFromString(xml, "application/xml");
	const encrypted = Array.from(doc.getElementsByTagName("*"))
		.filter((el) => el.localName === "EncryptionMethod")
		.map((el) => el.getAttribute("Algorithm") ?? "")
		.filter((algorithm) => algorithm && !FONT_OBFUSCATION_ALGORITHMS.has(algorithm));
	return encrypted.length > 0 ? "DRM" : null;
}

// ─── Shared parse logic ───────────────────────────────────────────────────────

interface EpubFS {
	readString(path: string): Promise<string>;
	exists(path: string): Promise<boolean>;
}

async function parseWithFS(fs: EpubFS): Promise<Omit<EpubBook, "zip">> {
	// 0. Bail out on encrypted content before the parse produces a book of
	// ciphertext-as-text pages (DOMParser in HTML mode never throws, so an
	// LCP/ADEPT epub would otherwise "open" as garbage).
	const drmScheme = await detectDrm(fs);
	if (drmScheme) throw new EpubDrmError(drmScheme);

	// 1. container.xml → OPF path
	const containerXml = await fs.readString("META-INF/container.xml");
	const opfPath = parseContainerXml(containerXml);
	const opfDir = opfPath.includes("/") ? opfPath.substring(0, opfPath.lastIndexOf("/") + 1) : "";

	// 2. OPF → spine + manifest + title
	const opfXml = await fs.readString(opfPath);
	const { title, language, spine, manifest } = parseOpf(opfXml, opfDir);

	// 3. nav.xhtml → ToC (fall back to toc.ncx)
	const navItem = Object.values(manifest).find(i => i.properties === "nav");
	let toc: EpubTocItem[] = [];
	let pageList: EpubTocItem[] = [];
	const navRead = !!navItem && await fs.exists(opfDir + navItem.href);
	if (navItem && navRead) {
		const navXml = await fs.readString(opfDir + navItem.href);
		toc = parseNav(navXml);
		const navDir = navItem.href.includes("/")
			? navItem.href.substring(0, navItem.href.lastIndexOf("/") + 1)
			: "";
		toc = resolveTocHrefs(toc, navDir);
		pageList = resolveTocHrefs(parseNavPages(navXml), navDir);
	}
	if (!pageList.length) {
		// Try toc.ncx
		const ncxItem = Object.values(manifest).find(i => i.mediaType === "application/x-dtbncx+xml");
		if (ncxItem && await fs.exists(opfDir + ncxItem.href)) {
			const ncxXml = await fs.readString(opfDir + ncxItem.href);
			const ncxDir = ncxItem.href.includes("/")
				? ncxItem.href.substring(0, ncxItem.href.lastIndexOf("/") + 1)
				: "";
			if (!navRead) toc = resolveTocHrefs(parseNcx(ncxXml), ncxDir);
			pageList = resolveTocHrefs(parseNcxPages(ncxXml), ncxDir);
		}
	}
	if (!pageList.length) {
		// Known by its media type: the file goes by several names.
		const mapItem = Object.values(manifest).find(i => i.mediaType === "application/oebps-page-map+xml");
		if (mapItem && await fs.exists(opfDir + mapItem.href)) {
			const mapDir = mapItem.href.substring(0, mapItem.href.lastIndexOf("/") + 1);
			pageList = resolveTocHrefs(parsePageMap(await fs.readString(opfDir + mapItem.href)), mapDir);
		}
	}
	// If every chapter is nested under a single root wrapper entry (a common
	// epub conversion artifact), hoist the children to avoid a redundant top
	// item that adds no navigational value.
	if (toc.length === 1 && toc[0].children.length > 0) toc = toc[0].children;
	if (!tocReachesSpine(toc, spine)) toc = await headingToc(fs, opfDir, spine);

	// 4. Index images
	const images: Record<string, string> = {};
	const imageItems = Object.values(manifest).filter(i => i.mediaType.startsWith("image/"));
	await Promise.all(
		imageItems.map(async (item) => {
			if (await fs.exists(opfDir + item.href)) images[item.href] = item.mediaType;
		})
	);

	// 5. Pre-load CSS files for layout style extraction
	const cssCache: Record<string, string> = {};
	const cssItems = Object.values(manifest).filter(i => i.mediaType === "text/css");
	await Promise.all(
		cssItems.map(async (item) => {
			const filePath = opfDir + item.href;
			if (!await fs.exists(filePath)) return;
			try { cssCache[item.href] = await fs.readString(filePath); } catch { /* skip */ }
		})
	);

	// 6. Pre-scan spine items for bibliography-style citations (e.g. "[78] Author...")
	const citations = await parseCitationsFromSpine(fs, opfDir, spine);

	return { title, language, spine, manifest, toc, pageList, images, imageUrls: new Map(), opfDir, cssCache, citations };
}

/** Walk every spine item looking for paragraphs whose text begins with "[N] ".
 *  These are taken as bibliography entries — the most common epub convention
 *  for end-of-book endnotes/references (and what the Naval Almanack uses via
 *  the Scribe publishing platform). Stored once at book-load so [N] markers
 *  anywhere in the body text can resolve to their full citation. */
async function parseCitationsFromSpine(fs: EpubFS, opfDir: string, spine: EpubManifestItem[]): Promise<Record<number, EpubCitation>> {
	const citations: Record<number, EpubCitation> = {};
	const re = /^\s*\[(\d+)\]\s+\S/;
	// Process spine in order so the first occurrence of each citation wins.
	for (const item of spine) {
		const path = opfDir + item.href;
		if (!await fs.exists(path)) continue;
		let html: string;
		try { html = await fs.readString(path); } catch { continue; }
		item.size = html.length;
		// Cheap pre-filter: only parse if the file contains anything resembling a citation
		if (!/\[\d+\]/.test(html)) continue;
		const doc = new DOMParser().parseFromString(html, 'text/html');
		doc.querySelectorAll('p, li, div').forEach(el => {
			// Skip elements that contain block children — we want leaf paragraphs only
			if (el.querySelector('p, li, div')) return;
			const text = (el.textContent ?? '').trim();
			const m = re.exec(text);
			if (!m) return;
			const n = parseInt(m[1], 10);
			if (!Number.isFinite(n)) return;
			// First occurrence wins — bibliographies are usually unique
			if (citations[n] === undefined) {
				citations[n] = { text, href: `${item.href}#tmr-cite-${n}` };
			}
		});
	}
	return citations;
}

/** Add id="tmr-cite-N" to bibliography paragraphs so citation links can
 *  navigate to them. Runs before the spine-prefix step, so the id picks up
 *  the standard sNN- prefix and resolves via the reader's findTarget. */
function tagCitationTargets(root: HTMLElement, citations: Record<number, EpubCitation> | undefined): void {
	if (!citations || Object.keys(citations).length === 0) return;
	const re = /^\s*\[(\d+)\]\s+\S/;
	root.querySelectorAll('p, li, div').forEach(el => {
		if (el.querySelector('p, li, div')) return;
		if (el.id) return;  // don't clobber an existing id
		const m = re.exec((el.textContent ?? '').trim());
		if (!m) return;
		const n = parseInt(m[1], 10);
		if (citations[n] !== undefined) el.id = `tmr-cite-${n}`;
	});
}

export function resolveEpubHref(baseHref: string, href: string): ResolvedEpubHref | null {
	const trimmed = href.trim();
	if (!trimmed || /^[a-z][a-z0-9+.-]*:/i.test(trimmed) || trimmed.startsWith("//")) return null;

	const [rawPath, rawFragment] = trimmed.split("#", 2);
	const baseDir = baseHref.includes("/")
		? baseHref.substring(0, baseHref.lastIndexOf("/") + 1)
		: "";
	const path = rawPath
		? resolveRelativePath(baseDir + safeDecodeURI(rawPath))
		: baseHref;
	const fragment = rawFragment ? safeDecodeURI(rawFragment) : null;
	return {
		path,
		fragment,
		resolvedHref: fragment ? `${path}#${fragment}` : path,
	};
}

export async function extractLinkPreview(
	book: EpubBook,
	baseHref: string,
	href: string,
): Promise<EpubLinkPreview | null> {
	const resolved = resolveEpubHref(baseHref, href);
	if (!resolved) return null;

	const doc = await getPreviewDocument(book, resolved.path);
	if (!doc) return null;

	const body = doc.querySelector("body");
	if (!body) return null;

	let target: Element | null = resolved.fragment
		? doc.getElementById(resolved.fragment)
		: body.firstElementChild ?? body;
	if (!target) return null;

	// Calibre-style epubs use empty <a id="..."> bookmark anchors placed immediately
	// before the actual content element. Step forward past empty siblings to content.
	if (!target.textContent?.trim()) {
		let sib = target.nextElementSibling;
		while (sib && !sib.textContent?.trim()) sib = sib.nextElementSibling;
		if (sib) target = sib;
	}

	const imagePreview = buildImagePreview(target, resolved.path, book);
	if (imagePreview) return imagePreview;

	// For direct fragment targets: use the element's text directly rather than
	// relying on heuristics designed for whole-page discovery. The heuristics
	// filter by noteish class/path, but Calibre epubs use generic class names.
	if (resolved.fragment) {
		const directText = normalizePreviewText(target.textContent ?? "");
		if (directText.length >= 12 && directText.length <= 2200) {
			const cleaned = directText.replace(/^(?:\d+|[*†‡§¶])(?:[.)\s])\s*/, "").trim();
			return { kind: "text", text: truncatePreviewText(cleaned.length >= 12 ? cleaned : directText) };
		}
	}

	return buildTextPreview(target, resolved.path);
}

/** Elements the HTML parser closes for you. Everything else that arrives
 *  self-closed has to be rewritten — see expandSelfClosingTags. */
const VOID_ELEMENTS = new Set([
	"area", "base", "br", "col", "embed", "hr", "img", "input",
	"link", "meta", "param", "source", "track", "wbr",
]);

/** Rewrite `<tag …/>` into `<tag …></tag>` for non-void elements.
 *
 *  Epub spine files are XHTML, where `<a id="page8"/>` is a legal empty element.
 *  We parse them with the *HTML* parser (deliberately — XML parsing dies on the
 *  undeclared `&nbsp;` that half the corpus contains), and the HTML parser
 *  ignores that trailing slash. The tag stays open, so everything after it up to
 *  the enclosing block's end becomes the anchor's content.
 *
 *  Print-page markers are the common case, and the damage is invisible on
 *  desktop: the anchor has no href, so it renders identically. On mobile it is
 *  not — Obsidian marks a touched anchor with `.mobile-tap { opacity: 0.5 }`
 *  over a `transition: opacity`, so pressing anywhere in an affected paragraph
 *  fades that whole swallowed run of text out and back.
 *
 *  Done on the source text rather than by repairing anchors after the fact,
 *  because the parse is what is wrong: the author wrote an empty element and we
 *  should read one. Quoted attribute values are stepped over so a `/>` inside an
 *  href or a style can't be mistaken for a tag end. */
export function expandSelfClosingTags(html: string): string {
	return html.replace(
		/<([a-zA-Z][a-zA-Z0-9-]*)((?:"[^"]*"|'[^']*'|[^>"'])*?)\/>/g,
		(whole, tag: string, attrs: string) =>
			VOID_ELEMENTS.has(tag.toLowerCase()) ? whole : `<${tag}${attrs}></${tag}>`,
	);
}

interface SpineMarkup {
	html: string;
	lang: string | null;
}

/** Finished chapter markup per book, so measuring, mounting and revisiting a
 *  chapter parse and sanitise its source once instead of on every render. */
const spineHtmlCache = new WeakMap<EpubBook, Map<number, Promise<SpineMarkup>>>();
const chapterTargetCache = new WeakMap<EpubBook, Map<string, Set<string>>>();

/** Marks an element a chapter-level ToC entry points at, so files holding several
 *  chapters get a cap on each. */
export const CHAPTER_TARGET_ATTR = "data-tmr-chapter";

/** ToC fragments per spine href that start a chapter. Children that all share their
 *  parent's file are sections of it; children spread across files are its chapters. */
function chapterTargets(book: EpubBook): Map<string, Set<string>> {
	const cached = chapterTargetCache.get(book);
	if (cached) return cached;
	const targets = new Map<string, Set<string>>();
	const visit = (items: EpubTocItem[], parentPath: string | null): void => {
		const sections = parentPath !== null && items.every((c) => c.href.split("#")[0] === parentPath);
		for (const item of items) {
			const [path, fragment] = item.href.split("#", 2);
			if (fragment && !sections) {
				const set = targets.get(path) ?? new Set<string>();
				targets.set(path, set.add(fragment));
			}
			visit(item.children, path);
		}
	};
	visit(book.toc, null);
	chapterTargetCache.set(book, targets);
	return targets;
}

const LANGUAGE_TAG = /^[a-z]{2,3}(?:-[a-z0-9]{1,8})*$/i;
/** `und`, `mul` and `zxx` declare no single language: hyphenating by one would be a guess. */
const NO_SINGLE_LANGUAGE = /^(?:und|mul|zxx)(?:-|$)/i;

export function languageTag(raw: string | null | undefined): string | null {
	const tag = raw?.trim().replace(/_/g, "-") ?? "";
	return LANGUAGE_TAG.test(tag) && !NO_SINGLE_LANGUAGE.test(tag) ? tag : null;
}

const WORK_PER_FRAME_MS = 16;
let lastYield = 0;

/** Lets the window paint once a frame's worth of work has run since it last did. */
export async function yieldToFrame(): Promise<void> {
	if (performance.now() - lastYield < WORK_PER_FRAME_MS) return;
	await new Promise<void>((r) => window.requestAnimationFrame(() => r()));
	lastYield = performance.now();
}

/** False when `goOn` called it off between two of the chapter's files. */
export async function renderSpineRange(
	book: EpubBook,
	startSpine: number,
	endSpine: number,
	container: HTMLElement,
	goOn?: () => Promise<boolean>,
): Promise<boolean> {
	container.empty();

	const start = Math.max(0, startSpine);
	const end = Math.min(endSpine, book.spine.length - 1);
	if (start > end) return true;

	let cache = spineHtmlCache.get(book);
	if (!cache) {
		cache = new Map<number, Promise<SpineMarkup>>();
		spineHtmlCache.set(book, cache);
	}

	for (let i = start; i <= end; i++) {
		const wrapper = createDiv();
		wrapper.className = "tmr-spine-item";
		wrapper.dataset.spineIndex = String(i);
		container.appendChild(wrapper);

		let building = cache.get(i);
		const fresh = !building;
		if (!building) {
			building = buildSpineItemHtml(book, i);
			cache.set(i, building);
			building.catch(() => cache.delete(i));
		}
		const markup = await building;
		if (goOn) {
			if (!(await goOn())) return false;
		} else if (fresh) await yieldToFrame();
		const lang = markup.lang ?? book.language;
		if (lang) wrapper.lang = lang;
		const body = new DOMParser().parseFromString(`<!DOCTYPE html><body>${markup.html}`, "text/html").body;
		await attachImages(book, body);
		Array.from(body.childNodes).forEach(node =>
			wrapper.appendChild(document.importNode(node, true))
		);
	}
	return true;
}

/** The chapter's sanitised, reader-ready markup. Every render parses this string,
 *  first visit included, so the measured DOM and the mounted DOM are identical. */
async function buildSpineItemHtml(book: EpubBook, i: number): Promise<SpineMarkup> {
	const item = book.spine[i];
	const wrapper = createDiv();

	const filePath = book.opfDir + item.href;
	const raw = await book.zip.file(filePath)!.async("string");

	const parser = new DOMParser();
	const doc = parser.parseFromString(expandSelfClosingTags(raw), "text/html");
	const body = doc.querySelector("body");
	if (!body) return { html: "", lang: null };

	const root = doc.documentElement;
	const lang = languageTag(root.getAttribute("lang") || root.getAttribute("xml:lang")
		|| body.getAttribute("lang") || body.getAttribute("xml:lang"));
	body.querySelectorAll("[xml\\:lang]:not([lang])").forEach((el) => {
		const tag = languageTag(el.getAttribute("xml:lang"));
		if (tag) el.setAttribute("lang", tag);
	});

	// Only the source's own inline styles can be visual, so they are filtered before
	// the layout properties below reach nearly every element.
	filterInlineStyles(body);

	// Extract epub CSS and apply layout properties as inline styles
	const cssTexts = collectCssTexts(doc, item, book);
	applyLayoutStyles(body, cssTexts);

	// Strip stylesheets and scripts — our CSS provides visual styling
	body.querySelectorAll("style, script, link[rel='stylesheet']").forEach(el => el.remove());

	containHangingIndents(body);

	// Strip active/dangerous content (event handlers, scripts, framing/active
	// elements, javascript: URLs, remote resources) before these nodes go live
	// via importNode below. The parsed doc is inert until then, so this is the
	// race-free moment to sanitise untrusted epub HTML.
	sanitizeEpubBody(body);

	// De-linkify anchors that wrap block content (epub conversion artifacts)
	const blockSel = "p, div, h1, h2, h3, h4, h5, h6, blockquote, ul, ol, table, section, figure";
	body.querySelectorAll("a[href]").forEach(a => {
		if (a.querySelector(blockSel)) a.removeAttribute("href");
	});

	// Before the import: Chromium never frees a live, detached <img> whose src
	// changes, nor the chapter around it.
	const xhtmlDir = item.href.includes("/")
		? item.href.substring(0, item.href.lastIndexOf("/") + 1)
		: "";
	rewriteImageRefs(body, xhtmlDir, book);

	// Import body children into the wrapper
	Array.from(body.childNodes).forEach(node =>
		wrapper.appendChild(document.importNode(node, true))
	);

	// Tag bibliography paragraphs with id="tmr-cite-N" before prefixing,
	// so citation links resolve to them.
	tagCitationTargets(wrapper, book.citations);

	for (const fragment of chapterTargets(book).get(item.href) ?? []) {
		wrapper.querySelector<HTMLElement>(`[id="${CSS.escape(fragment)}"]`)?.setAttribute(CHAPTER_TARGET_ATTR, "");
	}

	// Namespace ids to avoid collisions between spine items
	const prefix = `s${i}-`;
	wrapper.querySelectorAll("[id]").forEach(el => {
		el.id = prefix + el.id;
	});
	// Fix same-document fragment links to use namespaced ids
	wrapper.querySelectorAll("a[href^='#']").forEach(a => {
		const href = a.getAttribute("href")!;
		a.setAttribute("href", "#" + prefix + href.slice(1));
	});
	// Fix data-rid references (used for tooltip wiring)
	wrapper.querySelectorAll("[data-rid]").forEach(el => {
		(el as HTMLElement).dataset.rid = prefix + (el as HTMLElement).dataset.rid!;
	});

	// Wrap consecutive callout-tagged elements into unified .tmr-callout-group cards
	wrapCalloutGroups(wrapper);

	// Wrap [N] citation markers in body text with hoverable .tmr-citation spans
	wrapCitations(wrapper, book.citations);

	return { html: wrapper.innerHTML, lang };
}

/** Tag every image reference inside `root` with its manifest href (IMAGE_ATTR);
 *  `attachImages` supplies the URL at draw time, so cached markup never holds one.
 *
 *  Handles three quirks that broke on non-flat epubs:
 *    - `..` / `.` segments in `src` (e.g. `../images/fig1.jpg` from a nested
 *      xhtml/ folder) — normalised via `resolveRelativePath`.
 *    - Percent-encoded filenames (spaces, unicode) — `parseOpf` decodes manifest
 *      hrefs into zip paths, so the src is decoded before lookup.
 *    - SVG `<image>` elements (common on cover pages and scholarly figures),
 *      which use `href` or the legacy `xlink:href` and are invisible to an
 *      `img` selector. */
function rewriteImageRefs(root: ParentNode, xhtmlDir: string, book: EpubBook): void {
	root.querySelectorAll("img").forEach((img) => {
		const href = resolveImageHref(book, xhtmlDir, img.getAttribute("src"));
		if (!href) return;
		img.setAttribute(IMAGE_ATTR, href);
		img.removeAttribute("src");
	});

	root.querySelectorAll("image").forEach((el) => {
		const href = resolveImageHref(book, xhtmlDir, el.getAttribute("href") ?? el.getAttributeNS(XLINK_NS, "href"));
		if (!href) return;
		el.setAttribute(IMAGE_ATTR, href);
		el.removeAttribute("href");
		el.removeAttributeNS(XLINK_NS, "href");
	});
}

async function getPreviewDocument(book: EpubBook, path: string): Promise<Document | null> {
	let cache = previewDocCache.get(book);
	if (!cache) {
		cache = new Map<string, Promise<Document | null>>();
		previewDocCache.set(book, cache);
	}

	let pending = cache.get(path);
	if (pending) {
		cache.delete(path);
	} else {
		pending = (async () => {
			try {
				const raw = await readBookTextFile(book, path);
				const parser = new DOMParser();
				return parser.parseFromString(raw, "text/html");
			} catch {
				return null;
			}
		})();
	}
	cache.set(path, pending);
	for (const oldest of cache.keys()) {
		if (cache.size <= PREVIEW_DOC_CACHE_SIZE) break;
		cache.delete(oldest);
	}
	return pending;
}

async function readBookTextFile(book: EpubBook, path: string): Promise<string> {
	const filePath = book.opfDir + path;
	const file = book.zip.file(filePath);
	if (!file) throw new Error(`Missing epub asset: ${filePath}`);
	return file.async("string");
}

function buildImagePreview(target: Element, path: string, book: EpubBook): EpubLinkPreview | null {
	const block = findClosest(target, "figure, aside, div, p, section, article") ?? target;
	const img = block.instanceOf(HTMLImageElement) ? block : block.querySelector("img");
	if (!img) return null;

	const xhtmlDir = path.includes("/")
		? path.substring(0, path.lastIndexOf("/") + 1)
		: "";
	const imageHref = resolveImageHref(book, xhtmlDir, img.getAttribute("src"));
	if (!imageHref) return null;

	const caption = normalizePreviewText(
		block.querySelector("figcaption, .caption, p")?.textContent ?? ""
	);
	const previewCaption = caption ? truncatePreviewText(caption) : undefined;
	return {
		kind: "image",
		imageHref,
		caption: previewCaption,
	};
}

function buildTextPreview(target: Element, path: string): EpubLinkPreview | null {
	const pathLooksNoteLike = NOTEISH_PATH_RE.test(path);
	const blocks = collectCandidateBlocks(target);
	for (const block of blocks) {
		if (!isTextPreviewCandidate(block, pathLooksNoteLike)) continue;
		const text = normalizePreviewText(block.textContent ?? "");
		if (!text) continue;
		return { kind: "text", text: truncatePreviewText(text) };
	}
	return null;
}

function collectCandidateBlocks(target: Element): Element[] {
	const result: Element[] = [];
	const seen = new Set<Element>();
	let node: Element | null = target;
	while (node && node.tagName.toLowerCase() !== "body") {
		if (
			node.matches("p, li, dd, dt, blockquote, aside, div, section, article, figure") &&
			!seen.has(node)
		) {
			result.push(node);
			seen.add(node);
		}
		node = node.parentElement;
	}
	return result;
}

function isTextPreviewCandidate(block: Element, pathLooksNoteLike: boolean): boolean {
	if (block.matches("h1, h2, h3, h4, h5, h6, nav")) return false;
	if (block.closest("nav")) return false;

	const text = normalizePreviewText(block.textContent ?? "");
	if (text.length < 12 || text.length > 2200) return false;

	const semanticChain = block.closest('[epub\\:type="footnote"], [epub\\:type="endnote"], [epub\\:type="glossary"], [epub\\:type="glossdef"], [type="footnote"], [type="endnote"], [type="glossary"], [type="glossdef"]');
	if (semanticChain) return true;
	if (hasNoteishAttrs(block)) return true;
	if (block.matches("dd, dt")) return true;
	if (looksLikeBacklinkedNote(block)) return true;
	if (pathLooksNoteLike && !block.matches("section, article")) return true;
	return false;
}

function looksLikeBacklinkedNote(block: Element): boolean {
	const text = normalizePreviewText(block.textContent ?? "");
	if (!NOTEISH_MARKER_RE.test(text)) return false;

	const firstLink = block.querySelector("a[href]");
	if (!firstLink) return false;
	const linkText = normalizePreviewText(firstLink.textContent ?? "");
	return linkText.length > 0 && linkText.length <= 8;
}

function hasNoteishAttrs(el: Element): boolean {
	const bits = [
		el.id,
		el.getAttribute("class") ?? "",
		el.getAttribute("epub:type") ?? "",
		el.getAttribute("type") ?? "",
	];
	return NOTEISH_ATTR_RE.test(bits.join(" "));
}

function resolveImageHref(book: EpubBook, xhtmlDir: string, src: string | null): string | null {
	if (!src || src.startsWith("blob:") || src.startsWith("data:") || src.startsWith("http")) return null;
	const decoded = safeDecodeURI(src);
	const joined = resolveRelativePath(xhtmlDir + decoded);
	return [joined, decoded, xhtmlDir + decoded, src].find((href) => href in book.images) ?? null;
}

function normalizePreviewText(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

function truncatePreviewText(text: string): string {
	if (text.length <= PREVIEW_MAX_CHARS) return text;
	return text.slice(0, PREVIEW_MAX_CHARS).trimEnd() + "…";
}

function findClosest<T extends Element>(el: Element | null, selector: string): T | null {
	return (el?.closest(selector) as T | null) ?? null;
}

function safeDecodeURI(s: string): string {
	try { return decodeURIComponent(s); } catch { return s; }
}

// ─── CSS extraction and layout style application ─────────────────────────────

function collectCssTexts(doc: Document, item: EpubManifestItem, book: EpubBook): string[] {
	const cssTexts: string[] = [];

	// Inline <style> from <head>
	doc.querySelectorAll("head style").forEach(el => {
		if (el.textContent) cssTexts.push(el.textContent);
	});

	// Linked stylesheets — resolve href relative to the XHTML file's directory
	const xhtmlDir = item.href.includes("/")
		? item.href.substring(0, item.href.lastIndexOf("/") + 1)
		: "";
	doc.querySelectorAll('head link[rel="stylesheet"]').forEach(link => {
		const href = link.getAttribute("href");
		if (!href) return;
		const resolved = resolveRelativePath(xhtmlDir + safeDecodeURI(href));
		const cssText = book.cssCache[resolved];
		if (cssText) cssTexts.push(cssText);
	});

	// Some epubs put <style> in <body> (non-standard but happens)
	doc.querySelectorAll("body style").forEach(el => {
		if (el.textContent) cssTexts.push(el.textContent);
	});

	return cssTexts;
}

/** Layout properties to preserve from epub CSS — everything else gets stripped.
 *  height/max-height are intentionally excluded: epub pages often use these
 *  for fixed-page vertical centering (e.g. height: 100vh), which inflates
 *  column measurements and prevents short sections from pairing correctly. */
const LAYOUT_PROPS = [
	'text-align', 'text-indent', 'vertical-align',
	'display', 'float', 'clear',
	'margin', 'margin-top', 'margin-bottom', 'margin-left', 'margin-right',
	'padding', 'padding-top', 'padding-bottom', 'padding-left', 'padding-right',
	'width', 'max-width',
	'list-style-type',
];

/** Block-level tags eligible to be flagged as epub callout blocks.
 *  LI/DD/DT are excluded: they live inside list/dl parents where we cannot
 *  insert a wrapping div without producing invalid HTML. */
const CALLOUT_ELIGIBLE_TAGS = new Set([
	'P', 'DIV', 'SECTION', 'ASIDE', 'BLOCKQUOTE', 'ARTICLE', 'FIGURE',
]);

/** Return true if this CSS rule carries visual properties that indicate the
 *  epub author intended a callout/sidebar block: a non-trivial border-left or
 *  a non-transparent background colour.  We use these as a semantic signal
 *  rather than reproducing the original colours, which are stripped. */
function hasCalloutIndicators(style: CSSStyleDeclaration): boolean {
	// border-left — check shorthand and width longhand (Chromium exposes both)
	const bl = style.getPropertyValue('border-left');
	const blw = style.getPropertyValue('border-left-width');
	if ((bl && bl !== 'none' && bl !== '0' && bl !== '0px') ||
		(blw && blw !== '0' && blw !== '0px' && blw !== 'none')) {
		return true;
	}
	// background-color — skip transparent / white / fully-clear values
	const bg = style.getPropertyValue('background-color');
	if (bg &&
		bg !== 'transparent' &&
		bg !== 'rgba(0, 0, 0, 0)' &&
		bg !== 'rgb(255, 255, 255)' &&
		bg !== 'initial' &&
		bg !== 'inherit') {
		return true;
	}
	return false;
}

/** The screen-reader-only pattern: taken out of flow and clipped to nothing.
 *  Only its width survives the visual-property strip, so left alone it renders
 *  as a 1px-wide column of text, one character per line. */
function isVisuallyHidden(style: CSSStyleDeclaration): boolean {
	const position = style.getPropertyValue('position');
	if (position !== 'absolute' && position !== 'fixed') return false;
	const tiny = (v: string) => /^(0|1)(px)?$/.test(v.trim());
	return !!style.getPropertyValue('clip') || !!style.getPropertyValue('clip-path')
		|| (tiny(style.getPropertyValue('width')) && tiny(style.getPropertyValue('height')));
}

interface LayoutRule {
	selector: string;
	props: [string, string][];
	callout: boolean;
	srOnly: boolean;
}

/** Compiled layout rules per stylesheet text. Chapters of one book share their
 *  stylesheets, so the CSS is parsed once per book rather than once per chapter. */
const layoutRuleCache = new Map<string, LayoutRule[]>();
const LAYOUT_RULE_CACHE_MAX = 8;

function compileLayoutRules(allCss: string): LayoutRule[] {
	const cached = layoutRuleCache.get(allCss);
	if (cached) return cached;

	const rules: LayoutRule[] = [];
	let sheet: CSSStyleSheet | null = null;
	try {
		sheet = new CSSStyleSheet();
		// @import is not supported in constructable stylesheets — strip it
		sheet.replaceSync(allCss.replace(/@import\s+[^;]+;/g, ''));
	} catch {
		sheet = null; // CSS parse error — skip gracefully
	}

	for (const rule of sheet ? Array.from(sheet.cssRules) : []) {
		if (!(rule instanceof CSSStyleRule)) continue;

		const props: [string, string][] = [];
		for (const prop of LAYOUT_PROPS) {
			const value = rule.style.getPropertyValue(prop);
			if (!value) continue;
			// Skip viewport-relative values (vh, vw, vmin, vmax) — these are
			// designed for fixed-page epub layouts and break our reflow model
			// by making elements fill the viewport, inflating column counts.
			if (/\d+(vh|vw|vmin|vmax)/.test(value)) continue;
			props.push([prop, value]);
		}

		const callout = hasCalloutIndicators(rule.style);
		const srOnly = isVisuallyHidden(rule.style);
		if (props.length === 0 && !callout && !srOnly) continue;
		rules.push({ selector: rule.selectorText, props, callout, srOnly });
	}

	if (layoutRuleCache.size >= LAYOUT_RULE_CACHE_MAX) {
		const oldest = layoutRuleCache.keys().next().value;
		if (oldest !== undefined) layoutRuleCache.delete(oldest);
	}
	layoutRuleCache.set(allCss, rules);
	return rules;
}

/**
 * Parse epub CSS via constructable stylesheets (CSSOM) and apply layout
 * properties as inline styles on matching elements.  This preserves
 * text-align, margins, etc. even after we strip the epub stylesheets.
 *
 * Additionally, rules that carry callout indicators (border-left, background)
 * cause matching block elements to receive a `data-epub-callout` attribute so
 * our CSS can render them with 3C-appropriate callout styling.
 */
function applyLayoutStyles(body: Element, cssTexts: string[]): void {
	if (cssTexts.length === 0) return;

	for (const { selector, props, callout, srOnly } of compileLayoutRules(cssTexts.join("\n"))) {
		try {
			body.querySelectorAll(selector).forEach(el => {
				for (const [prop, value] of props) {
					// Don't override existing inline styles (higher CSS precedence)
					if (!(el as HTMLElement).style.getPropertyValue(prop)) {
						(el as HTMLElement).style.setProperty(prop, value);
					}
				}
				if (callout && CALLOUT_ELIGIBLE_TAGS.has(el.tagName)) {
					el.setAttribute('data-epub-callout', '');
				}
				if (srOnly) el.setAttribute('data-epub-sr-only', '');
			});
		} catch {
			// Invalid selector for querySelectorAll (pseudo-elements, etc.) — skip
		}
	}
}

/** Visual properties to strip from inline styles */
const VISUAL_PROPS = new Set([
	'font-family', 'font-size', 'font-weight', 'font-style', 'font-variant',
	'color', 'background', 'background-color', 'background-image',
	'line-height', 'letter-spacing', 'word-spacing',
	'border', 'border-color', 'border-style', 'border-width',
	'border-top', 'border-bottom', 'border-left', 'border-right',
	'box-shadow', 'text-shadow', 'text-decoration', 'text-decoration-color',
]);

/** True if el is a visual separator (arrow, rule, bullet) rather than content.
 *  Used to distinguish ↓ / → / — dividers from substantive callout items. */
function isSeparatorEl(el: Element): boolean {
	const text = (el.textContent ?? '').trim();
	return text.length <= 3 && /^[←-⇿─-➿*·•\-–—]+$/.test(text);
}

/** Wrap runs of consecutive [data-epub-callout] siblings in a single
 *  .tmr-callout-group container so they render as one unified card.
 *
 *  Inside each group:
 *   - Inline padding is stripped from items so the CSS can own the spacing
 *     (the epub's padding: 1em is too cramped for a centered card layout).
 *   - Separator elements (↓ etc.) get .tmr-callout-sep — kept visible as a
 *     subtle progression cue overlaid on the divider hairline.
 *   - Two consecutive non-separator items (e.g. a quote + its attribution)
 *     mean the second is a logical continuation of the first; mark it with
 *     .tmr-callout-continuation so CSS can drop the divider between them. */
function wrapCalloutGroups(root: HTMLElement): void {
	// Parents inside list/table contexts can't host a wrapping div
	const UNWRAPPABLE = new Set(['UL', 'OL', 'DL', 'TABLE', 'THEAD', 'TBODY', 'TFOOT', 'TR']);
	// Strip these from items inside groups so the card's CSS owns layout.
	// text-align/text-indent get stripped because applyLayoutStyles takes the
	// first-matching rule for a property (not the most-specific), so a generic
	// `p { text-align: justify }` ends up overriding our card's center alignment.
	const PROPS_TO_STRIP = [
		'padding', 'padding-top', 'padding-bottom', 'padding-left', 'padding-right',
		'text-align', 'text-indent',
	];

	const parents = new Set<Element>();
	root.querySelectorAll('[data-epub-callout]').forEach(el => {
		if (el.parentElement && !UNWRAPPABLE.has(el.parentElement.tagName)) {
			parents.add(el.parentElement);
		}
	});

	parents.forEach(parent => {
		let run: Element[] = [];
		const flush = () => {
			if (run.length === 0) return;
			const group = createDiv();
			group.className = 'tmr-callout-group';
			parent.insertBefore(group, run[0]);
			let prevWasContent = false;
			for (const el of run) {
				const html = el as HTMLElement;
				// Strip inline layout properties so the card's CSS owns them
				for (const p of PROPS_TO_STRIP) html.style.removeProperty(p);
				if (!html.getAttribute('style')?.trim()) html.removeAttribute('style');

				if (isSeparatorEl(el)) {
					el.classList.add('tmr-callout-sep');
					prevWasContent = false;
				} else {
					if (prevWasContent) el.classList.add('tmr-callout-continuation');
					prevWasContent = true;
				}
				group.appendChild(el);
			}
			run = [];
		};
		for (const child of Array.from(parent.children)) {
			if ((child as HTMLElement).hasAttribute('data-epub-callout')) {
				run.push(child);
			} else {
				flush();
			}
		}
		flush();
	});
}

/** Walk text nodes under `root` and wrap "[N]" patterns with a citation link.
 *  These are real <a> elements pointing at the bibliography entry, so they
 *  inherit the reader's standard link colour and click-to-navigate behaviour;
 *  data-cite-text carries the full text for an instant hover tooltip.
 *  Skips elements that already are citations or live in a bibliography list. */
function wrapCitations(root: HTMLElement, citations: Record<number, EpubCitation> | undefined): void {
	if (!citations || Object.keys(citations).length === 0) return;
	const SKIP_PARENTS = new Set(['SCRIPT', 'STYLE', 'A', 'CODE', 'PRE', 'BUTTON']);

	const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
		acceptNode: (node) => {
			const parent = (node as Text).parentElement;
			if (!parent) return NodeFilter.FILTER_REJECT;
			if (SKIP_PARENTS.has(parent.tagName)) return NodeFilter.FILTER_REJECT;
			if (parent.closest('.tmr-citation, .scribe_bibliography')) return NodeFilter.FILTER_REJECT;
			if (!/\[\d+\]/.test(node.nodeValue ?? '')) return NodeFilter.FILTER_REJECT;
			return NodeFilter.FILTER_ACCEPT;
		},
	});

	const targets: Text[] = [];
	let n: Node | null;
	while ((n = walker.nextNode())) targets.push(n as Text);

	const re = /\[(\d+)\]/g;
	for (const node of targets) {
		const text = node.nodeValue ?? '';
		re.lastIndex = 0;
		const pieces: Node[] = [];
		let cursor = 0;
		let m: RegExpExecArray | null;
		while ((m = re.exec(text))) {
			const num = parseInt(m[1], 10);
			const cite = citations[num];
			if (cite === undefined) continue;
			if (m.index > cursor) pieces.push(document.createTextNode(text.slice(cursor, m.index)));
			const link = createEl('a');
			link.className = 'tmr-citation';
			link.setAttribute('href', cite.href);
			link.dataset.cite = String(num);
			link.dataset.citeText = cite.text;
			link.textContent = `[${num}]`;
			pieces.push(link);
			cursor = m.index + m[0].length;
		}
		if (pieces.length === 0) continue;
		if (cursor < text.length) pieces.push(document.createTextNode(text.slice(cursor)));
		const parent = node.parentNode!;
		for (const piece of pieces) parent.insertBefore(piece, node);
		parent.removeChild(node);
	}
}

/** Strip visual inline styles but keep layout ones (text-align, margin, etc.) */
function filterInlineStyles(body: Element): void {
	body.querySelectorAll("[style]").forEach(el => {
		const htmlEl = el as HTMLElement;
		for (const prop of VISUAL_PROPS) {
			htmlEl.style.removeProperty(prop);
		}
		if (!htmlEl.getAttribute("style")?.trim()) {
			htmlEl.removeAttribute("style");
		}
	});
}

/** A negative text-indent deeper than the block's left inset pushes the first
 *  line out of its column, and Chromium repaints the whole multicol strip on
 *  every page turn while any fragment overflows. Widen the inset to fit. */
function containHangingIndents(body: Element): void {
	body.querySelectorAll<HTMLElement>("[style*='text-indent']").forEach(el => {
		const indent = el.style.textIndent.trim();
		if (!indent.startsWith("-")) return;
		const margin = el.style.marginLeft || "0px";
		const padding = el.style.paddingLeft || "0px";
		el.style.marginLeft = `max(${margin}, calc(-1 * (${indent}) - (${padding})))`;
	});
}

/** Block remote (off-device) resource URLs. Legitimate epub assets are in-zip
 *  relative paths (rewritten to blob: URLs after import), so any absolute or
 *  protocol-relative URL on a resource-loading attribute is external — a
 *  tracking-pixel / phone-home vector that would fire when the book is opened. */
const REMOTE_URL = /^\s*(?:[a-z][a-z0-9+.-]*:)?\/\//i;
/** Attributes that auto-fetch a resource on render (not via a user click). */
const RESOURCE_ATTRS = ["src", "poster", "background"];
const XLINK_NS = "http://www.w3.org/1999/xlink";

let purifyHookInstalled = false;
function ensurePurifyHook(): void {
	if (purifyHookInstalled) return;
	purifyHookInstalled = true;
	// DOMPurify treats http(s) URLs as "safe", so it keeps remote <img src> etc.
	// Strip those here. Anchor hrefs are left alone — they navigate on click,
	// they don't auto-load, so they're not a silent phone-home vector.
	DOMPurify.addHook("afterSanitizeAttributes", (node) => {
		const el = node;
		for (const attr of RESOURCE_ATTRS) {
			const v = el.getAttribute(attr);
			if (v && REMOTE_URL.test(v)) el.removeAttribute(attr);
		}
		// SVG <image>/<use> auto-load via xlink:href; an <a>'s xlink:href is a link.
		if (el.tagName.toLowerCase() !== "a") {
			const xv = el.getAttributeNS(XLINK_NS, "href");
			if (xv && REMOTE_URL.test(xv)) {
				el.removeAttributeNS(XLINK_NS, "href");
				el.removeAttribute("href");
			}
		}
	});
}

/** Remove active/dangerous content from parsed (still-inert) epub HTML before it
 *  is imported into the live DOM. DOMPurify strips <script>, inline event
 *  handlers, framing/active elements and javascript: code URLs; FORBID covers
 *  form controls and responsive srcset; the hook blocks remote resources. Runs
 *  IN_PLACE so the element references the surrounding pipeline has already built
 *  up (layout styles, citation ids) survive untouched. */
function sanitizeEpubBody(body: Element): void {
	ensurePurifyHook();
	DOMPurify.sanitize(body, {
		IN_PLACE: true,
		FORBID_TAGS: ["form", "input", "button", "select", "textarea", "iframe", "object", "embed", "base", "meta"],
		FORBID_ATTR: ["srcset"],
	});
}

// ─── Internal parsers ─────────────────────────────────────────────────────────

/** Parse XML, separating *damaged input* from *valid input we didn't expect*.
 *
 *  DOMParser never throws — on malformed input it returns a document whose
 *  content is a `<parsererror>` element, which undetected makes a half-synced
 *  file look like a malformed book. Nothing upstream catches it either: jszip
 *  does not verify CRC32 unless asked, so a partial file whose central
 *  directory survives inflates to nonsense and comes back as a plain string.
 *
 *  The distinction is the point: "no rootfile element" reads as a permanent
 *  property of the book, so a reader gives up on it. "Still syncing" tells
 *  them to wait. */
function parseXmlOrThrow(xml: string, label: string): Document {
	// Strip a leading BOM before parsing: an XML declaration must be the first
	// thing in the document, and the engines disagree on enforcing that —
	// Chromium accepts a leading U+FEFF, WebKit rejects it, so a BOM'd epub opens
	// on desktop and fails on iOS. jszip hands the BOM back as a character,
	// because `async("string")` decodes the UTF-8 bytes without stripping it.
	// Leading whitespace is equally illegal and equally common, so it goes too.
	const doc = new DOMParser().parseFromString(xml.replace(/^\uFEFF/, "").trimStart(), "application/xml");
	// Engines disagree on the parsererror element's namespace, so try both
	// lookups rather than trusting either to match on local name alone.
	if (doc.querySelector("parsererror") ?? doc.getElementsByTagName("parsererror")[0]) {
		throw new Error(
			`${label} could not be read. The copy of this book on this device may be incomplete — if it is syncing (iCloud, Obsidian Sync), give it a moment and try again.`,
		);
	}
	return doc;
}

function parseContainerXml(xml: string): string {
	const doc = parseXmlOrThrow(xml, "container.xml");
	const rootfile = doc.querySelector("rootfile");
	if (!rootfile) throw new Error("container.xml: no rootfile element found");
	return rootfile.getAttribute("full-path") ?? "";
}

function parseOpf(xml: string, _opfDir: string): {
	title: string;
	author: string;
	language: string | null;
	spine: EpubManifestItem[];
	manifest: Record<string, EpubManifestItem>;
	coverMeta: string | null;
} {
	// Same guard as container.xml. A damaged OPF is worse than a damaged
	// container: nothing here throws on missing elements, so it would open as an
	// "Untitled" book with an empty spine rather than reporting anything.
	const doc = parseXmlOrThrow(xml, "The book's package file (.opf)");

	const title = doc.querySelector("metadata > title, metadata *|title")?.textContent?.trim() ?? "Untitled";
	// First dc:creator only; multi-author handling deferred.
	const author = doc.querySelector("metadata > creator, metadata *|creator")?.textContent?.trim() ?? "";
	const language = languageTag(doc.querySelector("metadata > language, metadata *|language")?.textContent);

	const manifest: Record<string, EpubManifestItem> = {};
	doc.querySelectorAll("manifest > item").forEach((el) => {
		const id = el.getAttribute("id") ?? "";
		manifest[id] = {
			id,
			href: safeDecodeURI(el.getAttribute("href") ?? ""),
			mediaType: el.getAttribute("media-type") ?? "",
			properties: el.getAttribute("properties") ?? undefined,
		};
	});

	const spine: EpubManifestItem[] = [];
	doc.querySelectorAll("spine > itemref").forEach((el) => {
		const idref = el.getAttribute("idref") ?? "";
		if (manifest[idref]) spine.push(manifest[idref]);
	});

	const coverMeta = doc.querySelector('metadata > meta[name="cover"], metadata *|meta[name="cover"]')?.getAttribute("content") ?? null;

	return { title, author, language, spine, manifest, coverMeta };
}

function tocReachesSpine(toc: EpubTocItem[], spine: EpubManifestItem[]): boolean {
	const hrefs = new Set(spine.map((item) => item.href));
	const reaches = (items: EpubTocItem[]): boolean =>
		items.some((item) => hrefs.has(item.href.split("#", 1)[0]) || reaches(item.children));
	return reaches(toc);
}

/** A ToC for books without a usable one: an entry per spine item, named by its first heading. */
async function headingToc(fs: EpubFS, opfDir: string, spine: EpubManifestItem[]): Promise<EpubTocItem[]> {
	return Promise.all(spine.map(async (item, i) => {
		const raw = await fs.readString(opfDir + item.href).catch(() => "");
		const heading = /<h[1-3]\b[^>]*>([\s\S]*?)<\/h[1-3]>/i.exec(raw)?.[1] ?? "";
		const label = new DOMParser().parseFromString(heading, "text/html").body.textContent?.replace(/\s+/g, " ").trim();
		return { label: label || `Section ${i + 1}`, href: item.href, children: [] };
	}));
}

function parseNav(xml: string): EpubTocItem[] {
	const doc = new DOMParser().parseFromString(xml, "application/xhtml+xml");
	const tocNav = doc.querySelector('nav[epub\\:type="toc"], nav[*|type="toc"]');
	if (!tocNav) return [];
	const ol = tocNav.querySelector("ol");
	if (!ol) return [];
	return parseTocOl(ol);
}

function parseNcx(xml: string): EpubTocItem[] {
	const doc = new DOMParser().parseFromString(xml, "application/xml");
	const navMap = doc.querySelector("navMap");
	if (!navMap) return [];
	return parseNcxPoints(navMap);
}

function parseNavPages(xml: string): EpubTocItem[] {
	const doc = new DOMParser().parseFromString(xml, "application/xhtml+xml");
	const list = doc.querySelector('nav[epub\\:type="page-list"], nav[*|type="page-list"], nav[role="doc-pagelist"]');
	return Array.from(list?.querySelectorAll("a[href]") ?? [])
		.map((a) => ({ label: a.textContent?.trim() ?? "", href: a.getAttribute("href") ?? "", children: [] }));
}

function parseNcxPages(xml: string): EpubTocItem[] {
	const doc = new DOMParser().parseFromString(xml, "application/xml");
	return Array.from(doc.querySelectorAll("pageList > pageTarget")).map((target) => ({
		label: target.querySelector("navLabel > text")?.textContent?.trim() || (target.getAttribute("value") ?? ""),
		href: target.querySelector("content")?.getAttribute("src") ?? "",
		children: [],
	}));
}

function parsePageMap(xml: string): EpubTocItem[] {
	const doc = new DOMParser().parseFromString(xml, "application/xml");
	return Array.from(doc.querySelectorAll("page"))
		.map((page) => ({ label: page.getAttribute("name") ?? "", href: page.getAttribute("href") ?? "", children: [] }));
}

function parseNcxPoints(parent: Element): EpubTocItem[] {
	const items: EpubTocItem[] = [];
	parent.querySelectorAll(":scope > navPoint").forEach((point) => {
		const label = point.querySelector("navLabel > text")?.textContent?.trim() ?? "";
		const href = point.querySelector("content")?.getAttribute("src") ?? "";
		items.push({ label, href, children: parseNcxPoints(point) });
	});
	return items;
}

function parseTocOl(ol: Element): EpubTocItem[] {
	const items: EpubTocItem[] = [];
	ol.querySelectorAll(":scope > li").forEach((li) => {
		const a = li.querySelector("a");
		if (!a) return;
		const childOl = li.querySelector(":scope > ol");
		items.push({
			label: a.textContent?.trim() ?? "",
			href: a.getAttribute("href") ?? "",
			children: childOl ? parseTocOl(childOl) : [],
		});
	});
	return items;
}

// ─── ToC href resolution ──────────────────────────────────────────────────────

export function resolveRelativePath(path: string): string {
	const parts = path.split("/");
	const resolved: string[] = [];
	for (const part of parts) {
		if (part === "..") resolved.pop();
		else if (part !== "." && part !== "") resolved.push(part);
	}
	return resolved.join("/");
}

function resolveTocHrefs(items: EpubTocItem[], baseDir: string): EpubTocItem[] {
	return items.map(item => {
		const [path, fragment] = item.href.split("#", 2);
		const resolvedPath = path ? resolveRelativePath(baseDir + safeDecodeURI(path)) : "";
		const resolvedHref = fragment ? `${resolvedPath}#${fragment}` : resolvedPath;
		return {
			...item,
			href: resolvedHref,
			children: resolveTocHrefs(item.children, baseDir),
		};
	});
}

/** Structural, not Node's own types: this module loads on mobile, where an
 *  `fs`/`path` reference at module scope would break the bundle. */
export interface EpubPackFs {
	join(...parts: string[]): string;
	list(dir: string): { name: string; isDirectory: boolean }[];
	readFile(path: string): Uint8Array;
}

/** `mimetype` must be the first entry and stored uncompressed, or strict readers
 *  reject the file. Dotfiles are skipped so OS junk stays out. */
export async function packEpubFolder(folderPath: string, fsx: EpubPackFs): Promise<ArrayBuffer> {
	const zip = new JSZip();
	zip.file("mimetype", fsx.readFile(fsx.join(folderPath, "mimetype")), { compression: "STORE" });

	const addDir = (dir: string, prefix: string): void => {
		for (const entry of fsx.list(dir)) {
			if (entry.name.startsWith(".")) continue;
			const childPath = fsx.join(dir, entry.name);
			const zipPath = prefix + entry.name;
			if (entry.isDirectory) addDir(childPath, `${zipPath}/`);
			else if (zipPath !== "mimetype") zip.file(zipPath, fsx.readFile(childPath), { compression: "DEFLATE" });
		}
	};
	addDir(folderPath, "");

	return zip.generateAsync({ type: "arraybuffer" });
}
