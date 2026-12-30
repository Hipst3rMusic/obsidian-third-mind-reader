import { TFile, TFolder, type TAbstractFile, type Vault, normalizePath } from "obsidian";
import { packEpubFolder, READER_EXTENSIONS, type EpubPackFs } from "./epub";
import { annotationsFolderPath, libraryRootPath, sanitizeFileName } from "./library-scan";

export const IMPORT_EXTENSIONS = [...READER_EXTENSIONS, "pdf"];
/** Where books with no subfolder of their own land, inside the Library. */
const DEFAULT_FOLDER = "Imported";

export interface ImportEntry {
	/** The book as it appears in `webkitRelativePath`, e.g. `Books/Zen.epub`. */
	root: string;
	name: string;
	finalName: string;
	extension: string;
	/** Library subfolder the book keeps; "" when it had none. */
	folder: string;
	/** An unzipped epub (the Apple Books shape), packed on import. */
	exploded: boolean;
	checked: boolean;
	files: Map<string, File>;
}

export interface FoundBooks {
	entries: ImportEntry[];
	/** Folders with a `mimetype` file that isn't an epub's. */
	notEpubs: string[];
	/** Books picked from inside the Library itself. */
	inLibrary: number;
}

export interface ImportOutcome {
	imported: ImportEntry[];
	alreadyThere: number;
	failed: { name: string; message: string }[];
}

const relPath = (file: File): string => file.webkitRelativePath || file.name;
const parentOf = (path: string): string => path.slice(0, Math.max(0, path.lastIndexOf("/")));
const baseName = (path: string): string => path.slice(path.lastIndexOf("/") + 1);

/** Sort a picked selection into books: ordinary book files, plus any folder
 *  holding an epub's `mimetype` file, which claims everything inside it. */
export async function findBooks(picked: File[], vaultPathOf: (file: File) => string | null): Promise<FoundBooks> {
	const visible = picked.filter((file) => !relPath(file).split("/").slice(1).some((part) => part.startsWith(".")));

	const notEpubs: string[] = [];
	const exploded = new Map<string, Map<string, File>>();
	for (const file of visible) {
		if (file.name !== "mimetype" || !file.webkitRelativePath) continue;
		const root = parentOf(relPath(file));
		if ((await file.text()).trim() === "application/epub+zip") exploded.set(root, new Map());
		else notEpubs.push(baseName(root));
	}

	const entries: ImportEntry[] = [];
	let inLibrary = 0;
	const libraryPrefix = `${libraryRootPath()}/`;
	for (const file of visible) {
		const rel = relPath(file);
		let owner = parentOf(rel);
		while (owner && !exploded.has(owner)) owner = parentOf(owner);
		const claimed = exploded.get(owner);
		if (claimed) {
			claimed.set(rel, file);
			continue;
		}
		const extension = /\.([^.]+)$/.exec(file.name)?.[1].toLowerCase() ?? "";
		if (!IMPORT_EXTENSIONS.includes(extension)) continue;
		if (vaultPathOf(file)?.startsWith(libraryPrefix)) {
			inLibrary++;
			continue;
		}
		entries.push(makeEntry(rel, extension, false, new Map([[rel, file]])));
	}
	for (const [root, files] of exploded) entries.push(makeEntry(root, "epub", true, files));

	entries.sort((a, b) => a.folder.localeCompare(b.folder) || a.name.localeCompare(b.name));
	return { entries, notEpubs, inLibrary };
}

function makeEntry(root: string, extension: string, exploded: boolean, files: Map<string, File>): ImportEntry {
	const name = baseName(root);
	const stem = name.replace(exploded ? /\.(epub|book)$/i : /\.[^.]+$/, "").trim();
	return { root, name, finalName: stem || name, extension, folder: subfolderOf(parentOf(root)), exploded, checked: true, files };
}

/** The picked folder is dropped, so its subfolders become the collections.
 *  Zotero keeps each attachment in `storage/<8-character key>/`; those are dropped too. */
function subfolderOf(dir: string): string {
	const parts = dir.split("/").filter(Boolean);
	if (parts[parts.length - 2] === "storage" && /^[A-Z0-9]{8}$/.test(parts[parts.length - 1])) parts.splice(-2);
	return parts.slice(1).map(sanitizeFileName).join("/");
}

