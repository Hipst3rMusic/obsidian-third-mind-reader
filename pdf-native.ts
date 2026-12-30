import type { SavedHighlight } from "./gloss";
import { canvasMeasure, readPdfHighlights, sameHighlight, samePrefix, type ImportedHighlight, type PdfHighlightSource } from "./pdf-import";

interface ModifiedIds {
	ids: Set<string>;
	hash: string;
}

export interface HighlightedPdf extends PdfHighlightSource {
	annotationStorage?: { modifiedIds?: ModifiedIds };
}

/** Keeps pdf.js from drawing the file's own copy of a highlight that is also in the
 *  companion note. pdf.js skips any annotation listed in `annotationStorage.modifiedIds`
 *  (its own editor's channel), so this adds ids to that list; the file is never touched. */
export class ImportedHighlightHider {
	private hidden = new Map<number, Map<string, SavedHighlight>>();
	private natives = new Map<number, ImportedHighlight[]>();
	private run = 0;

	constructor(readonly pdf: HighlightedPdf, private redraw: (pages: number[]) => void) {}

	savedFor(id: string | undefined): SavedHighlight | undefined {
		if (!id) return undefined;
		for (const ids of this.hidden.values()) {
			const saved = ids.get(id);
			if (saved) return saved;
		}
		return undefined;
	}

	async sync(saved: SavedHighlight[], visiblePages: number[]): Promise<void> {
		if (!(this.pdf.annotationStorage?.modifiedIds?.ids instanceof Set)) return;
		const run = ++this.run;
		const byPage = new Map<number, SavedHighlight[]>();
		for (const h of saved) {
			if (h.pdfPage === undefined || !h.pdfSel) continue;
			byPage.set(h.pdfPage, [...(byPage.get(h.pdfPage) ?? []), h]);
		}
		const pages = new Set([...visiblePages, ...this.hidden.keys(), ...byPage.keys()]);
		for (const page of pages) {
			const entries = byPage.get(page) ?? [];
			const natives = entries.length > 0 ? await this.read(page) : [];
			if (run !== this.run) return;
			const ids = new Map<string, SavedHighlight>();
			for (const native of natives) {
				const match = entries.find((h) => h.pdfSel && sameHighlight(h.pdfSel, native.sel) && samePrefix(native.text, h.prefix));
				if (native.id && match) ids.set(native.id, match);
			}
			const before = this.hidden.get(page);
			const changed = ids.size !== (before?.size ?? 0) || [...ids.keys()].some((id) => !before?.has(id));
			if (ids.size > 0) this.hidden.set(page, ids);
			else this.hidden.delete(page);
			if (!changed) continue;
			this.publish();
			this.redraw([page]);
		}
	}

	release(): void {
		this.run++;
		const pages = [...this.hidden.keys()];
		this.hidden.clear();
		this.publish();
		if (pages.length > 0) this.redraw(pages);
	}

	private async read(page: number): Promise<ImportedHighlight[]> {
		const known = this.natives.get(page);
		if (known) return known;
		try {
			const { found } = await readPdfHighlights(this.pdf, canvasMeasure, { page });
			this.natives.set(page, found);
			return found;
		} catch (err) {
			console.error("[ThirdMindReader] PDF highlight read failed", err);
			return [];
		}
	}

	private publish(): void {
		const storage = this.pdf.annotationStorage;
		if (!storage) return;
		delete storage.modifiedIds;
		const ours = [...this.hidden.values()].flatMap((ids) => [...ids.keys()]);
		if (ours.length === 0) return;
		const native = Object.getPrototypeOf(storage) as object;
		Object.defineProperty(storage, "modifiedIds", {
			configurable: true,
			get: (): ModifiedIds => {
				const own = Reflect.get(native, "modifiedIds", storage) as ModifiedIds;
				return { ids: new Set([...own.ids, ...ours]), hash: [own.hash, ...ours].join(",") };
			},
		});
	}
}
