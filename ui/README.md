# Yena, the app

The ui of a [yenapi](https://github.com/hyenayena/yenapi) server: one binary (Bun) for macOS, Linux and Windows that pairs with the server and drives it over the yena link protocol (`protocol/`, a copy of yenapi's).

## Install
- macOS and Linux: `curl -fsSL https://github.com/hyenayena/yena/releases/latest/download/install.sh | sh`
  (`sh -s -- --force` replaces an old yena launcher in `~/.local/bin`).
- Windows (PowerShell): `irm https://github.com/hyenayena/yena/releases/latest/download/install.ps1 | iex`

Then on the server `./yenapi pair`, and here `yena connect <code>`. The app checks for a new version once a day and installs it for the next start (`yena update` does it now); it takes only a release whose manifest is signed with the release key built into it.

## Develop
- `bun install`, `bun test`, `bun run typecheck`
- `bun src/cli.ts …` runs it from the source (it never updates itself then).
- Tests and second copies: `YENA_UI_DIR=<folder>` keeps the app's files there, `YENA_UI_KEYSTORE=file` keeps the device key in a passphrase-locked file instead of the platform's store.

## Release
1. Once: `bun scripts/release.ts keygen` makes the release key outside the repository (`~/.config/yena-release/release-key.pem`, or `$YENA_RELEASE_KEY`) and prints its public half for `src/update/release-key.ts`. Keep a backup of the private key: without it no update reaches installed apps.
2. Set the version in `package.json`, then `bun scripts/release.ts build`: every target, `manifest.json` and its signature in `dist/release/<version>/`.
3. Publish every file there as the GitHub release `ui-v<version>` of hyenayena/yena (marked latest).
