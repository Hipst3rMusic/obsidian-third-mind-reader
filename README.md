# Third Mind Reader

<p align="center">
<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="assets/hero.png">
  <img src="assets/hero.webp" alt="Third Mind Reader on a tablet, a laptop and a phone: the Library, a drawn chapter initial, search, a highlight and an AI conversation">
</picture>
</p>

<p align="center">
  <a href="https://community.obsidian.md/plugins/third-mind-reader"><img src="https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Fraw.githubusercontent.com%2Fobsidianmd%2Fobsidian-releases%2FHEAD%2Fcommunity-plugin-stats.json&amp;query=%24%5B%22third-mind-reader%22%5D.downloads&amp;label=Downloads&amp;labelColor=353535&amp;color=568175&amp;logo=data%3Aimage%2Fsvg%2Bxml%3Bbase64%2CPHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAyNCAyNCIgZmlsbD0ibm9uZSIgc3Ryb2tlPSIjZTFkZWUwIiBzdHJva2Utd2lkdGg9IjIiIHN0cm9rZS1saW5lY2FwPSJyb3VuZCIgc3Ryb2tlLWxpbmVqb2luPSJyb3VuZCI%2BPHBhdGggZD0iTTEyIDE1VjNNNyAxMGw1IDUgNS01TTIxIDE1djRhMiAyIDAgMCAxLTIgMkg1YTIgMiAwIDAgMS0yLTJ2LTQiLz48L3N2Zz4%3D" alt="Downloads"></a>
  <a href="https://github.com/Hipst3rMusic/obsidian-third-mind-reader"><img src="https://img.shields.io/github/stars/Hipst3rMusic/obsidian-third-mind-reader?style=flat&amp;label=Stars&amp;labelColor=353535&amp;color=568175&amp;logo=data%3Aimage%2Fsvg%2Bxml%3Bbase64%2CPHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAyNCAyNCIgZmlsbD0ibm9uZSIgc3Ryb2tlPSIjZTFkZWUwIiBzdHJva2Utd2lkdGg9IjIiIHN0cm9rZS1saW5lY2FwPSJyb3VuZCIgc3Ryb2tlLWxpbmVqb2luPSJyb3VuZCI%2BPHBhdGggZD0ibTEyIDIgMy4xIDYuMyA2LjkgMS01IDQuOSAxLjIgNi44LTYuMi0zLjJMNS44IDIxIDcgMTQuMiAyIDkuM2w2LjktMXoiLz48L3N2Zz4%3D" alt="Stars"></a>
</p>

<p align="center">
An opinionated E-book &amp; PDF reader for Obsidian. Books open as tabs like anything else in your vault, designed to be minimal and unobtrusive to ensure the reading experience stays front and centre, and every highlight you make is written straight into a plain markdown note just like any other note in your vault.
</p>

