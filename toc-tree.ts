import { Component, setIcon } from "obsidian";
import type { EpubTocItem } from "./epub";

export const TOC_FOLD_ROWS = 24;

export function countTocRows(items: readonly EpubTocItem[]): number {
	return items.reduce((n, item) => n + 1 + countTocRows(item.children), 0);
}

/** Rows stay in document order for `updateTocActive`; children sit in the
 *  `.tmr-toc-branch` after their row, whose `aria-expanded` is the fold state. */
export function renderTocTree(
	owner: Component,
	container: HTMLElement,
	items: readonly EpubTocItem[],
	onPick: (href: string) => void,
): void {
	const startOpen = countTocRows(items) <= TOC_FOLD_ROWS;
	const render = (list: readonly EpubTocItem[], parent: HTMLElement, level: number): void => {
		for (const item of list) {
			const row = parent.createDiv({ cls: "tmr-toc-item" });
			row.dataset.href = item.href;
			row.dataset.level = String(level);
			row.style.paddingLeft = `${1 + level * 1.25}rem`;
			row.createSpan({ cls: "tmr-toc-label", text: item.label });
			row.createSpan({ cls: "tmr-toc-page" });
			owner.registerDomEvent(row, "click", () => onPick(item.href));
			if (item.children.length === 0) continue;

			row.setAttribute("aria-expanded", String(startOpen));
			const fold = row.createSpan({ cls: "tmr-toc-fold" });
			setIcon(fold, "chevron-down");
			owner.registerDomEvent(fold, "click", (e) => {
				e.stopPropagation();
				row.setAttribute("aria-expanded", String(row.getAttribute("aria-expanded") !== "true"));
			});
			const branch = parent.createDiv({ cls: "tmr-toc-branch" });
			render(item.children, branch.createDiv({ cls: "tmr-toc-branch-inner" }), level + 1);
		}
	};
	render(items, container, 0);
}

export function paintTocPages(list: HTMLElement, pageOf: (href: string) => string | null): void {
	for (const row of Array.from(list.querySelectorAll<HTMLElement>(".tmr-toc-item"))) {
		const el = row.querySelector(".tmr-toc-page");
		const text = pageOf(row.dataset.href ?? "") ?? "";
		if (el && el.textContent !== text) el.textContent = text;
	}
}

/** Open the branches holding the active rows, and an active row's own branch. */
export function revealActiveTocRows(list: HTMLElement): void {
	// Unfold without animation so the caller's scrollIntoView measures the final layout.
	list.classList.add("tmr-toc-instant");
	for (const row of Array.from(list.querySelectorAll<HTMLElement>(".tmr-toc-item.tmr-toc-active"))) {
		if (row.hasAttribute("aria-expanded")) row.setAttribute("aria-expanded", "true");
		let branch = row.parentElement?.closest<HTMLElement>(".tmr-toc-branch") ?? null;
		while (branch) {
			branch.previousElementSibling?.setAttribute("aria-expanded", "true");
			branch = branch.parentElement?.closest<HTMLElement>(".tmr-toc-branch") ?? null;
		}
	}
	void list.offsetHeight;
	list.classList.remove("tmr-toc-instant");
}
