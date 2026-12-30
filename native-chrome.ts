import { Platform, type Plugin } from "obsidian";
import { isTextInputFocused } from "./gloss";

const HIDDEN = "is-hidden-nav";
const KEYBOARD_SETTLE_MS = 400;
/** Obsidian's own cutoff: anything shorter is an accessory bar over a hardware keyboard. */
const KEYBOARD_MIN_PX = 100;

const holders = new Set<object>();
let ours = false;
let lifted = false;
let lowerTimer: number | null = null;
let sheetKeyboard = false;

/** Read live: Android drops the class when a foldable enters the tablet layout.
 *  `has-native-bar` is the vertical bar, which has no web equivalent to show. */
function hasNativeChrome(): boolean {
	const body = document.body;
	return Platform.isMobile && body.hasClass("has-native-chrome") && !body.hasClass("has-native-bar");
}

function sync(): void {
	if (lifted) return;
	const body = document.body;
	if (holders.size > 0 && hasNativeChrome()) {
		if (body.hasClass(HIDDEN)) return;
		body.addClass(HIDDEN);
		ours = true;
	} else if (ours) {
		body.removeClass(HIDDEN);
		ours = false;
	}
}

/** Obsidian's native controls stay hidden while anyone holds. */
export function holdNativeChrome(holder: object, hold: boolean): void {
	if (hold) holders.add(holder);
	else holders.delete(holder);
	sync();
}

/** Obsidian restores its controls and fades in the status bar on any window mousedown that
 *  finds the class, so it comes off for the dispatch. The native side only reads it 30ms later. */
function lift(): void {
	if (holders.size === 0 || lifted || !hasNativeChrome() || !document.body.hasClass(HIDDEN)) return;
	lifted = true;
	document.body.removeClass(HIDDEN);
	lowerTimer = window.setTimeout(lower, 0);
}

function lower(): void {
	if (lowerTimer !== null) window.clearTimeout(lowerTimer);
	lowerTimer = null;
	if (!lifted) return;
	lifted = false;
	sync();
}

/** Slides Obsidian's web navbar off-screen, for a view that hides it on scroll. */
export function setNavbarAway(away: boolean): void {
	document.body.toggleClass("tmr-nav-away", away);
}

/** The keyboard is up for a field in one of Obsidian's native sheets, which never takes
 *  focus in the page, so `document.activeElement` can't show it. */
export function sheetKeyboardUp(): boolean {
	return sheetKeyboard;
}

export interface NativeChromeHost {
	/** A view that brings its own controls is on screen, with no sidebar over it. */
	ownsScreen: () => boolean;
	/** A sidebar in its own web view is open over such a view. The hidden class can't reach the
	 *  sidebar's native buttons there, only the page's. */
	sidebarOverView: () => boolean;
	/** The view has just come back on screen. */
	onTake: () => void;
	onSheetKeyboard: (up: boolean) => void;
}

/** Hides Obsidian's native controls behind our views and shows its web navbar there instead. */
export function registerNativeChrome(plugin: Plugin, host: NativeChromeHost): void {
	const body = document.body;
	const { workspace } = plugin.app;
	let keyboardTimer: number | null = null;

	const update = (): void => {
		const take = hasNativeChrome() && host.ownsScreen();
		const had = body.hasClass("tmr-web-nav");
		if (take !== had) body.toggleClass("tmr-web-nav", take);
		holdNativeChrome(plugin, take || (hasNativeChrome() && host.sidebarOverView()));
		if (take && !had) host.onTake();
	};

	const setSheetKeyboard = (up: boolean): void => {
		if (keyboardTimer !== null) window.clearTimeout(keyboardTimer);
		keyboardTimer = null;
		if (up === sheetKeyboard) return;
		sheetKeyboard = up;
		body.toggleClass("tmr-sheet-keyboard", up);
		host.onSheetKeyboard(up);
	};

	plugin.registerDomEvent(window, "mousedown", lift, { capture: true });
	plugin.registerDomEvent(window, "mousedown", lower);

	const onShow = (e?: Event): void => {
		const height = (e as { keyboardHeight?: number } | undefined)?.keyboardHeight;
		if (height !== undefined && height <= KEYBOARD_MIN_PX) return;
		if (hasNativeChrome() && host.ownsScreen() && !isTextInputFocused()) setSheetKeyboard(true);
	};
	// Released once the page has grown back, or the book would repaginate into the short one.
	const onHide = (): void => {
		if (keyboardTimer !== null) window.clearTimeout(keyboardTimer);
		keyboardTimer = window.setTimeout(() => setSheetKeyboard(false), KEYBOARD_SETTLE_MS);
	};
	window.addEventListener("keyboardWillShow", onShow);
	window.addEventListener("keyboardWillHide", onHide);
	// The events aren't known to fire for a native sheet's own field; this variable shortens the page.
	const rootStyle = document.documentElement.style;
	let keyboardVar = 0;
	const keyboardObserver = new MutationObserver(() => {
		const height = parseFloat(rootStyle.getPropertyValue("--keyboard-height")) || 0;
		if (height === keyboardVar) return;
		keyboardVar = height;
		if (height > KEYBOARD_MIN_PX) onShow();
		else onHide();
	});
	keyboardObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["style"] });

	plugin.registerEvent(workspace.on("active-leaf-change", update));
	plugin.registerEvent(workspace.on("layout-change", update));
	// Closing a sidebar can fire no workspace event, and Obsidian can restore its controls at any time.
	const observer = new MutationObserver(update);
	observer.observe(body, { attributes: true, attributeFilter: ["class"] });
	observer.observe(workspace.containerEl, { attributes: true, attributeFilter: ["class"] });
	update();

	plugin.register(() => {
		observer.disconnect();
		keyboardObserver.disconnect();
		window.removeEventListener("keyboardWillShow", onShow);
		window.removeEventListener("keyboardWillHide", onHide);
		setSheetKeyboard(false);
		body.removeClass("tmr-web-nav");
		setNavbarAway(false);
		holders.clear();
		lower();
		sync();
	});
}
