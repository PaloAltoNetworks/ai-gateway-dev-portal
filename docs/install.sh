#!/bin/sh
# Installs AI User Portal and starts its admin console.
#
#   curl -fsSL https://paloaltonetworks.github.io/ai-user-portal/install.sh | sh
#   curl -fsSL https://paloaltonetworks.github.io/ai-user-portal/install.sh | sh -s -- --port 4200 --no-open
#
#   curl -fsSL https://paloaltonetworks.github.io/ai-user-portal/install.sh | sh -s -- up --creds sa.txt --gateway URL --yes
#
# Arguments after `sh -s --` go to `ai-user-portal admin`, or, starting with up, to `ai-user-portal up`, which sets
# up without a browser.
# AIUP_VERSION=vX.Y.Z installs that release instead of the latest one (v1.1 or later).
# AIUP_HOME changes where the binary goes (default ~/.ai-user-portal, binary in its bin/ folder).
# Prints a live progress bar and step transitions on a terminal, and plain ASCII in a pipe or a file.
set -eu

REPO="https://github.com/PaloAltoNetworks/ai-user-portal"
BASE_URL="${AIUP_BASE_URL:-}"

# ── Output & Palette ──
# Colour and animation turn on only when the stream is a terminal, NO_COLOR is unset (no-color.org) and
# TERM is not dumb. Glyphs (check, cross, braille spinner, bar blocks) are UTF-8 octal escapes so this
# file stays pure ASCII.
styled() { [ -t "$1" ] && [ -z "${NO_COLOR:-}" ] && [ "${TERM:-}" != dumb ]; }
esc="$(printf '\033')"
cr="$(printf '\r')"
use_tty=0
if styled 1; then
  use_tty=1
  bold="${esc}[1m" dim="${esc}[2m" off="${esc}[0m"
  case "${COLORTERM:-}" in
    truecolor | 24bit)
      accent="${esc}[38;2;143;163;255m"
      accent_bar="${esc}[38;2;52;81;224m"
      accent_hi="${esc}[38;2;165;180;252m"
      track="${esc}[38;2;63;63;70m"
      green="${esc}[38;2;74;222;128m"
      amber="${esc}[38;2;251;191;36m"
      ;;
    *)
      accent="${esc}[38;5;111m"
      accent_bar="${esc}[38;5;62m"
      accent_hi="${esc}[38;5;147m"
      track="${esc}[38;5;238m"
      green="${esc}[32m"
      amber="${esc}[33m"
      ;;
  esac
  mark_ok="${green}$(printf '\342\234\223')${off}"
  mark_warn="${amber}!${off}"
  mark_dot="${accent}$(printf '\342\227\206')${off}"
  bar_fill="$(printf '\342\224\201')"
  bar_empty="$(printf '\342\224\200')"
  bar_head="$(printf '\342\225\270')"
  rule_ch="$(printf '\342\224\200')"
  erase="${cr}${esc}[K"
  hide_cursor="${esc}[?25l"
  show_cursor="${esc}[?25h"
else
  bold='' dim='' off='' accent='' accent_bar='' accent_hi='' track='' green='' amber=''
  mark_ok='ok' mark_warn='!!' mark_dot='*'
  bar_fill='=' bar_empty='-' bar_head='>' rule_ch='-'
  erase='' hide_cursor='' show_cursor=''
fi

# Track open status line, hidden cursor, temp dir and any background child so cleanup is always clean.
open=''
cursor_hidden=0
tmp=''
bg_pid=''

cursor_hide() {
  if [ "$use_tty" = 1 ] && [ "$cursor_hidden" = 0 ]; then
    printf '%s' "$hide_cursor"
    cursor_hidden=1
  fi
}

cursor_restore() {
  if [ "$cursor_hidden" = 1 ]; then
    printf '%s' "$show_cursor"
    cursor_hidden=0
  fi
}

