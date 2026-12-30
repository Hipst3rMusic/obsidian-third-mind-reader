import { Component } from "obsidian";
import type { Ends, Side } from "./page-selection";

/** Maps a screen rectangle to the page it sits on. Holds one reading of the layout,
 *  so take a fresh one after anything moves. */
export type PageOf = (rect: DOMRect) => number;

/** How a mounted chapter is cut into pages. The stride is the distance from one
 *  sideways page to the next; vertical pages measure their own. */
export interface PageFlow {
	/** Call once the chapter is laid out, and again whenever its lines move.
	 *  True when the pages now start somewhere else. */
	cut(content: HTMLElement, pageHeight: number): boolean;
	pageOf(content: HTMLElement, stride: number): PageOf;
	pageCount(content: HTMLElement, stride: number): number;
	/** Distance from the chapter's first page to page `n`. */
	pageStart(content: HTMLElement, stride: number, n: number): number;
	pageSize(content: HTMLElement, stride: number): number;
	/** Distance travelled from the chapter's first page, read live, so mid-slide counts. */
	position(content: HTMLElement): number;
	moveTo(content: HTMLElement, position: number, instant: boolean): void;
}

/** On fractional widths a page's text can start a hair before the stride says it should. */
const ROUNDING_PX = 1;

/** Pages are columns running to the right, and the chapter slides left under the reader. */
export const PAGED: PageFlow = {
	cut: () => false,
	pageOf(content, stride) {
		const start = content.getBoundingClientRect().left;
		return (rect) => Math.floor((rect.left - start + ROUNDING_PX) / stride);
	},
	pageCount: (content, stride) => Math.max(1, Math.ceil(content.scrollWidth / stride)),
	pageStart: (_content, stride, n) => n * stride,
	pageSize: (_content, stride) => stride,
	position(content) {
		const live = getComputedStyle(content).transform;
		return live === "none" ? 0 : -new DOMMatrixReadOnly(live).m41;
	},
	moveTo(content, position) {
		content.style.transform = `translateX(-${position}px)`;
	},
};

/** Something a page must not slice: a line of text, an image, a table row. */
export interface Band {
	top: number;
	bottom: number;
	/** Which line of its paragraph this is, and how many the paragraph has. */
	line: number;
	lines: number;
	heading: boolean;
	picture: boolean;
	/** Starts a new file of the book, which always opens a page. */
	opensPage: boolean;
}

/** Where each page starts, so that every band sits whole on one page. */
export function cutPages(bands: Band[], pageHeight: number, lineHeight: number): number[] {
	if (!bands.length || pageHeight <= 0) return [0];
	const starts: number[] = [];
	let first = 0;
	const open = (i: number, start: number) => {
		first = i;
		starts.push(start);
		// Only a band taller than the page is sliced, at the page's own height.
		while (bands[i].bottom - starts[starts.length - 1] > pageHeight + 0.5) starts.push(starts[starts.length - 1] + pageHeight);
	};
	open(0, bands[0].bottom <= pageHeight ? 0 : bands[0].top);
	let i = 1;
	while (i < bands.length) {
		const fits = bands[i].bottom - starts[starts.length - 1] <= pageHeight + 0.5;
		if (fits && !bands[i].opensPage) {
			i++;
			continue;
		}
		const at = bands[i].opensPage ? i : breakBefore(bands, i, first);
		open(at, lineTop(bands, at, lineHeight));
		i = at + 1;
	}
	return starts;
}

/** Fewer lines of a picture than this look like a mistake, not a picture. */
const PEEK_LINES = 4;

/** Which pages end on the top of a picture that didn't fit, with at most its heading above it. */
export function findPeeks(bands: Band[], starts: number[], pageHeight: number, lineHeight: number): boolean[] {
	return starts.map((start, page) => {
		const foot = start + pageHeight;
		const next = starts[page + 1] ?? Infinity;
		const first = bands.find((band) => band.top >= next - ROUNDING_PX && !band.heading);
		return !!first?.picture && first.bottom > foot + ROUNDING_PX && foot - first.top >= PEEK_LINES * lineHeight;
	});
}

