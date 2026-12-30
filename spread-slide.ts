import { Component } from "obsidian";

const TURN_MS = 250;
const EASING = "cubic-bezier(0.25, 0.6, 0.2, 1)";
/** Copying a long chapter takes a moment, so it waits until the reader has settled. */
const COPY_DELAY_MS = 500;

interface Copy {
	el: HTMLElement;
	/** The chapter it was copied from, and the size it was laid out at. */
	unit: Element;
	size: string;
}

/** Turns desktop spreads upwards. The columns only run sideways, so the chapter can show one
 *  spread at a time. A copy of it, made ahead, shows the old spread leaving as the chapter
 *  itself brings in the new one. */
export class SpreadSlide extends Component {
	private copy: Copy | null = null;
	private timer = 0;
	private running: Animation[] = [];
	private edges: HTMLElement;

	constructor(private spread: HTMLElement, private content: HTMLElement) {
		super();
		this.edges = spread.createDiv({ cls: "tmr-page-edges tmr-slide-edges" });
		this.register(() => {
			window.clearTimeout(this.timer);
			this.running.forEach((animation) => animation.cancel());
			this.drop();
			this.edges.remove();
		});
	}

	/** Call when a chapter has been mounted. */
	prepare(): void {
		window.clearTimeout(this.timer);
		this.timer = window.setTimeout(() => {
			window.requestIdleCallback(() => this.make(), { timeout: 1000 });
		}, COPY_DELAY_MS);
	}

	async run(direction: 1 | -1, turn: () => Promise<void>): Promise<void> {
		const set = getComputedStyle(this.content).getPropertyValue("--tmr-page-turn-duration").trim();
		const duration = set ? parseFloat(set) * (/\ds$/.test(set) ? 1000 : 1) : TURN_MS;
		if (duration <= 0 || window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
			await turn();
			return;
		}
		const live = getComputedStyle(this.content);
		const from = { y: parseFloat(live.translate.split(" ")[1]) || 0, opacity: live.opacity };
		const copy = this.fits() ? this.copy : null;
		if (copy) this.refresh(copy);
		await turn();
		if (!this.content.isConnected) return;

		this.running.forEach((animation) => animation.cancel());
		const travel = direction * this.spread.clientHeight;
		const timing: KeyframeAnimationOptions = { duration, easing: EASING };
		const arriving = this.content.animate([{ translate: `0 ${from.y + travel}px`, opacity: 0.2 }, { translate: "0 0", opacity: 1 }], timing);
		this.running = [arriving, this.edges.animate({ opacity: [0, 1, 1, 0] }, { duration })];
		if (copy) {
			copy.el.removeClass("tmr-slide-parked");
			this.running.push(copy.el.animate([{ translate: `0 ${from.y}px`, opacity: from.opacity }, { translate: `0 ${-travel}px`, opacity: 0.2 }], { ...timing, fill: "forwards" }));
		}
		arriving.finished.then(() => this.park(), () => {});
	}

	private size(): string {
		return [this.content.clientWidth, this.content.clientHeight, this.content.style.columnWidth, this.content.className, getComputedStyle(this.content).fontSize, this.content.querySelectorAll(".tmr-capital").length].join();
	}

	private fits(): boolean {
		return !!this.copy && this.copy.unit === this.content.firstElementChild && this.copy.size === this.size();
	}

	private make(): void {
		const unit = this.content.firstElementChild;
		if (!unit || !this.content.isConnected || this.spread.clientWidth <= 0 || this.fits()) return;
		this.drop();
		const el = this.content.cloneNode(true) as HTMLElement;
		el.addClass("tmr-slide-copy", "tmr-slide-parked");
		el.inert = true;
		el.ariaHidden = "true";
		const { width, height } = getComputedStyle(this.content);
		const { paddingLeft: left, paddingTop: top } = getComputedStyle(this.spread);
		el.setCssStyles({ left, top, width, height });
		this.spread.appendChild(el);
		this.copy = { el, unit, size: this.size() };
	}

	private park(): void {
		if (!this.copy) return;
		this.copy.el.addClass("tmr-slide-parked");
		this.running.forEach((animation) => animation.cancel());
		this.running = [];
		if (this.fits()) this.copy.el.style.transform = this.content.style.transform;
		else this.prepare();
	}

	/** Brings the copy up to what is on screen: the spread, its highlights and its drop caps. */
	private refresh({ el }: Copy): void {
		el.style.transform = this.content.style.transform;
		el.querySelectorAll(":scope > .tmr-saved-highlight-overlay").forEach((overlay) => overlay.remove());
		this.content.querySelectorAll(":scope > .tmr-saved-highlight-overlay").forEach((overlay) => el.appendChild(overlay.cloneNode(true)));
		const caps = this.content.querySelectorAll<HTMLElement>(".tmr-capital");
		el.querySelectorAll<HTMLElement>(".tmr-capital").forEach((cap, i) => {
			const drawn = caps[i].querySelector("canvas");
			if (!drawn?.width) return;
			const canvas = cap.querySelector("canvas") ?? cap.createEl("canvas");
			canvas.width = drawn.width;
			canvas.height = drawn.height;
			canvas.getContext("2d")?.drawImage(drawn, 0, 0);
			cap.className = caps[i].className;
		});
	}

	private drop(): void {
		this.copy?.el.remove();
		this.copy = null;
	}
}