cleanup() {
  if [ -n "$bg_pid" ]; then
    kill "$bg_pid" 2>/dev/null || true
    wait "$bg_pid" 2>/dev/null || true
    bg_pid=''
  fi
  cursor_restore
  if [ -n "$tmp" ]; then
    rm -rf "$tmp"
    tmp=''
  fi
}

on_signal() {
  if [ -n "$open" ]; then printf '\n'; open=''; fi
  cleanup
  exit 130
}

trap cleanup EXIT
trap on_signal INT TERM HUP

now_s() { date +%s; }
elapsed_note() {
  _dt=$(($(now_s) - $1))
  if [ "$_dt" -lt 1 ]; then printf '<1s'; else printf '%ds' "$_dt"; fi
}

say() { printf '%s\n' "$*"; }

# step MARK LABEL TEXT [NOTE]: one finished step.
step() {
  printf '%s  %s %s%-10s%s%s' "$open" "$1" "$bold" "$2" "$off" "$3"
  if [ -n "${4:-}" ]; then printf '  %s%s%s' "$dim" "$4" "$off"; fi
  printf '\n'
  open=''
}
ok() { step "$mark_ok" "$@"; }
warn() { step "$mark_warn" "$@"; }

# die MESSAGE [DETAIL]: restores cursor, prints on stderr and exits with status 1.
die() {
  if [ -n "$open" ]; then printf '%s' "$open"; open=''; fi
  cursor_restore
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

# Repeat a single-glyph string N times without external subshells in tight loops.
repeat_str() {
  _n=$1
  _ch=$2
  _out=''
  while [ "$_n" -gt 0 ]; do
    _out="${_out}${_ch}"
    _n=$((_n - 1))
  done
  printf '%s' "$_out"
}

# Spin frame by index 0..9 (braille dots on TTY).
spin_frame() {
  case $(($1 % 10)) in
    0) printf '\342\240\213' ;;
    1) printf '\342\240\231' ;;
    2) printf '\342\240\271' ;;
    3) printf '\342\240\270' ;;
    4) printf '\342\240\274' ;;
    5) printf '\342\240\264' ;;
    6) printf '\342\240\246' ;;
    7) printf '\342\240\247' ;;
    8) printf '\342\240\207' ;;
    *) printf '\342\240\217' ;;
  esac
}

# Format byte count into human-readable units (B / KB / MB).
fmt_bytes() {
  awk -v b="${1:-0}" 'BEGIN {
    if (b >= 1048576) printf "%.1f MB", b / 1048576
    else if (b >= 1024) printf "%.0f KB", b / 1024
    else printf "%d B", b
  }'
}

# Render one progress bar line: render_bar FRAME PCT TRANSFERRED TOTAL SPEED
render_bar() {
  _frame=$1 _pct=$2 _done=$3 _tot=$4 _spd=$5
  _width=24
  _filled=$((_pct * _width / 100))
  if [ "$_filled" -gt "$_width" ]; then _filled=$_width; fi
  _rest=$((_width - _filled))
  _bar_a=$(repeat_str "$_filled" "$bar_fill")
  if [ "$_rest" -gt 0 ] && [ "$_filled" -gt 0 ] && [ "$_pct" -lt 100 ]; then
    _bar_b="${accent_hi}${bar_head}${track}$(repeat_str $((_rest - 1)) "$bar_empty")"
  else
    _bar_b="${track}$(repeat_str "$_rest" "$bar_empty")"
  fi
  _sp=$(spin_frame "$_frame")
  _meta="${_pct}%"
  if [ -n "$_done" ] && [ -n "$_tot" ]; then
    _meta="${_meta}  ${_done} / ${_tot}"
  elif [ -n "$_done" ]; then
    _meta="${_meta}  ${_done}"
  fi
  if [ -n "$_spd" ]; then
    _meta="${_meta}  ${_spd}"
  fi
  printf '%s  %s%s%s %s%-10s%s%s%s%s%s  %s%s%s' \
    "$erase" "$accent" "$_sp" "$off" "$bold" "Download" "$off" \
    "$accent_bar" "$_bar_a" "$_bar_b" "$off" "$dim" "$_meta" "$off"
  open="$erase"
}

