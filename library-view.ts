import { Component, ItemView, WorkspaceLeaf, setIcon, setTooltip, Menu, Modal, Setting, App, TextComponent, Notice, Platform, sanitizeHTMLToDom } from "obsidian";
import type ThirdMindReader from "./main";
import { setNavbarAway } from "./native-chrome";
import { LOGO_3C_SVG } from "./main";
import { CAPITAL_CLASS, capitalLetter, capitalRenderer, paintCapitals } from "./initials";
import { CAPITAL_CHOICES, CAPITAL_FAMILIES, CAPITAL_MODES, resolveCapitals, type CapitalChoice, type CapitalFamily } from "./initials-styles";
import { scanLibrary, computeCollections, detectExplodedEpubs, libraryRootPath, type LibraryBook } from "./library-scan";

export const LIBRARY_VIEW_TYPE = "tmr-library";

export type LibraryCardStyle = "both" | "cover" | "title";
export const LIBRARY_CARD_STYLES: Record<LibraryCardStyle, string> = {
	both: "Cover and title",
	cover: "Cover",
	title: "Title",
};

/** Obsidian's own threshold for hiding the navbar in a note. */
const NAV_SCROLL_MIN_PX = 4;

/** Rotating subtitle greetings. Cosmetic — one is picked at random per mount. */
const GREETINGS = [
	"Pick something to read.",
	"What are you in the mood for?",
	"Where did we leave off?",
	"The shelves are yours.",
	"Something old, or something new?",
];

/** Shelf order: most recently read first, never-opened books after them in the
 *  scan's alphabetical order. Applied at render rather than in `scanLibrary` so
 *  every surface that draws a grid (shelf, collection tab, search group) gets it
 *  from one place and no re-order ever costs a vault re-scan.
 *
 *  Sorts a copy and relies on `Array.sort` being stable, so books sharing a
 *  `lastRead` of 0 keep the alphabetical order they arrived in.
 *
 *  `updateBookProgress` depends on the newest book landing at index 0 to decide
 *  whether a page turn changed the order — a sort that isn't purely `lastRead`
 *  desc needs that check rewritten. */
function sortForShelf(books: LibraryBook[]): LibraryBook[] {
	return [...books].sort((a, b) => b.lastRead - a.lastRead);
}

/**
 * The plugin's home surface: a grid of every book in the vault's `Library/`
 * folder, and what the ribbon and command palette open by default.
 * See `Feature Docs/Library View - Feature Spec.md`.
 */
export class LibraryView extends ItemView {
	/** Full scan result; the strip/grid filter this in memory (no re-scan on
	 *  tab switch). Repopulated by `render()`/`refresh()`. */
	private books: LibraryBook[] = [];
	/** Active collection filter: "" = Everything, else a subfolder name. */
	private activeCollection = "";
	/** Subtitle greeting, picked once per mount so full re-renders (override
	 *  saves, vault events, focus refreshes) don't flicker it to a new phrase. */
	private greeting = GREETINGS[Math.floor(Math.random() * GREETINGS.length)];
	/** Global search: when `searchQuery` is non-empty the body shows matches
	 *  across all collections, grouped by collection (ignoring `activeCollection`). */
	private searchOpen = false;
	private searchQuery = "";
	/** Persistent search element (collapsed icon ⇆ expanded field) — toggled by
	 *  class so the width animates instead of rebuilding the strip. */
	private searchEl: HTMLElement | null = null;
	private searchInputEl: HTMLInputElement | null = null;
	/** Exploded `.epub` folders found in `Library/` — drives the import nudge. */
	private explodedFolders: string[] = [];
	/** Notes from before chapter headings — drives the one-time organise prompt. */
	private unorganisedNotes: Awaited<ReturnType<ThirdMindReader["findUnorganisedNotes"]>> = [];
	/** Repaint targets carved out by `render()` so state changes don't re-scan. */
	private stripEl: HTMLElement | null = null;
	private nudgeEl: HTMLElement | null = null;
	private bodyEl: HTMLElement | null = null;
	/** Listeners on a region's DOM register here, so its next repaint releases them. */
	private strip = this.addChild(new Component());
	private nudge = this.addChild(new Component());
	private body = this.addChild(new Component());
	/** The shelf changed while the tab was hidden. */
	private stale = false;
	private shownObserver: ResizeObserver | null = null;
	private navScroll: { el: HTMLElement; top: number } | null = null;
	/** Tabs Group + its sliding active-indicator (the Conversations-pane pattern,
	 *  positioned with JS because the Library has variable-width tabs). */
	private tabsGroupEl: HTMLElement | null = null;
	private tabIndicatorEl: HTMLElement | null = null;
	private tabResizeObserver: ResizeObserver | null = null;
	/** While a user tab-switch is gliding, ignore the ResizeObserver's instant
	 *  reposition (the active/inactive font-weight change reflows the tabs and
	 *  would otherwise snap the pill mid-slide). */
	private tabIndicatorAnimating = false;
	private tabIndicatorAnimTimer: number | null = null;

	constructor(leaf: WorkspaceLeaf, private plugin: ThirdMindReader) {
		super(leaf);
	}

	getViewType(): string {
		return LIBRARY_VIEW_TYPE;
	}

	getDisplayText(): string {
		return "Library";
	}

	getIcon(): string {
		return "library";
	}

