#!/usr/bin/env bash
# 构建当前平台的独立应用原生窗口壳（macOS 输出 universal Mach-O，Linux 输出当前架构 ELF）。
# 工具链或系统开发包缺失时只打印提示并以 0 退出，由启动器回退到 Chromium 应用窗口。
# 用法：build.sh <输出路径>
set -uo pipefail

OUT="${1:-}"
if [ -z "$OUT" ]; then
  echo "用法: build.sh <输出路径>" >&2
  exit 2
fi
ROOT="$(cd "$(dirname "$0")" && pwd)"
OUT_DIR="$(mkdir -p "$(dirname "$OUT")" && cd "$(dirname "$OUT")" && pwd)"
OUT="$OUT_DIR/$(basename "$OUT")"

if ! command -v go >/dev/null 2>&1; then
  echo "未找到 Go 工具链，跳过原生窗口壳构建，使用浏览器应用窗口回退"
  exit 0
fi

case "$(uname -s)" in
  Darwin)
    if ! command -v clang >/dev/null 2>&1; then
      echo "未找到 clang，跳过原生窗口壳构建，使用浏览器应用窗口回退"
      exit 0
    fi
    TMP_DIR="$(mktemp -d)"
    echo "==> 构建 macOS 原生窗口壳（Cocoa + WKWebView）"
    X64_OK=0
    ARM64_OK=0
    if (cd "$ROOT" && CGO_ENABLED=1 GOOS=darwin GOARCH=amd64 go build -trimpath -ldflags "-s -w" -o "$TMP_DIR/shell-amd64" .); then
      X64_OK=1
    else
      echo "x64 原生窗口壳构建失败，继续尝试 arm64"
    fi
    if (cd "$ROOT" && CGO_ENABLED=1 GOOS=darwin GOARCH=arm64 go build -trimpath -ldflags "-s -w" -o "$TMP_DIR/shell-arm64" .); then
      ARM64_OK=1
    else
      echo "arm64 原生窗口壳构建失败，继续尝试 x64"
    fi
    if [ "$X64_OK" = 1 ] && [ "$ARM64_OK" = 1 ]; then
      if command -v lipo >/dev/null 2>&1 && lipo -create "$TMP_DIR/shell-amd64" "$TMP_DIR/shell-arm64" -output "$OUT" 2>/dev/null; then
        echo "==> 已生成 universal 原生窗口壳（x64 + arm64）"
      else
        cp "$TMP_DIR/shell-amd64" "$OUT"
      fi
    elif [ "$X64_OK" = 1 ]; then
      echo "arm64 原生窗口壳构建失败，仅打包 x64 版本（Apple 芯片通过 Rosetta 运行）"
      cp "$TMP_DIR/shell-amd64" "$OUT"
    elif [ "$ARM64_OK" = 1 ]; then
      echo "x64 原生窗口壳构建失败，仅打包 arm64 版本（Intel 机器无法运行）"
      cp "$TMP_DIR/shell-arm64" "$OUT"
    else
      echo "原生窗口壳构建失败，回退浏览器应用窗口"
      rm -rf "$TMP_DIR"
      exit 0
    fi
    chmod 755 "$OUT"
    rm -rf "$TMP_DIR"
    ;;
  Linux)
    if ! command -v pkg-config >/dev/null 2>&1 || ! pkg-config --exists gtk+-3.0; then
      echo "缺少 GTK3 开发包（libgtk-3-dev），跳过原生窗口壳构建，使用浏览器应用窗口回退"
      exit 0
    fi
    WEBKIT_PKG=""
    for candidate in webkit2gtk-4.1 webkit2gtk-4.0; do
      if pkg-config --exists "$candidate" 2>/dev/null; then WEBKIT_PKG="$candidate"; break; fi
    done
    if [ -z "$WEBKIT_PKG" ]; then
      echo "缺少 WebKit2GTK 开发包（libwebkit2gtk-4.1-dev 或 libwebkit2gtk-4.0-dev），跳过原生窗口壳构建，使用浏览器应用窗口回退"
      exit 0
    fi
    WK_VERSION="$(pkg-config --modversion "$WEBKIT_PKG" | cut -d. -f1,2)"
    WK_MAJOR="${WK_VERSION%%.*}"
    WK_MINOR="${WK_VERSION#*.}"
    EXTRA_FLAGS=""
    if [ "$WK_MAJOR" -gt 2 ] || { [ "$WK_MAJOR" -eq 2 ] && [ "$WK_MINOR" -ge 40 ]; }; then
      EXTRA_FLAGS="-DWDD_WEBKIT_NEW_API=1"
    fi
    CFLAGS="$(pkg-config --cflags gtk+-3.0 "$WEBKIT_PKG") $EXTRA_FLAGS"
    LIBS="$(pkg-config --libs gtk+-3.0 "$WEBKIT_PKG") -lX11 -lm"
    SHELL_GOARCH="${WDD_SHELL_GOARCH:-amd64}"
    echo "==> 构建 Linux 原生窗口壳（GTK3 + $WEBKIT_PKG，$SHELL_GOARCH）"
    if ! (cd "$ROOT" && CGO_ENABLED=1 GOOS=linux GOARCH="$SHELL_GOARCH" \
        CGO_CFLAGS="$CFLAGS" CGO_LDFLAGS="$LIBS" \
        go build -trimpath -ldflags "-s -w" -o "$OUT" .); then
      echo "Linux 原生窗口壳构建失败，回退浏览器应用窗口"
      rm -f "$OUT"
      exit 0
    fi
    chmod 755 "$OUT"
    ;;
  *)
    echo "当前平台不构建原生窗口壳，Windows 使用 windows-native 启动器"
    exit 0
    ;;
esac
