/** Provider-agnostic AI chat client.
 *
 *  Speaks to three provider kinds via a single `chat()` entry point:
 *  - anthropic           → POST /v1/messages on api.anthropic.com
 *  - openai              → POST /v1/chat/completions on api.openai.com
 *  - openai-compatible   → POST /v1/chat/completions on a user-supplied endpoint
 *                          (Ollama, LM Studio, llama.cpp server, vLLM, etc.)
 *  - gemini              → POST /v1beta/openai/chat/completions on Google's
 *                          OpenAI-compatible surface (no `/v1` segment)
 *
 *  Local-first: probe results in main.ts settings rank reachable local
 *  endpoints above cloud providers when picking the global default. */

import { requestUrl } from "obsidian";

export type ProviderKind = "anthropic" | "openai" | "openai-compatible" | "gemini";

/** Which local runtime an openai-compatible provider points at. Carried as
 *  metadata so presets can prefill the right port and future lifecycle features
 *  (LM Studio `ttl`, Ollama `keep_alive`) can branch on it. "generic" = a hand-
 *  configured OpenAI-compatible server with no runtime-specific behaviour. */
export type LocalRuntime = "lm-studio" | "ollama" | "generic";

export type ChatRole = "user" | "assistant" | "system";

export type ReasoningEffort = "low" | "medium" | "high";

export const REASONING_EFFORTS: readonly ReasoningEffort[] = ["low", "medium", "high"];

export interface ChatMessage {
	role: ChatRole;
	content: string;
}

export interface ChatRequest {
	messages: ChatMessage[];
	systemPrompt?: string;
	/** Ceiling on the **answer**, not on the whole generation. Transports that
	 *  bill hidden reasoning to the same budget add `reasoningTokens` on top, so
	 *  a caller asking for 512 always gets 512 tokens of prose to spend. */
	maxTokens?: number;
	/** Headroom for hidden reasoning, added on top of `maxTokens` rather than
	 *  shared with it. See `applyTokenBudget`. */
	reasoningTokens?: number;
	/** Request a token-by-token stream. Only honoured for openai-compatible
	 *  providers (local servers like LM Studio / Ollama, which permit a direct
	 *  browser `fetch`); anthropic/openai cloud kinds ignore it and return a
	 *  single buffered response. If the streaming `fetch` fails (CORS, network)
	 *  the client transparently falls back to the buffered path. */
	stream?: boolean;
	/** Invoked with each incremental content chunk during a streamed response.
	 *  Reasoning-model `delta.reasoning` chunks are ignored — only user-facing
	 *  `delta.content` is forwarded. */
	onDelta?: (delta: string) => void;
	/** Fired once the streamed response's headers arrive. For LM Studio this is
	 *  the moment just-in-time model loading completes (the server holds the
	 *  response open while loading), so the UI can switch a "Loading model…"
	 *  indicator over to "Thinking…". Also fired when a server that refuses
	 *  streaming is answered on the buffered path instead. */
	onResponseStart?: () => void;
	/** Abort an in-flight streamed request (e.g. the conversation was closed or
	 *  the reader navigated away). */
	signal?: AbortSignal;
}

export interface ChatResponse {
	content: string;
}

/** Minimal response shapes for the fields we actually read. */
interface ModelListResponse {
	data?: { id?: string; state?: string }[];
}
interface OllamaPsResponse {
	models?: { model?: string; name?: string }[];
}
interface AnthropicMessagesResponse {
	content?: { type?: string; text?: string }[];
}
interface OpenAIChatResponse {
	choices?: { message?: { content?: string }; delta?: { content?: string } }[];
}

