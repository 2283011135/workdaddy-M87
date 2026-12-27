#!/bin/bash
# 一键同步上游版本并打包发布：下载 → 覆盖 → 应用本地改动 → 测试 → 构建 →（可选）发布。
# 用法: tools/sync-upstream.sh <x.y.z> [--publish]；设 WORKDADDY_SYNC_SKIP_BUILD=1 可只测不打包。
set -euo pipefail

VERSION="${1:-}"
if [ -z "$VERSION" ]; then
  echo "用法: tools/sync-upstream.sh <x.y.z> [--publish]" >&2
  exit 2
fi
if ! [[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+(\.[0-9]+)?$ ]]; then
  echo "版本格式不正确: $VERSION" >&2
  exit 2
fi
PUBLISH=0
if [ "${2:-}" = "--publish" ]; then PUBLISH=1; fi

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
UPSTREAM_REPO="M87shaonv/workdaddy-M87"
TMP="/tmp/wd-upstream-$VERSION"

echo "==> 1/6 下载上游 v$VERSION"
rm -rf "$TMP"
mkdir -p "$TMP"
# 网络受限时可用本地归档（如 Gitee 源下载）跳过 codeload 拉取。
if [ -n "${WORKDADDY_UPSTREAM_ARCHIVE:-}" ] && [ -f "$WORKDADDY_UPSTREAM_ARCHIVE" ]; then
  cp "$WORKDADDY_UPSTREAM_ARCHIVE" "$TMP/src.tar.gz"
else
  curl -sS -L --max-time 600 -o "$TMP/src.tar.gz" "https://codeload.github.com/$UPSTREAM_REPO/tar.gz/refs/tags/v$VERSION"
fi
tar -xzf "$TMP/src.tar.gz" -C "$TMP"
SRC="$(ls -d "$TMP"/workdaddy-M87-*/ | head -1)"

