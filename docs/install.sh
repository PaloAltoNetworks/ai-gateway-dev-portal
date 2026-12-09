#!/bin/sh
# Installs AI User Portal and starts its admin console.
#
#   curl -fsSL https://paloaltonetworks.github.io/ai-gateway-dev-portal/install.sh | sh
#   curl -fsSL https://paloaltonetworks.github.io/ai-gateway-dev-portal/install.sh | sh -s -- --port 4200 --no-open
#
# Arguments after `sh -s --` go to `ai-user-portal admin`.
# AIUP_VERSION=vX.Y.Z installs that release instead of the latest one (v1.1 or later).
# AIUP_HOME changes where the binary goes (default ~/.ai-user-portal, binary in its bin/ folder).
# It prints one line per step, with colour and marks on a terminal and plain ASCII in a pipe or a file.
set -eu

REPO="https://github.com/PaloAltoNetworks/ai-gateway-dev-portal"

# ── Output ──
# A stream gets colour and marks only when it is a terminal, NO_COLOR is unset (no-color.org) and TERM is
# not dumb. The marks (check, cross, arrow) are UTF-8 written as octal escapes, so this file stays ASCII.
styled() { [ -t "$1" ] && [ -z "${NO_COLOR:-}" ] && [ "${TERM:-}" != dumb ]; }
esc="$(printf '\033')"
if styled 1; then
  bold="${esc}[1m" dim="${esc}[2m" off="${esc}[0m"
  mark_ok="${esc}[32m$(printf '\342\234\223')$off" mark_warn="${esc}[33m!$off" mark_run="$dim$(printf '\342\206\222')$off"
  erase="$(printf '\r')${esc}[K"
else
  bold='' dim='' off='' mark_ok='ok' mark_warn='!!' mark_run='' erase=''
fi
# While a slow step shows its running line, this holds the code that erases it, so the next line replaces it.
open=''

say() { printf '%s\n' "$*"; }
# step MARK LABEL TEXT [NOTE]: one finished step.
step() {
  printf '%s  %s %s%-10s%s%s' "$open" "$1" "$bold" "$2" "$off" "$3"
  if [ -n "${4:-}" ]; then printf ' %s(%s)%s' "$dim" "$4" "$off"; fi
  printf '\n'
  open=''
}
ok() { step "$mark_ok" "$@"; }
warn() { step "$mark_warn" "$@"; }
# running LABEL TEXT: on a terminal, shows a slow step while it runs. Pipes and files get only the result.
running() {
  if [ -n "$erase" ]; then
    printf '  %s %s%-10s%s%s' "$mark_run" "$bold" "$1" "$off" "$2"
    open="$erase"
  fi
}
# die MESSAGE [DETAIL]: prints on stderr and exits with status 1.
die() {
  printf '%s' "$open"
  if styled 2; then
    printf '  %s %s\n' "${esc}[31m$(printf '\342\234\227')${esc}[0m" "$1" >&2
    if [ -n "${2:-}" ]; then printf '    %s%s%s\n' "${esc}[2m" "$2" "${esc}[0m" >&2; fi
  else
    printf 'ai-user-portal install: %s\n' "$1" >&2
    if [ -n "${2:-}" ]; then printf '    %s\n' "$2" >&2; fi
  fi
  exit 1
}
has() { command -v "$1" >/dev/null 2>&1; }

if [ -n "${AIUP_VERSION:-}" ]; then
  say "${bold}Installing AI User Portal ${AIUP_VERSION#v}${off}"
else
  say "${bold}Installing AI User Portal${off}"
fi
say ""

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
note=''
# A shell running under Rosetta reports x86_64 on Apple silicon; the native build is faster.
if [ "$os" = darwin ] && [ "$arch" = x64 ] && [ "$(sysctl -n sysctl.proc_translated 2>/dev/null || echo 0)" = 1 ]; then
  arch=arm64
  note='this shell runs under Rosetta, so the native arm64 build is used'
fi
asset="ai-user-portal-$os-$arch"
ok Platform "$os/$arch" "$note"

if [ -n "${AIUP_VERSION:-}" ]; then
  base="$REPO/releases/download/$AIUP_VERSION"
  ok Version "$AIUP_VERSION" "from AIUP_VERSION"