export interface AiProvider {
	/** User-facing identifier, e.g. "Local LM Studio" or "Anthropic". Must be
	 *  unique within the providers list — used as a stable key in
	 *  `settings.aiDefaults.primaryProviderId` and per-conversation pins. */
	id: string;
	kind: ProviderKind;
	/** Required for openai-compatible (e.g. "http://localhost:1234" for LM
	 *  Studio, "http://localhost:11434" for Ollama). Trailing slashes are
	 *  stripped at request time. */
	endpoint?: string;
	/** For openai-compatible providers: which local runtime this points at.
	 *  Set by the "+ LM Studio" / "+ Ollama" / "+ OpenAI-compatible" presets;
	 *  drives the default port and (later) runtime-specific lifecycle. */
	localRuntime?: LocalRuntime;
	/** Resolved API key for anthropic / openai. Populated at runtime from
	 *  Obsidian's encrypted secret storage (keyed by `apiKeyId`) — it is
	 *  NEVER persisted to data.json. May be undefined if the secret is
	 *  missing; callers branch on that. */
	apiKey?: string;
	/** Secret-storage ID for the API key. This is the only key-related field
	 *  written to data.json; the actual key lives in `app.secretStorage`. */
	apiKeyId?: string;
	/** Model id used when this provider is the default. Examples:
	 *  - anthropic:         "claude-haiku-4-5-20251001"
	 *  - openai:            "gpt-4o-mini"
	 *  - openai-compatible: depends on the local server's model list */
	defaultModel?: string;
	/** Unset sends nothing, leaving the model's own default in force. */
	reasoningEffort?: ReasoningEffort;
}

interface ProviderSettings {
	aiProviders: AiProvider[];
	aiDefaults: { primaryProviderId: string | null };
}

let sessionProviderId: string | null = null;

/** Lasts until the plugin unloads and is never saved; null returns to the default. */
export function setSessionProvider(id: string | null): void {
	sessionProviderId = id;
}

export function defaultProvider(settings: ProviderSettings): AiProvider | null {
	const { aiProviders, aiDefaults } = settings;
	return aiProviders.find((p) => p.id === aiDefaults.primaryProviderId) ?? aiProviders[0] ?? null;
}

/** The provider an exchange goes to: the session choice from the chat's model menu, else the default. */
export function activeProvider(settings: ProviderSettings): AiProvider | null {
	return settings.aiProviders.find((p) => p.id === sessionProviderId) ?? defaultProvider(settings);
}

export interface ProbeResult {
	available: boolean;
	models: string[];
	error?: string;
}

/** Hit the provider's `/v1/models` endpoint to confirm reachability and
 *  enumerate available models. Used by the settings tab "Test connection"
 *  button and at plugin load to mark unreachable providers in the picker.
 *
 *  Always returns a result object — does not throw. Callers branch on
 *  `result.available`. */
export async function probeProvider(provider: AiProvider): Promise<ProbeResult> {
	try {
		if (provider.kind === "anthropic") {
			if (!provider.apiKey) {
				return { available: false, models: [], error: "missing api key" };
			}
			const res = await requestUrl({
				url: "https://api.anthropic.com/v1/models",
				headers: {
					"x-api-key": provider.apiKey,
					"anthropic-version": "2023-06-01",
				},
				throw: false,
			});
			if (res.status >= 400) {
				return { available: false, models: [], error: `HTTP ${res.status}` };
			}
			const data = (res.json as ModelListResponse | undefined)?.data ?? [];
			return { available: true, models: data.map((m) => m.id ?? "") };
		}

		const base = apiBase(provider);
		if (!base) {
			return { available: false, models: [], error: "missing endpoint" };
		}
		if (provider.kind === "gemini" && !provider.apiKey) {
			return { available: false, models: [], error: "missing api key" };
		}
		const headers: Record<string, string> = {};
		if (provider.apiKey) headers["Authorization"] = `Bearer ${provider.apiKey}`;
		const res = await requestUrl({
			url: `${base}/models`,
			headers,
			throw: false,
		});
		if (res.status >= 400) {
			return { available: false, models: [], error: `HTTP ${res.status}` };
		}
		const data = (res.json as ModelListResponse | undefined)?.data ?? [];
		const ids = data.map((m) => m.id ?? "");
		return { available: true, models: provider.kind === "gemini" ? geminiChatModels(ids) : ids };
	} catch (err) {
		return { available: false, models: [], error: (err as Error).message };
	}
}

/** Determine whether `model` is already resident in the local server's memory,
 *  so the UI can show "Loading model…" only when a genuine cold load is coming.
 *  Returns true (loaded) / false (reachable but not loaded) / null (can't tell:
 *  cloud provider, unreachable server, or an unrecognised model/runtime). Never
 *  throws.
 *
 *  LM Studio reports an explicit per-model `state` at `/api/v0/models`; Ollama
 *  lists only currently-resident models at `/api/ps` (presence == loaded). When
 *  the runtime is unset (hand-configured server) both are attempted — LM Studio
 *  first, since a stated value beats mere presence. */
