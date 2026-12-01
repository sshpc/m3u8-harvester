#!/usr/bin/env bash
# 打包扩展为 dist/m3u8-harvester-<version>.zip
# 需要 Node.js 16+，不依赖系统 zip 命令。
set -euo pipefail
cd "$(dirname "$0")/.."
node scripts/build.js
