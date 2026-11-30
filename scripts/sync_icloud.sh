#!/usr/bin/env bash
set -euo pipefail

ICLOUD_DIR="$HOME/Library/Mobile Documents/com~apple~CloudDocs/Health"
PROJECT_DIR="/Users/XT/Project/Health"
EXCLUDE_FILE="$PROJECT_DIR/scripts/.sync_exclude"

TIMESTAMP="$(date '+%Y-%m-%d %H:%M:%S')"

if [ ! -d "$ICLOUD_DIR" ]; then
  echo "[$TIMESTAMP] 错误：未找到 iCloud Health 目录：$ICLOUD_DIR" >&2
  exit 1
fi

mkdir -p "$PROJECT_DIR/metrics/apple_health" "$PROJECT_DIR/reports" "$PROJECT_DIR/inbox"

echo "[$TIMESTAMP] 开始同步 iCloud Drive/Health -> $PROJECT_DIR"

# 1. 如果 iCloud 下存在 apple_health 子目录，直接同步到 metrics/apple_health/
if [ -d "$ICLOUD_DIR/apple_health" ]; then
  /usr/bin/rsync -av --update --exclude='.DS_Store' \
    "$ICLOUD_DIR/apple_health/" "$PROJECT_DIR/metrics/apple_health/"
fi

# 2. 如果 iCloud 下存在 reports 子目录，直接同步到 reports/
if [ -d "$ICLOUD_DIR/reports" ]; then
  /usr/bin/rsync -av --update --exclude='.DS_Store' \
    "$ICLOUD_DIR/reports/" "$PROJECT_DIR/reports/"
fi

# 3. 根目录下的 JSON / CSV 数据文件直接同步到 metrics/apple_health/
/usr/bin/rsync -av --update \
  --include='*.json' --include='*.csv' --include='*.JSON' --include='*.CSV' \
  --exclude='*' \
  "$ICLOUD_DIR/" "$PROJECT_DIR/metrics/apple_health/"

# 4. 根目录下其他未归档文件同步到 inbox/（排除已归档清单与子目录）
RSYNC_EXCLUDE_ARGS=(--exclude='.DS_Store' --exclude='apple_health/' --exclude='reports/' --exclude='*.json' --exclude='*.csv' --exclude='*.JSON' --exclude='*.CSV')
if [ -f "$EXCLUDE_FILE" ]; then
  RSYNC_EXCLUDE_ARGS+=(--exclude-from="$EXCLUDE_FILE")
fi

/usr/bin/rsync -av --update "${RSYNC_EXCLUDE_ARGS[@]}" \
  "$ICLOUD_DIR/" "$PROJECT_DIR/inbox/"

echo "[$TIMESTAMP] 同步完成。"
