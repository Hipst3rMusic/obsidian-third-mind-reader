import { OPENING_CLASS } from "./capital-selection";
import WORKER_SOURCE from "initials-worker";

export type CapitalTheme = "light" | "dark";
export type CapitalMode = "3c" | "theme";
export type CapitalLayout = "ornate" | "classic" | "off";

export interface CapitalStyle {
	id: number;
	font: string;
	params: Readonly<Record<string, unknown>>;
	tokens: Readonly<Record<CapitalTheme, readonly string[]>>;
	hex: Readonly<Record<CapitalTheme, readonly string[]>>;
	grow?: boolean;
}

export const CAPITAL_CLASS = "tmr-capital";
export const HAS_CAPITAL_CLASS = "tmr-has-capital";

const CAPITALS = new Set(Array.from("ABCDEFGHIJKLMNOPQRSTUVWXYZÀÁÂÃÄÅÆÇÈÉÊËÌÍÎÏÐÑÒÓÔÕÖØÙÚÛÜÝÞĨĴŁŃŒŔŖŘ"));
const FIRST_LETTER = new RegExp("^\\s*(\\p{L})", "u");
const OPENING = new RegExp("^(\\s*)([\\p{P}\\s]*\\p{L}\\p{M}*)", "u");
const PAPER_3C: Record<CapitalTheme, string> = { light: "#F1EFF0", dark: "#1F1F1F" };
const QUALITY = 0.6;
const BUDGET = 8000;
const CACHE_LIMIT = 48;
const CACHE_VERSION = 1;
const STORED_LIMIT = 800;
const STORE = "stills";
const DAY_MS = 86_400_000;
const MAX_TRIES = 2;
const MAX_FAILURES = 3;
const IDLE_MS = 60_000;

const FRAMES = 25;

const MIN_THEME_CHROMA = 0.02;

const TOKEN_VARS: Record<string, string> = {
	"Dawn": "--color-cyan",
	"Dusk": "--color-green",
	"Learn": "--color-blue",
	"Look": "--color-yellow",
	"Oh Dear": "--color-red",
	"HipAgni": "--color-red",
	"HipFemme": "--color-pink",
};

export function capitalLetter(text: string): string | null {
	const match = FIRST_LETTER.exec(text);
	if (!match) return null;
	const letter = match[1].toLocaleUpperCase().normalize("NFC");
	return CAPITALS.has(letter) ? letter : null;
}

let shared: CapitalRenderer | null = null;

export function capitalRenderer(): CapitalRenderer {
	shared ??= new CapitalRenderer();
	return shared;
}

export function disposeCapitals(): void {
	shared?.dispose();
	shared = null;
}

export function addCapitalFloat(p: HTMLElement): boolean {
	if (!capitalRenderer().available) return false;
	if (p.querySelector(`:scope > .${CAPITAL_CLASS}`)) return true;
	const letter = capitalLetter(p.textContent ?? "");
	if (!letter) return false;
	const span = createSpan({ cls: CAPITAL_CLASS, attr: { "aria-hidden": "true", "data-letter": letter } });
	p.prepend(span);
	p.addClass(HAS_CAPITAL_CLASS);
	return true;
}

/** Puts the paragraph's opening letter, and any quote mark before it, in an element.
 *  WebKit loses count of the characters after a `::first-letter`, so selections go astray. */
export function wrapOpening(p: HTMLElement): void {
	const walker = document.createTreeWalker(p, NodeFilter.SHOW_TEXT);
	let text = walker.nextNode() as Text | null;
	while (text && !text.data.trim()) text = walker.nextNode() as Text | null;
	const match = OPENING.exec(text?.data ?? "");
	if (!text || !match) return;
	const letter = text.splitText(match[1].length);
	letter.splitText(match[2].length);
	const span = createSpan({ cls: OPENING_CLASS });
	letter.replaceWith(span);
	span.append(letter);
	if (!text.data) text.remove();
}

export function stripCapitals(root: HTMLElement): void {
	for (const span of Array.from(root.querySelectorAll<HTMLElement>(`.${CAPITAL_CLASS}`))) removeCapitalFloat(span);
}

function removeCapitalFloat(span: HTMLElement): void {
	span.parentElement?.removeClass(HAS_CAPITAL_CLASS);
	span.remove();
}

type Rgb = [number, number, number];

let colorCtx: CanvasRenderingContext2D | null = null;

