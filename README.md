# Floatchamp

Floatchamp is a browser extension that enhances Floatplane live chat.

Current features:

- Floatplane user badges next to usernames
- BTTV global emote rendering in chat messages
- BTTV global emote reinjection into the Floatplane emote picker
- Floatchamp settings embedded in Floatplane's chat settings panel

## Stack

- `WXT`
- `Svelte`
- `TypeScript`

## Development

Install dependencies:

```bash
npm install
```

Start Chrome development:

```bash
npm run dev
```

Start Firefox development:

```bash
npm run dev:firefox
```

Run type checks:

```bash
npm run check
```

## Packaging

Build production output:

```bash
npm run build
npm run build:firefox
```

Create uploadable packages:

```bash
npm run zip
npm run zip:firefox
```

Generated artifacts are written to `.output/`.

Typical files:

- Chrome: `.output/floatchamp-<version>-chrome.zip`
- Firefox: `.output/floatchamp-<version>-firefox.zip`
- Sources: `.output/floatchamp-<version>-sources.zip`

## Firefox Review Notes

This project is bundled output, so AMO source submission is required.

Reproducible build steps:

```bash
npm install
npm run zip:firefox
```

The generated Firefox submission package will be:

```text
.output/floatchamp-<version>-firefox.zip
```

## GitHub Releases

Pushes to `main` trigger a GitHub Actions workflow that:

- installs dependencies
- builds Chrome and Firefox packages
- uploads the packages as workflow artifacts
- creates a GitHub release
- attaches Chrome, Firefox, and source archives to that release

The workflow publishes GitHub releases only. It does not submit to the Chrome Web Store or Firefox Add-ons automatically.

## Important Implementation Notes

- Floatchamp settings live inside Floatplane's own chat settings panel.
- The extension currently has no popup entrypoint.
- Avoid `innerHTML` assignment in extension code because Firefox AMO review flags it.

## Repository Files

- Main content logic: [src/entrypoints/content.ts](/Users/dir/workflow/floatchamp/src/entrypoints/content.ts)
- Extension config: [wxt.config.ts](/Users/dir/workflow/floatchamp/wxt.config.ts)
- Agent guidance: [AGENTS.md](/Users/dir/workflow/floatchamp/AGENTS.md)
