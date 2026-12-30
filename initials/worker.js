import { Renderer } from './vendor/render.js';
import { DEFAULTS } from './vendor/params.js';
import { addCaps } from './vendor/fonts.js';
import { register } from './vendor/kinds.js';
import KINDS from './kinds-all.js';
import ROSARIVO from './rosarivo-400.json';

register(KINDS);
addCaps('rosarivo-400', ROSARIVO);

let renderer = null;
const canvases = new Map();

self.onmessage = async (e) => {
	const q = e.data;
	try {
		renderer = renderer || new Renderer();
		let c = canvases.get(q.size);
		if (!c) {
			const canvas = new OffscreenCanvas(q.size, q.size);
			c = { canvas, ctx: canvas.getContext('2d') };
			canvases.set(q.size, c);
		}
		const [inkA, inkB, inkC] = q.inks;
		const P = { ...DEFAULTS, ...q.params, text: q.text, font: q.font, paper: q.paper, inkA, inkB, inkC };
		await renderer.prepare(P, { quality: q.quality, budget: q.budget, size: q.size });
		renderer.draw(c.ctx, P, { quality: q.quality, budget: q.budget, time: q.time ?? null, clear: true });
		if (renderer.ink.gl.isContextLost()) {
			self.postMessage({ id: q.id, error: 'the GPU context was lost', lost: true });
			return;
		}
		const bitmap = c.canvas.transferToImageBitmap();
		self.postMessage({ id: q.id, bitmap }, [bitmap]);
	} catch (err) {
		self.postMessage({ id: q.id, error: String((err && err.message) || err) });
	}
};
