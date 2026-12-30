export interface Ends {
	start: boolean;
	end: boolean;
}

/** Where a piece of text is: before the page on screen, on it, or after it. */
export type Side = (rect: DOMRect) => -1 | 0 | 1;

/** Drawn back to the page on screen: a finger in the margins can throw the end it holds as far
 *  as the chapter's own end. Null when both ends are where they should be. */
export function trimToPage(range: Range, root: HTMLElement, side: Side, ends: Ends): Range | null {
	const trimmed = range.cloneRange();
	const last = ends.end ? edgeOfPage(range, root, side, 1) : null;
	if (last && range.comparePoint(last.node, last.offset) === 0) trimmed.setEnd(last.node, last.offset);
	const first = ends.start ? edgeOfPage(range, root, side, -1) : null;
	if (first && range.comparePoint(first.node, first.offset) === 0) trimmed.setStart(first.node, first.offset);
	const same = trimmed.compareBoundaryPoints(Range.START_TO_START, range) === 0 && trimmed.compareBoundaryPoints(Range.END_TO_END, range) === 0;
	return same || trimmed.collapsed ? null : trimmed;
}

/** The last place on the page that the range reaches before leaving it, walking `way` through the
 *  text. Null when it never leaves. */
function edgeOfPage(range: Range, root: HTMLElement, side: Side, way: 1 | -1): { node: Text; offset: number } | null {
	const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, (node) => (range.intersectsNode(node) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT));
	const step = () => (way > 0 ? walker.nextNode() : walker.previousNode()) as Text | null;
	if (way < 0) while (walker.lastChild());
	let node = way > 0 ? step() : (walker.currentNode === root ? null : (walker.currentNode as Text));
	let edge: { node: Text; offset: number } | null = null;
	for (; node; node = step()) {
		const probe = document.createRange();
		probe.selectNodeContents(node);
		const rects = Array.from(probe.getClientRects()).filter((rect) => rect.width > 0 && rect.height > 0);
		if (!rects.length) continue;
		if (way < 0) rects.reverse();
		if (side(rects[0]) === way) return edge;
		const leaves = side(rects[rects.length - 1]) === way;
		const offset = leaves ? crossing(node, side, way) : way > 0 ? node.length : 0;
		const kept = way > 0 ? node.data.slice(0, offset).trimEnd() : node.data.slice(offset).trimStart();
		if (kept) edge = { node, offset: way > 0 ? kept.length : node.length - kept.length };
		if (leaves) return edge;
	}
	return null;
}

/** Where in a piece of text the page ends (or, walking back, begins). */
function crossing(node: Text, side: Side, way: 1 | -1): number {
	const probe = document.createRange();
	const at = (i: number) => {
		let rect: DOMRect;
		// Collapsed whitespace has no box: it goes with the next character that has one.
		do {
			probe.setStart(node, i);
			probe.setEnd(node, i + 1);
			rect = probe.getBoundingClientRect();
		} while (!rect.height && ++i < node.length);
		return rect.height ? side(rect) : 1;
	};
	let lo = 0;
	let hi = node.length;
	while (lo < hi) {
		const mid = (lo + hi) >> 1;
		if (way > 0 ? at(mid) > 0 : at(mid) >= 0) hi = mid;
		else lo = mid + 1;
	}
	return lo;
}

/** The part of a selection's text that a trimmed range keeps, line breaks included, which a
 *  range's own text leaves out. */
export function keptText(text: string, range: Range, trimmed: Range): string {
	const letters = (from: Range) => from.toString().replace(/\s/g, "").length;
	const cut = range.cloneRange();
	cut.setEnd(trimmed.startContainer, trimmed.startOffset);
	const skip = letters(cut);
	const keep = letters(trimmed);
	let seen = 0;
	let from = text.length;
	let to = 0;
	for (let i = 0; i < text.length; i++) {
		if (/\s/.test(text[i])) continue;
		if (seen === skip) from = i;
		seen++;
		if (seen === skip + keep) {
			to = i + 1;
			break;
		}
	}
	return text.slice(from, Math.max(from, to));
}