export async function probeModelLoaded(
	provider: AiProvider,
	model: string,
): Promise<boolean | null> {
	if (provider.kind !== "openai-compatible") return null;
	const endpoint = endpointFor(provider);
	if (!endpoint) return null;
	// "Is the model resident?" is a question only a server you control can
	// answer — these are LM Studio's and Ollama's own endpoints. Against a
	// hosted service both 404, so asking costs two wasted requests per exchange,
	// which on a rate-limited free tier is not free at all.
	if (!isLocalEndpoint(endpoint)) return null;
	const rt = provider.localRuntime;
	if (rt === "ollama") return probeOllamaLoaded(endpoint, model);
	if (rt === "lm-studio") return probeLmStudioLoaded(endpoint, provider.apiKey, model);
	// Unknown runtime: try LM Studio's stateful endpoint, then Ollama's.
	const lm = await probeLmStudioLoaded(endpoint, provider.apiKey, model);
	if (lm !== null) return lm;
	return probeOllamaLoaded(endpoint, model);
}

async function probeLmStudioLoaded(
	endpoint: string,
	apiKey: string | undefined,
	model: string,
): Promise<boolean | null> {
	try {
		const headers: Record<string, string> = {};
		if (apiKey) headers["Authorization"] = `Bearer ${apiKey}`;
		const res = await requestUrl({ url: `${endpoint}/api/v0/models`, headers, throw: false });
		if (res.status >= 400) return null;
		const data = (res.json as ModelListResponse | undefined)?.data;
		if (!Array.isArray(data)) return null;
		const entry = data.find((m) => m?.id === model);
		// Model absent from the list → not an LM Studio model we can speak to.
		if (!entry) return null;
		return entry.state === "loaded";
	} catch {
		return null;
	}
}

async function probeOllamaLoaded(
	endpoint: string,
	model: string,
): Promise<boolean | null> {
	try {
		const res = await requestUrl({ url: `${endpoint}/api/ps`, throw: false });
		if (res.status >= 400) return null;
		const models = (res.json as OllamaPsResponse | undefined)?.models;
		if (!Array.isArray(models)) return null;
		// /api/ps lists only resident models — presence == loaded.
		return models.some((m) => m?.model === model || m?.name === model);
	} catch {
		return null;
	}
}

/** Send a chat completion request and return the assistant's text response.
 *  Throws on any non-2xx status with a truncated body excerpt for diagnostics
 *  — callers (mode handlers in main.ts) translate the throw into a user-
 *  visible error bubble in the conversation surface. */
export async function chat(
	provider: AiProvider,
	model: string,
	req: ChatRequest,
): Promise<ChatResponse> {
	switch (provider.kind) {
		case "anthropic":
			return chatAnthropic(provider, model, req);
		case "openai":
		case "openai-compatible":
		case "gemini":
			// Only openai-compatible servers stream: OpenAI's own API refuses
			// browser-origin `fetch`, and a refused `fetch` falls back to `requestUrl`.
			if (req.stream && req.onDelta && provider.kind === "openai-compatible") {
				if (!streamRefused.has(provider.id)) {
					return chatOpenAILikeStreaming(provider, model, req);
				}
				req.onResponseStart?.();
			}
			return chatOpenAILike(provider, model, req);
	}
}

async function chatAnthropic(
	provider: AiProvider,
	model: string,
	req: ChatRequest,
): Promise<ChatResponse> {
	if (!provider.apiKey) throw new Error("Anthropic API key not configured");
	const body: Record<string, unknown> = {
		model,
		// No `reasoningTokens` headroom: extended thinking is opt-in on this API
		// and we never send the `thinking` block, so the whole budget is answer.
		// If thinking is ever enabled here it must become
		// `maxTokens + reasoningTokens`, with `budget_tokens: reasoningTokens` —
		// Anthropic requires the thinking budget to fit inside `max_tokens`.
		max_tokens: req.maxTokens ?? 1024,
		// Anthropic's messages API accepts only user/assistant roles; system
		// content goes in the top-level `system` field. Callers shouldn't
		// route a `system`-roled message in `messages`, but if they do we
		// downgrade to user rather than 400.
		messages: req.messages.map(m => ({
			role: m.role === "system" ? "user" : m.role,
			content: m.content,
		})),
	};
	if (req.systemPrompt) body.system = req.systemPrompt;

	const res = await requestUrl({
		url: "https://api.anthropic.com/v1/messages",
		method: "POST",
		headers: {
			"content-type": "application/json",
			"x-api-key": provider.apiKey,
			"anthropic-version": "2023-06-01",
		},
		body: JSON.stringify(body),
		throw: false,
	});
	if (res.status >= 400) {
		throw new Error(`Anthropic ${res.status}: ${truncate(res.text)}`);
	}
	const json = res.json as AnthropicMessagesResponse;
	const content = (json.content ?? [])
		.filter((c) => c.type === "text")
		.map((c) => c.text ?? "")
		.join("");
	return { content };
}

