import {
	App,
	FuzzySuggestModal,
	Modal,
	Notice,
	Setting,
	SettingGroup,
	SettingPage,
	type FuzzyMatch,
	type SettingDefinitionPage,
	type TextAreaComponent,
	getIconIds,
	setIcon,
	setTooltip,
} from "obsidian";
import {
	isAiMode,
	GLOSS_MODES,
	GLOSS_PALETTE,
	GLOSSBAR_MAX,
	annotationMode,
	barModes,
	customIds,
	isCustomMode,
	newCustomId,
	type GlossHostSettings,
	type GlossOption,
} from "./gloss";
import { DEFAULT_CUSTOM_PROMPT, DEFAULT_SYSTEM_PROMPTS, confirmAction } from "./highlights-pane";

interface GlossbarHost {
	settings: GlossHostSettings & { systemPrompts: Partial<Record<string, string>> };
	saveSettings(): Promise<void>;
}

const OPTION_DESC: Record<string, string> = {
	emphasise: "A plain highlight, with a note if you want one.",
	exclaim: "Warm, empathetic response to a reaction.",
	explain: "Concise, knowledge-only answers.",
	examine: "In-depth research with cited footnotes.",
	enquiry: "Open-ended, conversational discussion.",
};

const LABEL_MAX = 24;

/** A settings sub-page drawn imperatively. Unlike a declarative page it isn't
 *  re-resolved by name while open, so renaming what it edits can't blank it. */
export function customSettingPage(render: (el: HTMLElement, page: SettingPage) => void): SettingPage {
	return new (class extends SettingPage {
		display(): void {
			this.containerEl.empty();
			render(this.containerEl, this);
		}
	})();
}

/** Obsidian ships the whole Lucide set, so the picker lists what is already there. */
class IconPickerModal extends FuzzySuggestModal<string> {
	constructor(app: App, private onPick: (icon: string) => void) {
		super(app);
		this.setPlaceholder("Search icons");
	}

	getItems(): string[] {
		return getIconIds().filter((id) => id.startsWith("lucide-"));
	}

	getItemText(id: string): string {
		return id.replace(/^lucide-/, "").replace(/-/g, " ");
	}

	renderSuggestion(match: FuzzyMatch<string>, el: HTMLElement): void {
		const row = el.createDiv({ cls: "tmr-glossbar-icon-row" });
		setIcon(row.createSpan(), match.item);
		super.renderSuggestion(match, row.createSpan());
	}

	onChooseItem(id: string): void {
		this.onPick(id);
	}
}

class AddOptionModal extends Modal {
	constructor(app: App, private onAdd: (label: string) => void) { super(app); }

	onOpen(): void {
		this.setTitle("Add an option");
		let label = "";
		const add = (): void => {
			if (!label.trim()) return;
			this.close();
			this.onAdd(label.trim());
		};
		new Setting(this.contentEl)
			.setName("Name")
			.setDesc("Its notes are filed under this name. You can change what the reader calls it later.")
			.addText((t) => {
				t.inputEl.maxLength = LABEL_MAX;
				t.setPlaceholder("Translate").onChange((v) => { label = v; });
				t.inputEl.addEventListener("keydown", (e) => {
					if (e.key === "Enter" && !e.isComposing) add();
				});
			});
		new Setting(this.contentEl).addButton((b) => b.setButtonText("Add").setCta().onClick(add));
	}

	onClose(): void {
		this.contentEl.empty();
	}
}

const barIsFull = (host: GlossbarHost): boolean => barModes(host.settings).length >= GLOSSBAR_MAX;

const FULL_NOTICE = `The Glossbar holds ${GLOSSBAR_MAX} options. Hide one to make room.`;

