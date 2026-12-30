import {
	prepareWithSegments,
	type PreparedTextWithSegments,
	type LayoutCursor,
} from "@chenglou/pretext";
import { addCapitalFloat, wrapOpening } from "./initials";
import { CHAPTER_TARGET_ATTR } from "./epub";

// ─── Constants ───────────────────────────────────────────────────────────────

const BODY_FONT = "15px Labrada, serif";
const MIN_OPENER_CHARS = 180;
const MAX_PSEUDO_TITLE_CHARS = 80;
const MAX_PREAMBLE_BLOCKS = 8;
const FRONT_MATTER_PATTERN = /©|\ball rights reserved\b/i;
const BACK_MATTER_TITLE = new RegExp(`^(?:${[
	"(?:subject |general |name )?index(?: of .+)?",
	"(?:end ?)?notes(?: (?:and|&) (?:sources|references))?",
	"sources",
	"references",
	"works cited",
	"(?:select(?:ed)? |annotated )?bibliography",
	"(?:further|suggested|recommended) reading",
	"glossary",
	"(?:select(?:ed)? )?discography",
	"acknowledge?ments?",
	"about the authors?",
	"(?:also|other books) by .+",
	"(?:critical |advance )?praise(?: for .+)?",
	"permissions",
	"(?:(?:photo(?:graph)?|illustration|image|text) )?credits",
	"colophon",
].join("|")})$`, "i");
const LEADING_WRAPPER_SELECTOR =
	'[class*="dropcap" i], [class*="drop-cap" i], [class*="initial" i], [class*="versal" i]';
/** Broader than LEADING_WRAPPER_SELECTOR (bare "drop" catches e.g. Sounds True's
 *  `<span class="drop">B</span>`) — safe only because hasExplicitDropCap also
 *  requires the wrapper to be leading and ≤2 chars. */
const EXPLICIT_DROP_SELECTOR =
	'[class*="drop" i], [class*="initial" i], [class*="versal" i]';

// ─── Types ───────────────────────────────────────────────────────────────────

export interface ParagraphEntry {
	paraId: string;                        // "s3-p7"
	element: HTMLElement;                  // live DOM <p> reference
	text: string;                          // textContent at preparation time
	head: string;                          // whitespace-normalised opening of `text`
	prepared: PreparedTextWithSegments;
}

/** A highlight range stored as pretext cursors — stable across re-renders.
 *  When `endParaId` is set and differs from `paraId`, the range spans multiple
 *  paragraphs: `start` is relative to `paraId`, `end` is relative to `endParaId`. */
export interface CursorRange {
	paraId: string;
	start: LayoutCursor;
	end: LayoutCursor;
	endParaId?: string;
}

// ─── OffsetMap ───────────────────────────────────────────────────────────────

export class OffsetMap {
	private entries = new Map<string, ParagraphEntry>();
	private orderedIds: string[] = [];

	/** Walk all <p> elements in a rendered unit, prepare each with pretext,
	 *  stamp data-para-id, and detect chapter openers for drop caps.
	 *  Additive: paraIds include a globally-unique spineIndex, so preparing
	 *  multiple units (current + prev + next) accumulates cleanly. Full reset
	 *  happens on book load via `clear()`. */
	prepareUnit(unitEl: HTMLElement, font: string = BODY_FONT): void {
		const spineItems = Array.from(unitEl.querySelectorAll<HTMLElement>(".tmr-spine-item"));
		let added = false;
		for (const spineItem of spineItems) {
			const spineIndex = parseInt(spineItem.dataset.spineIndex ?? "0", 10);
			// Body prose, list items, and leaf blockquotes are all annotatable.
			// Lists/blockquotes stay DOM-rendered (no pretext display layout), but
			// registering them lets a selection inside resolve to a CursorRange,
			// so the GlossBar fires there — and the search index can see them.
			const blocks = Array.from(spineItem.querySelectorAll<HTMLElement>(REGISTERABLE_BLOCK_SELECTOR));
			const openers = findChapterOpenerIndices(spineItem);

			let paraCount = 0;
			for (const el of blocks) {
				if (!isRegisterableBlock(el)) continue;
				const text = el.textContent ?? "";

				const paraId = `s${spineIndex}-p${paraCount}`;
				el.dataset.paraId = paraId;

				decorateBlock(el, text, openers.has(paraCount));

				const entry = paragraphEntry(paraId, el, text, font);

				// Re-preparing a unit (after cache eviction + re-render) overwrites
				// the entry — that refreshes the live element reference — but must
				// not append the paraId again or orderedIds grows every re-mount.
				if (!this.entries.has(paraId)) {
					this.orderedIds.push(paraId);
					added = true;
				}
				this.entries.set(paraId, entry);
				paraCount++;
			}
		}
		if (added) this.orderedIds.sort(compareParaIds);
	}