# Render one indeterminate download line (when Content-Length is unknown).
render_pulse() {
  _frame=$1 _done=$2 _spd=$3
  _width=24
  _pos=$((_frame % _width))
  _seg=5
  _left=$_pos
  if [ $((_left + _seg)) -gt "$_width" ]; then _seg=$((_width - _left)); fi
  _right=$((_width - _left - _seg))
  _bar="${track}$(repeat_str "$_left" "$bar_empty")${accent_hi}$(repeat_str "$_seg" "$bar_fill")${track}$(repeat_str "$_right" "$bar_empty")${off}"
  _sp=$(spin_frame "$_frame")
  _meta="${_done:-connecting}"
  if [ -n "$_spd" ]; then _meta="${_meta}  ${_spd}"; fi
  printf '%s  %s%s%s %s%-10s%s%s  %s%s%s' \
    "$erase" "$accent" "$_sp" "$off" "$bold" "Download" "$off" \
    "$_bar" "$dim" "$_meta" "$off"
  open="$erase"
}

# Run a short step with a live braille spinner on a TTY: spin_run LABEL TEXT COMMAND [ARGS...]
spin_run() {
  _label=$1 _text=$2
  shift 2
  if [ "$use_tty" = 0 ]; then
    "$@"
    return $?
  fi
  cursor_hide
  "$@" &
  bg_pid=$!
  _f=0
  while kill -0 "$bg_pid" 2>/dev/null; do
    _sp=$(spin_frame "$_f")
    printf '%s  %s%s%s %s%-10s%s%s' "$erase" "$accent" "$_sp" "$off" "$bold" "$_label" "$off" "$_text"
    open="$erase"
    _f=$((_f + 1))
    sleep 0.08 2>/dev/null || sleep 1
  done
  set +e
  wait "$bg_pid"
  _rc=$?
  set -e
  bg_pid=''
  return "$_rc"
}

# Header
if [ "$use_tty" = 1 ]; then
  say ""
  if [ -n "${AIUP_VERSION:-}" ]; then
    say "  ${mark_dot}  ${bold}AI User Portal${off}  ${dim}${AIUP_VERSION#v}${off}"
  else
    say "  ${mark_dot}  ${bold}AI User Portal${off}  ${dim}Prisma AIRS AI Gateway${off}"
  fi
  say "  ${track}$(repeat_str 46 "$rule_ch")${off}"
  say ""
else
  if [ -n "${AIUP_VERSION:-}" ]; then
    say "Installing AI User Portal ${AIUP_VERSION#v}"
  else
    say "Installing AI User Portal"
  fi
  say ""
fi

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
  note='Rosetta detected, using native arm64'
fi
asset="ai-user-portal-$os-$arch"
ok Platform "$os/$arch" "$note"

if [ -n "$BASE_URL" ]; then
  base="${BASE_URL%/}"
  if [ -n "${AIUP_VERSION:-}" ]; then
    ok Version "$AIUP_VERSION" "from AIUP_VERSION"
  else
    ok Version "custom mirror"
  fi
elif [ -n "${AIUP_VERSION:-}" ]; then
  base="$REPO/releases/download/$AIUP_VERSION"
  ok Version "$AIUP_VERSION" "from AIUP_VERSION"
else
  base="$REPO/releases/latest/download"
  ok Version "latest release"
fi

# ── Tools ──
if has curl; then
  downloader=curl
  fetch_quiet() { curl -fsSL --retry 2 -o "$2" "$1" 2>"$tmp/fetch.log"; }
elif has wget; then
  downloader=wget
  fetch_quiet() { wget -q -O "$2" "$1" 2>"$tmp/fetch.log"; }
else
  die "Install curl or wget, then run this command again."