	async onOpen(): Promise<void> {
		// In 3C mode the Library's light/dark variant follows Obsidian's appearance
		// (not the reader's tmrTheme), so re-apply when the user switches themes.
		this.registerEvent(this.app.workspace.on("css-change", () => this.applyThemeClasses()));
		if (Platform.isPhone) {
			this.registerDomEvent(this.contentEl, "scroll", (e) => {
				if (e.target === this.bodyEl) this.syncNavbarToScroll();
			}, { capture: true, passive: true });
			this.registerDomEvent(this.contentEl, "mousedown", () => setNavbarAway(false));
			this.registerEvent(this.app.workspace.on("active-leaf-change", () => setNavbarAway(false)));
		}
		await this.render();
		// A hidden tab has no size, so coming back into view is a resize.
		this.shownObserver = new ResizeObserver(() => {
			if (this.stale) void this.refresh();
		});
		this.shownObserver.observe(this.contentEl);
	}

	async onClose(): Promise<void> {
		setNavbarAway(false);
		this.tabResizeObserver?.disconnect();
		this.tabResizeObserver = null;
		this.shownObserver?.disconnect();
		this.shownObserver = null;
		if (this.tabIndicatorAnimTimer !== null) window.clearTimeout(this.tabIndicatorAnimTimer);
		this.contentEl.empty();
	}

	/** Hides the navbar on the way down the shelf, as Obsidian does in a note. */
	private syncNavbarToScroll(): void {
		const el = this.bodyEl;
		if (!el) return;
		// Clamped, so the bounce at either end doesn't count as a change of direction.
		const top = Math.max(0, Math.min(el.scrollTop, el.scrollHeight - el.clientHeight));
		const last = this.navScroll;
		// A repaint swaps the scroller and restores its position, which isn't the user scrolling.
		if (last?.el !== el) {
			this.navScroll = { el, top };
			return;
		}
		if (top >= 1 && Math.abs(top - last.top) < NAV_SCROLL_MIN_PX) return;
		setNavbarAway(top > last.top && document.body.hasClass("auto-full-screen"));
		last.top = top;
	}

	/** Re-scan and re-render. Called after a per-book override is saved, and live
	 *  from the plugin's vault create/delete/rename/modify handlers when `Library/`
	 *  contents change (debounced there). A hidden tab waits until it is shown. */
	async refresh(): Promise<void> {
		this.stale = !this.contentEl.isShown();
		if (!this.stale) await this.render();
	}

	/** Live, in-place update of a single card's progress (fill bar + label) — no
	 *  re-scan — called from the reader on each position-save. The cached book is
	 *  updated too so a later full repaint keeps the value.
	 *
	 *  Also re-sorts when the turn changed the shelf order, so a Library open in
	 *  a background tab surfaces the book being read. Stamping `lastRead` makes
	 *  this book the newest, so the order changed iff its card isn't already
	 *  first — true on the session's first turn, false after, so this repaints
	 *  once rather than on every page. */
	updateBookProgress(path: string, pct: number): void {
		const book = this.books.find((b) => b.path === path);
		if (book) {
			book.progress = pct;
			book.lastRead = Date.now();
		}
		if (!this.bodyEl) return;
		const cards = Array.from(this.bodyEl.querySelectorAll<HTMLElement>(".tmr-lib-card"));
		const card = cards.find((c) => c.dataset.path === path);
		// Not on screen at all (filtered out by the active collection or search) —
		// nothing to move and nothing to repaint.
		if (!card) return;
		if (book && card.previousElementSibling) {
			// Preserved across the repaint: the shelf can be scrolled a long way
			// down, and resetting it to the top mid-read is worse than the stale
			// order this is fixing.
			const scroll = this.bodyEl.scrollTop;
			this.paintBody();
			this.bodyEl.scrollTop = scroll;
			return;
		}
		const fill = card.querySelector<HTMLElement>(".tmr-lib-card-track-fill");
		const pctEl = card.querySelector<HTMLElement>(".tmr-lib-card-pct");
		if (fill) fill.style.width = `${Math.round(pct * 100)}%`;
		if (pctEl) pctEl.setText(pct > 0 ? `${Math.round(pct * 100)}%` : "Unread");
	}

	/** 3C/theme plumbing. `tmrMode` is the shared global toggle (the reader follows
	 *  it too); but unlike the reader, the Library's light/dark variant tracks
	 *  Obsidian's own appearance rather than the reader's `tmrTheme` — there's no
	 *  separate light/dark control here. Called on mount, from `saveSettings()` when
	 *  the toggle flips, and on Obsidian `css-change`. */
	applyThemeClasses(): void {
		const root = this.contentEl;
		if (!root.classList.contains("tmr-root")) return;
		if (this.plugin.settings.tmrMode === "3c") {
			root.addClass("tmr-3c-mode");
			const theme = document.body.classList.contains("theme-light") ? "light" : "dark";
			root.setAttribute("data-tmr-theme", theme);
		} else {
			root.removeClass("tmr-3c-mode");
			root.removeAttribute("data-tmr-theme");
		}
		root.setAttribute("data-tmr-cards", this.plugin.settings.libraryCards);
		this.sync3cToggle();
	}