	/** Release the paragraphs of a unit whose DOM was evicted. Entries already
	 *  re-pointed at a newer render of the same paragraph are kept. */
	forgetUnit(unitEl: HTMLElement): void {
		const gone = new Set<string>();
		for (const el of Array.from(unitEl.querySelectorAll<HTMLElement>("[data-para-id]"))) {
			const paraId = el.dataset.paraId;
			if (paraId && this.entries.get(paraId)?.element === el) {
				this.entries.delete(paraId);
				gone.add(paraId);
			}
		}
		if (gone.size > 0) this.orderedIds = this.orderedIds.filter((id) => !gone.has(id));
	}

	/** Convert a DOM Selection to a CursorRange (for highlight creation).
	 *  Supports both single-paragraph and cross-paragraph selections. For
	 *  cross-paragraph ranges `endParaId` is set on the returned CursorRange. */
	selectionToCursors(sel: Selection, range = sel.rangeCount ? sel.getRangeAt(0) : null): CursorRange | null {
		if (!range || range.collapsed) return null;
		const from = textBoundary(range, "start");
		const to = textBoundary(range, "end");
		if (!from || !to) return null;

		const startP = findParentParagraph(from.node);
		const endP = findParentParagraph(to.node);
		if (!startP || !endP) return null;

		const paraId = startP.dataset.paraId;
		if (!paraId) return null;

		const startEntry = this.entries.get(paraId);
		if (!startEntry) return null;

		const startOffset = getCharOffsetInParagraph(startP, from.node, from.offset);
		if (startOffset < 0) return null;

		const start = charOffsetToCursor(startEntry.prepared.segments, startOffset);
		if (!start) return null;

		const endParaId = endP.dataset.paraId;
		if (!endParaId) return null;

		if (endParaId === paraId) {
			const endOffset = getCharOffsetInParagraph(endP, to.node, to.offset);
			if (endOffset < 0) return null;
			const end = charOffsetToCursor(startEntry.prepared.segments, endOffset);
			if (!end) return null;
			return { paraId, start, end };
		}

		const endEntry = this.entries.get(endParaId);
		if (!endEntry) return null;
		const endOffset = getCharOffsetInParagraph(endP, to.node, to.offset);
		if (endOffset < 0) return null;
		const end = charOffsetToCursor(endEntry.prepared.segments, endOffset);
		if (!end) return null;
		return { paraId, start, end, endParaId };
	}

	/** Convert a CursorRange back to a DOM Range (for rendering highlights).
	 *  Handles both single-paragraph and cross-paragraph ranges. */
	cursorsToRange(cursorRange: CursorRange): Range | null {
		const startEntry = this.entries.get(cursorRange.paraId);
		if (!startEntry) return null;

		const startOffset = cursorToCharOffset(startEntry.prepared.segments, cursorRange.start);
		if (startOffset < 0) return null;
		const startPos = charOffsetToTextNode(startEntry.element, startOffset);
		if (!startPos) return null;

		const endParaId = cursorRange.endParaId ?? cursorRange.paraId;
		const endEntry = this.entries.get(endParaId);
		if (!endEntry) return null;

		const endOffset = cursorToCharOffset(endEntry.prepared.segments, cursorRange.end);
		if (endOffset < 0) return null;
		const endPos = charOffsetToTextNode(endEntry.element, endOffset);
		if (!endPos) return null;

		const range = document.createRange();
		range.setStart(startPos.node, startPos.offset);
		range.setEnd(endPos.node, endPos.offset);
		return range;
	}

