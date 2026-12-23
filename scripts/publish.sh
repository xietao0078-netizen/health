#!/usr/bin/env bash
set -euo pipefail

cd /Users/XT/Project/Health

echo "🔍 发布前强校验：检查 health_data.json 结构/宏量与 app.js 语法..."
python3 scripts/validate_health.py
node --check app.js
echo "✅ 前端脚本 app.js 语法校验通过"

MSG="${1:-update: sync health data $(date '+%Y-%m-%d %H:%M')}"

git add .
if ! git diff --cached --quiet; then
  git commit -m "$MSG"
fi

# 先拉取网页端可能写回云端的最新目标/勾选变更，避免冲突
git pull --rebase origin main
git push -u origin main
echo "已推送到 GitHub，GitHub Actions 将自动部署更新上线。"