export function glossbarPage(host: GlossbarHost, app: App, refresh: () => void): SettingDefinitionPage {
	// Obsidian opens sub-pages by name, so two options given the same name would
	// both open the first one.
	const taken = new Set<string>();
	const optionPage = (id: string): SettingDefinitionPage => {
		const { label } = annotationMode(host.settings, id);
		let name = label;
		for (let n = 2; taken.has(name); n++) name = `${label} (${n})`;
		taken.add(name);
		return {
			type: "page",
			name,
			desc: OPTION_DESC[id] ?? "Your own option.",
			displayValue: () => (host.settings.glossbar[id]?.hidden ? "Hidden" : ""),
			page: () => customSettingPage((el, page) => {
				const group = renderOption(el, id, host, app, refresh);
				if (!isCustomMode(id)) return;
				group.addSetting((s) => {
					s.setName("Remove option")
						.setDesc("Annotations made with it stay in your notes.")
						.addButton((b) => b
							.setButtonText("Remove")
							.setDestructive()
							.onClick(async () => {
								if (!await remove(id)) return;
								page.titlebarEl.querySelector<HTMLElement>(".setting-page-back-button")?.click();
							}));
				});
			}),
		};
	};
	const custom = customIds(host.settings);
	const add = async (label: string): Promise<void> => {
		const full = barIsFull(host);
		host.settings.glossbar[newCustomId(host.settings, label)] = full ? { label, hidden: true } : { label };
		await host.saveSettings();
		refresh();
		if (full) new Notice(`Added ${label}, hidden for now. ${FULL_NOTICE}`);
	};
	const remove = async (id: string): Promise<boolean> => {
		const { label } = annotationMode(host.settings, id);
		if (!await confirmAction(app, "Remove option?", `Remove ${label} and its prompt? Annotations made with it stay in your notes.`, "Remove")) return false;
		delete host.settings.glossbar[id];
		delete host.settings.systemPrompts[id];
		await host.saveSettings();
		refresh();
		return true;
	};
	return {
		type: "page",
		name: "Glossbar",
		desc: "The buttons that appear when you select text: their names, their prompts and which ones show.",
		visible: () => host.settings.aiFeaturesEnabled,
		items: [
			{ type: "group", items: GLOSS_MODES.map(({ id }) => optionPage(id)) },
			{
				type: "list",
				heading: "Your own options",
				emptyState: `Add an option with its own prompt, such as a translation. The bar holds ${GLOSSBAR_MAX}, so hide one first to make room.`,
				addItem: { name: "Add option", action: () => new AddOptionModal(app, (label) => void add(label)).open() },
				onDelete: (idx) => void remove(custom[idx]),
				items: custom.map(optionPage),
			},
		],
	};
}

function renderOption(parent: HTMLElement, id: string, host: GlossbarHost, app: App, refresh: () => void): SettingGroup {
	const group = new SettingGroup(parent);
	const row = (): Setting => {
		let setting!: Setting;
		group.addSetting((s) => { setting = s; });
		return setting;
	};
	const change = async (patch: GlossOption): Promise<void> => {
		const next = Object.fromEntries(
			Object.entries({ ...host.settings.glossbar[id], ...patch }).filter(([, v]) => v !== undefined),
		);
		if (custom || Object.keys(next).length) host.settings.glossbar[id] = next;
		else delete host.settings.glossbar[id];
		await host.saveSettings();
		refresh();
	};
	const custom = isCustomMode(id);
	const fallback = annotationMode({ ...host.settings, glossbar: {} }, id).label;

	row()
		.setName("Name")
		.setDesc("Shown in the reader. Annotations already in your notes keep working under any name.")
		.addText((t) => {
			t.inputEl.maxLength = LABEL_MAX;
			t.setPlaceholder(fallback)
				.setValue(host.settings.glossbar[id]?.label ?? "")
				.onChange((v) => {
					const label = v.trim();
					return change({ label: label && label !== fallback ? label : undefined });
				});
		});

	if (id !== "emphasise") {
		row()
			.setName("Show on the bar")
			.setDesc("Hiding it leaves its highlights and conversations as they are.")
			.addToggle((t) => t
				.setValue(!host.settings.glossbar[id]?.hidden)
				.onChange((on) => {
					if (on && host.settings.glossbar[id]?.hidden && barIsFull(host)) {
						new Notice(FULL_NOTICE);
						t.setValue(false);
						return;
					}
					return change({ hidden: on ? undefined : true });
				}));
	}

	if (custom || id === "enquiry") {
		renderIcon(row(), id, app, host, change);
		renderColour(row(), id, host, change);
	}

	if (!isAiMode(id)) return group;
	row()
		.setName("Typing is optional")
		.setDesc("Press Return on an empty box to send just the passage and the prompt. Turn this off if the option always needs a question.")
		.addToggle((t) => t
			.setValue(!host.settings.glossbar[id]?.needsText)
			.onChange((on) => change({ needsText: on ? undefined : true })));
	renderPrompt(row(), id, host);
	return group;
}

