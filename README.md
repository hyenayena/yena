# Yena

A terminal workspace with an assistant. This is the app, the ui of a [yenapi](https://github.com/hyenayena/yenapi) server: one binary (Bun) for macOS, Linux and Windows that pairs with the server and drives it over the yena link protocol (`protocol/`, a copy of yenapi's).

The server (yenapi, in a Docker container) runs the modules: the chat with Claude Code, projects, tasks, the scheduler, accounts and more. The app draws the console, the chat and the modules' views and runs nothing itself.

Yena is an independent project. It is not made, endorsed or supported by Anthropic. Using Claude through it is subject to Anthropic's terms; see the yenapi README, section "Anthropic's rules": use only your own accounts, a subscription only through Claude Code's own login, anything automated on an API key.

The monolith this repository used to be (host and console in one container) is on the `monolith` branch.

## Install
- macOS and Linux: `curl -fsSL https://github.com/hyenayena/yena/releases/latest/download/install.sh | sh`
  (`sh -s -- --force` replaces an old yena launcher in `~/.local/bin`).
- Windows (PowerShell): `irm https://github.com/hyenayena/yena/releases/latest/download/install.ps1 | iex`

Then on the server `./yenapi pair`, and here `yena connect`: it asks for the code in a hidden input (a code on the command line would stay in the shell's history; `yena connect <code>` still works). The app checks for a new version once a day and installs it for the next start (`yena update` does it now); it takes only a release whose manifest is signed with the release key built into it.

When the chat's answer is ready, or it waits for a permission or an answer, and the window is not in front, the computer shows a notification (iTerm2, WezTerm and Ghostty show their own; otherwise macOS's or `notify-send`). In a terminal that does not report its focus only turns longer than 30 s do. Only the chat shown in the window counts. `notify off` turns it off, `notify test` sends one.

The console can be closed, and the computer can sleep: chats go on in the server. The next `yena` opens the chat that is at work, or that finished meanwhile, with its whole turn. After a sleep the app finds the lost connection within a few seconds, joins again and shows what it missed at once.

The last 200 messages you sent (↑ and Ctrl+R in the chat) are kept between runs in the app's own folder (`sent.jsonl`, readable only by you). Delete the file to forget them.

## Develop
- `bun install`, then `bun run modules`: core (the Ink app the console is) is built into the app from its repository at the commit `modules.lock.json` names, checked out in `.modules/core` (not committed). `YENA_MODULES_FROM=<folder>` clones from a local checkout (`<folder>/core`) instead; a `.modules/core` that is a link to a working checkout is left as it is.
- `bun test`, `bun run typecheck`, `bun run build` (one binary in `dist/yena`).
- `bun src/cli.ts …` runs it from the source (it never updates itself then).
- On a terminal `yena` is core's Ink console, the monolith's; its commands come from the server's catalogue and run there. `YENA_UI_LINE=1` (or no terminal) gives the plain line console instead.
- `src/api.ts` is a copy of yenapi's `src/api.ts` (types only, which core imports): `YENAPI_DIR=<yenapi checkout> bun test` checks they are the same.
- Tests and second copies: `YENA_UI_DIR=<folder>` keeps the app's files there, `YENA_UI_KEYSTORE=file` keeps the device key in a passphrase-locked file instead of the platform's store.

## Release
GitHub Actions builds and publishes releases (`.github/workflows/release.yml`); `ci.yml` typechecks and tests every push.
1. Once: `bun scripts/release.ts keygen` makes the release key outside the repository (`~/.config/yena-release/release-key.pem`, or `$YENA_RELEASE_KEY`) and prints its public half: add it to `src/update/release-key.ts`. Put the private key (the whole PEM) in the repository's Actions secret `YENA_RELEASE_KEY`, and keep a backup of it: without it no update reaches installed apps.
2. Set the version in `package.json`, commit, then tag and push: `git tag v<version> && git push origin v<version>`. The workflow checks the tag against `package.json`, tests, builds every target, signs `manifest.json` and publishes the release `v<version>` (marked latest) with the binaries, the manifest, its signature and the installers.
3. By hand instead: `bun scripts/release.ts build` writes the same files to `dist/release/<version>/`; publish them as that release.

## License

MIT, see [LICENSE](LICENSE).