export async function importBooks(vault: Vault, entries: ImportEntry[]): Promise<ImportOutcome> {
	const outcome: ImportOutcome = { imported: [], alreadyThere: 0, failed: [] };
	for (const entry of entries) {
		const safe = sanitizeFileName(entry.finalName || entry.name);
		try {
			const folder = await ensureFolder(vault, destinationOf(entry));
			const path = freePath(folder, safe, entry);
			if (path === null) {
				outcome.alreadyThere++;
				continue;
			}
			await vault.createBinary(path, await readBook(entry));
			outcome.imported.push(entry);
		} catch (e) {
			outcome.failed.push({ name: safe, message: (e as Error).message?.slice(0, 120) || "unknown error" });
		}
	}
	return outcome;
}

/** The Library never lists books inside the annotations folder, so a source
 *  subfolder of the same name can't be used. */
function destinationOf(entry: ImportEntry): string {
	const root = libraryRootPath();
	const wanted = normalizePath(`${root}/${entry.folder || DEFAULT_FOLDER}`);
	const annotations = nameKey(annotationsFolderPath());
	const hidden = nameKey(`${wanted}/`).startsWith(`${annotations}/`) && !nameKey(`${root}/`).startsWith(`${annotations}/`);
	return hidden ? normalizePath(`${root}/${DEFAULT_FOLDER}`) : wanted;
}

/** macOS and Windows treat names differing only in case as the same file. */
const nameKey = (name: string): string => name.normalize().toLowerCase();

function childNamed(folder: TFolder, name: string): TAbstractFile | undefined {
	return folder.children.find((child) => nameKey(child.name) === nameKey(name));
}

async function ensureFolder(vault: Vault, path: string): Promise<TFolder> {
	let folder = vault.getRoot();
	for (const part of path.split("/")) {
		const existing = childNamed(folder, part);
		if (existing && !(existing instanceof TFolder)) throw new Error(`a file named "${part}" is in the way`);
		folder = existing ?? await vault.createFolder(folder.isRoot() ? part : `${folder.path}/${part}`);
	}
	return folder;
}

/** Null when this same file is already there, so a folder can be imported again
 *  after adding to it. A different book of the same name gets a number. */
function freePath(folder: TFolder, name: string, entry: ImportEntry): string | null {
	for (let n = 1; ; n++) {
		const fileName = `${name}${n === 1 ? "" : ` ${n}`}.${entry.extension}`;
		const existing = childNamed(folder, fileName);
		if (!existing) return normalizePath(`${folder.path}/${fileName}`);
		if (!entry.exploded && existing instanceof TFile && existing.stat.size === entry.files.get(entry.root)?.size) return null;
	}
}

async function readBook(entry: ImportEntry): Promise<ArrayBuffer> {
	if (entry.exploded) return packEpubFolder(entry.root, await readPickedFolder(entry.files));
	const file = entry.files.get(entry.root);
	try {
		if (file) return await file.arrayBuffer();
	} catch (e) {
		if (entry.extension !== "epub") throw e;
	}
	throw new Error("couldn't be read. If it's an unzipped epub, choose the folder it's in instead.");
}

/** Reads a picked book into memory and serves it through the packer's adapter.
 *  `File` reads are async while the adapter is synchronous, so every byte is
 *  pulled up front; a book is a handful of megabytes. */
async function readPickedFolder(picked: Map<string, File>): Promise<EpubPackFs> {
	const bytes = new Map<string, Uint8Array>();
	for (const [path, file] of picked) {
		bytes.set(path, new Uint8Array(await file.arrayBuffer()));
	}
	return {
		join: (...parts) => parts.filter(Boolean).join("/"),
		list: (dir) => {
			const prefix = dir ? `${dir}/` : "";
			const children = new Map<string, boolean>();
			for (const path of bytes.keys()) {
				if (!path.startsWith(prefix)) continue;
				const rest = path.slice(prefix.length);
				const slash = rest.indexOf("/");
				if (rest) children.set(slash === -1 ? rest : rest.slice(0, slash), slash !== -1);
			}
			return Array.from(children, ([name, isDirectory]) => ({ name, isDirectory }));
		},
		readFile: (path) => {
			const data = bytes.get(path);
			if (!data) throw new Error(`Missing file: ${path}`);
			return data;
		},
	};
}