function parseColor(value: string): Rgb | null {
	if (!value) return null;
	colorCtx ??= createEl("canvas").getContext("2d");
	if (!colorCtx) return null;
	colorCtx.fillStyle = "#000000";
	colorCtx.fillStyle = value;
	const out = String(colorCtx.fillStyle);
	if (out.startsWith("#") && out.length === 7) {
		const n = parseInt(out.slice(1), 16);
		return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
	}
	const rgb = /rgba?\(([\d.]+),\s*([\d.]+),\s*([\d.]+)/.exec(out);
	return rgb ? [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])] : null;
}

function hex([r, g, b]: Rgb): string {
	return "#" + [r, g, b].map((v) => Math.round(v).toString(16).padStart(2, "0")).join("");
}

function toLinear(v: number): number {
	const c = v / 255;
	return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

function fromLinear(v: number): number {
	const c = Math.min(1, Math.max(0, v));
	return 255 * (c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(c, 1 / 2.4) - 0.055);
}

function luminance([r, g, b]: Rgb): number {
	return 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b);
}

function contrast(a: Rgb, b: Rgb): number {
	const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
	return (hi + 0.05) / (lo + 0.05);
}

type Lch = [number, number, number];

function toLch([r, g, b]: Rgb): Lch {
	const [lr, lg, lb] = [toLinear(r), toLinear(g), toLinear(b)];
	const l = Math.cbrt(0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb);
	const m = Math.cbrt(0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb);
	const s = Math.cbrt(0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb);
	const a = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
	const bb = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
	return [0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s, Math.hypot(a, bb), Math.atan2(bb, a)];
}

function fromLch([L, C, h]: Lch): Rgb | null {
	const a = C * Math.cos(h);
	const b = C * Math.sin(h);
	const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
	const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
	const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
	const lin = [
		4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
		-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
		-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
	];
	if (lin.some((v) => v < -1e-4 || v > 1 + 1e-4)) return null;
	return [fromLinear(lin[0]), fromLinear(lin[1]), fromLinear(lin[2])];
}

function inGamut([L, C, h]: Lch): Rgb {
	const lightness = Math.min(1, Math.max(0, L));
	for (let c = C; c > 0; c -= 0.004) {
		const rgb = fromLch([lightness, c, h]);
		if (rgb) return rgb;
	}
	return fromLch([lightness, 0, 0]) ?? [0, 0, 0];
}

export interface CapitalPalette {
	paper: string;
	inks: [string, string, string];
}

export function capitalPalette(style: CapitalStyle, theme: CapitalTheme, mode: CapitalMode, el: HTMLElement): CapitalPalette {
	const fallback = style.hex[theme];
	if (mode === "3c") return { paper: PAPER_3C[theme], inks: [fallback[0], fallback[1], fallback[2]] };
	const css = getComputedStyle(el);
	const read = (name: string) => parseColor(css.getPropertyValue(name).trim());
	const paper3c = parseColor(PAPER_3C[theme]) ?? [255, 255, 255];
	const paper = read("--background-primary") ?? paper3c;
	const shift = toLch(paper)[0] - toLch(paper3c)[0];
	const away = luminance(paper) > 0.5 ? -0.02 : 0.02;
	const inks = style.tokens[theme].map((token, i): string => {
		const ref = parseColor(fallback[i]);
		if (!ref) return fallback[i];
		const [L, C, h] = toLch(ref);
		const variable = TOKEN_VARS[/^(.*?)(?:\s+\d{3})?$/.exec(token)?.[1] ?? token];
		const tone = variable ? read(variable) : null;
		const themed = tone ? toLch(tone) : null;
		const hue = themed && themed[1] >= MIN_THEME_CHROMA ? themed[2] : h;
		const floor = Math.min(3, contrast(ref, paper3c));
		let lightness = L + shift;
		let ink = inGamut([lightness, C, hue]);
		while (contrast(ink, paper) < floor && lightness >= 0 && lightness <= 1) {
			lightness += away;
			ink = inGamut([lightness, C, hue]);
		}
		return hex(ink);
	});
	return { paper: hex(paper), inks: [inks[0], inks[1], inks[2]] };
}

export interface CapitalRequest {
	style: CapitalStyle;
	letter: string;
	palette: CapitalPalette;
	size: number;
	time?: number;
}

interface Job {
	id: number;
	key: string;
	request: CapitalRequest;
	tries: number;
	resolve: (bitmap: ImageBitmap | null) => void;
}

interface WorkerReply {
	id: number;
	bitmap?: ImageBitmap;
	error?: string;
	lost?: boolean;
}

