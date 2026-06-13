# Floatchamp Agent Notes

## Project Shape

- Floatchamp is a `WXT` + `Svelte` browser extension for Floatplane live chat.
- The main feature logic currently lives in [src/entrypoints/content.ts](/Users/dir/workflow/floatchamp/src/entrypoints/content.ts).
- There is no popup UI anymore. Settings are injected into Floatplane's in-page chat settings panel.

## Important Behavior Constraints

- Do not reintroduce an extension popup unless explicitly requested.
- Keep Floatchamp settings inside the Floatplane settings panel.
- BTTV picker injection must tolerate Floatplane rebuilding the emote picker DOM.
- Avoid `innerHTML` assignment in extension code. AMO flags it during review.

## Build / Validation

- Install deps: `npm install`
- Type check: `npm run check`
- Chrome package: `npm run zip`
- Firefox package: `npm run zip:firefox`

## Firefox / AMO Notes

- Firefox packaging depends on `browser_specific_settings.gecko` metadata in [wxt.config.ts](/Users/dir/workflow/floatchamp/wxt.config.ts).
- AMO source review expects reproducible build instructions.
- Current reviewer-safe upload artifacts are generated under `.output/`.

## Release Expectations

- `main` pushes should be releasable.
- Keep `package.json` version aligned with intentional release tags when making a real versioned release.
- GitHub Actions should package Chrome and Firefox artifacts and publish them as GitHub release assets.