/** Write `max_tokens` (and, where supported, an explicit reasoning cap) onto an
 *  OpenAI-shaped request body.
 *
 *  Every provider here bills hidden reasoning against the same completion budget
 *  as the answer, so a single cap is a race between thinking and answering that
 *  the answer loses. The budget is additive instead, and brevity is left to the
 *  system prompts — a prompt shortens prose where a low ceiling truncates it.
 *
 *  Deliberately does NOT send OpenRouter's `reasoning.max_tokens`: models that
 *  expose effort levels rather than a token budget have it mapped onto an
 *  effort level, and a 1024-token budget can map *below* the model's own
 *  default (60 reasoning tokens against 98 unconstrained), making it think less
 *  than it would unconstrained. Headroom alone is the fix. */
function applyTokenBudget(
	req: ChatRequest,
	body: Record<string, unknown>,
	effort: ReasoningEffort | undefined,
): void {
	if (!req.maxTokens) return;
	const scale = effort === "high" ? 4 : effort === "medium" ? 2 : 1;
	body.max_tokens = req.maxTokens + (req.reasoningTokens ?? 0) * scale;
}

/** Anthropic's thinking controls are a different contract (a token budget that
 *  must fit inside `max_tokens`), so effort is offered only on OpenAI-shaped kinds. */
export function supportsReasoningEffort(provider: AiProvider): boolean {
	return provider.kind !== "anthropic";
}

/** OpenRouter normalises effort under `reasoning`; everything else here takes
 *  OpenAI's top-level `reasoning_effort`. */
function applyReasoningEffort(
	provider: AiProvider,
	body: Record<string, unknown>,
	effort: ReasoningEffort | undefined,
): void {
	if (!effort || !supportsReasoningEffort(provider)) return;
	if (isOpenRouter(provider)) body.reasoning = { effort };
	else body.reasoning_effort = effort;
}

function isOpenRouter(provider: AiProvider): boolean {
	try {
		return new URL(provider.endpoint ?? "").hostname.endsWith("openrouter.ai");
	} catch {
		return false;
	}
}

/** Non-reasoning models (gpt-4o-mini among them) 400 on an effort field rather
 *  than ignoring it, so a rejection naming it is retried once without. */
function rejectedEffort(status: number, text: string): boolean {
	return status === 400 && /reasoning/i.test(text);
}

async function chatOpenAILike(
	provider: AiProvider,
	model: string,
	req: ChatRequest,
	effort: ReasoningEffort | undefined = provider.reasoningEffort,
): Promise<ChatResponse> {
	const base = apiBase(provider);
	if (!base) throw new Error("Endpoint not configured");
	const messages = [...req.messages];
	if (req.systemPrompt) messages.unshift({ role: "system", content: req.systemPrompt });
	const body: Record<string, unknown> = {
		model,
		messages: messages.map(m => ({ role: m.role, content: m.content })),
		// `fm serve` streams when `stream` is omitted, which this JSON parser can't read.
		stream: false,
	};
	applyTokenBudget(req, body, effort);
	applyReasoningEffort(provider, body, effort);

	const headers: Record<string, string> = { "content-type": "application/json" };
	if (provider.apiKey) headers["Authorization"] = `Bearer ${provider.apiKey}`;

	const res = await requestUrl({
		url: `${base}/chat/completions`,
		method: "POST",
		headers,
		body: JSON.stringify(body),
		throw: false,
	});
	if (effort && rejectedEffort(res.status, res.text)) {
		return chatOpenAILike(provider, model, req, undefined);
	}
	if (res.status >= 400) {
		throw new Error(`${provider.kind} ${res.status}: ${truncate(res.text)}`);
	}
	const json = res.json as OpenAIChatResponse;
	const choice = json.choices?.[0];
	const content = choice?.message?.content ?? "";
	// A 200 with no text is not success. Reasoning models (gpt-oss, nemotron)
	// spend `max_tokens` on hidden reasoning first and return `content: null`
	// with `finish_reason: "length"` when the budget runs out — which would
	// otherwise be written into the callout as a blank, "complete" answer.
	if (!content.trim()) {
		const why = (choice as { finish_reason?: string })?.finish_reason;
		throw new Error(
			why === "length"
				? "Model returned no text — the token budget went to reasoning. Try a non-reasoning model or a lower reasoning effort."
				: why === "content_filter"
					? "The provider withheld the reply. Some models, Gemini among them, refuse answers that closely quote copyrighted text — try a shorter selection."
					: `Model returned an empty response${why ? ` (${why})` : ""}.`,
		);
	}
	return { content };
}