/** The break moves up rather than strand a heading, or a paragraph's first or last line. */
function breakBefore(bands: Band[], i: number, first: number): number {
	let at = i;
	if (bands[at].lines > 1 && bands[at].line === bands[at].lines - 1) at--;
	if (at > first && bands[at].line === 1) at--;
	while (at > first && bands[at - 1].heading) at--;
	return at > first ? at : i;
}

/** The top of the line box, which sits above the glyphs by half the leading. */
function lineTop(bands: Band[], i: number, lineHeight: number): number {
	const { top, bottom } = bands[i];
	const leading = Math.max(0, (lineHeight - (bottom - top)) / 2);
	return top - Math.min(leading, (top - bands[i - 1].bottom) / 2);
}

const BLOCKS = "p, li, dt, dd, h1, h2, h3, h4, h5, h6, blockquote, pre, figcaption, td, th, div";
const PICTURE = "img, svg, canvas, video";
const WHOLE = `${PICTURE}, hr, tr, .tmr-capital`;

export function readBands(content: HTMLElement, pageHeight: number): Band[] {
	const origin = content.getBoundingClientRect().top;
	const pieces: Array<{ top: number; bottom: number; block: Element | null; file: Element | null; picture: boolean }> = [];
	const add = (rect: DOMRect, block: Element | null, file: Element | null, picture = false) => {
		if (rect.width > 0 && rect.height > 0) pieces.push({ top: rect.top - origin, bottom: rect.bottom - origin, block, file, picture });
	};
	const range = document.createRange();
	const walker = document.createTreeWalker(content, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, (node) => {
		if (!node.instanceOf(Element)) return /\S/.test(node.nodeValue ?? "") ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
		if (node.matches("[data-epub-sr-only]")) return NodeFilter.FILTER_REJECT;
		if (!node.matches(WHOLE)) return NodeFilter.FILTER_SKIP;
		const rect = node.getBoundingClientRect();
		// Some books lay whole chapters out in a single table row.
		if (node.matches("tr") && rect.height > pageHeight) return NodeFilter.FILTER_SKIP;
		add(rect, null, node.closest(".tmr-spine-item"), node.matches(PICTURE));
		return NodeFilter.FILTER_REJECT;
	});
	for (let node = walker.nextNode(); node; node = walker.nextNode()) {
		const block = node.parentElement?.closest(BLOCKS) ?? null;
		const file = node.parentElement?.closest(".tmr-spine-item") ?? null;
		range.selectNodeContents(node);
		for (const rect of Array.from(range.getClientRects())) add(rect, block, file);
	}
	pieces.sort((a, b) => a.top - b.top);

	const merged: typeof pieces = [];
	for (const piece of pieces) {
		const last = merged[merged.length - 1];
		if (last && sameLine(last, piece)) {
			last.bottom = Math.max(last.bottom, piece.bottom);
			last.picture ||= piece.picture;
		} else merged.push({ ...piece });
	}
	const counts = new Map<Element, number>();
	for (const { block } of merged) if (block) counts.set(block, (counts.get(block) ?? 0) + 1);
	const seen = new Map<Element, number>();
	return merged.map(({ top, bottom, block, file, picture }, i) => {
		const line = block ? seen.get(block) ?? 0 : 0;
		if (block) seen.set(block, line + 1);
		return {
			top, bottom, line, picture,
			lines: block ? counts.get(block) ?? 1 : 1,
			heading: !!block && /^H[1-6]$/.test(block.tagName),
			opensPage: i > 0 && file !== merged[i - 1].file,
		};
	});
}