	private async render(): Promise<void> {
		const root = this.contentEl;
		// Kept across refreshes: a hidden tab reads its scroll as 0, so only the same element remembers its place.
		if (!this.bodyEl?.isConnected) {
			root.empty();
			root.addClass("tmr-root", "tmr-library");
			this.buildHeader(root);

			// Sticky strip above a scrolling body; nudge sits between them. These
			// containers are repainted on state change without re-scanning.
			this.stripEl = root.createDiv({ cls: "tmr-lib-strip" });
			this.nudgeEl = root.createDiv({ cls: "tmr-lib-nudge-slot" });
			this.bodyEl = root.createDiv({ cls: "tmr-lib-body" });
		}
		this.applyThemeClasses();

		// Header/strip paint synchronously above; the grid fills in once the scan
		// resolves.
		this.books = await scanLibrary(
			this.app.vault,
			this.plugin.settings.libraryOverrides,
			this.plugin.settings.bookPositions,
		);
		this.explodedFolders = await detectExplodedEpubs(this.app.vault);
		this.unorganisedNotes = this.plugin.hasSeen("organise-notes")
			? []
			: await this.plugin.findUnorganisedNotes(this.books);

		// Guard against a view that closed/re-rendered while the scan was awaiting.
		if (!root.isConnected) return;

		const collections = computeCollections(this.app.vault, this.plugin.settings.libraryCollectionOrder);
		// Self-heal: the tab strip mirrors the live folder tree, so prune any
		// reorder-hint entries whose folders no longer exist (e.g. a collection
		// deleted in the file explorer) rather than letting them resurrect a tab.
		const order = this.plugin.settings.libraryCollectionOrder;
		const prunedOrder = order.filter((c) => collections.includes(c));
		if (prunedOrder.length !== order.length) {
			this.plugin.settings.libraryCollectionOrder = prunedOrder;
			void this.plugin.persistSettings();
		}
		// Drop a stale active collection that no longer exists.
		if (this.activeCollection && !collections.includes(this.activeCollection)) this.activeCollection = "";

		this.paintStrip();
		this.paintNudge();
		this.paintBody();
	}

	private renew(region: Component): Component {
		this.removeChild(region);
		return this.addChild(new Component());
	}

	private buildHeader(root: HTMLElement): void {
		const header = root.createDiv({ cls: "tmr-lib-header" });
		header.createDiv({
			cls: "tmr-lib-eyebrow",
			text: this.app.vault.getName().toUpperCase(),
		});
		header.createEl("h1", { cls: "tmr-lib-title", text: "The Library" });
		header.createEl("p", {
			cls: "tmr-lib-subtitle",
			text: this.greeting,
		});
	}

	// ── Collection strip ────────────────────────────────────────────────────

	private paintStrip(): void {
		const strip = this.stripEl;
		if (!strip) return;
		this.strip = this.renew(this.strip);
		strip.empty();

		const tabs = strip.createDiv({ cls: "tmr-lib-tabs" });
		this.tabsGroupEl = tabs;
		// Sliding active-indicator behind the tabs (Conversations-pane pattern).
		this.tabIndicatorEl = tabs.createDiv({ cls: "tmr-lib-tab-indicator" });
		this.renderTab(tabs, "", "Everything");
		const collections = computeCollections(this.app.vault, this.plugin.settings.libraryCollectionOrder);
		for (const c of collections) this.renderTab(tabs, c, c);

		// Position the indicator once laid out, and keep it parked under the active
		// tab across reflow / font-load / pane-resize (no animation for those).
		this.tabResizeObserver?.disconnect();
		this.tabResizeObserver = new ResizeObserver(() => this.positionTabIndicator(false));
		this.tabResizeObserver.observe(tabs);

		this.strip.registerDomEvent(tabs, "wheel", (e: WheelEvent) => {
			if (tabs.scrollWidth <= tabs.clientWidth || Math.abs(e.deltaX) >= Math.abs(e.deltaY)) return;
			e.preventDefault();
			tabs.scrollLeft += e.deltaY;
		}, { passive: false });

		// Add-Folder sits with the tabs; the action cluster pins to the right.
		// Its own class because on a phone it retires with the tabs when search
		// opens, while 3C and Settings stay — see the mobile block in styles.css.
		const addFolder = this.iconButton(strip, "folder-plus", "New collection");
		addFolder.addClass("tmr-lib-add-btn");
		this.strip.registerDomEvent(addFolder, "click", () => this.promptAddFolder());

		strip.createDiv({ cls: "tmr-lib-strip-spacer" });

		this.renderSearchControl(strip);

		this.render3cToggle(strip);

		// Import lives in settings, so this opens the settings tab — hence the gear
		// icon (per the updated DLS); the action is still "import a book".
		const addBook = this.iconButton(strip, "settings", "Settings");
		this.strip.registerDomEvent(addBook, "click", () => this.openSettings());

		this.positionTabIndicator(false);
	}

	/** One persistent element: collapsed it's an icon button; open it grows into a
	 *  global filter field. Open/close toggle a class (no strip rebuild) so the
	 *  width animates at constant height — no vertical reflow of the view. */
	private renderSearchControl(strip: HTMLElement): void {
		const wrap = strip.createDiv({ cls: "tmr-lib-search" });
		this.searchEl = wrap;
		this.syncSearchOpen();
		setTooltip(wrap, "Search");

		setIcon(wrap.createSpan({ cls: "tmr-lib-search-icon" }), "search");

		const input = wrap.createEl("input", { cls: "tmr-lib-search-input" });
		this.searchInputEl = input;
		input.type = "text";
		input.placeholder = "I'm looking for…";
		input.value = this.searchQuery;
		input.tabIndex = this.searchOpen ? 0 : -1;

		const clear = wrap.createEl("button", { cls: "tmr-lib-search-clear" });
		setIcon(clear, "x");
		setTooltip(clear, "Close search");

		// Collapsed: a click anywhere on the icon box opens it.
		this.strip.registerDomEvent(wrap, "click", () => {
			if (!this.searchOpen) this.openSearch();
		});
		this.strip.registerDomEvent(input, "input", () => {
			this.searchQuery = input.value;
			this.paintBody(); // body only — keep the field focused mid-type
		});
		this.strip.registerDomEvent(input, "keydown", (e: KeyboardEvent) => {
			if (e.key === "Escape") {
				e.preventDefault();
				this.collapseSearch();
			}
		});
		this.strip.registerDomEvent(clear, "click", (e: MouseEvent) => {
			e.stopPropagation();
			this.collapseSearch();
		});
	}