	/** Convert a CursorRange to an array of per-paragraph DOM Ranges for rendering.
	 *  Single-paragraph ranges return a single-element array (same as cursorsToRange).
	 *  Cross-paragraph ranges are split into one Range per paragraph so that
	 *  getClientRects() on each sub-range only returns text-width rects —
	 *  a single spanning Range would produce a full-block-width rect for every
	 *  fully-enclosed middle paragraph. */
	cursorsToRanges(cursorRange: CursorRange): Range[] {
		if (!cursorRange.endParaId || cursorRange.endParaId === cursorRange.paraId) {
			const r = this.cursorsToRange(cursorRange);
			return r ? [r] : [];
		}

		const startIdx = this.orderedIds.indexOf(cursorRange.paraId);
		const endIdx = this.orderedIds.indexOf(cursorRange.endParaId);
		// Fall back to a single spanning range if we can't find both in the ordered list
		if (startIdx === -1 || endIdx === -1 || startIdx >= endIdx) {
			const r = this.cursorsToRange(cursorRange);
			return r ? [r] : [];
		}

		const ranges: Range[] = [];
		for (let i = startIdx; i <= endIdx; i++) {
			const paraId = this.orderedIds[i];
			const entry = this.entries.get(paraId);
			if (!entry) continue;

			let startPos: { node: Text; offset: number } | null;
			let endPos: { node: Text; offset: number } | null;

			if (i === startIdx) {
				const off = cursorToCharOffset(entry.prepared.segments, cursorRange.start);
				startPos = charOffsetToTextNode(entry.element, off);
				endPos = charOffsetToTextNode(entry.element, entry.text.length);
			} else if (i === endIdx) {
				startPos = charOffsetToTextNode(entry.element, 0);
				const off = cursorToCharOffset(entry.prepared.segments, cursorRange.end);
				endPos = charOffsetToTextNode(entry.element, off);
			} else {
				startPos = charOffsetToTextNode(entry.element, 0);
				endPos = charOffsetToTextNode(entry.element, entry.text.length);
			}

			if (!startPos || !endPos) continue;
			const r = document.createRange();
			r.setStart(startPos.node, startPos.offset);
			r.setEnd(endPos.node, endPos.offset);
			ranges.push(r);
		}
		return ranges;
	}

	/** Convert a CursorRange to absolute character offsets.
	 *  For single-paragraph ranges both offsets are within `paraId`.
	 *  For cross-paragraph ranges `startChar` is within `paraId` and
	 *  `endChar` is within `endParaId`. Segment-agnostic — survives
	 *  pretext re-segmentation across versions. */
	cursorRangeToChars(cursorRange: CursorRange): { startChar: number; endChar: number } | null {
		const startEntry = this.entries.get(cursorRange.paraId);
		if (!startEntry) return null;
		const startChar = cursorToCharOffset(startEntry.prepared.segments, cursorRange.start);
		if (startChar < 0) return null;

		const endParaId = cursorRange.endParaId ?? cursorRange.paraId;
		const endEntry = this.entries.get(endParaId);
		if (!endEntry) return null;
		const endChar = cursorToCharOffset(endEntry.prepared.segments, cursorRange.end);
		if (endChar < 0) return null;
		return { startChar, endChar };
	}