/** Tight lines overlap a little; pieces of one line overlap by at least half the smaller. */
function sameLine(a: { top: number; bottom: number }, b: { top: number; bottom: number }): boolean {
	const overlap = Math.min(a.bottom, b.bottom) - b.top;
	return overlap >= Math.min(a.bottom - a.top, b.bottom - b.top) / 2;
}

interface VerticalCut {
	starts: number[];
	/** Pages whose blank foot shows the next page's picture, dimmed. */
	peeks: boolean[];
	pageHeight: number;
	/** What `clientHeight` rounds off the box, up to half a pixel either way. */
	rounded: number;
}

const cuts = new WeakMap<HTMLElement, VerticalCut>();
const startsOf = (content: HTMLElement) => cuts.get(content)?.starts ?? [0];

function nearestPage(starts: number[], top: number): number {
	return starts.reduce((best, start, n) => (Math.abs(start - top) < Math.abs(starts[best] - top) ? n : best), 0);
}

interface Edges {
	fade: HTMLElement;
	/** Softens the cut across a picture that runs off the foot of a page at rest. */
	foot: HTMLElement;
	veil: HTMLElement;
	/** Over the next page and the one after it, scrolling with them. */
	covers: [HTMLElement, HTMLElement];
	/** Behind the box, where touches on its clipped foot land. */
	rest: HTMLElement;
}

const edges = new WeakMap<HTMLElement, Edges>();
/** How far from rest a page is when its edges have faded in fully. */
const FADE_IN_PX = 40;
/** How strongly the next page's picture shows while it waits. */
const PEEK_STRENGTH = 0.4;

/** The foot of the box closes over whatever follows a page that ends early, unless that is a
 *  picture, which waits there dimmed. A turn shows no page that isn't there once it has ended. */
function drawEdges(content: HTMLElement): void {
	const box = content.parentElement;
	const cut = cuts.get(content);
	if (!box || !cut) return;
	const { starts, peeks, pageHeight, rounded } = cut;
	const top = box.scrollTop;
	const page = nearestPage(starts, top);
	const away = Math.abs(top - starts[page]);
	const resting = away <= ALIGNED_PX;
	const pulled = pulledBy(content);

	const upper = !resting && starts[page] > top ? page - 1 : page;
	const free = box.hasClass("tmr-page-free");
	const lower = resting ? upper : upper + 1;
	const next = peeks[lower] || (free && !resting) ? undefined : starts[lower + 1];
	// A picture starts exactly on the cut, where rounding would leave its first row of pixels showing.
	const hidden = next === undefined ? 0 : top + pageHeight + rounded - next - pulled + ROUNDING_PX;
	box.style.clipPath = hidden > 0
		? `inset(var(--tmr-page-top, 0px) 0 calc(var(--tmr-page-bottom, 0px) + ${hidden}px))`
		: "";

	const over = edges.get(content);
	if (!over) return;
	const off = away + Math.abs(pulled);
	const faded = off <= ALIGNED_PX ? 0 : Math.min(1, off / FADE_IN_PX);
	over.fade.style.opacity = String(faded);
	over.foot.style.opacity = String(peeks[page] ? 1 - faded : 0);

	const dimmed = (n: number) => (peeks[n] ? 1 - PEEK_STRENGTH : 1);
	const travel = (starts[upper + 1] ?? Infinity) - starts[upper];
	// A picture already in view brightens with the swipe; one that wasn't there has less time to arrive.
	const reach = Math.max(1, peeks[upper] ? travel / 2 : Math.min(FADE_IN_PX, travel / 2));
	const left = resting ? 1 : Math.max(0, 1 - (top - starts[upper]) / reach);
	const ahead = free ? Math.max(0, 1 - Math.abs(starts[upper + 1] - top) / FADE_IN_PX) : 1;
	drawCover(content, over.covers[0], cut, upper + 1, dimmed(upper) * left);
	drawCover(content, over.covers[1], cut, upper + 2, dimmed(upper + 1) * ahead);
}