type Change = (patch: GlossOption) => Promise<void>;

function renderIcon(setting: Setting, id: string, app: App, host: GlossbarHost, change: Change): void {
	setting.setName("Icon").setDesc("Any icon from the Lucide set that comes with Obsidian.");
	setting.addButton((b) => {
		const show = (): void => { b.setIcon(annotationMode(host.settings, id).icon).setTooltip("Choose an icon"); };
		show();
		b.onClick(() => new IconPickerModal(app, (icon) => void change({ icon }).then(show)).open());
		setting.addExtraButton((r) => r
			.setIcon("rotate-ccw")
			.setTooltip("Reset to default")
			.onClick(() => void change({ icon: undefined }).then(show)));
	});
}

function renderColour(setting: Setting, id: string, host: GlossbarHost, change: Change): void {
	setting.setName("Colour").setDesc("Follows your theme until you choose one. Used for the button, its highlights and its notes.");
	setting.settingEl.addClass("tmr-glossbar-colour-row");
	const swatches = setting.controlEl.createDiv({ cls: "tmr-glossbar-swatches" });
	const draw = (): void => {
		swatches.empty();
		const chosen = host.settings.glossbar[id]?.color;
		for (const { id: color, name, fill, ink } of GLOSS_PALETTE) {
			const btn = swatches.createEl("button", { cls: "tmr-glossbar-swatch" });
			btn.style.backgroundColor = fill;
			btn.style.color = ink;
			btn.toggleClass("is-selected", color === chosen);
			btn.setAttribute("aria-pressed", String(color === chosen));
			setTooltip(btn, name);
			if (color === chosen) setIcon(btn, "check");
			btn.addEventListener("click", () => void change({ color }).then(draw));
		}
	};
	draw();
	setting.addExtraButton((b) => b
		.setIcon("rotate-ccw")
		.setTooltip("Reset to default")
		.onClick(() => void change({ color: undefined }).then(draw)));
}

function renderPrompt(setting: Setting, id: string, host: GlossbarHost): void {
	const prompts = host.settings.systemPrompts;
	const stock = DEFAULT_SYSTEM_PROMPTS[id as keyof typeof DEFAULT_SYSTEM_PROMPTS] ?? DEFAULT_CUSTOM_PROMPT;
	let textArea!: TextAreaComponent;
	setting
		.setName("Prompt")
		.setDesc("Instructions sent to the model. Use {book} for the book title; the selected passage is added automatically.")
		.addTextArea((t) => {
			textArea = t;
			t.setValue(prompts[id] ?? stock);
			t.inputEl.rows = 8;
			t.inputEl.addClass("tmr-settings-prompt-input");
			t.onChange(async (v) => {
				if (v === stock) delete prompts[id];
				else prompts[id] = v;
				await host.saveSettings();
			});
		})
		.addExtraButton((b) => b
			.setIcon("rotate-ccw")
			.setTooltip("Reset to default")
			.onClick(async () => {
				delete prompts[id];
				textArea.setValue(stock);
				await host.saveSettings();
			}));
	setting.settingEl.addClass("tmr-settings-prompt-row");
}