export class CapitalRenderer {
	private worker: Worker | null = null;
	private url: string | null = null;
	private queue: Job[] = [];
	private current: Job | null = null;
	private nextId = 1;
	private failures = 0;
	private disposed = false;
	private idleTimer: number | null = null;
	private cache = new Map<string, ImageBitmap>();
	private pending = new Map<string, Promise<ImageBitmap | null>>();

	static supported(): boolean {
		return typeof Worker !== "undefined" && typeof OffscreenCanvas !== "undefined" && typeof Blob !== "undefined";
	}

	get available(): boolean {
		return !this.disposed && this.failures < MAX_FAILURES && CapitalRenderer.supported();
	}

	render(request: CapitalRequest): Promise<ImageBitmap | null> {
		const key = requestKey(request);
		const hit = this.cache.get(key);
		if (hit) {
			this.cache.delete(key);
			this.cache.set(key, hit);
			return Promise.resolve(hit);
		}
		const pending = this.pending.get(key);
		if (pending) return pending;
		const load = this.load(key, request).finally(() => this.pending.delete(key));
		this.pending.set(key, load);
		return load;
	}

	private async load(key: string, request: CapitalRequest): Promise<ImageBitmap | null> {
		const stored = await readStill(key);
		if (this.disposed) {
			stored?.close();
			return null;
		}
		if (stored) {
			this.remember(key, stored);
			return stored;
		}
		if (!this.available) return null;
		const bitmap = await new Promise<ImageBitmap | null>((resolve) => {
			this.queue.push({ id: this.nextId++, key, request, tries: 0, resolve });
			this.pump();
		});
		if (bitmap) void writeStill(key, bitmap);
		return bitmap;
	}

	dispose(): void {
		this.disposed = true;
		this.stopWorker();
		for (const job of [...this.queue, ...(this.current ? [this.current] : [])]) job.resolve(null);
		this.queue = [];
		this.current = null;
		this.pending.clear();
		this.forget();
	}

	forget(): void {
		for (const bitmap of this.cache.values()) bitmap.close();
		this.cache.clear();
	}

	private pump(): void {
		if (this.current || this.disposed) return;
		const job = this.queue.shift();
		if (!job) {
			this.armIdle();
			return;
		}
		this.clearIdle();
		this.current = job;
		const { style, letter, palette, size } = job.request;
		try {
			this.ensureWorker().postMessage({
				id: job.id,
				params: style.params,
				text: letter,
				font: style.font,
				paper: palette.paper,
				inks: palette.inks,
				size,
				time: job.request.time ?? null,
				quality: QUALITY,
				budget: BUDGET,
			});
		} catch {
			this.failures = MAX_FAILURES;
			this.finish(job, null);
		}
	}

	private ensureWorker(): Worker {
		if (this.worker) return this.worker;
		this.url = URL.createObjectURL(new Blob([WORKER_SOURCE], { type: "text/javascript" }));
		const worker = new Worker(this.url);
		worker.onmessage = (e: MessageEvent<WorkerReply>) => this.onReply(e.data);
		worker.onerror = () => {
			this.failures++;
			this.stopWorker();
			if (this.current) this.retry(this.current);
		};
		this.worker = worker;
		return worker;
	}

	private armIdle(): void {
		if (!this.worker || this.idleTimer !== null) return;
		this.idleTimer = window.setTimeout(() => {
			this.idleTimer = null;
			if (!this.current && this.queue.length === 0) this.stopWorker();
		}, IDLE_MS);
	}

	private clearIdle(): void {
		if (this.idleTimer === null) return;
		window.clearTimeout(this.idleTimer);
		this.idleTimer = null;
	}

	private stopWorker(): void {
		this.clearIdle();
		this.worker?.terminate();
		this.worker = null;
		if (this.url) URL.revokeObjectURL(this.url);
		this.url = null;
	}

	private onReply(reply: WorkerReply): void {
		const job = this.current;
		if (!job || job.id !== reply.id) return;
		if (reply.bitmap) {
			this.remember(job.key, reply.bitmap);
			this.finish(job, reply.bitmap);
			return;
		}
		this.failures++;
		if (reply.lost) this.stopWorker();
		this.retry(job);
	}

	private retry(job: Job): void {
		if (job.tries + 1 < MAX_TRIES && this.available) {
			this.current = null;
			this.queue.unshift({ ...job, tries: job.tries + 1 });
			this.pump();
			return;
		}
		this.finish(job, null);
	}