function drawCover(content: HTMLElement, cover: HTMLElement, { starts, pageHeight }: VerticalCut, page: number, opacity: number): void {
	const from = starts[page];
	cover.toggleClass("tmr-hidden", from === undefined);
	if (from === undefined) return;
	cover.style.top = `${content.offsetTop + from - ROUNDING_PX}px`;
	cover.style.height = `${Math.min(pageHeight, starts[starts.length - 1] + pageHeight - from) + ROUNDING_PX}px`;
	cover.style.opacity = String(opacity);
	cover.style.translate = content.style.translate;
}

/** Which side of the page on screen something sits, by its middle. */
export function sideOnScreen(content: HTMLElement): Side {
	const box = content.parentElement;
	const cut = cuts.get(content);
	if (!box || !cut) return () => 0;
	const page = nearestPage(cut.starts, box.scrollTop);
	const resting = Math.abs(box.scrollTop - cut.starts[page]) <= ALIGNED_PX;
	const head = content.getBoundingClientRect().top + box.scrollTop;
	const foot = Math.min(head + cut.pageHeight, resting && page + 1 < cut.starts.length ? head + cut.starts[page + 1] - box.scrollTop : Infinity);
	return (rect) => {
		const middle = rect.top + rect.height / 2;
		return middle < head ? -1 : middle >= foot ? 1 : 0;
	};
}

const glides = new WeakMap<HTMLElement, number>();

function stopGlide(content: HTMLElement): void {
	const frame = glides.get(content);
	if (frame !== undefined) content.win.cancelAnimationFrame(frame);
	glides.delete(content);
}

function pull(content: HTMLElement, by: number): void {
	content.style.translate = by ? `0 ${by}px` : "";
}

const pulledBy = (content: HTMLElement) => parseFloat(content.style.translate.split(" ")[1]) || 0;

/** The Style Settings slider that also times sideways turns. */
function turnDuration(content: HTMLElement): number {
	const set = getComputedStyle(content).getPropertyValue("--tmr-page-turn-duration").trim();
	return set ? parseFloat(set) * (/\ds$/.test(set) ? 1000 : 1) : TURN_MS;
}

/** The browser's own smooth scrolling has no set duration and runs long on iOS. */
function glide(content: HTMLElement, box: HTMLElement, target: number, duration: number): void {
	const from = box.scrollTop;
	const pulled = pulledBy(content);
	const starts = startsOf(content);
	// A page let go mid-swipe is already moving. One that starts from rest gathers speed first.
	const moving = pulled !== 0 || Math.abs(starts[nearestPage(starts, from)] - from) > ALIGNED_PX;
	let began = -1;
	const step = (now: number) => {
		if (began < 0) began = now;
		const t = Math.min(1, (now - began) / duration);
		const p = t * (2 - t);
		const left = moving ? (1 - t) ** 3 : 1 - p * p * (3 - 2 * p);
		box.scrollTop = target + (from - target) * left;
		pull(content, t < 1 ? pulled * left : 0);
		drawEdges(content);
		if (t < 1) glides.set(content, content.win.requestAnimationFrame(step));
		else glides.delete(content);
	};
	glides.set(content, content.win.requestAnimationFrame(step));
}

/** Tight lines can begin just above the page they were cut onto. */
const OVERLAP_PX = 8;
const TURN_MS = 250;
const ALIGNED_PX = 1.5;

