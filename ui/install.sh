#!/bin/sh
# Installs the yena app: curl -fsSL https://github.com/hyenayena/yena/releases/latest/download/install.sh | sh
# Puts the binary in ~/.local/share/yena/versions/<version>/yena and links ~/.local/bin/yena to it.
# Options (after "sh -s --"): --force replaces a ~/.local/bin/yena this installer did not make (the old yena launcher).
set -eu

BASE=${YENA_RELEASE_URL:-https://github.com/hyenayena/yena/releases/latest/download}
DATA=${XDG_DATA_HOME:-$HOME/.local/share}/yena
BIN=$HOME/.local/bin
FORCE=0
for a in "$@"; do
	case $a in
	--force) FORCE=1 ;;
	*) printf 'Unknown option: %s\n' "$a" >&2; exit 2 ;;
	esac
done

die() {
	printf 'Error: %s\n' "$*" >&2
	exit 1
}

fetch() { # url file
	if command -v curl >/dev/null 2>&1; then
		case $1 in
		https://*) curl -fsSL --proto '=https' --tlsv1.2 -o "$2" "$1" ;;
		*) curl -fsSL -o "$2" "$1" ;; # a local test server (YENA_RELEASE_URL)
		esac
	elif command -v wget >/dev/null 2>&1; then
		wget -q -O "$2" "$1"
	else
		die 'curl or wget is needed'
	fi
}

hash256() {
	if command -v sha256sum >/dev/null 2>&1; then
		sha256sum "$1" | cut -d' ' -f1
	elif command -v shasum >/dev/null 2>&1; then
		shasum -a 256 "$1" | cut -d' ' -f1
	else
		die 'sha256sum or shasum is needed to check the download'
	fi
}

os=$(uname -s)
arch=$(uname -m)
case $arch in
x86_64 | amd64) arch=x64 ;;
arm64 | aarch64) arch=arm64 ;;
*) die "no yena build for $arch" ;;
esac
case $os in
Darwin) target=darwin-$arch ;;
Linux)
	target=linux-$arch
	if [ -e /lib/ld-musl-x86_64.so.1 ] || [ -e /lib/ld-musl-aarch64.so.1 ] || (ldd --version 2>&1 | grep -qi musl); then target=$target-musl; fi
	;;
*) die "no yena build for $os (on Windows: irm https://github.com/hyenayena/yena/releases/latest/download/install.ps1 | iex)" ;;
esac

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
fetch "$BASE/manifest.json" "$tmp/manifest.json" || die 'could not download the release manifest'
version=$(sed -n 's/^[[:space:]]*"version": "\([0-9][0-9.]*\)",$/\1/p' "$tmp/manifest.json" | head -n1)
entry=$(sed -n "/\"$target\": {/,/}/p" "$tmp/manifest.json")
name=$(printf '%s\n' "$entry" | sed -n 's/.*"name": "\(yena-[a-z0-9-]*\)".*/\1/p')
sum=$(printf '%s\n' "$entry" | sed -n 's/.*"sha256": "\([0-9a-f]\{64\}\)".*/\1/p')
[ -n "$version" ] && [ -n "$name" ] && [ -n "$sum" ] || die "the release has no build for $target"

link=$BIN/yena
if [ -e "$link" ] || [ -L "$link" ]; then
	case $(readlink "$link" 2>/dev/null || true) in
	"$DATA"/versions/*) ;;
	*) [ "$FORCE" = 1 ] || die "$link exists and was not made by this installer (the old yena launcher?). To replace it: curl -fsSL $BASE/install.sh | sh -s -- --force" ;;
	esac
fi

printf 'Downloading yena %s for %s…\n' "$version" "$target"
fetch "$BASE/$name" "$tmp/yena" || die "could not download $name"
[ "$(hash256 "$tmp/yena")" = "$sum" ] || die 'the download does not match the release manifest; nothing was installed'

dir=$DATA/versions/$version
mkdir -p "$dir" "$BIN"
chmod 755 "$tmp/yena"
mv -f "$tmp/yena" "$dir/yena"
ln -sfn "$dir/yena" "$BIN/.yena.tmp.$$"
mv -f "$BIN/.yena.tmp.$$" "$link"

printf 'Installed yena %s: %s\n' "$version" "$link"
case ":$PATH:" in
*":$BIN:"*) ;;
*) printf '%s is not on your PATH; add this line to your shell profile, then open a new terminal:\n  export PATH="$HOME/.local/bin:$PATH"\n' "$BIN" ;;
esac
printf 'Next: on the server run "./yenapi pair", then here: yena connect <code>\n'
