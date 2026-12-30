import JSZip from "jszip";

const XLINK_NS = "http://www.w3.org/1999/xlink";
const NOTES_DOC = "fb2-notes.xhtml";

interface Fb2Doc {
	href: string;
	title: string;
	nodes: Element[];
}

interface Fb2Image {
	href: string;
	mediaType: string;
	bytes: Uint8Array;
}

interface TocEntry {
	label: string;
	href: string;
	children: TocEntry[];
}

/** Translates an FB2 (or a zipped `.fbz`) into an in-memory EPUB archive, so the
 *  reader's EPUB path parses, renders, sanitises and anchors it unchanged. */
export async function fb2ToEpubZip(data: ArrayBuffer): Promise<JSZip> {
	const xml = parseFb2Xml(decodeFb2(await unwrapFbz(new Uint8Array(data))));
	return new Fb2Translator(xml).toZip();
}

async function unwrapFbz(bytes: Uint8Array): Promise<Uint8Array> {
	if (bytes[0] !== 0x50 || bytes[1] !== 0x4b) return bytes;
	const zip = await JSZip.loadAsync(bytes);
	const entry = Object.values(zip.files).find((f) => !f.dir && /\.fb2$/i.test(f.name));
	if (!entry) throw new Error("This archive doesn't contain an .fb2 file.");
	return entry.async("uint8array");
}