/** Pages run down one tall column, and the box around the chapter scrolls. */
export const VERTICAL: PageFlow = {
	cut(content, pageHeight) {
		const lineHeight = parseFloat(getComputedStyle(content).lineHeight) || 0;
		const before = startsOf(content);
		const bands = readBands(content, pageHeight);
		const starts = cutPages(bands, pageHeight, lineHeight);
		const peeks = findPeeks(bands, starts, pageHeight, lineHeight);
		content.style.minHeight = `${starts[starts.length - 1] + Math.max(0, pageHeight)}px`;
		const box = content.parentElement;
		const rounded = box ? (parseFloat(getComputedStyle(box).height) || box.clientHeight) - box.clientHeight : 0;
		cuts.set(content, { starts, peeks, pageHeight: Math.max(0, pageHeight), rounded: Math.abs(rounded) < 1 ? rounded : 0 });
		const over = edges.get(content);
		if (box && over) {
			const top = box.offsetTop + (parseFloat(box.style.getPropertyValue("--tmr-page-top")) || 0);
			// A pixel over at each end, or rounding leaves a sliver of text beside the fade.
			for (const el of [over.fade, over.foot, over.veil, over.rest]) Object.assign(el.style, { top: `${top - 1}px`, height: `${Math.max(0, pageHeight) + 2}px` });
		}
		drawEdges(content);
		return starts.length !== before.length || starts.some((start, i) => Math.abs(start - before[i]) > 0.5);
	},
	pageOf(content) {
		const origin = content.getBoundingClientRect().top;
		const starts = startsOf(content);
		return (rect) => {
			const y = rect.top - origin + Math.min(rect.height / 2, OVERLAP_PX) + ROUNDING_PX;
			let page = starts.length - 1;
			while (page > 0 && starts[page] > y) page--;
			return page;
		};
	},
	pageCount: (content) => startsOf(content).length,
	pageStart: (content, _stride, n) => startsOf(content)[n] ?? 0,
	pageSize: (content) => content.parentElement?.clientHeight ?? 0,
	position: (content) => content.parentElement?.scrollTop ?? 0,
	moveTo(content, position, instant) {
		const box = content.parentElement;
		if (!box) return;
		stopGlide(content);
		const duration = instant ? 0 : turnDuration(content);
		if (duration > 0) {
			glide(content, box, position, duration);
			return;
		}
		pull(content, 0);
		box.scrollTop = position;
		drawEdges(content);
	},
};

const SETTLE_MS = 120;
/** A selection resting this long at the edge of the page wants to go on past it. */
const REACH_MS = 300;
const REACH_LINES = 4;
/** Below this a touch may still be a tap, or the start of a long press. */
const SLOP_PX = 6;
const TURN_PX = 50;
const FLICK_PX_PER_MS = 0.3;
const FLICK_WINDOW_MS = 100;
/** How far the page follows a pull with nothing beyond it to show. */
const PULL_SHARE = 0.3;

export interface SettlerHost {
	/** Text is selected, so the browser scrolls and swipes turn nothing. */
	selecting(): boolean;
	page(): number;
	canTurn(direction: 1 | -1): boolean;
	/** A swipe has ended. It goes on into the next chapter from the last page. */
	turn(direction: 1 | -1): void;
	/** A selection drag has scrolled another page into place. */
	arrive(page: number): void;
	/** The page moved under a selection that was already taken in. */
	scrolledOn(): void;
	/** Where the next word after the range sits, or null at the chapter's end. */
	wordAfter(range: Range): DOMRect | null;
}

interface Drag {
	x: number;
	y: number;
	top: number;
	claimed: boolean;
	moving: boolean;
	trail: Array<{ y: number; at: number }>;
}

/** Turns a vertical chapter's pages under the finger, one page a swipe. */
export class PageSettler extends Component {
	private drag: Drag | null = null;
	private timer = 0;
	private reachTimer = 0;
	private selected: Range | null = null;
	/** The ends of the selection last moved. The other may rightly be pages away. */
	moved: Ends = { start: true, end: true };
	private scrolledOn = false;
	private veil: HTMLElement;
	private rest: HTMLElement;