else
  base="$REPO/releases/latest/download"
  ok Version "latest release"
fi

# ── Tools ──
# Download errors go to a file, so they cannot break a running line; die shows the last one.
if has curl; then
  fetch() { curl -fsSL --retry 2 -o "$2" "$1" 2>"$tmp/fetch.log"; }
elif has wget; then
  fetch() { wget -q -O "$2" "$1" 2>"$tmp/fetch.log"; }
else
  die "Install curl or wget, then run this command again."
fi
fetch_error() { tail -n 1 "$tmp/fetch.log" 2>/dev/null || true; }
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
trap 'if [ -n "$open" ]; then printf "\n"; fi; exit 130' INT TERM

home="${AIUP_HOME:-$HOME/.ai-user-portal}"
bin="$home/bin/ai-user-portal"
case "$bin" in "$HOME"/*) shown="~${bin#"$HOME"}" ;; *) shown="$bin" ;; esac
host="${REPO#https://}"
host="${host%%/*}"

running Download "$asset from $host"
if ! fetch "$base/$asset" "$tmp/$asset"; then
  if [ -n "${AIUP_VERSION:-}" ]; then
    die "Could not download $base/$asset. Check that release $AIUP_VERSION exists and that this machine can reach github.com." "$(fetch_error)"
  fi
  die "Could not download $base/$asset. Check that this machine can reach github.com." "$(fetch_error)"
fi
size="$(wc -c <"$tmp/$asset" | awk '{ printf "%.1f MB", $1 / 1048576 }')"
ok Download "$asset from $host" "$size"

running Verify "SHA256 against SHA256SUMS"
fetch "$base/SHA256SUMS" "$tmp/SHA256SUMS" || die "Could not download $base/SHA256SUMS, so the binary cannot be verified. Nothing was installed." "$(fetch_error)"

# sha256sum lines look like "<hash>  <file>" (or "<hash> *<file>" in binary mode).
want="$(awk -v f="$asset" '$2 == f || $2 == "*" f { print $1; exit }' "$tmp/SHA256SUMS")"
[ -n "$want" ] || die "SHA256SUMS has no entry for $asset. Nothing was installed."
got="$(sha256 "$tmp/$asset")"
[ "$want" = "$got" ] || die "The checksum of $asset does not match SHA256SUMS. The download may be incomplete or altered. Nothing was installed. Run the command again."
ok Verify "SHA256 matches SHA256SUMS" "sha256 $(printf '%.12s' "$got")..."

# ── Install ──
note=''
# The admin console keeps its config (with secrets) in this folder, so a new one is private to you.
if [ ! -d "$home" ]; then (umask 077 && mkdir -p "$home") || die "Could not create $home."; note='new folder, private to you'; fi
mkdir -p "$home/bin" || die "Could not create $home/bin."
chmod 755 "$tmp/$asset"
if [ -e "$bin" ]; then note='replaced the earlier copy'; fi
mv -f "$tmp/$asset" "$bin" || die "Could not write $bin."
rm -rf "$tmp"
trap - EXIT
ok Install "$shown" "$note"

# Its input is /dev/null so it cannot read the rest of this script from the pipe of `curl | sh`.
running Test "ai-user-portal --version"
if version="$("$bin" --version </dev/null 2>/dev/null)" && [ -n "$version" ]; then
  ok Test "ai-user-portal --version prints $version"
else
  version="${AIUP_VERSION:-}"
  version="${version#v}"
  warn Test "ai-user-portal --version failed, so the admin console may not start."
fi

say ""
say "${bold}AI User Portal${version:+ $version} is installed${off} in ${shown%/*}."
say "Start it again later with: ${bold}$shown admin${off}"
say ""
say "Starting the admin console."
say ""

# exec replaces this shell, so Ctrl+C in this terminal stops the admin console. The console is not given
# /dev/tty as its input: Bun on macOS cannot watch that device (kqueue answers EINVAL) and the console
# crashed. Without a terminal to read, it skips "Press Enter for a new link"; started again later from
# the terminal, it has one.
exec "$bin" admin "$@" </dev/null