	private finish(job: Job, bitmap: ImageBitmap | null): void {
		if (this.current === job) this.current = null;
		job.resolve(bitmap);
		this.pump();
	}

	private remember(key: string, bitmap: ImageBitmap): void {
		this.cache.set(key, bitmap);
		while (this.cache.size > CACHE_LIMIT) {
			const oldest = this.cache.keys().next().value;
			if (oldest === undefined) break;
			this.cache.get(oldest)?.close();
			this.cache.delete(oldest);
		}
	}
}

const styleHashes = new WeakMap<CapitalStyle, string>();

function hashText(text: string): string {
	let h = 0x811c9dc5;
	for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
	return (h >>> 0).toString(36);
}

function styleHash(style: CapitalStyle): string {
	let h = styleHashes.get(style);
	if (!h) {
		h = hashText(style.font + JSON.stringify(style.params));
		styleHashes.set(style, h);
	}
	return h;
}

function requestKey({ style, letter, palette, size, time }: CapitalRequest): string {
	return [CACHE_VERSION, style.id, styleHash(style), letter, palette.paper, ...palette.inks, size, time ?? ""].join("|");
}

interface StoredStill {
	blob: Blob;
	at: number;
}

let stillsDb: Promise<IDBDatabase | null> | null = null;
let writesSincePrune = 0;

function openStills(): Promise<IDBDatabase | null> {
	stillsDb ??= new Promise((resolve) => {
		try {
			const req = indexedDB.open("tmr-capitals", 1);
			req.onupgradeneeded = () => req.result.createObjectStore(STORE).createIndex("at", "at");
			req.onsuccess = () => resolve(req.result);
			req.onerror = () => resolve(null);
		} catch {
			resolve(null);
		}
	});
	return stillsDb;
}

function settle<T>(req: IDBRequest<T>): Promise<T | null> {
	return new Promise((resolve) => {
		req.onsuccess = () => resolve(req.result);
		req.onerror = () => resolve(null);
	});
}

async function readStill(key: string): Promise<ImageBitmap | null> {
	try {
		const db = await openStills();
		if (!db) return null;
		const record = await settle(db.transaction(STORE).objectStore(STORE).get(key) as IDBRequest<StoredStill | undefined>);
		if (!record) return null;
		if (Date.now() - record.at > DAY_MS) db.transaction(STORE, "readwrite").objectStore(STORE).put({ ...record, at: Date.now() }, key);
		return await createImageBitmap(record.blob);
	} catch {
		return null;
	}
}

async function writeStill(key: string, bitmap: ImageBitmap): Promise<void> {
	try {
		const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
		canvas.getContext("2d")?.drawImage(bitmap, 0, 0);
		const blob = await canvas.convertToBlob({ type: "image/webp", quality: 0.92 });
		const db = await openStills();
		if (!db) return;
		await settle(db.transaction(STORE, "readwrite").objectStore(STORE).put({ blob, at: Date.now() } satisfies StoredStill, key));
		if (++writesSincePrune >= 32) {
			writesSincePrune = 0;
			await pruneStills(db);
		}
	} catch {
		return;
	}
}

async function pruneStills(db: IDBDatabase): Promise<void> {
	const store = db.transaction(STORE, "readwrite").objectStore(STORE);
	let excess = (await settle(store.count())) ?? 0;
	excess -= STORED_LIMIT;
	if (excess <= 0) return;
	const cursor = store.index("at").openCursor();
	cursor.onsuccess = () => {
		const c = cursor.result;
		if (!c || excess-- <= 0) return;
		c.delete();
		c.continue();
	};
}

export interface CapitalPaintContext {
	renderer: CapitalRenderer;
	styleFor: (span: HTMLElement) => CapitalStyle | null;
	theme: CapitalTheme;
	mode: CapitalMode;
	still?: boolean;
}

export async function paintCapitals(root: HTMLElement, ctx: CapitalPaintContext): Promise<void> {
	const spans = Array.from(root.querySelectorAll<HTMLElement>(`.${CAPITAL_CLASS}`));
	if (!spans.length) return;
	const palettes = new Map<CapitalStyle, CapitalPalette>();
	await Promise.all(spans.map((span) => paintSpan(span, ctx, palettes)));
}

