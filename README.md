# Pulse Graph

A lightweight 2D graph view for [Obsidian](https://obsidian.md). Hover a note and light pulses travel along its links, while the rest of the graph dims.

![Hovering a note sends light pulses along its links](images/demo.png)

## Why Pulse Graph?

It keeps the familiar look of the default graph view, but makes connections easier to follow. Pulses appear only for the note you select, only when you need them, because a graph where everything pulses at once is hard to read.

## Features

- **Pulses on hover**: see at a glance what a note is connected to.
- **Info panel**: title, link count, folder, tags and a short excerpt of the hovered note.
- **Stays still while you write**: the layout only moves when notes or links are added or removed.
- **Adjustable look**: colors, glow, pulses, link curves and layout forces, each with its own reset button.
- **Dark and light backgrounds**: use the built-in background or follow your theme.

## How to use

Click the network icon in the ribbon, or run **Pulse Graph: Open graph** from the command palette.

| Action | Mouse | Touch |
| --- | --- | --- |
| Show a note's links | Hover | Tap |
| Open a note | Click | Tap again |
| Open in a new tab | Ctrl/Cmd + click, or middle click | |
| Move a note | Drag the note | Drag the note |
| Pan | Drag the background | Drag the background |
| Zoom | Scroll | Pinch |

Notes are colored by their top-level folder. Only links between existing Markdown notes are shown.

## Manual installation

1. Download `main.js`, `manifest.json` and `styles.css` from the latest release.
2. Put them in `<your vault>/.obsidian/plugins/pulse-graph/`.
3. Reload Obsidian and turn on **Pulse Graph** under **Settings → Community plugins**.

## Privacy

Pulse Graph makes no network requests and never changes your notes. It only reads them to draw the graph and show excerpts.

## Development

```sh
npm install
npm run build
```

## License

[MIT](LICENSE). Bundled third-party code is listed in [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md).
