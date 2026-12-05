#!/usr/bin/env bash
# 部署「撕图拼图」到 https://wenqing.online/tear/
#
# 站点仓库（bjmark/wenqing）只负责首页入口；本仓库是游戏本体，
# 静态文件由 nginx `location ^~ /tear/ { alias /var/www/tear/; }` 直接托管。
#
# 用法：
#   ./deploy.sh              部署（要求工作区干净）
#   ./deploy.sh --dry-run    只看会传哪些文件，不实际改动服务器
#   ALLOW_DIRTY=1 ./deploy.sh  允许带着未提交的改动上线
#
# 可用环境变量覆盖：SERVER_HOST / REMOTE_DIR / SITE_URL
set -euo pipefail

SERVER_HOST="${SERVER_HOST:-yijv-server}"
REMOTE_DIR="${REMOTE_DIR:-/var/www/tear}"
SITE_URL="${SITE_URL:-https://wenqing.online/tear/}"

cd "$(dirname "$0")"

DRY_RUN=0
for arg in "$@"; do
  case "$arg" in
    --dry-run) DRY_RUN=1 ;;
    *) echo "未知参数：$arg" >&2; exit 2 ;;
  esac
done

if [[ -z "$(git rev-parse --show-toplevel 2>/dev/null || true)" ]]; then
  echo "不在 git 仓库里，无法部署" >&2
  exit 1
fi

if [[ -n "$(git status --short)" && "${ALLOW_DIRTY:-0}" != "1" && "$DRY_RUN" == "0" ]]; then
  echo "工作区不干净，先提交或 stash（或用 ALLOW_DIRTY=1 强推）" >&2
  git status --short >&2
  exit 1
fi

FILES=(index.html style.css app.js)
for f in "${FILES[@]}"; do
  [[ -f "$f" ]] || { echo "缺少文件：$f" >&2; exit 1; }
done

# md5：macOS 用 md5 -q，Linux 用 md5sum
md5_of() {
  if command -v md5sum >/dev/null 2>&1; then md5sum "$1" | awk '{print $1}'
  else md5 -q "$1"; fi
}

# --delete 保证线上不残留旧文件；--exclude 的文件不会被删除（服务器上的 *.bak-* 备份留着）。
# 只上传游戏本体的三个文件：deploy.sh / .gitignore / 文档不该被公网访问到。
RSYNC_OPTS=(-av --delete
  --exclude '.git' --exclude '.DS_Store' --exclude '._*'
  --exclude '*.bak-*' --exclude '*.sh' --exclude '.gitignore' --exclude '*.md')
[[ "$DRY_RUN" == "1" ]] && RSYNC_OPTS+=(--dry-run)

echo "→ rsync 到 ${SERVER_HOST}:${REMOTE_DIR}/"
rsync "${RSYNC_OPTS[@]}" ./ "${SERVER_HOST}:${REMOTE_DIR}/"

if [[ "$DRY_RUN" == "1" ]]; then
  echo "（dry-run，未改动服务器）"
  exit 0
fi

echo "→ 校验 md5"
LOCAL_SUMS=""
for f in "${FILES[@]}"; do LOCAL_SUMS+="$(md5_of "$f")  $f"$'\n'; done
REMOTE_SUMS="$(ssh "$SERVER_HOST" "cd '$REMOTE_DIR' && md5sum ${FILES[*]}")"

if [[ "$LOCAL_SUMS" != "$REMOTE_SUMS"$'\n' ]]; then
  echo "md5 不一致，服务器上可能是旧文件：" >&2
  echo "--- 本地" >&2; printf '%s' "$LOCAL_SUMS" >&2
  echo "--- 服务器" >&2; printf '%s\n' "$REMOTE_SUMS" >&2
  exit 1
fi

echo "→ 探测 ${SITE_URL}"
curl --fail --silent --show-error --output /dev/null "$SITE_URL"

echo "已部署：${SITE_URL}"
