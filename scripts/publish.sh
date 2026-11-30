#!/usr/bin/env bash
set -euo pipefail

cd /Users/XT/Project/Health

MSG="${1:-update: sync health data $(date '+%Y-%m-%d %H:%M')}"

git add .
if git diff --cached --quiet; then
  echo "没有新的变更需要推送。"
  exit 0
fi

git commit -m "$MSG"
git push -u origin main
echo "已推送到 GitHub，GitHub Actions 将自动部署更新上线。"
