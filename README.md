# inline-images

A [Claude Code](https://claude.com/claude-code) mod that draws pictures inline in the terminal transcript, under the row of the tool call they belong to.

![A picture Claude sent, drawn under its row](docs/sent-picture.png)

- **A picture Claude sends you** (`SendUserFile`, the row that reads `[image] path`) is drawn large.
- **An image file Claude reads** (`Read`) gets a small preview under the `Read N files` line. `ctrl+o` shows it large.
- **In the fullscreen layout** (`/tui fullscreen`), a click on a picture switches it between the two sizes.

![Previews of two image files Claude read](docs/read-previews.png)

Where the terminal cannot show pictures, the mod leaves every row exactly as Claude Code draws it.

## Install

At the prompt of a Claude Code session in a terminal:

```
/plugin install inline-images --marketplace comdet/claude-code-inline-images
```

Answer `y` to add the marketplace, then pick a scope (the user scope loads it in every session). From a shell, the same is:

```sh
claude plugin install inline-images --marketplace comdet/claude-code-inline-images
```

## Terminals

Pictures are drawn with Claude Code's own `Image` element, which uses the kitty graphics protocol with Unicode placeholders.

| Terminal | What to do |
| --- | --- |
| kitty 0.28 or later, Ghostty | Nothing. Claude Code recognizes them. |
| Another terminal that implements kitty Unicode placeholders | Start Claude Code with `CLAUDE_CODE_FORCE_TERMINAL_IMAGES=1`. |
| Warp | Not yet: Warp does not implement placeholders ([warpdotdev/warp#6210](https://github.com/warpdotdev/warp/issues/6210)). It works in a Warp built from [this branch](https://github.com/comdet/warp/tree/warp-2026.11.11-kitty-placeholders/.local-build), which adds [warpdotdev/warp#16312](https://github.com/warpdotdev/warp/pull/16312) and sets Claude Code up by itself, this mod included. An unofficial build for Apple Silicon Macs is in its [releases](https://github.com/comdet/warp/releases). |
| Terminal.app, iTerm2, the VS Code terminal, tmux | Not supported: rows are left alone. |

`CLAUDE_CODE_FORCE_TERMINAL_IMAGES` is an undocumented switch of Claude Code and may change. Do not set it in a terminal without placeholder support: it prints stray characters where the pictures would be.

## Notes

- Claude has the `SendUserFile` tool while Remote Control is on (`/remote-control`).
- On macOS any format `sips` reads is shown (PNG, JPEG, GIF, WebP, HEIC and more). Elsewhere only PNG files are, and that path is untested.
- The terminal reads each picture from a scaled PNG copy the mod keeps under `$TMPDIR/claude-inline-images` (640 pixels on the long side for a preview, 2048 for the large size). A picture in the transcript therefore stays the same after its file changes, and a long session stays light for the terminal. The folder is safe to delete.
- A click needs the fullscreen layout because it is the only one in which Claude Code reports clicks.
- A folded run of reads shows at most 8 previews.

## How it was checked

- `claude plugin test .`: 8 tests of the hooks.
- Real Claude Code (2.1.340), run in a pseudo-terminal that answers as kitty, as Ghostty, as a plain terminal and as a Warp with placeholder support: the kitty graphics commands it sent (which file, how many cells), `ctrl+o`, and clicks in the fullscreen layout.
- On a real screen: a Warp built from the branch above, on macOS. It has not been looked at in a real kitty or Ghostty window.

## Develop

```sh
claude --plugin-dir .       # a session with the mod loaded from this folder
claude plugin validate .
claude plugin test .
INLINE_IMAGES_TRACE=/tmp/inline-images.log claude --plugin-dir .   # one line per row the mod looked at
```

## License

MIT
