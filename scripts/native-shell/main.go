package main

import (
	"flag"
	"os"
)

var activeShell *Shell

// 平台层通过 platform_main 进入事件循环前把 activeShell 交给 runPlatform。
func main() {
	profile := flag.String("profile", "workbuddy-cn", "产品标识")
	dataDir := flag.String("data-dir", "", "数据目录")
	port := flag.Int("port", 0, "守护进程 UI 端口")
	hostBin := flag.String("host-bin", "", "宿主客户端可执行文件")
	icon := flag.String("icon", "", "窗口与托盘图标")
	flag.Parse()
	if *dataDir == "" || *port <= 0 {
		os.Exit(2)
	}
	shell := NewShell(*profile, *dataDir, *port, *hostBin, *icon)
	os.Exit(runPlatform(shell))
}
