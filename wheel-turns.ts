import { Platform } from "obsidian";

const WHEEL_TURN_PX = 45;
/** A wheel spun quickly turns no faster than this. */
const NOTCH_MS = 250;
/** Momentum events arrive closer together than this, so a longer gap ends a gesture. */
const WHEEL_IDLE_MS = 150;
/** A timer this late means the page was too busy to hear the wheel, not that it stopped. */
const LATE_MS = 40;
/** How long momentum must have been fading before faster scrolling counts as a new flick.
 *  The dip as the fingers lift is much shorter. */
const FADED_MS = 180;
const FADED_SHARE = 0.4;
/** Speed is read over this long, because a busy page gets several events as one. */
const SPEED_MS = 40;
const FLICK_PX_PER_MS = 0.5;

/** Reads page turns out of a wheel: one for a trackpad flick, however long its momentum
 *  runs, and one for a notch of a mouse wheel. */
export class WheelTurns {
	private armed = true;
	/** Distance towards the next turn, or since speed was last read. */
	private sum = 0;
	private since = 0;
	private timer = 0;
	private turned = -Infinity;
	private peak = 0;
	private low = 0;
	private fadedAt = 0;

	/** The zoom of Obsidian's interface, which shrinks the distances a wheel reports. */
	constructor(private zoom: () => number) {}

	read(e: WheelEvent): 1 | -1 | 0 {
		const sideways = Math.abs(e.deltaX) > Math.abs(e.deltaY);
		const delta = (sideways ? e.deltaX : e.deltaY) * this.zoom();
		if (!delta) return 0;
		const now = e.timeStamp;
		this.waitForStop();
		if (isNotch(e, sideways, delta)) {
			if (now - this.turned < NOTCH_MS) return 0;
			this.turned = now;
			return delta > 0 ? 1 : -1;
		}
		if (this.sum * delta < 0) this.sum = 0;
		this.sum += delta;
		if (!this.armed) this.armed = this.flickedAgain(now);
		if (!this.armed || Math.abs(this.sum) < WHEEL_TURN_PX) return 0;
		this.armed = false;
		this.turned = now;
		this.since = now;
		this.sum = 0;
		this.peak = 0;
		this.fadedAt = 0;
		return delta > 0 ? 1 : -1;
	}

	private waitForStop(): void {
		window.clearTimeout(this.timer);
		const due = performance.now() + WHEEL_IDLE_MS;
		this.timer = window.setTimeout(() => {
			if (performance.now() - due > LATE_MS) {
				this.waitForStop();
				return;
			}
			this.armed = true;
			this.sum = 0;
		}, WHEEL_IDLE_MS);
	}

	private flickedAgain(now: number): boolean {
		if (now - this.since < SPEED_MS) return false;
		const speed = this.sum / (now - this.since);
		const size = Math.abs(speed);
		const faded = this.fadedAt > 0 && now - this.fadedAt > FADED_MS;
		// Momentum never changes direction by itself.
		if (speed * this.peak < 0 || (faded && size > this.low * 3 + FLICK_PX_PER_MS)) return true;
		if (size > Math.abs(this.peak)) this.peak = speed;
		if (size > Math.abs(this.peak) * FADED_SHARE) {
			this.fadedAt = 0;
		} else if (this.fadedAt) {
			this.low = Math.min(this.low, size);
		} else {
			this.fadedAt = now;
			this.low = size;
		}
		this.since = now;
		this.sum = 0;
		return false;
	}
}

/** macOS reports a slow mouse notch as this odd distance and a fast one as a multiple of
 *  it, where a trackpad reports whole pixels. */
const MAC_NOTCH_PX = 4.000244140625;

/** Elsewhere Chromium still gives a mouse wheel in whole steps of 120. */
function isNotch(e: WheelEvent, sideways: boolean, delta: number): boolean {
	if (Platform.isMacOS) {
		const notches = delta / MAC_NOTCH_PX;
		return Math.abs(delta - Math.round(delta)) > 1e-5 && Math.abs(notches - Math.round(notches)) < 1e-4;
	}
	const legacy = e as WheelEvent & { wheelDeltaX?: number; wheelDeltaY?: number };
	const steps = (sideways ? legacy.wheelDeltaX : legacy.wheelDeltaY) ?? 0;
	return steps !== 0 && steps % 120 === 0;
}