	/** Both halves of the open state: the bar's own class, and a root-level twin
	 *  so the strip's other children can stand down. On a phone the row can't
	 *  hold the tabs, three icon buttons and an open field at once — see the
	 *  mobile block in styles.css. */
	private syncSearchOpen(): void {
		this.searchEl?.toggleClass("tmr-lib-search-open", this.searchOpen);
		this.contentEl.toggleClass("tmr-lib-searching", this.searchOpen);
	}

	private openSearch(): void {
		this.searchOpen = true;
		this.syncSearchOpen();
		const input = this.searchInputEl;
		if (input) {
			input.tabIndex = 0;
			window.setTimeout(() => {
				input.focus();
				input.setSelectionRange(input.value.length, input.value.length);
			}, 0);
		}
	}

	private collapseSearch(): void {
		this.searchOpen = false;
		this.searchQuery = "";
		this.syncSearchOpen();
		if (this.searchInputEl) {
			this.searchInputEl.value = "";
			this.searchInputEl.tabIndex = -1;
			this.searchInputEl.blur();
		}
		this.paintBody();
	}

	private renderTab(container: HTMLElement, value: string, label: string): void {
		const tab = container.createEl("button", { cls: "tmr-lib-tab", text: label, attr: { "data-label": label } });
		tab.dataset.collection = value;
		tab.toggleClass("tmr-lib-tab-active", this.activeCollection === value);
		this.strip.registerDomEvent(tab, "click", () => this.selectCollection(value));

		// "Everything" is pinned leftmost; the rest are drag-reorderable.
		if (value) this.wireTabDrag(tab, value);
	}

	private wireTabDrag(tab: HTMLElement, value: string): void {
		tab.draggable = true;
		this.strip.registerDomEvent(tab, "dragstart", (e: DragEvent) => {
			e.dataTransfer?.setData("text/plain", value);
			tab.addClass("tmr-lib-tab-dragging");
		});
		this.strip.registerDomEvent(tab, "dragend", () => {
			tab.removeClass("tmr-lib-tab-dragging");
			this.stripEl?.querySelectorAll(".tmr-lib-tab-dragover")
				.forEach((t) => t.removeClass("tmr-lib-tab-dragover"));
		});
		this.strip.registerDomEvent(tab, "dragover", (e: DragEvent) => {
			e.preventDefault();
			tab.addClass("tmr-lib-tab-dragover");
		});
		this.strip.registerDomEvent(tab, "dragleave", () => tab.removeClass("tmr-lib-tab-dragover"));
		this.strip.registerDomEvent(tab, "drop", (e: DragEvent) => {
			e.preventDefault();
			const from = e.dataTransfer?.getData("text/plain");
			if (from) this.reorderCollection(from, value);
		});
	}

	/** Move collection `from` to sit just before `to`, materialise the full
	 *  collection order into settings, and persist it. */
	private reorderCollection(from: string, to: string): void {
		if (from === to) return;
		const cols = computeCollections(this.app.vault, this.plugin.settings.libraryCollectionOrder);
		const fromIdx = cols.indexOf(from);
		if (fromIdx === -1) return;
		cols.splice(fromIdx, 1);
		const toIdx = cols.indexOf(to);
		cols.splice(toIdx === -1 ? cols.length : toIdx, 0, from);
		this.plugin.settings.libraryCollectionOrder = cols;
		void this.plugin.saveSettings();
		this.paintStrip();
	}

	private selectCollection(value: string): void {
		const wasSearching = this.searchOpen || this.searchQuery !== "";
		if (this.activeCollection === value && !wasSearching) return;
		this.activeCollection = value;
		// Selecting a collection exits global search (collapse via class, no rebuild).
		if (wasSearching) {
			this.searchOpen = false;
			this.searchQuery = "";
			this.syncSearchOpen();
			if (this.searchInputEl) {
				this.searchInputEl.value = "";
				this.searchInputEl.tabIndex = -1;
			}
		}
		this.stripEl?.querySelectorAll<HTMLElement>(".tmr-lib-tab").forEach((t) =>
			t.toggleClass("tmr-lib-tab-active", t.dataset.collection === value)
		);
		this.positionTabIndicator(true);
		this.scrollActiveTabIntoView();
		this.paintBody();
	}

	/** Pull the tapped tab to the strip's left edge, so the collections *after*
	 *  it come into view. On a phone the strip is a horizontal scroller, and
	 *  tapping the second tab otherwise leaves everything past it off-screen
	 *  with nothing to suggest more exists. No-op wherever the strip fits. */
	private scrollActiveTabIntoView(): void {
		const group = this.tabsGroupEl;
		if (!group || group.scrollWidth <= group.clientWidth) return;
		const active = group.querySelector<HTMLElement>(".tmr-lib-tab-active");
		if (!active) return;
		// offsetLeft is measured against the strip itself (it is `position:
		// relative` for the indicator), so the only correction is its padding.
		const pad = parseFloat(getComputedStyle(group).paddingLeft) || 0;
		group.scrollTo({ left: Math.max(0, active.offsetLeft - pad), behavior: "smooth" });
	}

