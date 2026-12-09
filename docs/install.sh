#!/bin/sh
# Installs AI User Portal and starts its admin console.
#
#   curl -fsSL https://paloaltonetworks.github.io/ai-gateway-dev-portal/install.sh | sh
#   curl -fsSL https://paloaltonetworks.github.io/ai-gateway-dev-portal/install.sh | sh -s -- --port 4200 --no-open
#
# Arguments after `sh -s --` go to `ai-user-portal admin`.
# AIUP_VERSION=vX.Y.Z installs that release instead of the latest one (v1.1 or later).
# AIUP_HOME changes where the binary goes (default ~/.ai-user-portal, binary in its bin/ folder).
set -eu

REPO="https://github.com/PaloAltoNetworks/ai-gateway-dev-portal"

say() { printf '%s\n' "$*"; }
die() { printf 'ai-user-portal install: %s\n' "$*" >&2; exit 1; }
has() { command -v "$1" >/dev/null 2>&1; }

# ── Platform ──
case "$(uname -s)" in
  Darwin) os=darwin ;;
  Linux) os=linux ;;
  MINGW* | MSYS* | CYGWIN*) die "Windows is not supported. Install WSL (Windows Subsystem for Linux) and run this command in a WSL terminal." ;;
  *) die "This operating system ($(uname -s)) is not supported. The admin console runs on macOS and Linux." ;;
esac
case "$(uname -m)" in
  arm64 | aarch64) arch=arm64 ;;
  x86_64 | amd64) arch=x64 ;;
  *) die "This processor ($(uname -m)) is not supported. Builds exist for arm64 and x86_64." ;;
esac
# A shell running under Rosetta reports x86_64 on Apple silicon; the native build is faster.
if [ "$os" = darwin ] && [ "$arch" = x64 ] && [ "$(sysctl -n sysctl.proc_translated 2>/dev/null || echo 0)" = 1 ]; then
  arch=arm64
fi
asset="ai-user-portal-$os-$arch"

if [ -n "${AIUP_VERSION:-}" ]; then
  base="$REPO/releases/download/$AIUP_VERSION"
else
  base="$REPO/releases/latest/download"
fi

# ── Tools ──
if has curl; then
  fetch() { curl -fsSL --retry 2 -o "$2" "$1"; }
elif has wget; then
  fetch() { wget -q -O "$2" "$1"; }
else
  die "Install curl or wget, then run this command again."
fi
if has shasum; then
  sha256() { shasum -a 256 "$1" | cut -d ' ' -f 1; }
elif has sha256sum; then
  sha256() { sha256sum "$1" | cut -d ' ' -f 1; }
else
  die "Install shasum or sha256sum so the download can be verified, then run this command again."
fi

# ── Download and verify ──
tmp="$(mktemp -d 2>/dev/null || mktemp -d -t aiup)"
trap 'rm -rf "$tmp"' EXIT
trap 'exit 130' INT TERM

home="${AIUP_HOME:-$HOME/.ai-user-portal}"
bin="$home/bin/ai-user-portal"
case "$bin" in "$HOME"/*) shown="~${bin#"$HOME"}" ;; *) shown="$bin" ;; esac
say "Installing AI User Portal to $shown"
if ! fetch "$base/$asset" "$tmp/$asset"; then
  if [ -n "${AIUP_VERSION:-}" ]; then
    die "Could not download $base/$asset. Check that release $AIUP_VERSION exists and that this machine can reach github.com."
  fi
  die "Could not download $base/$asset. Check that this machine can reach github.com."
fi
fetch "$base/SHA256SUMS" "$tmp/SHA256SUMS" || die "Could not download $base/SHA256SUMS, so the binary cannot be verified. Nothing was installed."

# sha256sum lines look like "<hash>  <file>" (or "<hash> *<file>" in binary mode).
want="$(awk -v f="$asset" '$2 == f || $2 == "*" f { print $1; exit }' "$tmp/SHA256SUMS")"
[ -n "$want" ] || die "SHA256SUMS has no entry for $asset. Nothing was installed."
got="$(sha256 "$tmp/$asset")"
[ "$want" = "$got" ] || die "The checksum of $asset does not match SHA256SUMS. The download may be incomplete or altered. Nothing was installed. Run the command again."

# ── Install ──
# The admin console keeps its config (with secrets) in this folder, so a new one is private to you.
if [ ! -d "$home" ]; then (umask 077 && mkdir -p "$home") || die "Could not create $home."; fi
mkdir -p "$home/bin" || die "Could not create $home/bin."
chmod 755 "$tmp/$asset"
mv -f "$tmp/$asset" "$bin" || die "Could not write $bin."
rm -rf "$tmp"
trap - EXIT

say "Start it again later with: $shown admin"
say ""

# exec replaces this shell, so Ctrl+C in this terminal stops the admin console. The console is not given
# /dev/tty as its input: Bun on macOS cannot watch that device (kqueue answers EINVAL) and the console
# crashed. Without a terminal to read, it skips "Press Enter for a new link"; started again later from
# the terminal, it has one.
exec "$bin" admin "$@" </dev/null
