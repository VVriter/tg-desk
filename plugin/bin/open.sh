#!/usr/bin/env bash
# Opens a draft's attachment on the desktop with its default app, or a link (tg://, https://) in the app
# that handles it (the Telegram app for tg://): Windows from WSL, macOS, or Linux (xdg-open).
# Under WSL, set TG_DRAFT_BROWSER (e.g. "chrome", "firefox") to open viewable files
# (images, PDF, video, audio, text) in that browser instead.
set -euo pipefail
f="${1:-}"
if [[ "$f" =~ ^[a-zA-Z][a-zA-Z0-9+.-]*: ]]; then
  # a link: only tg:, http: and https: are handed on
  case "${f%%:*}" in tg|http|https) ;; *) echo "not a link this opens: $f" >&2; exit 2 ;; esac
  if command -v wslpath >/dev/null 2>&1; then
    ps="$(command -v powershell.exe || echo /mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe)"
    url="${f//\'/\'\'}"
    "$ps" -NoProfile -Command "Start-Process '$url'" >/dev/null 2>&1
  elif [ "$(uname -s)" = Darwin ]; then
    open "$f"
  elif command -v xdg-open >/dev/null 2>&1; then
    xdg-open "$f" >/dev/null 2>&1 &
  else
    echo "no way to open links here (need WSL, macOS open or xdg-open)" >&2; exit 3
  fi
  exit 0
fi
[ -f "$f" ] || { echo "no such file: $f" >&2; exit 2; }
if command -v wslpath >/dev/null 2>&1; then
  win="$(wslpath -w "$f")"
  ext="${f##*.}"; ext="${ext,,}"
  case "$ext" in
    jpg|jpeg|png|webp|gif|bmp|svg|pdf|mp4|webm|mov|m4v|mp3|ogg|oga|opus|m4a|wav|txt|md|html|json|csv)
      if [ -n "${TG_DRAFT_BROWSER:-}" ]; then
        cmd.exe /c start "" "$TG_DRAFT_BROWSER" "$win" >/dev/null 2>&1
        exit 0
      fi ;;
  esac
  explorer.exe "$win" >/dev/null 2>&1 || true
elif command -v open >/dev/null 2>&1; then
  open "$f"
elif command -v xdg-open >/dev/null 2>&1; then
  xdg-open "$f" >/dev/null 2>&1 &
else
  echo "no way to open files here (need wslpath, open or xdg-open)" >&2; exit 3
fi