	/** Inverse of cursorRangeToChars — rebuild a CursorRange from stored
	 *  character offsets. Called at paint time for saved highlights.
	 *  `endParaId` is optional; when absent both offsets are within `paraId`. */
	charRangeToCursorRange(
		paraId: string,
		startChar: number,
		endChar: number,
		endParaId?: string,
	): CursorRange | null {
		const startEntry = this.entries.get(paraId);
		if (!startEntry) return null;
		const start = charOffsetToCursor(startEntry.prepared.segments, startChar);
		if (!start) return null;

		const resolvedEndParaId = endParaId ?? paraId;
		const endEntry = this.entries.get(resolvedEndParaId);
		if (!endEntry) return null;
		const end = charOffsetToCursor(endEntry.prepared.segments, endChar);
		if (!end) return null;

		const result: CursorRange = { paraId, start, end };
		if (endParaId && endParaId !== paraId) result.endParaId = endParaId;
		return result;
	}

	/** Locate a paraId by its opening text (reflow-recovery). Prefers `hintParaId`
	 *  if its text still matches the prefix; otherwise scans all entries for
	 *  the first whose normalized text starts with `prefix`. Whitespace is
	 *  collapsed on both sides so minor source-whitespace changes don't break
	 *  recovery. */
	findParaIdByPrefix(prefix: string, hintParaId?: string): string | null {
		if (!prefix) return hintParaId && this.entries.has(hintParaId) ? hintParaId : null;
		const needle = normaliseSpace(prefix);
		if (hintParaId) {
			const hint = this.entries.get(hintParaId);
			if (hint && hint.head.startsWith(needle)) return hintParaId;
		}
		for (const [paraId, entry] of this.entries) {
			if (entry.head.startsWith(needle)) return paraId;
		}
		return null;
	}

	get(paraId: string): ParagraphEntry | null {
		return this.entries.get(paraId) ?? null;
	}

	/** Paragraph length in the offset space `charRangeToCursorRange` takes. */
	charLength(paraId: string): number {
		const entry = this.entries.get(paraId);
		return entry ? entry.prepared.segments.reduce((n, s) => n + s.length, 0) : 0;
	}

	clear(): void {
		this.entries.clear();
		this.orderedIds = [];
	}
}

/** Pretext measures every word on a canvas, and only selections and highlights
 *  read the result, so a paragraph is prepared the first time one of them asks. */
function paragraphEntry(paraId: string, element: HTMLElement, text: string, font: string): ParagraphEntry {
	let prepared: PreparedTextWithSegments | null = null;
	return {
		paraId,
		element,
		text,
		head: normalisedHead(text),
		get prepared() {
			if (!prepared) prepared = prepareWithSegments(text, font);
			return prepared;
		},
	};
}

const HEAD_SOURCE_CHARS = 400;
const HEAD_MIN_CHARS = 128;

