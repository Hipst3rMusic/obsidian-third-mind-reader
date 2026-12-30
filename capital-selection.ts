export const OPENING_CLASS = "tmr-opening-letter";

const MARGIN_SLACK_PX = 24;

export interface Point {
	x: number;
	y: number;
}

const WEBKIT = CSS.supports("-webkit-initial-letter", "2");

/** Where an enlarged opening letter is drawn: the text itself is zero-size under a drawn
 *  initial, and Chromium misreports the box of one set with `initial-letter`. */
export function capitalBox(opening: HTMLElement): DOMRect | null {
	const p = opening.parentElement?.closest("p");
	const next = p && rectAfter(opening, p);
	if (!p || !next) return null;
	const drawn = p.querySelector(":scope > .tmr-capital")?.getBoundingClientRect();
	if (drawn?.width) return new DOMRect(drawn.left, drawn.top, Math.max(drawn.width, next.left - drawn.left), drawn.height);
	const left = p.getClientRects()[0].left + parseFloat(getComputedStyle(p).paddingLeft);
	const own = opening.getBoundingClientRect();
	const lineHeight = parseFloat(getComputedStyle(p).lineHeight);
	// Set at the text's own size, it is an ordinary letter.
	if (!lineHeight || (Math.abs(own.height - next.height) < 1 && Math.abs(own.top - next.top) < 1)) return null;
	return new DOMRect(left, next.top, next.left - left, next.height + lineHeight);
}

/** `getClientRects` for a range inside one paragraph, with its capital counted as the reader sees it. */
export function textRects(range: Range): DOMRect[] {
	const opening = openingOf(range.startContainer);
	const box = opening && takesIn(range, opening) ? capitalBox(opening) : null;
	const text = range.cloneRange();
	if (opening && box) text.setStartAfter(opening);
	const rects = Array.from(text.getClientRects()).filter((r) => r.width > 0 && r.height > 0);
	return box ? [box, ...rects] : rects;
}

/** The opening letter, when a selection starts just after it but was meant to include it:
 *  the rest of its word is selected, or the pointer was on the capital or in the margin beside it. */
export function capitalLeftOut(range: Range, points: Point[]): Text | null {
	const opening = openingOf(range.startContainer);
	const letter = letterOf(opening);
	if (!opening || !letter || range.comparePoint(letter, letter.length - 1) >= 0) return null;
	const between = document.createRange();
	between.setStart(letter, letter.length);
	between.setEnd(range.startContainer, range.startOffset);
	if (between.toString()) return null;
	if (/^[\p{L}\p{M}'’]/u.test(range.toString())) return letter;
	const box = capitalBox(opening);
	return box && points.some((at) => at.x < box.right && at.y >= box.top && at.y <= box.bottom) ? letter : null;
}

/** The letter of a capital the pointer was dragged across without reaching the text beside it. */
export function capitalCrossed(root: HTMLElement, from: Point, to: Point): Text | null {
	for (const opening of openingsIn(root)) {
		const box = capitalBox(opening);
		const inside = (at: Point): boolean => !!box && at.x >= box.left - MARGIN_SLACK_PX && at.x <= box.right && at.y >= box.top && at.y <= box.bottom;
		if (box && inside(from) && inside(to) && Math.abs(to.x - from.x) >= box.width / 2) return letterOf(opening);
	}
	return null;
}

/** Selects the word a drawn capital opens. WebKit finds no word under a double-click on one. */
export function selectCapitalWord(target: EventTarget | null): void {
	const cap = (target as Element | null)?.closest(".tmr-capital");
	const letter = letterOf(cap ? openingOf(cap) : null);
	const sel = cap?.win.getSelection();
	if (!letter || !sel?.isCollapsed) return;
	sel.collapse(letter, 0);
	sel.modify("extend", "forward", "word");
}

export function openingsIn(root: HTMLElement): HTMLElement[] {
	return Array.from(root.querySelectorAll<HTMLElement>(`.${OPENING_CLASS}`));
}

/** Tints the capitals in the live selection wherever the engine doesn't do it properly. */
export function tintCapitals(content: HTMLElement): void {
	content.querySelectorAll(":scope > .tmr-capital-tint").forEach((el) => el.remove());
	const sel = content.win.getSelection();
	if (!sel || sel.isCollapsed || !sel.rangeCount) return;
	const range = sel.getRangeAt(0);
	if (!range.intersectsNode(content)) return;
	const origin = content.getBoundingClientRect();
	for (const opening of openingsIn(content)) {
		const box = takesIn(range, opening) && !tintedNatively(range, opening) ? capitalBox(opening) : null;
		if (!box) continue;
		content.createDiv({ cls: "tmr-capital-tint" }).setCssStyles({
			left: `${box.left - origin.left}px`,
			top: `${box.top - origin.top}px`,
			width: `${box.width}px`,
			height: `${box.height}px`,
		});
	}
}

/** WebKit tints a picture that lies inside the selection, and sets the plain capital as ordinary text. */
function tintedNatively(range: Range, opening: HTMLElement): boolean {
	if (!WEBKIT) return false;
	const drawn = opening.parentElement?.closest("p")?.querySelector(":scope > .tmr-capital");
	return !drawn || range.comparePoint(drawn, 0) === 0;
}

function openingOf(node: Node): HTMLElement | null {
	const el = node.instanceOf(HTMLElement) ? node : node.parentElement;
	return el?.closest("p")?.querySelector<HTMLElement>(`.${OPENING_CLASS}`) ?? null;
}

function letterOf(opening: HTMLElement | null): Text | null {
	const first = opening?.firstChild;
	return first?.instanceOf(Text) && first.length ? first : null;
}

function takesIn(range: Range, opening: HTMLElement): boolean {
	const letter = letterOf(opening);
	return !!letter && range.comparePoint(letter, letter.length - 1) === 0 && range.comparePoint(letter, letter.length) === 0;
}

function rectAfter(opening: HTMLElement, p: HTMLElement): DOMRect | null {
	const walker = document.createTreeWalker(p, NodeFilter.SHOW_TEXT);
	walker.currentNode = opening.lastChild ?? opening;
	const probe = document.createRange();
	for (let text = walker.nextNode() as Text | null; text; text = walker.nextNode() as Text | null) {
		for (let i = 0; i < text.length; i++) {
			probe.setStart(text, i);
			probe.setEnd(text, i + 1);
			const rect = probe.getClientRects()[0];
			if (rect?.width) return rect;
		}
	}
	return null;
}