async function paintSpan(span: HTMLElement, ctx: CapitalPaintContext, palettes: Map<CapitalStyle, CapitalPalette>): Promise<void> {
	const letter = span.dataset.letter;
	const css = span.offsetWidth;
	const style = ctx.styleFor(span);
	if (!letter || !css || !style) return;
	let palette = palettes.get(style);
	if (!palette) {
		palette = capitalPalette(style, ctx.theme, ctx.mode, span);
		palettes.set(style, palette);
	}
	const dpr = Math.min(3, span.win.devicePixelRatio || 1);
	const size = Math.ceil((css * dpr) / 16) * 16;
	const request: CapitalRequest = { style, letter, palette, size };
	const key = requestKey(request);
	contexts.set(span, ctx);
	if (span.dataset.painted === key) return;
	const bitmap = await ctx.renderer.render(request);
	if (!span.isConnected) return;
	if (!bitmap) {
		if (!ctx.renderer.available) removeCapitalFloat(span);
		return;
	}
	let canvas = span.querySelector("canvas");
	if (!canvas) {
		canvas = span.createEl("canvas");
		canvas.addEventListener("contextrestored", () => {
			delete span.dataset.painted;
			void paintSpan(span, ctx, new Map());
		});
	}
	canvas.width = bitmap.width;
	canvas.height = bitmap.height;
	const g = canvas.getContext("2d");
	if (!g) return;
	growths.delete(span);
	g.clearRect(0, 0, canvas.width, canvas.height);
	g.drawImage(bitmap, 0, 0);
	if (isBlank(canvas)) {
		recoverBlank(span);
		return;
	}
	recovering.delete(span);
	const still = createImageBitmap(canvas);
	void still.then((b) => {
		if (span.dataset.painted === key) stills.set(span, b);
	}, () => undefined);
	const first = !span.hasClass("is-painted");
	span.dataset.painted = key;
	baked.delete(span);
	if (style.grow && !ctx.still) {
		const sprite = await bakeFrames(ctx.renderer, request, size);
		const shot = await still.catch(() => null);
		if (span.dataset.painted !== key || !span.isConnected) return;
		if (sprite && shot) baked.set(span, { ...sprite, still: shot });
	}
	span.addClass("is-painted");
	if (!first) return;
	if (inView.has(span)) growCapital(span);
	else rewindCapital(span);
}

interface Baked {
	sprite: ImageBitmap;
	size: number;
	still: ImageBitmap;
}

const contexts = new WeakMap<HTMLElement, CapitalPaintContext>();
const recovering = new WeakSet<HTMLElement>();

function isBlank(canvas: HTMLCanvasElement): boolean {
	const g = canvas.getContext("2d");
	if (!g || !canvas.width || !canvas.height) return false;
	const data = g.getImageData(0, 0, canvas.width, canvas.height).data;
	for (let i = 3; i < data.length; i += 4) if (data[i]) return false;
	return true;
}

/** A GPU reset (sleep, graphics switch) leaves held ImageBitmaps drawing transparent without
 *  throwing; every cap has ink, so a blank draw means the held copies are dead. */
function recoverBlank(span: HTMLElement): void {
	const ctx = contexts.get(span);
	if (!ctx || recovering.has(span)) return;
	recovering.add(span);
	ctx.renderer.forget();
	baked.delete(span);
	stills.delete(span);
	delete span.dataset.painted;
	void paintSpan(span, ctx, new Map());
}

function checkCapital(span: HTMLElement): void {
	const canvas = span.querySelector("canvas");
	if (canvas && span.isConnected && isBlank(canvas)) recoverBlank(span);
}

const baked = new WeakMap<HTMLElement, Baked>();
/** Canvas backing stores can be dropped by the browser without a context-loss event; these copies redraw them. */
const stills = new WeakMap<HTMLElement, ImageBitmap>();

/** Growth frames at the still's own size: frames scaled up from 1x render bolder strokes and jump at the swap. */
async function bakeFrames(renderer: CapitalRenderer, still: CapitalRequest, size: number): Promise<Omit<Baked, "still"> | null> {
	const sprite = createEl("canvas");
	sprite.width = size * (FRAMES - 1);
	sprite.height = size;
	const g = sprite.getContext("2d");
	if (!g) return null;
	const drawn = await Promise.all(Array.from({ length: FRAMES - 1 }, (_, k) =>
		renderer.render({ ...still, size, time: k / (FRAMES - 1) }).then((bitmap) => {
			if (bitmap) g.drawImage(bitmap, k * size, 0, size, size);
			return !!bitmap;
		})));
	if (!drawn.every(Boolean)) return null;
	try {
		return { sprite: await createImageBitmap(sprite), size };
	} catch {
		return null;
	}
}

const inView = new WeakSet<HTMLElement>();
let frameRequest: number | null = null;
let lastFrameTime = 0;