	/** Park the sliding indicator under the active tab. `animate` lets a user tab
	 *  switch glide; layout/reflow repositions jump instantly. When the view isn't
	 *  laid out yet (opened in a background tab) it retries on later frames. */
	private positionTabIndicator(animate: boolean, retries = 0): void {
		const group = this.tabsGroupEl;
		const indicator = this.tabIndicatorEl;
		if (!group || !indicator) return;
		const active = group.querySelector<HTMLElement>(".tmr-lib-tab-active");
		if (!active) {
			indicator.setCssProps({ opacity: "0" });
			return;
		}
		if (active.offsetWidth === 0) {
			indicator.setCssProps({ opacity: "0" });
			if (retries < 60 && indicator.isConnected) {
				window.requestAnimationFrame(() => this.positionTabIndicator(false, retries + 1));
			}
			return;
		}
		const place = () => {
			indicator.setCssProps({
				opacity: "1",
				left: `${active.offsetLeft}px`,
				width: `${active.offsetWidth}px`,
			});
		};
		if (animate) {
			// Glide to the target; hold off the resize-snap until it settles.
			place();
			this.tabIndicatorAnimating = true;
			if (this.tabIndicatorAnimTimer !== null) window.clearTimeout(this.tabIndicatorAnimTimer);
			this.tabIndicatorAnimTimer = window.setTimeout(() => {
				this.tabIndicatorAnimating = false;
			}, 260);
		} else {
			// Resize/layout reposition — but never snap over a slide in progress.
			if (this.tabIndicatorAnimating) return;
			indicator.setCssProps({ transition: "none" });
			place();
			void indicator.offsetWidth; // flush so the next change animates
			indicator.setCssProps({ transition: "" });
		}
	}

	private iconButton(parent: HTMLElement, icon: string, label: string): HTMLElement {
		const btn = parent.createEl("button", { cls: "tmr-lib-icon-btn" });
		setIcon(btn, icon);
		setTooltip(btn, label);
		btn.ariaLabel = label;
		return btn;
	}

	/** The 3C-mode toggle (DLS `Em4F4`): an icon button carrying the 3C logo. It
	 *  flips the *global* `tmrMode`, so the reader follows too; `saveSettings()`
	 *  re-themes every open view and calls back into `applyThemeClasses` →
	 *  `sync3cToggle`, which is what updates this button's active state (here and on
	 *  any other open Library, including when toggled from the reader). */
	private render3cToggle(strip: HTMLElement): void {
		const btn = strip.createEl("button", { cls: "tmr-lib-icon-btn tmr-lib-3c-btn" });
		btn.appendChild(sanitizeHTMLToDom(LOGO_3C_SVG));
		this.strip.registerDomEvent(btn, "click", async () => {
			this.plugin.settings.tmrMode = this.plugin.settings.tmrMode === "3c" ? "obsidian" : "3c";
			await this.plugin.saveSettings();
		});
		this.sync3cToggle();
	}

	/** Reflect the live `tmrMode` on the 3C toggle (active = 3C on). Queries the
	 *  button so it can be driven from `applyThemeClasses` regardless of who flipped
	 *  the mode. No-op until the strip (and button) exist. */
	private sync3cToggle(): void {
		const btn = this.stripEl?.querySelector<HTMLElement>(".tmr-lib-3c-btn");
		if (!btn) return;
		const on = this.plugin.settings.tmrMode === "3c";
		btn.toggleClass("tmr-lib-3c-btn-active", on);
		const label = on ? "3C mode (on)" : "3C mode (off)";
		btn.ariaLabel = label;
		setTooltip(btn, label);
	}

	/** Opens the plugin's settings tab (where the book importer lives), not a
	 *  standalone importer — every "import" entry point routes here. */
	private openSettings(): void {
		// Undocumented app.setting API — the only route to a specific settings tab.
		const setting = (this.app as unknown as {
			setting?: { open?: () => void; openTabById?: (id: string) => void };
		}).setting;
		setting?.open?.();
		setting?.openTabById?.(this.plugin.manifest.id);
	}

