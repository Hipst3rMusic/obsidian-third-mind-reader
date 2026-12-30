import RosarivoRegular from "./fonts/Rosarivo-Regular.woff2";
import RosarivoItalic from "./fonts/Rosarivo-Italic.woff2";
import LabradaRegular from "./fonts/Labrada-VariableFont_wght.woff2";
import LabradaItalic from "./fonts/Labrada-Italic-VariableFont_wght.woff2";
import KodeMono from "./fonts/KodeMono-VariableFont_wght.woff2";
import AlegreyaCyrillic from "./fonts/Alegreya-Cyrillic-VariableFont_wght.woff2";
import AlegreyaCyrillicItalic from "./fonts/Alegreya-Cyrillic-Italic-VariableFont_wght.woff2";
import KuraleCyrillic from "./fonts/Kurale-Cyrillic-Regular.woff2";

export const CYRILLIC_RANGE = "U+0400-052F, U+1C80-1C8F, U+20B4, U+2DE0-2DFF, U+A640-A69F, U+FE2E-FE2F";

interface FontFaceSpec {
	family: string;
	weight: string;
	style: "normal" | "italic";
	url: string;
	range?: string;
}

/** Labrada and Rosarivo have no Cyrillic. The Cyrillic faces join those families
 *  with matching weight/style descriptors, or the browser never consults them.
 *  Kurale has no italic, so italic Cyrillic in Rosarivo borrows Alegreya Italic. */
export const BUNDLED_FACES: readonly FontFaceSpec[] = [
	{ family: "Rosarivo", weight: "400", style: "normal", url: RosarivoRegular },
	{ family: "Rosarivo", weight: "400", style: "italic", url: RosarivoItalic },
	{ family: "Labrada", weight: "100 900", style: "normal", url: LabradaRegular },
	{ family: "Labrada", weight: "100 900", style: "italic", url: LabradaItalic },
	{ family: "Kode Mono", weight: "400 700", style: "normal", url: KodeMono },
	{ family: "Labrada", weight: "100 900", style: "normal", url: AlegreyaCyrillic, range: CYRILLIC_RANGE },
	{ family: "Labrada", weight: "100 900", style: "italic", url: AlegreyaCyrillicItalic, range: CYRILLIC_RANGE },
	{ family: "Rosarivo", weight: "400", style: "normal", url: KuraleCyrillic, range: CYRILLIC_RANGE },
	{ family: "Rosarivo", weight: "400", style: "italic", url: AlegreyaCyrillicItalic, range: CYRILLIC_RANGE },
];

/** Returns the way to take them out again. */
export function addBundledFonts(): () => void {
	const faces = BUNDLED_FACES.map(({ family, weight, style, url, range }) =>
		new FontFace(family, `url("${url}")`, { weight, style, ...(range && { unicodeRange: range }) }));
	for (const face of faces) document.fonts.add(face);
	return () => faces.forEach((face) => document.fonts.delete(face));
}

/** Range-limited faces load on first use, after the pagination pass has measured. */
export function loadCyrillicFaces(): Promise<unknown> {
	return Promise.all(BUNDLED_FACES
		.filter((face) => face.range)
		.map(({ family, style }) => document.fonts.load(`${style} 1em "${family}"`, "Ж")));
}