fi
fetch_error() {
  # Return the last meaningful error line (skip curl meter fragments).
  awk '/^[[:space:]]*curl:/ || /^[[:space:]]*wget:/ || /ERROR/ || /404/ || /Failed/ { line = $0 }
       END { if (line != "") print line }' "$tmp/fetch.log" 2>/dev/null || \
    tail -n 1 "$tmp/fetch.log" 2>/dev/null || true
}
if has shasum; then
  sha256() { shasum -a 256 "$1" | cut -d ' ' -f 1; }
elif has sha256sum; then
  sha256() { sha256sum "$1" | cut -d ' ' -f 1; }
else
  die "Install shasum or sha256sum so the download can be verified, then run this command again."
fi

# Download with live progress bar on a TTY, quiet on pipes/CI.
fetch_with_progress() {
  _url=$1 _dest=$2
  if [ "$use_tty" = 0 ]; then
    fetch_quiet "$_url" "$_dest"
    return $?
  fi

  cursor_hide
  # Probe Content-Length via a fast HEAD request so we can show percentage even if the file grows quickly.
  # Use tolower() instead of IGNORECASE=1 for BSD/macOS awk compatibility.
  _total=0
  if [ "$downloader" = curl ]; then
    _total=$(curl -fsSIL --max-time 5 "$_url" 2>/dev/null \
      | awk 'tolower($1) == "content-length:" { gsub(/\r/, "", $2); v = $2 } END { print v + 0 }' \
      || echo 0)
    curl -fsSL --retry 2 -o "$_dest" "$_url" 2>"$tmp/fetch.log" &
  else
    wget -q -O "$_dest" "$_url" 2>"$tmp/fetch.log" &
  fi
  bg_pid=$!

  _t0=$(now_s)
  _f=0
  while kill -0 "$bg_pid" 2>/dev/null; do
    _bytes=0
    if [ -f "$_dest" ]; then
      _bytes=$(wc -c <"$_dest" 2>/dev/null | awk '{ print $1 + 0 }')
    fi
    _dt=$(($(now_s) - _t0))
    _spd=''
    if [ "$_dt" -gt 0 ] && [ "$_bytes" -gt 0 ]; then
      _spd="$(fmt_bytes $((_bytes / _dt)))/s"
    fi
    if [ "${_total:-0}" -gt 0 ]; then
      _pct=$((_bytes * 100 / _total))
      if [ "$_pct" -gt 99 ]; then _pct=99; fi
      render_bar "$_f" "$_pct" "$(fmt_bytes "$_bytes")" "$(fmt_bytes "$_total")" "$_spd"
    else
      if [ "$_bytes" -gt 0 ]; then
        render_pulse "$_f" "$(fmt_bytes "$_bytes")" "$_spd"
      else
        render_pulse "$_f" "connecting" ""
      fi
    fi
    _f=$((_f + 1))
    sleep 0.08 2>/dev/null || sleep 1
  done

  set +e
  wait "$bg_pid"
  _rc=$?
  set -e
  bg_pid=''

  if [ "$_rc" = 0 ] && [ -f "$_dest" ]; then
    _final=$(wc -c <"$_dest" 2>/dev/null | awk '{ print $1 + 0 }')
    render_bar "$_f" 100 "$(fmt_bytes "$_final")" "$(fmt_bytes "$_final")" ""
  fi
  return "$_rc"
}

# ── Download and verify ──
tmp="$(mktemp -d 2>/dev/null || mktemp -d -t aiup)"

