import type { EpubBook } from "./epub";

/** Where the printed copy's pages begin, as recorded in the book's own files. */
export interface PrintPages {
	/** Spine index → [element id, page label], in reading order. An empty id is the
	 *  start of the file. */
	bySpine: Record<number, [string, string][]>;
	/** Contents entry href → the printed page it sits on. */
	toc: Record<string, string>;
	first: string;
	/** Highest numbered page; null when every label is a roman numeral. */
	last: number | null;
}

const ROMAN = "[ivxlc]+";
const PAGE_ANCHOR = new RegExp(`^(?:page|pg|pagemap)[_.-]?0*(\\d+|${ROMAN})$`, "i");
/** `p12` is a common paragraph id, so it only counts on an anchor. */
const SHORT_ANCHOR = new RegExp(`^p[_.-]?0*(\\d+|${ROMAN})$`, "i");
/** Fewer than this is a handful of cross-references, not a page record. */
const MIN_ANCHORS = 10;

interface Tag {
	name: string;
	id: string;
	attrs: string;
	at: number;
}

function attr(attrs: string, name: string): string {
	return new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "i").exec(attrs)?.slice(1).find((v) => v !== undefined) ?? "";
}

function tagsWithIds(html: string): Tag[] {
	return Array.from(html.matchAll(/<([a-z][\w:]*)\b([^<>]*)>/gi)).flatMap((m) => {
		const id = attr(m[2], "id") || attr(m[2], "name");
		return id ? [{ name: m[1].toLowerCase(), id, attrs: m[2], at: m.index }] : [];
	});
}

function pagebreakLabel(tag: Tag, html: string): string | null {
	if (!/\bpagebreak\b/.test(attr(tag.attrs, "epub:type")) && attr(tag.attrs, "role") !== "doc-pagebreak") return null;
	const text = /^[^<>]*>([^<]*)</.exec(html.slice(tag.at))?.[1] ?? "";
	const named = [attr(tag.attrs, "title"), attr(tag.attrs, "aria-label"), text, tag.id];
	const label = new RegExp(`(\\d+|\\b${ROMAN})\\W*$`, "i");
	for (const name of named) {
		const found = label.exec(name.trim())?.[1];
		if (found) return found.replace(/^0+(?=\d)/, "");
	}
	return null;
}

function anchorLabel(tag: Tag): string | null {
	return PAGE_ANCHOR.exec(tag.id)?.[1] ?? (tag.name === "a" ? SHORT_ANCHOR.exec(tag.id)?.[1] ?? null : null);
}

/** Printed pages only ever count up, so a run that doesn't is something else. */
function countsUp(labels: string[]): boolean {
	const numbers = labels.filter((l) => /^\d+$/.test(l)).map(Number);
	const falls = numbers.filter((n, i) => i > 0 && n < numbers[i - 1]).length;
	return numbers.length > 0 && falls <= numbers.length / 20;
}

export async function findPrintPages(book: EpubBook): Promise<PrintPages | null> {
	const files = await Promise.all(book.spine.map(async (item) =>
		await book.zip.file(book.opfDir + item.href)?.async("string").catch(() => "") ?? ""));
	const tags = files.map((html) => [{ name: "", id: "", attrs: "", at: -1 }, ...tagsWithIds(html)]);
	const listed = new Map(book.pageList.map((page) => [page.href, page.label]));
	const sources: ((tag: Tag, spine: number) => string | null)[] = [
		(tag, spine) => listed.get(tag.id ? `${book.spine[spine].href}#${tag.id}` : book.spine[spine].href) ?? null,
		(tag, spine) => pagebreakLabel(tag, files[spine]),
		anchorLabel,
	];
	for (const source of sources) {
		const marks = tags.map((inFile, spine) => inFile.flatMap((tag) => {
			const label = source(tag, spine)?.trim();
			return label ? [{ id: tag.id, label, at: tag.at }] : [];
		}));
		const labels = marks.flat().map((m) => m.label);
		if (labels.length < MIN_ANCHORS || !countsUp(labels)) continue;
		const numbers = labels.filter((l) => /^\d+$/.test(l)).map(Number);
		const bySpine: PrintPages["bySpine"] = {};
		marks.forEach((inFile, spine) => {
			if (inFile.length) bySpine[spine] = inFile.map((m) => [m.id, m.label]);
		});
		return {
			bySpine,
			toc: tocLabels(book, tags, marks),
			first: labels[0],
			last: numbers.reduce((a, b) => Math.max(a, b), 0) || null,
		};
	}
	return null;
}

function tocLabels(book: EpubBook, tags: Tag[][], marks: { label: string; at: number }[][]): Record<string, string> {
	const out: Record<string, string> = {};
	const walk = (items: EpubBook["toc"]): void => {
		for (const item of items) {
			const [path, hash] = item.href.split("#", 2);
			const spine = book.spine.findIndex((s) => s.href === path);
			if (spine >= 0) {
				const at = hash ? tags[spine].find((tag) => tag.id === hash)?.at ?? 0 : 0;
				// A file opens on the page its first marker names: the marker sits after the heading.
				const label = marks[spine].filter((m) => m.at <= at).pop()?.label ?? marks[spine][0]?.label
					?? marks.slice(0, spine).flat().pop()?.label;
				if (label) out[item.href] = label;
			}
			walk(item.children);
		}
	};
	walk(book.toc);
	return out;
}

/** A printed page's marker as it falls in the chapter on screen. */
export interface PlacedMark {
	label: string;
	screen: number;
	/** First marker of a file that starts on this same screen. */
	opensFile: boolean;
}

/** The printed page at the top of a screen, or null when it comes before this chapter's first marker. */
export function pageAtTop(marks: PlacedMark[], screen: number): string | null {
	return marks.find((m) => m.screen === screen && m.opensFile)?.label
		?? marks.filter((m) => m.screen < screen).pop()?.label
		?? null;
}

export function lastLabelBefore(pages: PrintPages, spine: number): string | null {
	const earlier = Object.keys(pages.bySpine).map(Number).filter((s) => s < spine);
	return earlier.length ? pages.bySpine[Math.max(...earlier)].at(-1)?.[1] ?? null : null;
}