/** Many FB2 files in circulation are windows-1251, declared only in the XML header. */
function decodeFb2(bytes: Uint8Array): string {
	const head = new TextDecoder("latin1").decode(bytes.subarray(0, 256));
	const label = /^\s*<\?xml[^>]*\bencoding\s*=\s*["']([\w.:-]+)["']/i.exec(head)?.[1] ?? "utf-8";
	let decoder: TextDecoder;
	try {
		decoder = new TextDecoder(label);
	} catch {
		decoder = new TextDecoder("utf-8");
	}
	return decoder.decode(bytes);
}

function parseFb2Xml(text: string): Document {
	const doc = new DOMParser().parseFromString(text, "application/xml");
	if (doc.getElementsByTagName("parsererror").length || doc.documentElement?.localName !== "FictionBook") {
		throw new Error("This FB2 file couldn't be read: it isn't well-formed FictionBook XML.");
	}
	return doc;
}

const kids = (el: Element, name?: string): Element[] =>
	Array.from(el.children).filter((c) => !name || c.localName === name);
const kid = (el: Element | null | undefined, name: string): Element | null =>
	el ? kids(el, name)[0] ?? null : null;
const text = (el: Element | null | undefined): string =>
	(el?.textContent ?? "").replace(/\s+/g, " ").trim();
const linkOf = (el: Element): string =>
	el.getAttributeNS(XLINK_NS, "href")
	?? Array.from(el.attributes).find((a) => a.localName === "href")?.value
	?? "";

function escapeXml(s: string): string {
	return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" }[c]!));
}

const INLINE: Record<string, string> = {
	emphasis: "em", strong: "strong", strikethrough: "s", style: "span",
	code: "code", sub: "sub", sup: "sup",
};

class Fb2Translator {
	private out = document.implementation.createHTMLDocument("");
	private docs: Fb2Doc[] = [];
	private images = new Map<string, Fb2Image>();
	private docOfId = new Map<string, string>();
	private generatedIds = 0;

	constructor(private xml: Document) {}

	toZip(): JSZip {
		const root = this.xml.documentElement;
		const titleInfo = kid(kid(root, "description"), "title-info");
		const title = text(kid(titleInfo, "book-title")) || "Untitled";
		const author = authorName(kid(titleInfo, "author"));
		const lang = text(kid(titleInfo, "lang"));
		const coverImage = kid(kid(titleInfo, "coverpage"), "image");
		const coverId = coverImage ? linkOf(coverImage).replace(/^#/, "") : "";

		this.collectImages(root);
		const bodies = kids(root, "body");
		const main = bodies.find((b) => !b.getAttribute("name")) ?? bodies[0];
		const extra = bodies.filter((b) => b !== main);
		if (!main) throw new Error("This FB2 file has no body.");

		const toc = this.planMain(main);
		if (extra.length) {
			const nodes = extra.flatMap((b) => kids(b));
			this.docs.push({ href: NOTES_DOC, title: text(kid(extra[0], "title")) || "Notes", nodes });
			toc.push({ label: text(kid(extra[0], "title")) || "Notes", href: NOTES_DOC, children: [] });
		}
		for (const d of this.docs) this.indexIds(d);

		const zip = new JSZip();
		zip.file("mimetype", "application/epub+zip");
		zip.file("META-INF/container.xml",
			'<?xml version="1.0" encoding="UTF-8"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">'
			+ '<rootfiles><rootfile full-path="content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>');
		for (const d of this.docs) zip.file(d.href, this.renderDoc(d));
		for (const img of this.images.values()) zip.file(img.href, img.bytes);
		zip.file("nav.xhtml", renderNav(title, toc));
		zip.file("content.opf", this.renderOpf(title, author, lang, coverId));
		return zip;
	}

	private collectImages(root: Element): void {
		kids(root, "binary").forEach((bin, i) => {
			const id = bin.getAttribute("id");
			if (!id) return;
			const mediaType = bin.getAttribute("content-type") || "image/jpeg";
			const ext = mediaType.split("/")[1]?.replace(/[^a-z0-9]/gi, "") || "img";
			try {
				const raw = atob((bin.textContent ?? "").replace(/\s+/g, ""));
				const bytes = Uint8Array.from(raw, (c) => c.charCodeAt(0));
				this.images.set(id, { href: `images/img-${i}.${ext}`, mediaType, bytes });
			} catch {
				// A corrupt binary costs one picture, not the book.
			}
		});
	}

	/** Each top-level section becomes one spine document; anything before the
	 *  first section (the body's title block, epigraphs) gets a document of its own. */
	private planMain(body: Element): TocEntry[] {
		const toc: TocEntry[] = [];
		let lead: Element[] = [];
		for (const node of kids(body)) {
			if (node.localName !== "section") {
				lead.push(node);
				continue;
			}
			if (lead.length) {
				this.docs.push({ href: `fb2-${this.docs.length}.xhtml`, title: "", nodes: lead });
				lead = [];
			}
			const href = `fb2-${this.docs.length}.xhtml`;
			const label = text(kid(node, "title"));
			this.docs.push({ href, title: label, nodes: [node] });
			toc.push({ label: label || `Section ${toc.length + 1}`, href, children: this.nestedToc(node, href) });
		}
		if (lead.length) this.docs.push({ href: `fb2-${this.docs.length}.xhtml`, title: "", nodes: lead });
		return toc;
	}

	private nestedToc(section: Element, href: string): TocEntry[] {
		return kids(section, "section").flatMap((child) => {
			const label = text(kid(child, "title"));
			if (!label) return this.nestedToc(child, href);
			if (!child.getAttribute("id")) child.setAttribute("id", `tmr-fb2-${++this.generatedIds}`);
			return [{ label, href: `${href}#${child.getAttribute("id")}`, children: this.nestedToc(child, href) }];
		});
	}

	private indexIds(d: Fb2Doc): void {
		for (const node of d.nodes) {
			for (const el of [node, ...Array.from(node.querySelectorAll("[id]"))]) {
				const id = el.getAttribute("id");
				if (id && !this.docOfId.has(id)) this.docOfId.set(id, d.href);
			}
		}
	}

	private renderDoc(d: Fb2Doc): string {
		const body = this.out.createElement("body");
		for (const node of d.nodes) this.appendBlock(body, node, 0, d.href);
		return '<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE html>\n'
			+ `<html xmlns="http://www.w3.org/1999/xhtml"><head><meta charset="utf-8"/><title>${escapeXml(d.title)}</title></head>`
			+ `<body>${new XMLSerializer().serializeToString(body).replace(/^<body[^>]*>|<\/body>$/g, "")}</body></html>`;
	}

	private el(tag: string, src: Element | null, cls?: string): HTMLElement {
		const e = this.out.createElement(tag);
		const id = src?.getAttribute("id");
		if (id) e.id = id;
		if (cls) e.className = cls;
		return e;
	}

	private appendBlock(parent: Element, node: Element, depth: number, docHref: string): void {
		const add = (e: Element) => { parent.appendChild(e); return e; };
		switch (node.localName) {
			case "section": {
				const wrap = add(this.el("section", node));
				for (const c of kids(node)) this.appendBlock(wrap, c, depth + 1, docHref);
				return;
			}
			case "title": {
				const h = add(this.el(depth <= 1 ? "h1" : "h2", node));
				kids(node).forEach((line, i) => {
					if (i) h.appendChild(this.out.createElement("br"));
					this.appendInline(h, line, docHref);
				});
				if (!kids(node).length) h.textContent = text(node);
				return;
			}
			case "subtitle":
				this.appendInline(add(this.el("h3", node)), node, docHref);
				return;
			case "p":
				this.appendInline(add(this.el("p", node)), node, docHref);
				return;
			case "v":
				this.appendInline(add(this.el("p", node, "tmr-verse")), node, docHref);
				return;
			case "text-author":
				this.appendInline(add(this.el("p", node, "tmr-attribution")), node, docHref);
				return;
			case "empty-line":
				add(this.el("div", node, "tmr-fb2-gap")).appendChild(this.out.createElement("br"));
				return;
			case "epigraph":
			case "cite":
			case "annotation": {
				const q = add(this.el("blockquote", node));
				for (const c of kids(node)) this.appendBlock(q, c, depth, docHref);
				return;
			}
			case "poem":
			case "stanza": {
				const wrap = add(this.el("div", node, node.localName === "poem" ? "tmr-poem" : "tmr-stanza"));
				for (const c of kids(node)) this.appendBlock(wrap, c, depth + 1, docHref);
				return;
			}
			case "image": {
				const img = this.image(node);
				if (img) add(this.el("div", node)).appendChild(img);
				return;
			}
			case "table":
				add(this.table(node, docHref));
				return;
			default:
				if (node.children.length && kids(node).every((c) => !INLINE[c.localName] && c.localName !== "a")) {
					for (const c of kids(node)) this.appendBlock(parent, c, depth, docHref);
				} else if (text(node)) {
					this.appendInline(add(this.el("p", node)), node, docHref);
				}
		}
	}

	private appendInline(parent: Element, node: Element, docHref: string): void {
		for (const child of Array.from(node.childNodes)) {
			if (child.nodeType === Node.TEXT_NODE) {
				parent.appendChild(this.out.createTextNode(child.textContent ?? ""));
				continue;
			}
			if (!(child instanceof Element)) continue;
			const tag = INLINE[child.localName];
			if (tag) {
				this.appendInline(parent.appendChild(this.el(tag, child)), child, docHref);
			} else if (child.localName === "a") {
				const a = this.el("a", child);
				const href = this.resolveLink(linkOf(child), docHref);
				if (href) a.setAttribute("href", href);
				if (child.getAttribute("type") === "note") a.setAttribute("role", "doc-noteref");
				this.appendInline(parent.appendChild(a), child, docHref);
			} else if (child.localName === "image") {
				const img = this.image(child);
				if (img) parent.appendChild(img);
			} else {
				this.appendInline(parent, child, docHref);
			}
		}
	}

	private resolveLink(href: string, docHref: string): string | null {
		if (!href) return null;
		if (!href.startsWith("#")) return /^(https?|mailto):/i.test(href) ? href : null;
		const target = this.docOfId.get(href.slice(1));
		return !target || target === docHref ? href : `${target}${href}`;
	}

	private image(node: Element): HTMLImageElement | null {
		const img = this.images.get(linkOf(node).replace(/^#/, ""));
		if (!img) return null;
		const e = this.out.createElement("img");
		e.setAttribute("src", img.href);
		e.setAttribute("alt", node.getAttribute("alt") ?? "");
		return e;
	}

	private table(node: Element, docHref: string): HTMLElement {
		const table = this.el("table", node);
		for (const row of kids(node, "tr")) {
			const tr = table.appendChild(this.el("tr", row));
			for (const cell of kids(row).filter((c) => c.localName === "td" || c.localName === "th")) {
				const td = tr.appendChild(this.el(cell.localName, cell));
				for (const attr of ["colspan", "rowspan"]) {
					const v = cell.getAttribute(attr);
					if (v && /^\d+$/.test(v)) td.setAttribute(attr, v);
				}
				this.appendInline(td, cell, docHref);
			}
		}
		return table;
	}

	private renderOpf(title: string, author: string, lang: string, coverId: string): string {
		const items: string[] = ['<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>'];
		this.docs.forEach((d, i) => items.push(`<item id="doc${i}" href="${escapeXml(d.href)}" media-type="application/xhtml+xml"/>`));
		for (const [id, img] of this.images) {
			const cover = id === coverId ? ' properties="cover-image"' : "";
			items.push(`<item id="${escapeXml(img.href.replace(/\W/g, "_"))}" href="${escapeXml(img.href)}" media-type="${escapeXml(img.mediaType)}"${cover}/>`);
		}
		const spine = this.docs.map((_, i) => `<itemref idref="doc${i}"/>`).join("");
		return '<?xml version="1.0" encoding="UTF-8"?>'
			+ '<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid">'
			+ '<metadata xmlns:dc="http://purl.org/dc/elements/1.1/">'
			+ `<dc:identifier id="uid">fb2:${escapeXml(title)}</dc:identifier><dc:title>${escapeXml(title)}</dc:title>`
			+ (author ? `<dc:creator>${escapeXml(author)}</dc:creator>` : "")
			+ (lang ? `<dc:language>${escapeXml(lang)}</dc:language>` : "")
			+ `</metadata><manifest>${items.join("")}</manifest><spine>${spine}</spine></package>`;
	}
}

function authorName(author: Element | null): string {
	if (!author) return "";
	const parts = ["first-name", "middle-name", "last-name"].map((n) => text(kid(author, n))).filter(Boolean);
	return parts.length ? parts.join(" ") : text(kid(author, "nickname"));
}

function renderNav(title: string, toc: TocEntry[]): string {
	const list = (entries: TocEntry[]): string => `<ol>${entries.map((e) =>
		`<li><a href="${escapeXml(e.href)}">${escapeXml(e.label)}</a>${e.children.length ? list(e.children) : ""}</li>`).join("")}</ol>`;
	return '<?xml version="1.0" encoding="UTF-8"?>'
		+ '<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">'
		+ `<head><title>${escapeXml(title)}</title></head><body><nav epub:type="toc">${list(toc)}</nav></body></html>`;
}