home="${AIUP_HOME:-$HOME/.ai-user-portal}"
bin="$home/bin/ai-user-portal"
case "$bin" in "$HOME"/*) shown="~${bin#"$HOME"}" ;; *) shown="$bin" ;; esac
host="${base#*://}"
host="${host%%/*}"

t_dl=$(now_s)
if ! fetch_with_progress "$base/$asset" "$tmp/$asset"; then
  if [ -n "${AIUP_VERSION:-}" ]; then
    die "Could not download $base/$asset. Check that release $AIUP_VERSION exists and that this machine can reach $host." "$(fetch_error)"
  fi
  die "Could not download $base/$asset. Check that this machine can reach $host." "$(fetch_error)"
fi
bytes="$(wc -c <"$tmp/$asset" | awk '{ print $1 + 0 }')"
size="$(fmt_bytes "$bytes")"
dl_s=$(($(now_s) - t_dl))
if [ "$dl_s" -gt 0 ] && [ "$bytes" -gt 0 ]; then
  dl_note="$size, $(fmt_bytes $((bytes / dl_s)))/s, ${dl_s}s"
else
  dl_note="$size, <1s"
fi
ok Download "$asset from $host" "$dl_note"

t_vf=$(now_s)
if ! spin_run Verify "SHA256 against SHA256SUMS" fetch_quiet "$base/SHA256SUMS" "$tmp/SHA256SUMS"; then
  die "Could not download $base/SHA256SUMS, so the binary cannot be verified. Nothing was installed." "$(fetch_error)"
fi

# sha256sum lines look like "<hash>  <file>" (or "<hash> *<file>" in binary mode).
want="$(awk -v f="$asset" '$2 == f || $2 == "*" f { print $1; exit }' "$tmp/SHA256SUMS")"
[ -n "$want" ] || die "SHA256SUMS has no entry for $asset. Nothing was installed."
got="$(sha256 "$tmp/$asset")"
[ "$want" = "$got" ] || die "The checksum of $asset does not match SHA256SUMS. The download may be incomplete or altered. Nothing was installed. Run the command again."
ok Verify "SHA256 matches SHA256SUMS" "$(printf '%.12s' "$got")..., $(elapsed_note "$t_vf")"

# ── Install ──
note=''
# The admin console keeps its config (with secrets) in this folder, so a new one is private to you.
if [ ! -d "$home" ]; then (umask 077 && mkdir -p "$home") || die "Could not create $home."; note='new folder, private to you'; fi
mkdir -p "$home/bin" || die "Could not create $home/bin."
chmod 755 "$tmp/$asset"
if [ -e "$bin" ]; then note='replaced the earlier copy'; fi
mv -f "$tmp/$asset" "$bin" || die "Could not write $bin."
ok Install "$shown" "$note"

# Its input is /dev/null so it cannot read the rest of this script from the pipe of `curl | sh`.
t_ck=$(now_s)
if spin_run Check "ai-user-portal --version" sh -c '"$1" --version </dev/null >"$2" 2>/dev/null' _ "$bin" "$tmp/version.out"; then
  version="$(cat "$tmp/version.out" 2>/dev/null || true)"
else
  version=''
fi
rm -rf "$tmp"
tmp=''
if [ -n "$version" ]; then
  ok Check "ai-user-portal --version prints $version" "$(elapsed_note "$t_ck")"
else
  version="${AIUP_VERSION:-}"
  version="${version#v}"
  warn Check "ai-user-portal --version failed, so the admin console may not start."
fi

cursor_restore
trap - EXIT INT TERM HUP

cmd=admin
starting='Starting the admin console'
if [ "${1:-}" = up ]; then
  cmd=up
  starting='Setting up'
  shift
fi

say ""
if [ "$use_tty" = 1 ]; then
  say "  ${track}$(repeat_str 46 "$rule_ch")${off}"
  say "  ${green}${bold}Ready${off}  ${bold}AI User Portal${version:+ $version}${off} ${dim}in ${shown%/*}${off}"
  say "  ${dim}Run again later:${off}  ${accent}${bold}$shown admin${off}"
  say ""
  say "  ${dim}${starting}...${off}"
else
  say "AI User Portal${version:+ $version} is installed in ${shown%/*}."
  say "Start it again later with: $shown admin"
  say ""
  say "${starting}."
fi
say ""

# exec replaces this shell, so Ctrl+C in this terminal stops the admin console. The console is not given
# /dev/tty as its input: Bun on macOS cannot watch that device (kqueue answers EINVAL) and the console
# crashed. Without a terminal to read, it skips "Press Enter for a new link"; started again later from
# the terminal, it has one.
exec "$bin" "$cmd" "$@" </dev/null
