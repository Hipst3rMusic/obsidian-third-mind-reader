/** Average adult silent reading speed for non-fiction (Brysbaert, 2019). Used until
 *  the reader has turned enough pages to show their own. */
export const AVERAGE_WPM = 238;
const MIN_SAMPLES = 10;
const KEPT_SAMPLES = 50;
/** Outside these a page was skimmed or left open, not read. */
const SLOWEST_WPM = 40;
const FASTEST_WPM = 900;
/** Title pages and plates hold too few words to time. */
const MIN_PAGE_WORDS = 30;
/** A suspended app fires one late tick; the time it slept is not reading. */
const LONGEST_TICK_MS = 2_000;

/** Chinese and Japanese are written without spaces, so two characters count as a word. */
export function countWords(text: string): number {
	const unspaced = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/gu;
	const characters = text.match(unspaced)?.length ?? 0;
	const words = text.replace(unspaced, " ").match(/[\p{L}\p{N}][\p{L}\p{N}\p{M}'’-]*/gu)?.length ?? 0;
	return words + Math.ceil(characters / 2);
}

/** `total` tells a page turn from a new layout, which renumbers the pages. */
export interface PagePlace {
	page: number;
	total: number;
	/** Average for the chapter, so a turn costs no text measuring. */
	words: number;
}

/** Learns words per minute from the time spent on each page. */
export class ReadingPace {
	private place: PagePlace | null = null;
	private activeMs = 0;
	private lastTick: number | null = null;
	/** The page was cut anew while open, so its clock missed the start. */
	private recut = false;

	/** Read back each time, since two books side by side both add to it. */
	constructor(private readonly load: () => number[], private readonly save: (samples: number[]) => void) {}

	tick(now: number, reading: boolean): void {
		if (this.lastTick !== null && reading) this.activeMs += Math.max(0, Math.min(now - this.lastTick, LONGEST_TICK_MS));
		this.lastTick = now;
	}

	/** `timed` is false when the clock was stopped at the turn: that page's time is short. */
	moveTo(next: PagePlace, timed = true): void {
		const left = this.place;
		if (left && left.page === next.page && left.total === next.total) return;
		if (timed && !this.recut && left && next.page === left.page + 1 && next.total === left.total && left.words >= MIN_PAGE_WORDS && this.activeMs > 0) {
			const wpm = left.words / (this.activeMs / 60_000);
			if (wpm >= SLOWEST_WPM && wpm <= FASTEST_WPM) {
				this.save([...this.load(), Math.round(wpm)].slice(-KEPT_SAMPLES));
			}
		}
		this.recut = !!left && left.total !== next.total;
		this.place = next;
		this.activeMs = 0;
	}

	forgetPlace(): void {
		this.place = null;
		this.recut = false;
		this.activeMs = 0;
		this.lastTick = null;
	}

	get wordsPerMinute(): number {
		const samples = this.load();
		if (samples.length < MIN_SAMPLES) return AVERAGE_WPM;
		const sorted = [...samples].sort((a, b) => a - b);
		const middle = sorted.length >> 1;
		return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
	}
}

export function readSamples(stored: unknown): number[] {
	return Array.isArray(stored)
		? stored.filter((n): n is number => typeof n === "number" && n >= SLOWEST_WPM && n <= FASTEST_WPM).slice(-KEPT_SAMPLES)
		: [];
}

/** `short` is for a narrow page margin, which holds eight characters: hours leave no room for "left". */
export function timeLeftLabel(minutes: number, short = false): string {
	const whole = Math.round(minutes);
	if (whole < 1) return short ? "<1m left" : "Under a minute left in chapter";
	const hours = Math.floor(whole / 60);
	const rest = whole % 60;
	if (short) return hours ? [`${hours}h`, rest ? `${rest}m` : "left"].join(" ") : `${rest}m left`;
	const time = [hours ? `${hours} hr` : "", rest ? `${rest} min` : ""].filter(Boolean).join(" ");
	return `About ${time} left in chapter`;
}
