/** A PDF stores a highlight as boxes (`/QuadPoints`), not text, so each one is
 *  matched against the page's text items to recover a `pdfSel` over the viewer's text divs. */

export type PdfSel = [number, number, number, number];

export interface PdfTextItem {
	str: string;
	transform: number[];
	width: number;
	height: number;
	fontName?: string;
	hasEOL?: boolean;
}

export interface ImportedHighlight {
	id?: string;
	page: number;
	sel: PdfSel;
	text: string;
	note: string;
}

export interface Point {
	x: number;
	y: number;
}

export type MeasureText = (text: string, fontName: string | undefined) => number;

const uniformWidth: MeasureText = (text) => text.length;

/** pdf.js has shipped quads as nested `{x, y}` arrays and as one flat
 *  `[x, y] × 4` run per quad; accept both. */
export function quadsOf(annotation: { quadPoints?: unknown; rect?: number[] }): Point[][] {
	const raw = annotation.quadPoints;
	if (Array.isArray(raw) && raw.length > 0 && Array.isArray(raw[0])) {
		return (raw as Point[][]).filter((q) => q.length === 4);
	}
	if (raw && typeof (raw as ArrayLike<number>).length === "number") {
		const flat = Array.from(raw as ArrayLike<number>);
		const quads: Point[][] = [];
		for (let i = 0; i + 8 <= flat.length; i += 8) {
			quads.push([0, 2, 4, 6].map((j) => ({ x: flat[i + j], y: flat[i + j + 1] })));
		}
		if (quads.length > 0) return quads;
	}
	const r = annotation.rect;
	if (!r || r.length !== 4) return [];
	return [[{ x: r[0], y: r[1] }, { x: r[2], y: r[1] }, { x: r[2], y: r[3] }, { x: r[0], y: r[3] }]];
}

/** Quad corners arrive in whichever order the writing app chose, so test the
 *  point against their convex hull rather than the stored winding. */
function insideQuad(p: Point, quad: Point[]): boolean {
	const cx = quad.reduce((s, q) => s + q.x, 0) / 4;
	const cy = quad.reduce((s, q) => s + q.y, 0) / 4;
	const ring = [...quad].sort((a, b) => Math.atan2(a.y - cy, a.x - cx) - Math.atan2(b.y - cy, b.x - cx));
	for (let i = 0; i < 4; i++) {
		const a = ring[i];
		const b = ring[(i + 1) % 4];
		if ((b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x) < -1e-6) return false;
	}
	return true;
}