echo "==> 2/6 覆盖上游文件"
# 顶层目录按上游实际结构全量同步（含新增的 collector 等），点目录单独处理
for d in "$SRC"/*/; do
  name="$(basename "$d")"
  [ -d "$d" ] || continue
  mkdir -p "$ROOT/$name"
  rsync -a --delete "$d" "$ROOT/$name/"
done
# 根目录普通文件全量同步（上游新增如 Publish-Gitee.cmd），点文件单独处理
for f in "$SRC"/*; do
  if [ -f "$f" ]; then
    cp "$f" "$ROOT/$(basename "$f")"
  fi
done
cp "$SRC/.gitattributes" .gitattributes
rsync -a --delete "$SRC/.github/" .github/
rsync -a --delete "$SRC/.githooks/" .githooks/
cp "$SRC/.gitignore" .gitignore

SEQ="$(git tag -l "v$VERSION-local.*" 2>/dev/null | sed "s/^v$VERSION-local\.//" | sort -n | tail -1)"
SEQ="$(( ${SEQ:-0} + 1 ))"
BUILD_ID="release-$VERSION-local.$SEQ"

echo "==> 3/6 应用本地改动 buildId=$BUILD_ID"
node tools/apply-local-changes.js --build-id "$BUILD_ID"

echo "==> 4/6 测试"
if ! node --test scripts/test/*.test.js > "/tmp/wd-test-$VERSION.log" 2>&1; then
  grep -E "^not ok" "/tmp/wd-test-$VERSION.log" | head -20
  tail -30 "/tmp/wd-test-$VERSION.log"
  echo "测试失败，已中止（日志 /tmp/wd-test-$VERSION.log）" >&2
  exit 1
fi
grep -E "^# (tests|pass|fail|skipped)" "/tmp/wd-test-$VERSION.log" | tr '\n' ' '
echo

if [ "${WORKDADDY_SYNC_SKIP_BUILD:-0}" = "1" ]; then
  echo "==> 已跳过构建（WORKDADDY_SYNC_SKIP_BUILD=1）"
  exit 0
fi

echo "==> 5/6 构建 dmg"
LOCAL_NODE="${WORKDADDY_LOCAL_NODE:-}"
if [ -z "$LOCAL_NODE" ]; then
  CUR_FILE="$HOME/.workbuddy/binaries/node/versions/current"
  if [ -r "$CUR_FILE" ]; then
    CUR_NAME="$(tr -d '[:space:]' < "$CUR_FILE")"
    LOCAL_NODE="$HOME/.workbuddy/binaries/node/versions/$CUR_NAME/bin/node"
  fi
fi
if [ ! -x "$LOCAL_NODE" ]; then
  echo "未找到可用本机 Node: ${LOCAL_NODE:-未设置}（用 WORKDADDY_LOCAL_NODE 指定）" >&2
  exit 1
fi
WORKDADDY_LOCAL_NODE="$LOCAL_NODE" WORKDADDY_SKIP_FINDER=1 WORKDADDY_BUILD_PROFILE=workbuddy-cn WORKDADDY_BUILD_VERSION="$VERSION" \
  bash scripts/build-mac-dmg.sh
rm -f release/macos/workdaddy-*-*.dmg.bak
# 5.2.0.16 起产物名跟随 packageName（workdaddy-cn-<ver>.dmg），按版本号匹配定位
DMG="$(ls -1 release/macos/*-"$VERSION".dmg 2>/dev/null | head -1)"
if [ -z "$DMG" ] || [ ! -f "$DMG" ]; then
  echo "未找到构建产物: release/macos/*-$VERSION.dmg" >&2
  exit 1
fi
DMG_NAME="$(basename "$DMG")"

if [ "$PUBLISH" != "1" ]; then
  echo "==> 构建完成（未传 --publish，未提交/发布）"
  echo "    dmg: $DMG"
  exit 0
fi

echo "==> 6/6 提交并发布"
TAG="v$VERSION-local.$SEQ"
git add -u
while IFS= read -r f; do
  [ -n "$f" ] || continue
  git add -- "$f"
done < <(git ls-files --others --exclude-standard)
git commit -m "feat: 同步上游 $VERSION 并发布 $VERSION-local.$SEQ" -m "本地改动由 tools/apply-local-changes.js 重放；buildId=$BUILD_ID"
GIT_TERMINAL_PROMPT=0 git push origin master
git tag -a "$TAG" -m "WorkDaddy $VERSION local.$SEQ"
GIT_TERMINAL_PROMPT=0 git push origin "$TAG"

shasum -a 256 "$DMG" | awk -v name="$DMG_NAME" '{print $1"  "name}' > release/macos/SHA256SUMS.txt
TOKEN="$(sed -n 's|https://[^:]*:\([^@]*\)@github.com.*|\1|p' "$HOME/.git-credentials" | head -1)"
if [ -z "$TOKEN" ]; then
  echo "找不到 GitHub 凭据（~/.git-credentials）" >&2
  exit 1
fi
python3 - "$VERSION" "$SEQ" "$BUILD_ID" <<'PY' > /tmp/wd-release.json
import json, sys
v, seq, bid = sys.argv[1:4]
body = (
    "上游 v%s 基线 + 本地修复的第 %s 次修订。\n\n" % (v, seq) +
    "### 本地改动\n"
    "- macOS launcher 端口归属强信号判定（is_workbuddy_cdp 按 /json/list 的 app 包路径），上游未包含\n"
    "- check-release-config.js 按真实路径比较（macOS /var 符号链接）\n"
    "- 更新源指向**上游** M87shaonv/workdaddy-M87（GitHub）与 M87monster/workdaddy-M87（Gitee）\n"
    "- 关于页 Star / Issues、/api/about repository 指向本仓库 2283011135/workdaddy-M87\n"
    "- 版本号跟随上游（%s），本地修订号在 tag（v%s-local.%s）\n\n" % (v, v, seq) +
    "### 上游更新内容\n"
    "见上游 Release：https://github.com/M87shaonv/workdaddy-M87/releases/tag/v%s\n\n" % v +
    "### 已知后果\n"
    "点面板「一键更新」会装上游原版包，端口修复与地址会回退；请用本 Release 的 dmg 覆盖。\n\n"
    "### 说明\n"
    "- macOS 包仅含 arm64 Node 运行时，Intel Mac 回落系统 Node\n"
    "- buildId：%s" % bid
)
print(json.dumps({
    "tag_name": "v%s-local.%s" % (v, seq),
    "name": "WorkDaddy %s (local.%s)" % (v, seq),
    "draft": False,
    "prerelease": False,
    "body": body,
}, ensure_ascii=False))
PY
RELEASE_JSON="$(curl -sS -X POST -H "Authorization: Bearer $TOKEN" -H "Accept: application/vnd.github+json" -H "Content-Type: application/json" --data @/tmp/wd-release.json --max-time 60 "https://api.github.com/repos/2283011135/workdaddy-M87/releases")"
RELEASE_ID="$(printf '%s' "$RELEASE_JSON" | python3 -c "import json,sys; print(json.load(sys.stdin).get('id','') or '')")"
if [ -z "$RELEASE_ID" ]; then
  printf '%s\n' "$RELEASE_JSON" | head -20
  echo "创建 Release 失败" >&2
  exit 1
fi
echo "    Release id=$RELEASE_ID"
curl -sS -X POST -H "Authorization: Bearer $TOKEN" -H "Accept: application/vnd.github+json" -H "Content-Type: text/plain" --data-binary @release/macos/SHA256SUMS.txt --max-time 60 "https://uploads.github.com/repos/2283011135/workdaddy-M87/releases/$RELEASE_ID/assets?name=SHA256SUMS.txt" > /dev/null
curl -sS -X POST -H "Authorization: Bearer $TOKEN" -H "Accept: application/vnd.github+json" -H "Content-Type: application/octet-stream" --data-binary @"$DMG" --max-time 2400 "https://uploads.github.com/repos/2283011135/workdaddy-M87/releases/$RELEASE_ID/assets?name=$DMG_NAME" > /tmp/wd-upload.json
python3 -c "import json;d=json.load(open('/tmp/wd-upload.json'));print('    资产:',d.get('name'),d.get('size'),'state=',d.get('state'),'err=',d.get('message',''))"
echo "==> 完成: https://github.com/2283011135/workdaddy-M87/releases/tag/$TAG"
