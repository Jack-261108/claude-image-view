<p align="center">
  <img src=".claude-plugin/icon.png" alt="Claude Image View icon" width="128">
</p>

# Claude Image View

A Claude Code mod that shows the images you paste, so you see thumbnails above your prompt instead of bare `[Image #1]` tags.

[![License](https://img.shields.io/github/license/Jack-261108/claude-image-view?v=2)](LICENSE)
[![Stars](https://img.shields.io/github/stars/Jack-261108/claude-image-view)](https://github.com/Jack-261108/claude-image-view/stargazers)

![Claude Image View in action](claude-image-view.png)

## Install

Inside Claude Code, run:

```
/plugin install image-view --marketplace Jack-261108/claude-image-view
```

That's it. Paste an image into the prompt and its thumbnail appears above the input.

<details>
<summary><strong>Prefer the terminal?</strong></summary>

```bash
claude plugin install image-view --marketplace Jack-261108/claude-image-view
```

Then run `/reload-plugins` inside a session, or start a new one.

</details>

<details>
<summary><strong>Install from a local checkout</strong></summary>

```bash
claude plugin install image-view --marketplace "$PWD"
```

</details>

This repository is private, so installing from another machine needs a GitHub SSH key or credential with access to it.

## Relationship to upstream

This repository is a maintained fork of [jarrodwatts/claude-image-view](https://github.com/jarrodwatts/claude-image-view) by Jarrod Watts. The original project and its MIT license remain the foundation of this work; the fork keeps the same plugin name (`image-view`) and marketplace name (`claude-image-view`).

This fork adds:

- Reading only the first 24 bytes of a PNG to get its size where Claude Code draws real pictures.
- A bounded preview cache (at most 32 images) with cleanup when tags, drafts, or sessions go away.
- Exponential backoff retries for missing, still-writing, and failed-conversion files, plus recovery of partially written PNGs.
- A plugin icon, GitHub Actions CI, strict TypeScript validation, and the `types/base64.d.ts` declaration needed for the built-in Base64 methods.

To pull upstream changes into a local clone:

```bash
git remote add upstream https://github.com/jarrodwatts/claude-image-view.git
git fetch upstream
git merge upstream/main
```

## What You See

Paste one or more images and a row of thumbnails sits above the prompt, each labelled with the number of its tag:

```
╭────────────────────────╮ ╭────────────╮
│                        │ │            │
│      (screenshot)      │ │  (photo)   │
│                        │ │            │
│           #1           │ │     #2     │
╰────────────────────────╯ ╰────────────╯
❯ why is the header misaligned here [Image #1] vs [Image #2]
```

- **Thumbnails appear as soon as you paste.** You don't have to type another key first.
- **Thumbnails keep their shape.** Wide screenshots stay wide and phone shots stay tall.
- **Always fits on screen.** Tiles shrink to fit the space above the prompt, so the row never scrolls or gets cut off. If there are too many, the row ends with `+N` for the rest. Up to 32 images are previewed at once.
- **Clears on send.** Once the prompt is sent (or the tags are deleted), the row goes away.

## How It Works

Claude Code saves every pasted image to a cache folder for the session, as `<tmp>/<project>/<session>/images/<n>.<ext>` in the format it was pasted (`.png`, `.webp`, `.jpg`, ...), and puts an `[Image #n]` tag in the prompt. Claude Image View is a [mod](https://code.claude.com/docs/en/plugins/mods/overview):

1. Every 200ms it reads the prompt box and looks for `[Image #n]` tags. It checks on a timer because pasting an image doesn't raise an edit event.
2. For each tag it finds the cached file. Kitty graphics only draws PNG from a file, so on macOS anything else (WebP, JPEG, HEIC, GIF, TIFF) is converted once with `sips` to `<session>/image-view-<n>.png`. The image size comes from the PNG header: where Claude Code draws real pictures, only the first 24 bytes are read; in half-block mode the whole PNG is read and decoded.
3. It draws the thumbnails in the band above the prompt. Where Claude Code draws pictures (see [Terminal Support](#terminal-support)) it uses Claude Code's `Image` element, and the terminal reads the file itself, so the image data never passes through the mod.
4. Anywhere else it decodes the PNG itself, averages it down to a small thumbnail, and draws it in colored half blocks (`▀`) with Claude Code's `Raster` element. It's lower resolution than a real picture, but it's the picture.
5. Up to 32 images are kept in memory for the current draft. Removing a tag, clearing the draft, or ending the session drops the previews that are no longer needed.
6. Images that are still being written, missing files, and failed conversions are retried with backoff (200ms, doubling up to 5s) without blocking new pastes. Once a failed file stops changing, retries only check its size and modification time instead of reading or converting it again.

## Terminal Support

Claude Code, not the mod, decides whether a terminal gets real pictures. It draws them in kitty (0.28+) and Ghostty, and turns them off inside tmux and screen and in background sessions. Every other terminal gets half-block thumbnails.

| Terminal | Thumbnail |
|---|---|
| Ghostty, kitty | Real picture |
| iTerm2, Terminal.app, WezTerm, VS Code, Windows Terminal, Orca, most others | Half blocks |
| Inside tmux or screen, even in Ghostty or kitty | Half blocks |
| Agent view and background sessions | Half blocks, or real pictures with `CLAUDE_CODE_FORCE_TERMINAL_IMAGES` (below) |

Some terminals speak the kitty graphics protocol but still get half blocks, because Claude Code trusts terminals by name ([anthropics/claude-code#99566](https://github.com/anthropics/claude-code/issues/99566)), or because it doesn't wrap images for tmux passthrough yet ([anthropics/claude-code#100146](https://github.com/anthropics/claude-code/issues/100146)). Those are Claude Code limits, so a fix there brings real pictures to the mod with no change here.

`CLAUDE_CODE_FORCE_TERMINAL_IMAGES=1` makes Claude Code draw pictures in any terminal. Only set it if your terminal supports the kitty protocol's Unicode placeholders. VS Code's terminal, for one, doesn't yet, and shows a grid of colored squares instead ([xtermjs/xterm.js#5711](https://github.com/xtermjs/xterm.js/issues/5711)).

## Security

Claude Image View is local-only. It makes no network requests. It reads the prompt box, lists Claude Code's temp folder to find the current session's image cache, and reads each pasted image. Where Claude Code draws real pictures, only the first 24 bytes of the PNG are read to get its size. Elsewhere the whole PNG is read (up to Claude Code's 4 MiB read limit) and decoded in memory. For a non-PNG paste it runs `sips` and writes one PNG thumbnail into that session's temp folder; a failed conversion is retried only after the source file changes. Missing or still-writing files are retried with backoff, and unchanged failed files are checked by size and modification time only. On macOS and Linux it runs `id -u` once to find that temp folder. It also reads a few terminal variables (`TERM`, `TERM_PROGRAM`, `TMUX` and similar) to tell which kind of thumbnail Claude Code can draw.

Run `claude plugin validate . --strict --profile directory` on the repo to see every event it hooks and every call it makes.

## Requirements

- Claude Code v2.1.287 or later (mods support)
- macOS or Linux. Windows finds pastes too, but it's less tested and only previews PNG pastes.
- For full-resolution thumbnails, [Ghostty](https://ghostty.org) or [kitty](https://sw.kovidgoyal.net/kitty/). Any other terminal gets half-block thumbnails (best with truecolor).

The Claude Desktop app already previews pasted images, so the mod draws nothing there.

## Troubleshooting

**Nothing appears when I paste.** Run `/plugin` and check the dim line under the tabs lists `image-view` as an active mod. If it isn't listed, run `/reload-plugins`. If it still isn't, look for an `image-view: hooks module did not load` line above the first prompt of a new session: that means your Claude Code is too old for the mod, so update it.

**The tile says "no preview".** The mod couldn't find the cached file yet, or the paste isn't a PNG and `sips` isn't available (macOS only). In half-block mode, PNGs over Claude Code's 4 MiB read limit can't be decoded. Images still being written are retried automatically. Claude Code may have moved where it stores pasted images. Please [open an issue](https://github.com/Jack-261108/claude-image-view/issues) with your Claude Code version.

**The tile is blocky.** Claude Code doesn't draw pictures in your terminal, so the mod draws the picture in colored half blocks. See [Terminal Support](#terminal-support).

**The tile shows `[Image #1]` text instead of the picture.** The mod expected Claude Code to draw a picture, but it didn't. That happens in terminals that look like Ghostty or kitty but aren't, such as Herdr ([anthropics/claude-code#101306](https://github.com/anthropics/claude-code/issues/101306)), or in kitty older than 0.28. Set `CLAUDE_IMAGE_VIEW_RENDERER=blocks` in the environment you start Claude Code from. `CLAUDE_IMAGE_VIEW_RENDERER=image` forces real pictures the other way.

**The tile is a grid of colored squares.** `CLAUDE_CODE_FORCE_TERMINAL_IMAGES` is set in a terminal that can't draw Unicode placeholders, such as VS Code's. Unset it to get half-block thumbnails.

**I want real pictures in agent view or a background session.** Claude Code turns terminal images off there. If you attach from Ghostty or kitty, turn them back on in the `env` block of `~/.claude/settings.json`, then start a new session:

```json
"env": { "CLAUDE_CODE_FORCE_TERMINAL_IMAGES": "1" }
```

## Development

```bash
git clone https://github.com/Jack-261108/claude-image-view
cd claude-image-view

# Load it for one session without installing
claude --plugin-dir .

# Check it and run the tests
claude plugin validate . --strict --profile directory
claude plugin test .
```

Claude Code writes the API types into `.claude-plugin/types/` the first time it loads the mod, and `tsc -p .` type-checks it from then on. `types/base64.d.ts` fills in the native `Uint8Array` Base64 methods that the ES2023 type library does not declare.

GitHub Actions runs the same strict validation and tests on every push and pull request, pinned to Node.js 24 and Claude Code 2.1.358 (see `.github/workflows/ci.yml`).

## License

MIT. See [LICENSE](LICENSE). Original work by Jarrod Watts; this fork is maintained at [Jack-261108/claude-image-view](https://github.com/Jack-261108/claude-image-view).

## Star History

[![Star History Chart](https://api.star-history.com/svg?repos=Jack-261108/claude-image-view&type=Date)](https://star-history.com/#Jack-261108/claude-image-view&Date)