/** Providers whose server answered a streaming `fetch` with 403. Apple's
 *  `fm serve` rejects the renderer's `Origin: app://obsidian.md`; `requestUrl` sends none. */
const streamRefused = new Set<string>();

/** Streamed variant of {@link chatOpenAILike} for local openai-compatible
 *  servers. Uses `fetch` (not Obsidian's `requestUrl`, which buffers the whole
 *  body before resolving) so content arrives token-by-token via Server-Sent
 *  Events. Accumulates the full text for the returned `ChatResponse` while
 *  forwarding each chunk to `req.onDelta`.
 *
 *  Resilience: a `fetch` rejection that is NOT an abort (CORS, connection
 *  refused) falls back to the buffered path so the user still gets an answer.
 *  Aborts propagate so the caller can distinguish a cancelled request. */
async function chatOpenAILikeStreaming(
	provider: AiProvider,
	model: string,
	req: ChatRequest,
): Promise<ChatResponse> {
	const base = apiBase(provider);
	if (!base) throw new Error("Endpoint not configured");
	const messages = [...req.messages];
	if (req.systemPrompt) messages.unshift({ role: "system", content: req.systemPrompt });
	const body: Record<string, unknown> = {
		model,
		messages: messages.map(m => ({ role: m.role, content: m.content })),
		stream: true,
	};
	const effort = provider.reasoningEffort;
	applyTokenBudget(req, body, effort);
	applyReasoningEffort(provider, body, effort);

	const headers: Record<string, string> = { "content-type": "application/json" };
	if (provider.apiKey) headers["Authorization"] = `Bearer ${provider.apiKey}`;

	let res: Response;
	try {
		res = await fetch(`${base}/chat/completions`, {
			method: "POST",
			headers,
			body: JSON.stringify(body),
			signal: req.signal,
		});
	} catch (err) {
		// User-initiated cancel: surface it. Anything else (CORS/network) →
		// retry on the buffered transport so streaming failure is never fatal.
		if (req.signal?.aborted) throw err;
		return chatOpenAILike(provider, model, req);
	}

	// Headers received — for LM Studio this is the instant JIT loading finished.
	req.onResponseStart?.();

	if (res.status === 403) {
		streamRefused.add(provider.id);
		void res.body?.cancel().catch(() => {});
		return chatOpenAILike(provider, model, req);
	}

	if (res.status >= 400 || !res.body) {
		const text = await res.text().catch(() => "");
		if (effort && rejectedEffort(res.status, text)) {
			return chatOpenAILike(provider, model, req, undefined);
		}
		throw new Error(`${provider.kind} ${res.status}: ${truncate(text)}`);
	}

	const reader = res.body.getReader();
	const decoder = new TextDecoder();
	let buffer = "";
	let content = "";

	// SSE frames are newline-delimited `data: {json}` lines; a single frame's
	// JSON never contains a raw newline, so splitting on "\n" is safe. Any
	// partial trailing line is held in `buffer` until the next chunk completes
	// it (a `data:` payload can straddle two reads).
	while (true) {
		const { done, value } = await reader.read();
		if (done) break;
		buffer += decoder.decode(value, { stream: true });
		let nl: number;
		while ((nl = buffer.indexOf("\n")) !== -1) {
			const line = buffer.slice(0, nl).trim();
			buffer = buffer.slice(nl + 1);
			if (!line.startsWith("data:")) continue;
			const payload = line.slice(5).trim();
			if (payload === "" || payload === "[DONE]") continue;
			try {
				const json = JSON.parse(payload) as OpenAIChatResponse;
				const delta = json.choices?.[0]?.delta?.content;
				if (delta) {
					content += delta;
					req.onDelta?.(delta);
				}
			} catch {
				// Malformed complete frame — drop it. (Genuine cross-chunk
				// splits never reach here: a line with no trailing "\n" stays
				// in `buffer` and isn't parsed until the next read completes it.)
			}
		}
	}

	// Same guard as the buffered path: a stream that carried only reasoning
	// deltas and no content is a failure, not a blank answer.
	if (!content.trim()) throw new Error("Model returned an empty response.");
	return { content };
}

