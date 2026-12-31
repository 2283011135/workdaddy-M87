//go:build windows

package main

// Windows 继续使用 windows-native 的 WebView2 原生启动器，这里只让共享逻辑可以在 Windows 上跑单测。
func runPlatform(shell *Shell) int {
	return 1
}