	constructor(private scroller: HTMLElement, private content: HTMLElement, private host: SettlerHost) {
		super();
		const fade = createDiv({ cls: "tmr-page-edges" });
		this.veil = createDiv({ cls: "tmr-page-edges tmr-page-veil" });
		this.rest = createDiv({ cls: "tmr-page-rest" });
		const foot = createDiv({ cls: "tmr-page-edges tmr-page-foot" });
		const covers: Edges["covers"] = [scroller.createDiv({ cls: "tmr-page-cover" }), scroller.createDiv({ cls: "tmr-page-cover" })];
		scroller.after(fade, foot, this.veil);
		scroller.before(this.rest);
		edges.set(content, { fade, foot, veil: this.veil, covers, rest: this.rest });
		this.register(() => [fade, foot, this.veil, ...covers, this.rest].forEach((el) => el.remove()));
	}

	onload(): void {
		for (const el of [this.scroller, this.rest]) {
			this.registerDomEvent(el, "touchstart", (e) => this.begin(e), { passive: true });
			this.registerDomEvent(el, "touchmove", (e) => this.follow(e), { passive: false });
		}
		this.registerDomEvent(document, "touchend", (e) => this.release(e.timeStamp), { passive: true });
		this.registerDomEvent(document, "touchcancel", () => this.goBack(), { passive: true });
		this.registerDomEvent(this.scroller, "scroll", () => {
			drawEdges(this.content);
			this.wait();
		}, { passive: true });
		this.registerDomEvent(document, "selectionchange", () => {
			this.refresh();
			this.reach();
		});
		this.register(() => {
			window.clearTimeout(this.timer);
			window.clearTimeout(this.reachTimer);
			stopGlide(this.content);
		});
	}

	/** Call when a selection may have begun or ended, or the pages were cut again. */
	refresh(): void {
		const selecting = this.host.selecting();
		this.scroller.toggleClass("tmr-page-free", selecting);
		this.rest.toggleClass("tmr-page-free", selecting);
		drawEdges(this.content);
		this.wait();
	}

	/** A new chapter comes up out of the page colour instead of replacing the old one at once. */
	unveil(): void {
		const duration = turnDuration(this.content);
		if (duration > 0) this.veil.animate([{ opacity: 1 }, { opacity: 0 }], { duration, easing: "ease-out" });
	}

	/** iOS keeps the page still while a selection handle is dragged and reports no touches,
	 *  so the selection itself is the only sign that the finger has reached the edge. */
	private reach(): void {
		const sel = window.getSelection();
		const now = this.host.selecting() && sel?.rangeCount && !sel.isCollapsed ? sel.getRangeAt(0).cloneRange() : null;
		const before = this.selected;
		if (!now || !this.content.contains(now.commonAncestorContainer)) {
			this.selected = null;
			this.moved = { start: true, end: true };
			window.clearTimeout(this.reachTimer);
			return;
		}
		const startMoved = !before || before.compareBoundaryPoints(Range.START_TO_START, now) !== 0;
		const endMoved = !before || before.compareBoundaryPoints(Range.END_TO_END, now) !== 0;
		if (!startMoved && !endMoved) return;
		this.selected = now;
		this.moved = { start: startMoved, end: endMoved };
		window.clearTimeout(this.reachTimer);
		if (startMoved === endMoved) return;
		const direction = endMoved ? 1 : -1;
		if (this.atEdge(now, direction)) this.reachTimer = window.setTimeout(() => this.scrollOn(direction), REACH_MS);
	}

	private atEdge(range: Range, direction: 1 | -1): boolean {
		const box = this.scroller.getBoundingClientRect();
		const [top, , bottom] = getComputedStyle(this.scroller).clipPath.match(/[\d.]+px|\b0\b/g)?.map(parseFloat) ?? [0, 0, 0];
		if (direction > 0) {
			const next = this.host.wordAfter(range);
			return !!next && next.bottom > box.bottom - bottom + ALIGNED_PX;
		}
		const first = range.getClientRects()[0];
		return !!first && first.top < box.top + top + first.height;
	}