function cssNumber(css: CSSStyleDeclaration, name: string, fallback: number): number {
	const value = parseFloat(css.getPropertyValue(name));
	return Number.isFinite(value) ? value : fallback;
}

/** As a chapter opens: growth for caps that grow, a fresh draw of the still for the rest. */
function growCapital(span: HTMLElement): void {
	if (!playGrowth(span)) drawStill(span);
}

function drawStill(span: HTMLElement): void {
	const still = stills.get(span);
	const canvas = span.querySelector("canvas");
	const g = canvas?.getContext("2d");
	if (!still || !canvas || !g || growths.has(span)) return;
	g.clearRect(0, 0, canvas.width, canvas.height);
	g.drawImage(still, 0, 0, canvas.width, canvas.height);
	checkCapital(span);
}

function reducedMotion(span: HTMLElement): boolean {
	return span.win.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function playGrowth(span: HTMLElement): boolean {
	if (!span.hasClass("is-painted") || reducedMotion(span)) return false;
	const sprite = baked.get(span);
	if (!sprite) return false;
	const growth = { t: 0, duration: cssNumber(getComputedStyle(span), "--capital-grow", 1600), sprite };
	growths.set(span, growth);
	drawGrowth(span, growth);
	wakeFrames();
	return true;
}

function rewindCapital(span: HTMLElement): void {
	const sprite = baked.get(span);
	if (!sprite || reducedMotion(span)) return;
	growths.delete(span);
	drawGrowth(span, { t: 0, duration: 1, sprite });
}

interface Growth {
	t: number;
	duration: number;
	sprite: Baked;
}

const growths = new Map<HTMLElement, Growth>();

function wakeFrames(): void {
	if (frameRequest !== null) return;
	lastFrameTime = 0;
	frameRequest = window.requestAnimationFrame(stepFrames);
}

/** Crossfades between neighbouring frames on an ease-out clock, so growth settles rather than stops. */
function drawGrowth(span: HTMLElement, growth: Growth): boolean {
	const canvas = span.querySelector("canvas");
	const g = canvas?.getContext("2d");
	if (!canvas || !g) return true;
	const { sprite, size, still } = growth.sprite;
	const p = Math.min(1, growth.t / Math.max(growth.duration, 1));
	const x = (1 - (1 - p) * (1 - p)) * (FRAMES - 1);
	const i = Math.min(Math.floor(x), FRAMES - 1);
	const frame = (k: number, alpha: number) => {
		g.globalAlpha = alpha;
		if (k >= FRAMES - 1) g.drawImage(still, 0, 0, canvas.width, canvas.height);
		else g.drawImage(sprite, k * size, 0, size, size, 0, 0, canvas.width, canvas.height);
	};
	const f = i < FRAMES - 1 ? x - i : 0;
	g.clearRect(0, 0, canvas.width, canvas.height);
	g.globalCompositeOperation = "lighter";
	frame(i, 1 - f);
	if (f > 0) frame(i + 1, f);
	g.globalCompositeOperation = "source-over";
	g.globalAlpha = 1;
	return p >= 1;
}

function stepFrames(now: number): void {
	const dt = lastFrameTime ? Math.min(now - lastFrameTime, 100) : 0;
	lastFrameTime = now;
	for (const [span, growth] of growths) {
		growth.t += dt;
		const done = drawGrowth(span, growth);
		if (!span.isConnected || done) growths.delete(span);
		if (done) checkCapital(span);
	}
	frameRequest = growths.size ? window.requestAnimationFrame(stepFrames) : null;
}

/** Grows each cap as its page comes into view, and rewinds it once fully off screen so it never shows grown on arrival. */
export class CapitalWatcher {
	private observer: IntersectionObserver;

	constructor(root: HTMLElement | null) {
		this.observer = new IntersectionObserver((entries) => {
			for (const entry of entries) {
				const span = entry.target as HTMLElement;
				if (!entry.isIntersecting) {
					inView.delete(span);
					rewindCapital(span);
				} else if (entry.intersectionRatio >= 0.6 && !inView.has(span)) {
					inView.add(span);
					growCapital(span);
				}
			}
		}, { root, threshold: [0, 0.6] });
	}

	watch(host: HTMLElement): void {
		for (const span of Array.from(host.querySelectorAll<HTMLElement>(`.${CAPITAL_CLASS}`))) this.observer.observe(span);
	}

	disconnect(): void {
		this.observer.disconnect();
	}
}