function isWordChar(ch: string | undefined): boolean {
	return !!ch && !/[\s.,;:!?()[\]{}"'“”‘’«»—–\-/]/.test(ch);
}

/** The `pdfSel` covering the characters whose centres fall inside the quads,
 *  widened to whole words, since per-character positions are estimates. */
export function matchHighlight(items: PdfTextItem[], quads: Point[][], measure: MeasureText = uniformWidth): PdfSel | null {
	let first: [number, number] | null = null;
	let last: [number, number] | null = null;
	items.forEach((item, idx) => {
		const len = item.str.length;
		if (len === 0 || item.width <= 0 || !item.transform) return;
		const [a, b, c, d, e, f] = item.transform;
		const scale = Math.hypot(a, b) || 1;
		const dir = { x: a / scale, y: b / scale };
		const up = { x: -dir.y, y: dir.x };
		const lift = 0.35 * (item.height || Math.hypot(c, d));
		const widths = item.str.split("").map((ch) => measure(ch, item.fontName));
		const total = widths.reduce((s, w) => s + w, 0) || len;
		let before = 0;
		for (let i = 0; i < len; i++) {
			const along = item.width * (before + widths[i] / 2) / total;
			before += widths[i];
			const p = { x: e + dir.x * along + up.x * lift, y: f + dir.y * along + up.y * lift };
			if (!quads.some((q) => insideQuad(p, q))) continue;
			if (!first) first = [idx, i];
			last = [idx, i + 1];
		}
	});
	if (!first || !last) return null;
	let [bi, bo] = first as [number, number];
	let [ei, eo] = last as [number, number];
	const begin = items[bi].str;
	const end = items[ei].str;
	while (bo > 0 && isWordChar(begin[bo - 1]) && isWordChar(begin[bo])) bo--;
	while (eo < end.length && isWordChar(end[eo - 1]) && isWordChar(end[eo])) eo++;
	while (bo < begin.length && /\s/.test(begin[bo]) && (bi < ei || bo < eo)) bo++;
	while (eo > 0 && /\s/.test(end[eo - 1]) && (ei > bi || eo > bo)) eo--;
	return bi === ei && bo >= eo ? null : [bi, bo, ei, eo];
}

export function selectionText(items: PdfTextItem[], sel: PdfSel): string {
	const [bi, bo, ei, eo] = sel;
	const parts = items.slice(bi, ei + 1).map((item, k) => {
		const from = k === 0 ? bo : 0;
		const to = bi + k === ei ? eo : item.str.length;
		return item.str.slice(from, to) + (item.hasEOL && bi + k !== ei ? " " : "");
	});
	return parts.join("").replace(/\s+/g, " ").trim();
}

/** Character positions are estimated from the device's own fonts, so an end read
 *  here can sit a word away from the one another device saved. */
const END_DRIFT_CHARS = 12;

export function sameHighlight(a: PdfSel, b: PdfSel): boolean {
	if (a[0] !== b[0] || a[2] !== b[2]) return false;
	if (a[0] !== a[2]) return Math.abs(a[1] - b[1]) <= END_DRIFT_CHARS && Math.abs(a[3] - b[3]) <= END_DRIFT_CHARS;
	const shared = Math.min(a[3], b[3]) - Math.max(a[1], b[1]);
	return shared * 2 > Math.max(a[3] - a[1], b[3] - b[1]);
}

/** How many significant characters the drift check compares. Enough to catch a
 *  different document build, short enough that PDF text-extraction quirks
 *  (spacing, ligatures near the tail) don't cause false orphaning. */
const DRIFT_CHECK_CHARS = 20;

/** Whitespace is ignored: PDF text layers space words by position. An entry with
 *  no stored prefix (legacy) always passes. */
export function samePrefix(text: string, prefix: string): boolean {
	if (!prefix) return true;
	const strip = (s: string) => s.replace(/\s+/g, "").toLowerCase();
	const actual = strip(text);
	const expected = strip(prefix);
	if (!actual || !expected) return false;
	const k = Math.min(DRIFT_CHECK_CHARS, actual.length, expected.length);
	return actual.slice(0, k) === expected.slice(0, k);
}

interface PdfAnnotation {
	id?: string;
	subtype?: string;
	quadPoints?: unknown;
	rect?: number[];
	contents?: string;
	contentsObj?: { str?: string };
}

interface PdfPage {
	getAnnotations(): Promise<PdfAnnotation[]>;
	getTextContent(params: { includeMarkedContent: boolean; disableNormalization: boolean }): Promise<{
		items: Array<Partial<PdfTextItem>>;
		styles: Record<string, { fontFamily?: string }>;
	}>;
}

export interface PdfHighlightSource {
	numPages: number;
	getPage(n: number): Promise<PdfPage>;
}

export interface ImportScan {
	found: ImportedHighlight[];
	unmatched: number;
}

/** Text content is read with the viewer's own options, so item indices equal
 *  its text-div indices. */
export async function readPdfHighlights(
	pdf: PdfHighlightSource,
	measureFor: (styles: Record<string, { fontFamily?: string }>) => MeasureText = () => uniformWidth,
	only?: { page: number; id?: string },
): Promise<ImportScan> {
	const scan: ImportScan = { found: [], unmatched: 0 };
	const pages = only ? [only.page] : Array.from({ length: pdf.numPages }, (_, i) => i + 1);
	for (const page of pages) {
		const p = await pdf.getPage(page);
		const highlights = (await p.getAnnotations())
			.filter((a) => a.subtype === "Highlight" && (!only?.id || a.id === only.id));
		if (highlights.length === 0) continue;
		const content = await p.getTextContent({ includeMarkedContent: true, disableNormalization: true });
		const items = content.items.filter((i): i is PdfTextItem => typeof i.str === "string");
		const measure = measureFor(content.styles);
		for (const annotation of highlights) {
			const sel = matchHighlight(items, quadsOf(annotation), measure);
			if (!sel) {
				scan.unmatched++;
				continue;
			}
			const note = (annotation.contentsObj?.str ?? annotation.contents ?? "").trim();
			scan.found.push({ id: annotation.id, page, sel, text: selectionText(items, sel), note });
		}
	}
	return scan;
}

/** Glyph widths from a canvas in the item's own font family, so a long line's
 *  character positions follow its real proportions rather than an even split. */
export function canvasMeasure(styles: Record<string, { fontFamily?: string }>): MeasureText {
	const ctx = document.createElement("canvas").getContext("2d");
	if (!ctx) return uniformWidth;
	const cache = new Map<string, number>();
	return (text, fontName) => {
		const family = styles[fontName ?? ""]?.fontFamily ?? "sans-serif";
		const key = `${family}\u0000${text}`;
		let width = cache.get(key);
		if (width === undefined) {
			ctx.font = `100px ${family}`;
			width = ctx.measureText(text).width;
			cache.set(key, width);
		}
		return width;
	};
}

export async function highlightAt(pdf: PdfHighlightSource, page: number, point: Point): Promise<string | null> {
	const annotations = await (await pdf.getPage(page)).getAnnotations();
	const hit = annotations.find((a) => a.subtype === "Highlight" && !!a.id && quadsOf(a).some((q) => insideQuad(point, q)));
	return hit?.id ?? null;
}