/** Is this endpoint a model server on the machine (or the network) rather than
 *  a hosted service?
 *
 *  `openai-compatible` names a *wire format*, not a location — LM Studio, a LAN
 *  desktop, OpenRouter and Groq all speak it. Behaviours that only make sense
 *  for a server you control (probing which model is resident, expecting no auth)
 *  must key off the URL, not the kind, which stays correct for a LAN address.
 *
 *  Private-network ranges per RFC 1918 + loopback + `.local` mDNS names. An
 *  unparseable hostname is treated as remote — being wrong that way costs a
 *  skipped optimisation rather than a pointless request to someone else's
 *  server. */
export function isLocalEndpoint(endpoint: string | undefined): boolean {
	if (!endpoint) return false;
	let host: string;
	try {
		host = new URL(endpoint).hostname.toLowerCase();
	} catch {
		return false;
	}
	if (host === "localhost" || host.endsWith(".local")) return true;
	if (host === "::1" || host === "[::1]") return true;
	if (/^127\./.test(host)) return true;
	if (/^10\./.test(host)) return true;
	if (/^192\.168\./.test(host)) return true;
	// 172.16.0.0 – 172.31.255.255
	return /^172\.(1[6-9]|2\d|3[01])\./.test(host);
}

/** The answer-length and thinking allowances for one gloss mode. Ceilings that
 *  stop a runaway, not the lever for brevity — the system prompts do that. The
 *  reasoning allowance is uniform: how hard a question is to think about has
 *  little to do with how long its answer should be. */
export function tokenBudget(mode: string): { maxTokens: number; reasoningTokens: number } {
	return { maxTokens: mode === "explain" ? 1024 : 2048, reasoningTokens: 1024 };
}

/** The model a newly-added provider starts on, so it works without a trip to
 *  the model browser. Empty for openai-compatible: the model list there is
 *  whatever the user's server or gateway happens to serve, and no id we could
 *  hardcode would be right — the presets that *do* know (OpenRouter) set
 *  `defaultModel` themselves.
 *
 *  Also used to backfill providers saved before `defaultModel` was mandatory. */
export function starterModel(kind: ProviderKind): string {
	if (kind === "anthropic") return "claude-haiku-4-5-20251001";
	if (kind === "openai") return "gpt-4o-mini";
	if (kind === "gemini") return "gemini-3.8-flash";
	return "";
}

function endpointFor(provider: AiProvider): string {
	if (provider.kind === "openai") return "https://api.openai.com";
	if (provider.kind === "openai-compatible") {
		return (provider.endpoint ?? "").replace(/\/$/, "");
	}
	return "";
}

/** Root that `/chat/completions` and `/models` hang off. Gemini's compat layer
 *  is versioned in its own prefix, so it must not get the `/v1` the others do. */
function apiBase(provider: AiProvider): string {
	if (provider.kind === "gemini") return "https://generativelanguage.googleapis.com/v1beta/openai";
	const endpoint = endpointFor(provider);
	return endpoint ? `${endpoint}/v1` : "";
}

/** The compat `/models` list mixes chat models with embedding, image and audio
 *  ones, and may prefix ids with `models/`, which chat requests reject. */
function geminiChatModels(ids: string[]): string[] {
	return ids
		.map((id) => id.replace(/^models\//, ""))
		.filter((id) => id.startsWith("gemini-") && !/embedding|image|tts|audio|live/.test(id));
}

function truncate(s: string, n = 200): string {
	return s.length > n ? s.slice(0, n) + "…" : s;
}