function normaliseSpace(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

/** A prefix of `normaliseSpace(text)` at least HEAD_MIN_CHARS long (or all of
 *  it), so prefix matching never has to normalise a whole paragraph. */
function normalisedHead(text: string): string {
	const head = normaliseSpace(text.slice(0, HEAD_SOURCE_CHARS));
	return head.length >= HEAD_MIN_CHARS || text.length <= HEAD_SOURCE_CHARS ? head : normaliseSpace(text);
}

function compareParaIds(a: string, b: string): number {
	const pa = /^s(\d+)-p(\d+)$/.exec(a);
	const pb = /^s(\d+)-p(\d+)$/.exec(b);
	if (!pa || !pb) return 0;
	return Number(pa[1]) - Number(pb[1]) || Number(pa[2]) - Number(pb[2]);
}

// ─── Chapter opener detection ────────────────────────────────────────────────

const HEADING_SELECTOR = "h1, h2, h3, [epub\\:type='title'], [data-epub-type='title']";

/** The same opener decoration prepareUnit applies, for a rendered copy that is
 *  never prepared (page measurement), so its line breaks match the mounted page. */
export function decorateChapterOpeners(root: HTMLElement): void {
	for (const spineItem of Array.from(root.querySelectorAll<HTMLElement>(".tmr-spine-item"))) {
		const openers = findChapterOpenerIndices(spineItem);
		let paraCount = 0;
		for (const el of Array.from(spineItem.querySelectorAll<HTMLElement>(REGISTERABLE_BLOCK_SELECTOR))) {
			if (!isRegisterableBlock(el)) continue;
			decorateBlock(el, el.textContent ?? "", openers.has(paraCount));
			paraCount++;
		}
	}
}

/** Only prose <p> openers get a cap: ToC entries and epigraphs are too short. Source
 *  drop-cap wrappers are flattened even then, or their float renders as a broken mini-float. */
function decorateBlock(el: HTMLElement, text: string, atOpenerIndex: boolean): void {
	const explicitDrop = el.tagName === "P" && hasExplicitDropCap(el);
	const isChapterOpener =
		el.tagName === "P" && (atOpenerIndex || explicitDrop) && text.trim().length >= MIN_OPENER_CHARS;
	if (isChapterOpener) {
		normalizeLeadingWrapper(el);
		el.classList.add("tmr-drop-cap");
		el.style.removeProperty("text-indent");
		wrapOpening(el);
		addCapitalFloat(el);
	} else if (explicitDrop) {
		normalizeLeadingWrapper(el);
	}
}

/**
 * Flatten a source epub's own drop-cap markup (`<p><span class="dropcap">W</span>
 * hen ...</p>`) so the paragraph begins with a plain text node and
 * `::first-letter` lands on the intended glyph. Left in place, the wrapper's
 * font-size/float collides with our rule — which then targets the *next* letter,
 * giving the "first letter as superscript, second letter enlarged" bug.
 */
function normalizeLeadingWrapper(p: HTMLElement): void {
	const first = leadingElement(p);
	if (!first) return;
	const isLeadingWrapper =
		first.matches(LEADING_WRAPPER_SELECTOR) ||
		// Short inline element with a single grapheme, common naked-dropcap shape.
		(/^(SPAN|B|I|EM|STRONG)$/.test(first.tagName) &&
			(first.textContent ?? "").trim().length <= 2);
	if (!isLeadingWrapper) return;
	const text = document.createTextNode(first.textContent ?? "");
	first.replaceWith(text);
}

/** The paragraph's first element when no text precedes it. Empty elements such as
 *  page-number anchors (`<a id="page195"/>`) are skipped: they sit before many source caps. */
function leadingElement(p: HTMLElement): HTMLElement | null {
	for (const node of Array.from(p.childNodes)) {
		if (node.nodeType === Node.TEXT_NODE) {
			if ((node.textContent ?? "").trim()) return null;
			continue;
		}
		if (!(node instanceof HTMLElement)) continue;
		if (!node.textContent && !node.querySelector("img, svg")) continue;
		return node;
	}
	return null;
}

/**
 * True when the paragraph opens with the source epub's own drop-cap markup: a
 * leading inline wrapper whose class says drop-cap-ish and whose content is a
 * grapheme or two. The class match is load-bearing — a bare `<i>I</i> think…`
 * opener must NOT count, which is why the shape-only fallback that
 * normalizeLeadingWrapper accepts stays gated behind heading-based detection.
 */
function hasExplicitDropCap(p: HTMLElement): boolean {
	const first = leadingElement(p);
	if (!first) return false;
	return (
		first.matches(EXPLICIT_DROP_SELECTOR) &&
		(first.textContent ?? "").trim().length <= 2
	);
}

/** The blocks prepareUnit registers as paragraphs. Every walk that predicts
 *  paraIds (prepareUnit, findChapterOpenerIndices, the book-search index) must
 *  query this same selector or the counts drift. */
export const REGISTERABLE_BLOCK_SELECTOR = "p, li, blockquote, div";

/** Block elements that make a candidate a *container* rather than a paragraph.
 *  A container is skipped so its inner blocks register individually instead of
 *  the text being counted twice. */
const NESTED_BLOCK_SELECTOR = "p, ul, ol, li, blockquote, div, table, h1, h2, h3, h4, h5, h6";

/** A block is annotatable if it holds inline prose: any non-empty <p>, or a
 *  leaf <li>/<blockquote>/<div> (no nested block element).
 *
 *  The non-<p> branches carry real books: Calibre conversions whose body prose
 *  is nested blockquotes, and publisher epubs marking every paragraph as
 *  `<div class="indent">` with zero <p> in the whole book. An unregistered
 *  paragraph has no paraId, which silently costs it highlights, bookmarks,
 *  gloss and search hits at once.
 *
 *  Exported: the book-search index walks raw spine XHTML with this same
 *  filter so its predicted paraIds match what prepareUnit stamps at mount. */
export function isRegisterableBlock(el: HTMLElement): boolean {
	if (!(el.textContent ?? "").trim()) return false;
	if (el.tagName === "P") return true;
	if (el.tagName === "LI") return !el.querySelector("p, ul, ol, li, div");
	if (el.tagName === "BLOCKQUOTE" || el.tagName === "DIV") return !el.querySelector(NESTED_BLOCK_SELECTOR);
	return false;
}

/** Indices (among registerable blocks) of the chapter openers in this spine item:
 *  the first paragraph after each chapter-level ToC target, plus the first after a
 *  heading. Empty for title, copyright, dedication and back-matter pages. */
function findChapterOpenerIndices(spineItem: HTMLElement): Set<number> {
	const blocks = Array.from(spineItem.querySelectorAll<HTMLElement>(REGISTERABLE_BLOCK_SELECTOR))
		.filter(isRegisterableBlock);
	const headings = Array.from(spineItem.querySelectorAll(HEADING_SELECTOR));
	const targets = Array.from(spineItem.querySelectorAll<HTMLElement>(`[${CHAPTER_TARGET_ATTR}]`));
	if (headings.length === 0) {
		const idx = findHeadinglessOpenerIndex(blocks, spineItem);
		return new Set(idx < 0 ? [] : [idx]);
	}

	const openers = new Set<number>();
	const add = (p: HTMLElement | null): void => {
		const idx = p ? blocks.indexOf(p) : -1;
		if (idx >= 0) openers.add(idx);
	};
	for (const target of targets) {
		const heading = target.closest(HEADING_SELECTOR) ?? target.querySelector(HEADING_SELECTOR);
		if (heading && !isBackMatterTitle(heading.textContent)) add(walkToNextParagraph(heading, spineItem));
	}
	// A heading followed by a short block (an epigraph, a part's motto) defers to the next heading.
	for (const heading of headings) {
		if (isBackMatterTitle(heading.textContent)) break;
		const p = walkToNextParagraph(heading, spineItem);
		if (p && (p.textContent ?? "").trim().length >= MIN_OPENER_CHARS) {
			add(p);
			break;
		}
	}
	return openers;
}

/** For books whose chapter titles are styled <p>s rather than h1–h3: the spine
 *  item must open with a short title-like block, and the opener is the first
 *  long <p> within the next few blocks (room for a subtitle or epigraph). */
function findHeadinglessOpenerIndex(blocks: HTMLElement[], spineItem: HTMLElement): number {
	if (FRONT_MATTER_PATTERN.test(spineItem.textContent ?? "")) return -1;
	const title = (blocks[0]?.textContent ?? "").trim();
	if (!title || title.length > MAX_PSEUDO_TITLE_CHARS || /[.,;:…"”’]$/.test(title)) return -1;
	if (isBackMatterTitle(title)) return -1;

	const limit = Math.min(blocks.length, MAX_PREAMBLE_BLOCKS + 1);
	for (let i = 1; i < limit; i++) {
		const text = (blocks[i].textContent ?? "").trim();
		if (text.length < MIN_OPENER_CHARS) continue;
		return blocks[i].tagName === "P" && !/^[\d[(]/.test(text) ? i : -1;
	}
	return -1;
}

export function isBackMatterTitle(title: string | null): boolean {
	return BACK_MATTER_TITLE.test((title ?? "").replace(/\s+/g, " ").trim().replace(/[.:]$/, ""));
}

/** Walk DOM forward from `start` to find the next <p> element within `boundary`. */
function walkToNextParagraph(start: Element, boundary: HTMLElement): HTMLElement | null {
	let current: Node | null = start;
	while (current) {
		if (current.nextSibling) {
			current = current.nextSibling;
			if (current.nodeType === Node.ELEMENT_NODE) {
				const el = current as HTMLElement;
				if (el.tagName === "P" && (el.textContent ?? "").trim()) return el;
				const inner = el.querySelector("p");
				if (inner && (inner.textContent ?? "").trim()) return inner;
			}
		} else {
			current = current.parentElement;
			if (!current || current === boundary) return null;
		}
	}
	return null;
}

// ─── DOM ↔ cursor conversion helpers ─────────────────────────────────────────

/** Find the closest ancestor block we registered — a <p> or <li> stamped with
 *  a data-para-id during prepareUnit. */
function findParentParagraph(node: Node): HTMLElement | null {
	let current: Node | null = node;
	while (current) {
		if (current.nodeType === Node.ELEMENT_NODE) {
			const el = current as HTMLElement;
			if (el.dataset.paraId) return el;
		}
		current = current.parentNode;
	}
	return null;
}

/** A selection's edge, moved in to the text it takes in. A drag from a painted capital
 *  starts on an element, and one that overshoots ends at the start of the next block. */
function textBoundary(range: Range, edge: "start" | "end"): { node: Text; offset: number } | null {
	const atStart = edge === "start";
	const node = atStart ? range.startContainer : range.endContainer;
	const offset = atStart ? range.startOffset : range.endOffset;
	if (node.instanceOf(Text) && (atStart ? node.data.slice(offset) : node.data.slice(0, offset)).trim()) return { node, offset };

	const walker = document.createTreeWalker(range.commonAncestorContainer, NodeFilter.SHOW_TEXT);
	let last: Text | null = null;
	let current: Text | null;
	while ((current = walker.nextNode() as Text | null)) {
		if (current === node || !current.data.trim() || !range.intersectsNode(current)) continue;
		if (atStart) return { node: current, offset: 0 };
		last = current;
	}
	return last && { node: last, offset: last.length };
}

/** Compute the character offset from the start of a paragraph to a position
 *  within one of its descendant text nodes. */
function getCharOffsetInParagraph(paragraph: HTMLElement, node: Node, offset: number): number {
	const walker = document.createTreeWalker(paragraph, NodeFilter.SHOW_TEXT);
	let charCount = 0;
	let current: Text | null;
	while ((current = walker.nextNode() as Text | null)) {
		if (current === node) return charCount + offset;
		charCount += current.textContent?.length ?? 0;
	}
	return -1;
}

/** Convert a character offset within a paragraph's textContent to a
 *  {node, offset} position in the DOM text node tree. */
function charOffsetToTextNode(paragraph: HTMLElement, charOffset: number): { node: Text; offset: number } | null {
	const walker = document.createTreeWalker(paragraph, NodeFilter.SHOW_TEXT);
	let remaining = charOffset;
	let current: Text | null;
	while ((current = walker.nextNode() as Text | null)) {
		const len = current.textContent?.length ?? 0;
		if (remaining <= len) return { node: current, offset: remaining };
		remaining -= len;
	}
	return null;
}

/** Convert a character offset to a LayoutCursor by walking pretext segments. */
function charOffsetToCursor(segments: string[], charOffset: number): LayoutCursor | null {
	let remaining = charOffset;
	for (let i = 0; i < segments.length; i++) {
		const segLen = segments[i].length;
		if (remaining <= segLen) {
			return { segmentIndex: i, graphemeIndex: remaining };
		}
		remaining -= segLen;
	}
	// Past the end — clamp to final position
	if (segments.length > 0) {
		const last = segments.length - 1;
		return { segmentIndex: last, graphemeIndex: segments[last].length };
	}
	return null;
}

/** Convert a LayoutCursor back to a character offset by summing segment lengths. */
function cursorToCharOffset(segments: string[], cursor: LayoutCursor): number {
	let offset = 0;
	for (let i = 0; i < cursor.segmentIndex && i < segments.length; i++) {
		offset += segments[i].length;
	}
	return offset + cursor.graphemeIndex;
}
