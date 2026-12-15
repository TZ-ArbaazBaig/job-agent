#!/usr/bin/env bash
set -euo pipefail

mkdir -p "$HOME/.local/bin"

if [ -x "$HOME/.local/bin/tectonic" ]; then
  echo "Tectonic already cached at $HOME/.local/bin/tectonic"
else
  echo "Installing Tectonic..."
  curl --proto '=https' --tlsv1.2 -fsSL https://drop-sh.fullyjustified.net | sh
  if [ -x "./tectonic" ]; then
    mv ./tectonic "$HOME/.local/bin/tectonic"
  fi
fi

if [ -n "${GITHUB_PATH:-}" ]; then
  echo "$HOME/.local/bin" >> "$GITHUB_PATH"
fi

"$HOME/.local/bin/tectonic" --version