	private promptAddFolder(): void {
		new FolderNameModal(this.app, async (name) => {
			const clean = name.trim().replace(/[\\/:*?"<>|]+/g, "").trim();
			if (!clean || clean === "Annotations") return;
			const path = `Library/${clean}`;
			if (!this.app.vault.getAbstractFileByPath(path)) {
				try {
					await this.app.vault.createFolder(path);
				} catch (e) {
					new Notice(`Couldn't create folder: ${(e as Error).message}`);
					return;
				}
			}
			// The new (possibly empty) folder now exists, so the tab strip — a pure
			// mirror of the folder tree — surfaces it on the next paint. Nothing is
			// persisted to keep it alive; deleting the folder removes the tab.
			this.activeCollection = clean;
			this.paintStrip();
			this.paintBody();
		}).open();
	}

	// ── Exploded-epub import nudge ──────────────────────────────────────────

	private paintNudge(): void {
		const slot = this.nudgeEl;
		if (!slot) return;
		this.nudge = this.renew(this.nudge);
		slot.empty();
		const n = this.explodedFolders.length;
		if (n > 0) {
			this.addNudge(
				slot,
				`Found ${n} book${n === 1 ? "" : "s"} that ${n === 1 ? "needs" : "need"} to be imported.`,
				"Import",
				() => this.openSettings(),
				(banner) => banner.remove(),
			);
		}
		const notes = this.unorganisedNotes.length;
		if (notes > 0) {
			this.addNudge(
				slot,
				`Annotation notes now group by chapter! ${notes} of yours ${notes === 1 ? "predates" : "predate"} that.`,
				"Organise",
				() => void this.plugin.organiseNotes(this.unorganisedNotes),
				(banner) => {
					banner.remove();
					void this.plugin.markSeen("organise-notes");
				},
			);
		}
	}

	private addNudge(
		slot: HTMLElement,
		text: string,
		action: string,
		onAction: () => void,
		onDismiss: (banner: HTMLElement) => void,
	): void {
		const banner = slot.createDiv({ cls: "tmr-lib-nudge" });
		banner.createSpan({ cls: "tmr-lib-nudge-text", text });
		const cta = banner.createEl("button", { cls: "tmr-lib-nudge-cta", text: action });
		this.nudge.registerDomEvent(cta, "click", onAction);
		const dismiss = banner.createEl("button", { cls: "tmr-lib-nudge-dismiss" });
		setIcon(dismiss, "x");
		setTooltip(dismiss, "Dismiss");
		this.nudge.registerDomEvent(dismiss, "click", () => onDismiss(banner));
	}

	// ── Book grid ───────────────────────────────────────────────────────────

	private paintBody(): void {
		const body = this.bodyEl;
		if (!body) return;
		this.body = this.renew(this.body);
		body.empty();

		if (this.books.length === 0) {
			this.renderEmptyState(body);
			return;
		}

		const query = this.searchQuery.trim();
		if (query) {
			this.renderSearchResults(body, query);
			return;
		}

		const visible = this.activeCollection
			? this.books.filter((b) => b.collection === this.activeCollection)
			: this.books;

		if (visible.length === 0) {
			body.createDiv({
				cls: "tmr-lib-collection-empty",
				text: "No books in this collection yet.",
			});
			return;
		}

		this.renderGrid(body, visible);
	}

	/** Global search results, grouped by collection with a separator + label so a
	 *  match's collection is always legible. */
	private renderSearchResults(body: HTMLElement, query: string): void {
		const q = query.toLowerCase();
		const matches = this.books.filter(
			(b) => b.title.toLowerCase().includes(q) || b.author.toLowerCase().includes(q)
		);

		if (matches.length === 0) {
			body.createDiv({
				cls: "tmr-lib-collection-empty",
				text: `No matches for "${query}".`,
			});
			return;
		}

		// Group matches by collection ("" = root), ordered: named collections in
		// the user's order first, then root last (labelled "Library").
		const groups = new Map<string, LibraryBook[]>();
		for (const b of matches) {
			const key = b.collection || "";
			(groups.get(key) ?? groups.set(key, []).get(key)!).push(b);
		}
		const ordered = computeCollections(this.app.vault, this.plugin.settings.libraryCollectionOrder)
			.filter((c) => groups.has(c));
		if (groups.has("")) ordered.push("");

		for (const key of ordered) {
			const group = body.createDiv({ cls: "tmr-lib-search-group" });
			group.createDiv({
				cls: "tmr-lib-search-group-label",
				text: key || "Library",
			});
			this.renderGrid(group, groups.get(key)!);
		}
	}

	private renderGrid(parent: HTMLElement, books: LibraryBook[]): void {
		const grid = parent.createDiv({ cls: "tmr-lib-grid" });
		for (const book of sortForShelf(books)) this.renderCard(grid, book);
	}

	private renderCard(grid: HTMLElement, book: LibraryBook): void {
		const card = grid.createDiv({ cls: "tmr-lib-card" });
		card.setAttribute("role", "button");
		card.dataset.path = book.path;
		card.tabIndex = 0;

		this.renderCover(card, book);
		if (book.accent) card.style.setProperty("--tmr-card-accent", book.accent);

		const head = card.createDiv({ cls: "tmr-lib-card-head" });
		head.createDiv({ cls: "tmr-lib-card-title", text: book.title });
		if (book.author) {
			head.createDiv({ cls: "tmr-lib-card-author", text: `— ${book.author}` });
		}

		// Hover-revealed ellipsis: a visible handle for the same menu that
		// right-clicking anywhere on the card already opens. Click must not
		// bubble to the card's open-on-click / Enter handlers.
		const menuBtn = card.createEl("button", { cls: "tmr-lib-card-menu" });
		setIcon(menuBtn, "ellipsis");
		menuBtn.setAttribute("aria-label", "More options");
		this.body.registerDomEvent(menuBtn, "click", (e: MouseEvent) => {
			e.stopPropagation();
			this.showCardMenu(e, book);
			// Drop focus after a mouse click so the button doesn't stay revealed
			// once the menu is dismissed (keyboard activation, detail 0, keeps it).
			if (e.detail > 0) menuBtn.blur();
		});
		this.body.registerDomEvent(menuBtn, "keydown", (e: KeyboardEvent) => {
			if (e.key === "Enter" || e.key === " ") e.stopPropagation();
		});

		const foot = card.createDiv({ cls: "tmr-lib-card-foot" });
		const track = foot.createDiv({ cls: "tmr-lib-card-track" });
		const fill = track.createDiv({ cls: "tmr-lib-card-track-fill" });
		fill.style.width = `${Math.round(book.progress * 100)}%`;

		const stats = foot.createDiv({ cls: "tmr-lib-card-stats" });
		// Progress and format read as one left-hand group so the marks count keeps
		// the right edge to itself (the row is `space-between`).
		const left = stats.createDiv({ cls: "tmr-lib-card-stats-left" });
		left.createSpan({
			cls: "tmr-lib-card-pct",
			// progress = the reader's cached `pct`; 0 (or never-opened) reads "Unread".
			text: book.progress > 0 ? `${Math.round(book.progress * 100)}%` : "Unread",
		});
		// Epub is the shelf's default, so only the exception is labelled.
		if (book.kind === "pdf") {
			left.createSpan({ cls: "tmr-lib-card-format", text: "PDF" });
		}
		// Marks hidden at zero per spec.
		if (book.marks > 0) {
			const marks = stats.createSpan({ cls: "tmr-lib-card-marks" });
			setIcon(marks.createSpan({ cls: "tmr-lib-card-marks-icon" }), "bookmark");
			marks.createSpan({ text: String(book.marks) });
		}

		const open = () => void this.plugin.openBookInNewTab(book.path);
		this.body.registerDomEvent(card, "click", open);
		this.body.registerDomEvent(card, "keydown", (e: KeyboardEvent) => {
			if (e.key === "Enter" || e.key === " ") {
				e.preventDefault();
				open();
			}
		});
		this.body.registerDomEvent(card, "contextmenu", (e: MouseEvent) => {
			e.preventDefault();
			this.showCardMenu(e, book);
		});
	}

	/** Books without a cover get a typeset plate, so a shelf of covers stays even. */
	private renderCover(card: HTMLElement, book: LibraryBook): void {
		const cover = card.createDiv({ cls: "tmr-lib-card-cover" });
		cover.setAttribute("aria-hidden", "true");
		if (book.cover) {
			const img = cover.createEl("img", { attr: { src: book.cover, alt: "", draggable: "false" } });
			img.decoding = "async";
			return;
		}
		cover.addClass("tmr-lib-card-plate");
		card.addClass("tmr-lib-card-has-plate");
		cover.createDiv({ cls: "tmr-lib-card-plate-title", text: book.title });
		if (book.kind === "pdf") cover.createDiv({ cls: "tmr-lib-card-format", text: "PDF" });
		else if (book.author) cover.createDiv({ cls: "tmr-lib-card-plate-author", text: book.author });
	}

	/** Card right-click menu: open + edit details. */
	private showCardMenu(e: MouseEvent, book: LibraryBook): void {
		const menu = new Menu();
		menu.addItem((item) =>
			item
				.setTitle("Open book")
				.setIcon("book-open")
				.onClick(() => void this.plugin.openBookInNewTab(book.path))
		);
		menu.addItem((item) =>
			item
				.setTitle("Edit details…")
				.setIcon("pencil")
				.onClick(() => {
					new EditBookDetailsModal(this.app, book, async (title, author) => {
						this.applyOverride(book, title, author);
						await this.plugin.saveSettings();
						await this.refresh();
					}).open();
				})
		);
		if (book.kind !== "pdf") {
			menu.addItem((item) =>
				item
					.setTitle("Chapter initials…")
					.setIcon("type")
					.onClick(() => new CapitalPickerModal(this.app, this.plugin, book).open())
			);
		}
		menu.showAtMouseEvent(e);
	}

	/** Write (or clear) the per-book override. A field is stored only when it
	 *  differs from the raw OPF value, so reverting to the original prunes it and
	 *  keeps `data.json` clean. An empty title falls back to the raw title. */
	private applyOverride(book: LibraryBook, title: string, author: string): void {
		const overrides = this.plugin.settings.libraryOverrides;
		const next: { title?: string; author?: string } = { ...overrides[book.path] };

		const trimmedTitle = title.trim();
		if (trimmedTitle && trimmedTitle !== book.rawTitle) next.title = trimmedTitle;
		else delete next.title;

		const trimmedAuthor = author.trim();
		if (trimmedAuthor !== book.rawAuthor) next.author = trimmedAuthor;
		else delete next.author;

		if (next.title === undefined && next.author === undefined) {
			delete overrides[book.path];
		} else {
			overrides[book.path] = next;
		}
	}

	private renderEmptyState(parent: HTMLElement): void {
		const empty = parent.createDiv({ cls: "tmr-lib-empty" });
		empty.createDiv({ cls: "tmr-lib-empty-title", text: "Your library is empty" });
		const hint = empty.createDiv({ cls: "tmr-lib-empty-hint" });
		hint.createSpan({
			text: `Drag .epub, .pdf or .fb2 files into your ${libraryRootPath()} folder${Platform.isDesktopApp ? ", or" : "."}`,
		});
		if (!Platform.isDesktopApp) return;
		const importBtn = hint.createEl("button", {
			cls: "tmr-lib-empty-import",
			text: "Import books",
		});
		this.body.registerDomEvent(importBtn, "click", () => this.openSettings());
	}
}

export interface CapitalTile {
	choice: CapitalChoice | null;
	label: string;
	family: CapitalFamily | null;
	look?: "plain" | "muted";
}

export interface CapitalGrid {
	el: HTMLElement;
	select(...choices: (CapitalChoice | null)[]): void;
}

/** Tiles paint once laid out: a cap is sized from its own box. */
export function renderCapitalGrid(parent: HTMLElement, plugin: ThirdMindReader, letter: string, tiles: CapitalTile[], onPick: (choice: CapitalChoice | null) => void, onConfirm?: () => void): CapitalGrid {
	const grid = parent.createDiv({ cls: "tmr-capital-picker" });
	const els: [CapitalChoice | null, HTMLElement][] = [];
	for (const t of tiles) {
		const el = grid.createEl("button", { cls: "tmr-capital-tile" });
		els.push([t.choice, el]);
		const preview = el.createDiv({ cls: "tmr-capital-tile-preview" });
		el.createDiv({ cls: "tmr-capital-tile-label", text: t.label });
		el.addEventListener("click", () => onPick(t.choice));
		if (onConfirm) el.addEventListener("dblclick", onConfirm);
		if (t.family) preview.createSpan({ cls: CAPITAL_CLASS, attr: { "data-letter": letter, "data-family": t.family.id } });
		else preview.createSpan({ cls: `tmr-capital-tile-letter${t.look === "plain" ? " is-plain" : t.look === "muted" ? " is-muted" : ""}`, text: letter });
	}
	const settings = plugin.settings;
	const mode = settings.tmrMode === "3c" ? "3c" : "theme";
	const theme = mode === "3c" ? settings.tmrTheme : document.body.hasClass("theme-light") ? "light" : "dark";
	const styleFor = (span: HTMLElement) => CAPITAL_FAMILIES.find((f) => f.id === span.dataset.family)?.styles[0] ?? null;
	window.requestAnimationFrame(() => void paintCapitals(grid, { renderer: capitalRenderer(), styleFor, theme, mode, still: true }));
	return {
		el: grid,
		select: (...choices) => {
			for (const [c, el] of els) {
				const on = choices.includes(c);
				el.toggleClass("is-selected", on);
				el.setAttribute("aria-pressed", String(on));
			}
		},
	};
}

export class CapitalPickerModal extends Modal {
	private selected: CapitalChoice | null;

	constructor(app: App, private plugin: ThirdMindReader, private book: { path: string; title: string }) {
		super(app);
		this.selected = plugin.settings.capitalsByBook[book.path] ?? null;
	}

	onOpen(): void {
		const { contentEl } = this;
		this.modalEl.addClass("tmr-capital-modal");
		this.setTitle("Chapter initials");
		contentEl.createDiv({ cls: "setting-item-description", text: `The capital that opens each chapter of ${this.book.title}.` });
		const settings = this.plugin.settings;
		const letter = capitalLetter(this.book.title.replace(/^(the|an?)\s+/i, "")) ?? "A";
		const mode = settings.capitalsMode;
		const fallback = mode === "fresh" ? null : resolveCapitals(undefined, settings, this.book.path);
		const named = mode === "one" ? CAPITAL_CHOICES[settings.chapterInitials] : CAPITAL_MODES[mode];
		const grid = renderCapitalGrid(contentEl, this.plugin, letter, [
			{ choice: null, label: `Default (${named})`, family: fallback?.family ?? null, look: !fallback ? "muted" : fallback.layout === "off" ? "plain" : undefined },
			...CAPITAL_FAMILIES.map((family) => ({ choice: family.id, label: family.name, family })),
			{ choice: "classic", label: CAPITAL_CHOICES.classic, family: null },
			{ choice: "off", label: CAPITAL_CHOICES.off, family: null, look: "plain" as const },
		], (choice) => {
			this.selected = choice;
			grid.select(choice);
		}, () => void this.apply());
		grid.select(this.selected);

		new Setting(contentEl)
			.addButton((b) => b.setButtonText("Cancel").onClick(() => this.close()))
			.addButton((b) => b.setButtonText("Apply").setCta().onClick(() => void this.apply()));
	}

	onClose(): void {
		this.contentEl.empty();
	}

	private async apply(): Promise<void> {
		const byBook = this.plugin.settings.capitalsByBook;
		const before = byBook[this.book.path] ?? null;
		if (this.selected === null) delete byBook[this.book.path];
		else byBook[this.book.path] = this.selected;
		this.close();
		if (before === this.selected) return;
		await this.plugin.saveSettings();
		new Notice(`Chapter initials for ${this.book.title}: ${this.selected === null ? "default" : CAPITAL_CHOICES[this.selected] ?? this.selected}`);
	}
}

/**
 * Small modal to override a book's displayed title/author. Stores a display-only
 * override (see `applyOverride`); the epub file is never touched. "Reset to
 * original" restores the raw OPF values, which prunes the override on save.
 */
class EditBookDetailsModal extends Modal {
	private titleValue: string;
	private authorValue: string;

	constructor(
		app: App,
		private book: LibraryBook,
		private onSave: (title: string, author: string) => void | Promise<void>
	) {
		super(app);
		this.titleValue = book.title;
		this.authorValue = book.author;
	}

	onOpen(): void {
		const { contentEl } = this;
		this.setTitle("Edit book details");
		contentEl.createEl("p", {
			cls: "tmr-lib-edit-note",
			text: "Display only — your book file is never modified.",
		});

		let titleInput: TextComponent;
		let authorInput: TextComponent;

		new Setting(contentEl).setName("Title").addText((t) => {
			titleInput = t;
			t.setValue(this.titleValue).onChange((v) => (this.titleValue = v));
		});

		new Setting(contentEl)
			.setName("Author")
			.setDesc(
				this.book.rawAuthor
					? `Original: ${this.book.rawAuthor}`
					: this.book.kind === "pdf"
						? "A PDF carries no author metadata — set one here."
						: "No author in the epub metadata."
			)
			.addText((t) => {
				authorInput = t;
				t.setValue(this.authorValue).onChange((v) => (this.authorValue = v));
			});

		new Setting(contentEl)
			.addExtraButton((b) =>
				b
					.setIcon("rotate-ccw")
					.setTooltip("Reset to original")
					.onClick(() => {
						this.titleValue = this.book.rawTitle;
						this.authorValue = this.book.rawAuthor;
						titleInput.setValue(this.titleValue);
						authorInput.setValue(this.authorValue);
					})
			)
			.addButton((b) => b.setButtonText("Cancel").onClick(() => this.close()))
			.addButton((b) =>
				b
					.setButtonText("Save")
					.setCta()
					.onClick(async () => {
						await this.onSave(this.titleValue, this.authorValue);
						this.close();
					})
			);
	}

	onClose(): void {
		this.contentEl.empty();
	}
}

/** Single-field prompt for a new collection (subfolder) name. */
class FolderNameModal extends Modal {
	private value = "";

	constructor(app: App, private onSubmit: (name: string) => void | Promise<void>) {
		super(app);
	}

	onOpen(): void {
		const { contentEl } = this;
		this.setTitle("New collection");

		const submit = async () => {
			if (!this.value.trim()) return;
			this.close();
			await this.onSubmit(this.value);
		};

		new Setting(contentEl).setName("Name").addText((t) => {
			t.setPlaceholder("e.g. Essays").onChange((v) => (this.value = v));
			t.inputEl.addEventListener("keydown", (e) => {
				if (e.key === "Enter") {
					e.preventDefault();
					void submit();
				}
			});
			window.setTimeout(() => t.inputEl.focus(), 0);
		});

		new Setting(contentEl)
			.addButton((b) => b.setButtonText("Cancel").onClick(() => this.close()))
			.addButton((b) => b.setButtonText("Create").setCta().onClick(() => void submit()));
	}

	onClose(): void {
		this.contentEl.empty();
	}
}