	private scrollOn(direction: 1 | -1): void {
		if (!this.host.selecting()) return;
		const starts = startsOf(this.content);
		const line = parseFloat(getComputedStyle(this.content).lineHeight) || 24;
		const to = Math.max(0, Math.min(this.scroller.scrollTop + direction * line * REACH_LINES, starts[starts.length - 1]));
		this.scrolledOn = true;
		VERTICAL.moveTo(this.content, to, false);
	}

	private begin(e: TouchEvent): void {
		this.goBack();
		if (e.touches.length > 1 || this.host.selecting()) return;
		const { clientX: x, clientY: y } = e.touches[0];
		this.drag = { x, y, top: 0, claimed: false, moving: false, trail: [] };
	}

	private follow(e: TouchEvent): void {
		const drag = this.drag;
		if (!drag) return;
		if (e.touches.length > 1 || this.host.selecting()) {
			this.goBack();
			return;
		}
		const { clientX, clientY } = e.touches[0];
		const down = clientY - drag.y;
		if (!drag.claimed) {
			// Obsidian picks its gesture from the first move it sees: sideways opens a sidebar,
			// and a pull down runs the user's command. So the choice can't wait for the slop.
			const vertical = Math.abs(down) >= Math.abs(clientX - drag.x);
			if (!vertical || (down > 0 && this.host.page() === 0 && !this.host.canTurn(-1))) {
				this.drag = null;
				return;
			}
			drag.claimed = true;
		}
		e.stopPropagation();
		if (!drag.moving) {
			if (Math.abs(down) < SLOP_PX) return;
			drag.moving = true;
			drag.y = clientY;
			stopGlide(this.content);
			drag.top = this.scroller.scrollTop;
		}
		if (e.cancelable) e.preventDefault();
		drag.trail = [...drag.trail.filter(({ at }) => e.timeStamp - at < FLICK_WINDOW_MS), { y: clientY, at: e.timeStamp }];
		const starts = startsOf(this.content);
		const want = drag.top - (clientY - drag.y);
		const top = Math.max(0, Math.min(want, starts[starts.length - 1]));
		this.scroller.scrollTop = top;
		pull(this.content, (top - want) * PULL_SHARE);
		drawEdges(this.content);
	}

	private release(at: number): void {
		const drag = this.drag;
		this.drag = null;
		if (!drag?.moving) return;
		const last = drag.trail[drag.trail.length - 1];
		const recent = drag.trail.find((point) => at - point.at < FLICK_WINDOW_MS) ?? last;
		const travelled = drag.y - last.y;
		const speed = (recent.y - last.y) / Math.max(1, at - recent.at);
		const direction = travelled > 0 ? 1 : -1;
		const flicked = speed * direction > FLICK_PX_PER_MS;
		const reversed = speed * direction < -FLICK_PX_PER_MS;
		if (!reversed && (flicked || Math.abs(travelled) >= TURN_PX) && this.host.canTurn(direction)) this.host.turn(direction);
		else this.goHome();
	}

	private goBack(): void {
		const moved = this.drag?.moving;
		this.drag = null;
		if (moved) this.goHome();
	}

	private goHome(): void {
		VERTICAL.moveTo(this.content, startsOf(this.content)[this.host.page()] ?? 0, false);
	}

	private wait(): void {
		window.clearTimeout(this.timer);
		this.timer = window.setTimeout(() => this.settle(), SETTLE_MS);
	}

	/** Only a selection leaves the chapter between pages, or on a page nobody turned to. */
	private settle(): void {
		if (this.drag || glides.has(this.content) || this.scroller.clientHeight <= 0) return;
		const starts = startsOf(this.content);
		const top = this.scroller.scrollTop;
		const page = nearestPage(starts, top);
		this.host.arrive(page);
		if (this.scrolledOn && this.host.selecting()) this.host.scrolledOn();
		this.scrolledOn = false;
		if (!this.host.selecting() && Math.abs(starts[page] - top) > ALIGNED_PX) VERTICAL.moveTo(this.content, starts[page], false);
	}
}