> **How this was built:** the code here is largely AI-generated and directed by me — [see below](#how-this-was-built).


## Why this exists

Most reading setups scatter your thinking. You read in one app, take notes in another, and the ideas you actually cared about end up spread across formats you'll never open again. It gets messy quickly; ask me how I know.

Third Mind Reader keeps all of it in one place. Your highlights and annotations become a companion note the moment you make them: tagged, linked back to the book, visible in graph view. Nothing to sync, nothing to export. If you uninstalled the plugin tomorrow, every note you'd made would still be sitting in your vault as ordinary markdown.

## Design approach

Third Mind Reader is a tool to help you capture thoughts as you read, and answer questions without needing to break the reading flow. Its aesthetics are also designed to be warm and literary; it should carry the same character as the smell of a page or the quiet anticipation of a library. Your thoughts need **space** to emerge, and the design is built to accommodate for this.

I thought the act of annotation can look different too, with the technologies available to us now. Which is why I created the Gloss Bar to enable some interesting interactions and capture thoughts in the best way when annotating. If you'd prefer to only annotate, Lite mode keeps the experience simple and AI-free.

Everything follows my design system; I'm a designer by trade, and spent a lot of time curating the experience. While the design is opinionated, that doesn't mean it's rigid. Look for the 3C logo in the library and the reader, where you can toggle my styling or use your Obsidian's settings and themes.

## Reading

![A book open as a two-page spread, its chapter opening with a drawn initial](assets/reader-spread.png)

A two-page spread or a single page, depending on the window size you prefer. It's got all the standard bells & whistles: chapter navigation, table-of-contents panel, in-book search across the whole book, a live progress bar, and per-book position memory so you come back where you left. Body text follows Obsidian's own text size, but you can override this in the settings. Any images you click on open in Obsidian's native image viewer, where you can zoom in on the small print.

Chapters open with a drawn initial, from fifteen ornamental styles. By default, each open draws a new one; you can keep one per book, choose a single style, or switch back to a plain drop cap in the settings. The real letter stays in the text, so highlights and search work as usual.

<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="assets/initials.png">
  <img src="assets/initials.webp" alt="Opening a book from the Library: the first chapter appears and its initial grows into place">
</picture>

FB2 books (`.fb2` and `.fbz`) open just like EPUBs. The source file is never modified.

## Gloss — The Annotation Layer

Select any text and a small toolbar appears. The name derives from the medieval scholarly practice of _glossing_; of annotating manuscripts between the lines and in the margins. This interaction is the heart of the whole thing, and the reason I built this reader.

<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="assets/gloss.png">
  <img src="assets/gloss.webp" alt="Selecting a passage raises the Gloss toolbar; choosing Emphasise opens a note, a [[link]] is typed with suggestions, and the highlight settles">
</picture>

What the toolbar offers depends on whether you've set up an AI provider. With one, there are five modes:

| | Mode | What it does |
| --- | --- | --- |
| `1` | Emphasise | A plain highlight with your own note. No AI. |
| `2` | Exclaim | Captures your reaction, and opens it as a conversation |
| `3` | Explain | Asks for a quick clarification of the passage |
| `4` | Examine | Digs deeper, with citations |
| `5` | Enquiry | Opens an open-ended back-and-forth |

**If you don't want AI anywhere near your reading, you don't have to have it.** AI is off until you add a provider, and with it off the reader runs in Lite mode: the toolbar offers Emphasise alone, and the annotations pane drops its conversation tab. You get a clean highlighter and a notes file, and the plugin doesn't bother you about any AI stuff. Add a provider and the other four modes appear.

These modes are only the defaults. In Settings → Glossbar you can rename them, edit their prompts, hide the ones you don't use, and add your own with its own prompt, icon and colour. Five fit on the bar at once.

You can type `[[` while annotating and get the same file suggestions you'd get anywhere else in Obsidian, which makes connecting a passage to something already in your vault about as frictionless as it gets. Easy breezy.

## Companion notes

One note per book, created on your first annotation and filed in an Annotations folder inside your Library (or wherever you point it in settings). It has frontmatter, tags, and a wikilink back to the source file. The plugin finds each note by that link rather than by its name, so you can rename or move a note without it losing track of its book. You can choose what new notes are called, too.

Annotations sit under a heading for their chapter, in book order. Each one is a colour-coded callout carrying the quote, your note, and if you used an AI mode, the full exchange written out verbatim with each reply headed by the provider that wrote it. Callouts start collapsed or expanded, your choice; and a button in the note's header opens or closes them all at once.

<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="assets/companion.png">
  <img src="assets/companion.webp" alt="A book beside its companion note: an annotation made in the book appears in the note as a callout under its chapter heading">
</picture>

They're first-class vault notes from the moment they exist, so your reading feeds the same graph as everything else you think about. Also, a fun side effect is that you can share your annotations with other readers who use the plugin and read the same book/file; all your annotations will appear for them just the same!

![Companion notes linked to their books in graph view](assets/07-graph-view.png)

## The annotations pane

A slide-in panel listing every highlight in the book, grouped by chapter. Click one to jump straight to it.

![The annotations pane listing highlights by chapter](assets/annotations-pane.png)

Anything AI gets its own tab, where the conversation unfolds in place; with the pinned quote, chat and model picker.

<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="assets/conversation.png">
  <img src="assets/conversation.webp" alt="Asking Explain about a passage: the question appears in the Conversations tab and a short reply streams in beside the source">
</picture>

**Local first.** Point it at Ollama or LM Studio and nothing ever leaves your machine. Cloud providers (Anthropic, OpenAI, Gemini, OpenRouter) work too if you'd rather, with your own key. Either way, the whole exchange goes to the companion note rather than being trapped in a chat window somewhere.

## Bookmarks

Mark any page. A bookmark is an annotation with no text range: so same annotation note, same list.

![A bookmarked page in the reader](assets/bookmark.png)

## PDFs

The same Gloss toolbar works inside Obsidian's own PDF viewer. Annotations anchor as standard Obsidian PDF deep links, so they behave properly with graph, search, and other PDF plugins. PDFs show up in the Library alongside your books.

Already highlighted a PDF in Preview or Acrobat? You can Import highlights by clicking them individually, or use the button in the PDF toolbar and all highlights come in as annotations, their notes included.

![The Gloss toolbar over a selection in a PDF](assets/09-pdf-gloss.png)

## The Library

A shelf of every book and PDF in your Library folder, with covers, reading progress and annotation counts, current reads sorted to the top, and subfolders as collections. The first time you enable the plugin it asks where your library is: point it at a folder you already keep books in, or let it make one for you.

On desktop, Import books brings in single files or a whole folder, subfolders and all. Books exported from Apple Books work too, even though they arrive unzipped.

<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="assets/library.png">
  <img src="assets/library.webp" alt="The Library shelf: covers, reading progress and annotation counts">
</picture>

## Mobile

There's a full reader for phones and tablets. Tap the edges to turn pages, tap the middle for controls, everything sized for touch. On phones, pages turn vertically by default: swipe up and the next whole page glides in. If you prefer turning sideways, switch it in **Settings → Appearance → Page turns**.

No line gets cut in half, and a selection can carry on past the end of the page. The line under the page shows the page number; bring up the controls and it shows how much of the chapter is left, in scrolls or in minutes at your own pace. This is also customisable in the settings.

![Three phones: a chapter opening with a drawn initial, a page with the controls and progress bar showing, and the Gloss toolbar over a selection](assets/mobile-reader.png)

Tablets get an experience close to the desktop one; phones get a layout built for them.

![A two-page spread on a tablet, its chapter opening with a drawn initial](assets/tablet-reader.png)

If you'd rather keep inference local but read on your phone, turn on deferred AI: your questions are saved into the companion note as you read, and answered automatically by your local model the next time that book opens on desktop.

![Three phones: writing a gloss note, the annotations pane, and a conversation](assets/mobile-annotations.png)

## Install

1. In Obsidian, go to **Settings → Community plugins → Browse**.
2. Search for **Third Mind Reader** and install it.
3. Enable it.
4. Open any `.epub` in your vault to start reading — or select text in a PDF to annotate it.

## Keys

A cheat sheet — **"How to use the reader"** — opens the first time you open a book. To bring it back: the **?** button at the bottom of the table-of-contents panel, or the command palette.

| Key | Action |
| --- | --- |
| `←` / `→` | Previous / next page |
| `t` | Table of contents |
| `h` | Highlights & annotations pane |
| `b` | Create or remove a bookmark |
| `s` | Search in book |
| `1`–`5` | Gloss options, in the order they appear on the bar (while text is selected) |
| `Esc` | Close a panel, or dismiss the Gloss toolbar |

On mobile, tap the left or right edge to turn the page and the middle to reveal the controls. On phones, you can also swipe up or down to turn it.

## Requirements & disclosures

- **Desktop and mobile.** Phones and tablets are fully supported, though Android has seen less testing than iOS; reports welcome. Importing books from outside the vault is desktop-only (it uses Node/Electron APIs mobile doesn't have). Books already in your vault open anywhere.
- **DRM-free books only.** Encrypted EPUBs (Adobe DRM, Readium LCP) are detected and refused with an explanation rather than opening as garbage. This won't change; LCP decryption needs a certified licensee key an open-source plugin has nowhere to keep. Font-obfuscated books (common in InDesign exports) are unaffected and open normally.
- **Network use is optional.** AI features send the text you select plus your prompt to the provider you configure. **No network request is made unless you actively use an AI feature.** No telemetry, no ads.
- **Streaming replies.** Replies from an OpenAI-compatible server (LM Studio, Ollama, OpenRouter, Groq) stream in through one `fetch` call, because Obsidian's `requestUrl` waits for the whole reply. If the server refuses it, the reply comes through `requestUrl` instead. Anthropic, OpenAI and Gemini always use `requestUrl`.
- **API keys.** Cloud providers need your own key, entered in settings and held in Obsidian's encrypted secret storage. Local models need none of course.
- **Your data.** Annotations are written to companion notes in your vault. The source EPUB is never touched.
- **Signed releases.** Since 1.1.0, each release is built by GitHub Actions from this repository and signed. Check a download with `gh attestation verify main.js -R Hipst3rMusic/obsidian-third-mind-reader`.
- **Pop-out windows.** The reader works in Obsidian's main window; a book moved into a pop-out window says so and offers to move itself back. Full pop-out support is on the list.

## How this was built

The code in this repository is largely AI-generated. I directed it: architecture, specs, review, and a lot of testing and fine tuning. I wrote very little of the TypeScript by hand.

What I did author is the part I'm actually qualified for: the product and system design, the interactions, the reading experience, and the design language underneath it. Most features started as a written spec before any code existed, and the visual system predates the plugin entirely. So while the implementation is generated, **the decisions are mine, as is the responsibility.**

I'm saying this up front because you should know it before installing something, and in the spirit of FOSS you should know how a thing was made.

What that means in practice:

- **I'm still learning.** I understand how the codebase fits together, and that understanding has already fixed real bugs. I won't be as fast as a maintainer who wrote every line, but I intend for the code to keep getting better.
- **Bug reports are genuinely useful.** I'd much rather hear about a problem than not.
- **Fork it.** It's AGPL-3.0. If you'd do this better, please do.

Building this has given me a new appreciation for how professionals write software, and I'm still working out what doing it properly looks like.

## Credits & licensing

- Licensed under **AGPL-3.0-or-later** — see [LICENSE](LICENSE).
- Built on [jszip](https://stuk.github.io/jszip/) (MIT), [@chenglou/pretext](https://github.com/chenglou/pretext) (MIT), and [DOMPurify](https://github.com/cure53/DOMPurify) (MPL-2.0 / Apache-2.0).
- Chapter initials are drawn by [Initialis](https://github.com/azlen/initialis) by Azlen Elza (MIT), vendored in `initials/vendor` with its licence.
- Bundled fonts: Rosarivo, Labrada, Kode Mono, and Cyrillic subsets of Alegreya and Kurale (SIL Open Font License; see [OFL.txt](OFL.txt)).
- Several of the speed and memory fixes, and per-chapter language, follow work in Stephen Jayakar's fork [sj-obsidian-epub](https://github.com/stephenjayakar/sj-obsidian-epub). Thank you, Stephen.
- If you build your own reader on this code, a one-line credit to **Third Mind Reader** is appreciated. "Third Mind Reader" / "TMR" is a held name — please rename your fork, thanks.

## Contributing

I'm not looking for external contributions at the moment, but I'd encourage you to **fork it and make the reader yours**. Suggestions and bug reports are welcome via issues, or the feedback button in the plugin settings.

If you're feeling generous, you can send me a little tip here:

[![ko-fi](https://ko-fi.com/img/githubbutton_sm.svg)](https://ko-fi.com/M7I223W2ID)
