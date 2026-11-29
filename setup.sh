#!/usr/bin/env bash
# One-shot setup: checks Node and pnpm, installs dependencies, then runs the .env wizard.
#   ./setup.sh
set -euo pipefail
cd "$(dirname "$0")"

red() { printf '\033[31m%s\033[0m\n' "$*"; }
green() { printf '\033[32m%s\033[0m\n' "$*"; }

if ! command -v node >/dev/null 2>&1; then
  red "Node.js is not installed. Install Node 22.13 or newer: https://nodejs.org"
  exit 1
fi
if ! node -e 'const [a,b]=process.versions.node.split(".").map(Number); process.exit(a>22||(a===22&&b>=13)?0:1)'; then
  red "Node $(node -v) is too old. Halyard needs Node 22.13 or newer."
  exit 1
fi
green "✔ Node $(node -v)"

if ! command -v pnpm >/dev/null 2>&1; then
  echo "pnpm not found; enabling it through corepack (ships with Node)…"
  corepack enable pnpm || { red "Couldn't enable pnpm. Install it: npm install -g pnpm@10"; exit 1; }
fi
green "✔ pnpm $(pnpm -v)"

echo "Installing dependencies…"
pnpm install
green "✔ Dependencies installed"

pnpm run configure
