//go:build windows

package main

import (
	"encoding/json"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
	"unsafe"

	"github.com/jchv/go-webview2"
)

var (
	shell32                                     = syscall.NewLazyDLL("shell32.dll")
	shcore                                      = syscall.NewLazyDLL("shcore.dll")
	dwmapi                                      = syscall.NewLazyDLL("dwmapi.dll")
	gdi32                                       = syscall.NewLazyDLL("gdi32.dll")
	procDwmSetWindowAttribute                   = dwmapi.NewProc("DwmSetWindowAttribute")
	procDwmEnableBlurBehindWindow               = dwmapi.NewProc("DwmEnableBlurBehindWindow")
	procRegOpenKeyExW                           = advapi32.NewProc("RegOpenKeyExW")
	procRegQueryValueExW                        = advapi32.NewProc("RegQueryValueExW")
	procRegCloseKey                             = advapi32.NewProc("RegCloseKey")
	procSetCurrentProcessExplicitAppUserModelID = shell32.NewProc("SetCurrentProcessExplicitAppUserModelID")
	procExtractIconExW                          = shell32.NewProc("ExtractIconExW")
	procFindWindowW                             = user32.NewProc("FindWindowW")
	procFindWindowExW                           = user32.NewProc("FindWindowExW")
	procGetWindowTextW                          = user32.NewProc("GetWindowTextW")
	procShowWindow                              = user32.NewProc("ShowWindow")
	procSetForegroundWindow                     = user32.NewProc("SetForegroundWindow")
	procSetWindowPos                            = user32.NewProc("SetWindowPos")
	procSendMessageW                            = user32.NewProc("SendMessageW")
	procIsIconic                                = user32.NewProc("IsIconic")
	procSetProcessDpiAwarenessContext           = user32.NewProc("SetProcessDpiAwarenessContext")
	procSetProcessDpiAwareness                  = shcore.NewProc("SetProcessDpiAwareness")
	procGetDpiForSystem                         = user32.NewProc("GetDpiForSystem")
	procGetDpiForWindow                         = user32.NewProc("GetDpiForWindow")
	procSystemParametersInfoW                   = user32.NewProc("SystemParametersInfoW")
	procGetSystemMetrics                        = user32.NewProc("GetSystemMetrics")
	procGetWindowLongPtrW                       = user32.NewProc("GetWindowLongPtrW")
	procSetWindowLongPtrW                       = user32.NewProc("SetWindowLongPtrW")
	procCallWindowProcW                         = user32.NewProc("CallWindowProcW")
	procDefWindowProcW                          = user32.NewProc("DefWindowProcW")
	procGetWindowRect                           = user32.NewProc("GetWindowRect")
	procMonitorFromWindow                       = user32.NewProc("MonitorFromWindow")
	procMonitorFromRect                         = user32.NewProc("MonitorFromRect")
	procGetMonitorInfoW                         = user32.NewProc("GetMonitorInfoW")
	procPostMessageW                            = user32.NewProc("PostMessageW")

	// 悬浮机器人窗口 宿主前台检测 系统托盘与透明合成
	procGetForegroundWindow      = user32.NewProc("GetForegroundWindow")
	procGetWindowThreadProcessId = user32.NewProc("GetWindowThreadProcessId")
	procIsWindowVisible          = user32.NewProc("IsWindowVisible")
	procEnumWindows              = user32.NewProc("EnumWindows")
	procEnumChildWindows         = user32.NewProc("EnumChildWindows")
	procGetClassNameW            = user32.NewProc("GetClassNameW")
	procGetWindow                = user32.NewProc("GetWindow")
	procAttachThreadInput        = user32.NewProc("AttachThreadInput")
	procBringWindowToTop         = user32.NewProc("BringWindowToTop")
	procGetCurrentThreadId       = kernel32.NewProc("GetCurrentThreadId")
	procSetTimer                 = user32.NewProc("SetTimer")
	procKillTimer                = user32.NewProc("KillTimer")
	procRegisterWindowMessageW   = user32.NewProc("RegisterWindowMessageW")
	procLoadIconW                = user32.NewProc("LoadIconW")
	procDestroyIcon              = user32.NewProc("DestroyIcon")
	procCreatePopupMenu          = user32.NewProc("CreatePopupMenu")
	procAppendMenuW              = user32.NewProc("AppendMenuW")
	procTrackPopupMenu           = user32.NewProc("TrackPopupMenu")
	procDestroyMenu              = user32.NewProc("DestroyMenu")
	procGetCursorPos             = user32.NewProc("GetCursorPos")
	procGetExitCodeProcess       = kernel32.NewProc("GetExitCodeProcess")
	procReleaseCapture           = user32.NewProc("ReleaseCapture")
	procCreateRectRgn            = gdi32.NewProc("CreateRectRgn")
	procDeleteObject             = gdi32.NewProc("DeleteObject")
	procSetWinEventHook          = user32.NewProc("SetWinEventHook")
	procUnhookWinEvent           = user32.NewProc("UnhookWinEvent")
	procShellNotifyIconW         = shell32.NewProc("Shell_NotifyIconW")
)

const (
	wmSetIcon       = 0x0080
	wmSize          = 0x0005
	wmClose         = 0x0010
	wmGetMinMaxInfo = 0x0024
	wmContextMenu   = 0x007B
	wmNcCalcSize    = 0x0083
	wmNcHitTest     = 0x0084
	wmNcLButtonDown = 0x00A1
	wmNcLButtonDbl  = 0x00A3
	wmNcRButtonDown = 0x00A4
	wmNcRButtonUp   = 0x00A5
	wmLButtonUp     = 0x0202
	wmRButtonUp     = 0x0205
	wmSysCommand    = 0x0112
	wmTimer         = 0x0113
	wmActivate      = 0x0006
	wmDpiChanged    = 0x02E0
	wmExitSizeMove  = 0x0232
	waInactive      = 0
	scMinimize      = 0xF020
	scMaximize      = 0xF030

	iconSmall = 0
	iconBig   = 1
	swHide    = 0
	swRestore = 9

	htClient      = 1
	htCaption     = 2
	htLeft        = 10
	htRight       = 11
	htTop         = 12
	htTopLeft     = 13
	htTopRight    = 14
	htBottom      = 15
	htBottomLeft  = 16
	htBottomRight = 17

	gwlStyle       = ^uintptr(15) // -16 GWL_STYLE
	gwlExStyle     = ^uintptr(19) // -20 GWL_EXSTYLE
	gwlpWndProc    = ^uintptr(3)  // -4 GWLP_WNDPROC
	wsExToolWindow = 0x00000080
	wsMaximizeBox  = 0x00010000
	wsThickFrame   = 0x00040000
	gwOwner        = 4

	hwndTopmost     = ^uintptr(0) // -1
	hwndNoTopmost   = ^uintptr(1) // -2
	swpNoSize       = 0x0001
	swpNoMove       = 0x0002
	swpNoZOrder     = 0x0004
	swpNoActivate   = 0x0010
	swpFrameChanged = 0x0020
	swpShowWindow   = 0x0040

	monitorNearest = 2
	// 窗口标题栏配色：Windows 10 2004+ 支持深色标题栏，Windows 11 支持直接指定标题栏与文字颜色
	dwmwaUseImmersiveDarkMode       = 20
	dwmwaUseImmersiveDarkModeLegacy = 19
	dwmwaWindowCornerPreference     = 33
	dwmwaBorderColor                = 34
	dwmwaCaptionColor               = 35
	dwmwaTextColor                  = 36
	dwmwaColorDefault               = 0xFFFFFFFF
	dwmwcpDoNotRound                = 1
	spiGetWorkArea                  = 0x0030
	smCxScreen                      = 0
	smCyScreen                      = 1
	// DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 是 -4，按进程级 DPI 感知处理缩放与跨屏
	dpiAwarenessPerMonitorV2 = ^uintptr(3) // -4

	// 独立面板默认宽度 720 逻辑像素（与旧版注入宿主的 .wbs-panel 默认宽度一致），最小可缩到 520；
	// 高度默认 600（含标题栏）最小 460；四边与四角都可由系统原生拖拽调整，按当前显示器缩放换算成物理像素。
	standaloneWindowWidth  = 720
	standaloneWindowHeight = 600
	standaloneMinWidth     = 520
	standaloneMinHeight    = 460
	// 面板最小高度与空间不足时的保底高度（逻辑像素 含标题栏）。
	standalonePanelFloorHeight = 120
	// 页面自绘标题栏高度与右侧按钮宽度（逻辑像素）：最小化 关闭两个按钮。
	standaloneTitlebarHeight      = 36
	standaloneTitlebarButtonWidth = 46
	standaloneTitlebarButtonCount = 2
	// 面板四周可拖拽缩放边缘宽度（逻辑像素），由系统非客户区命中处理。
	standaloneResizeBorder = 6
	// 面板可见表面四周的透明边距（逻辑像素，与 standalone-app.js 的 --wdd-frame-inset 同源）：
	// 窗口矩形不变，页面内缩这段距离绘制圆角、细边与投影，保留系统原生拖动缩放。
	standalonePanelFrameInset = 12

	// 窗口形态：robot 为只有悬浮机器人的小窗且不进任务栏；panel 为可缩放的面板窗口。
	// 悬浮机器人小窗始终存在 面板窗口按需显示或隐藏 两者可同时可见。
	standaloneModeRobot = "robot"
	standaloneModePanel = "panel"

	// 关闭窗口行为：exit 为退出程序，tray 为最小化到托盘只留托盘图标。
	standaloneCloseExit = "exit"
	standaloneCloseTray = "tray"

	// 悬浮机器人窗口逻辑尺寸与外形（与旧版 82x64 的 .wbs-fab 按 0.5 缩放后的视觉尺寸一致）：
	// 视觉占 41x41 窗口 57x57 四周留透明边距容纳投影；边距上 7 下 9 左 9 右 7，
	// 与旧版 150% 缩放下同样让身体纵向与左眼落在整数设备像素上 外缘保持锐利。
	standaloneRobotWindowSize  = 57
	standaloneRobotVisualLeft  = 9
	standaloneRobotVisualTop   = 7
	standaloneRobotVisualWidth = 41
	standaloneRobotBodyLeft    = 9
	standaloneRobotBodyTop     = 16
	standaloneRobotBodyWidth   = 41
	standaloneRobotBodyHeight  = 32
	standaloneRobotBodyRadius  = 11
	standaloneRobotAntennaX    = 28
	standaloneRobotAntennaY    = 9
	standaloneRobotAntennaW    = 3
	standaloneRobotAntennaH    = 8
	standaloneRobotAntennaR    = 3
	standaloneRobotDotX        = 27
	standaloneRobotDotY        = 7
	standaloneRobotDotW        = 5
	standaloneRobotDotH        = 5
	standaloneRobotDotR        = 5
	// 自动贴边收起后的窄条窗口宽度（逻辑像素）：只留贴着宿主边缘的一条细窗口 不遮挡宿主点击。
	standaloneRobotDockWidth = 12
	// 默认摆在宿主工作区右下角的边距（与注入宿主时的机器人右下边距一致）与宿主前台轮询间隔。
	standaloneRobotMargin = 22
	// 轮询只做补漏与跟随宿主窗口 前台切换由事件钩子即时通知。
	standalonePresenceIntervalMs = 100
	standalonePresenceTimerID    = 1

	wmApp                     = 0x8000
	standaloneTrayCallbackMsg = wmApp + 1
	wmStandaloneShowPanel     = wmApp + 2
	wmStandaloneBlurCheck     = wmApp + 3
	wmStandalonePresence      = wmApp + 4

	standaloneRobotSideLeft  = "left"
	standaloneRobotSideRight = "right"

	eventSystemForeground = 0x0003
	wineventOutOfContext  = 0

	// 自动贴边：鼠标离开机器人 5 秒后收成贴着宿主边缘的窄条 鼠标进入机器人周围 12 逻辑像素内展开。
	standaloneRobotDockIdle     = 5 * time.Second
	standaloneRobotRevealMargin = 12
	// 启动后机器人保持显示的时长与重试把宿主带到前台的间隔。
	standaloneStartupShowDuration = 4 * time.Second
	standaloneStartupRetryEvery   = 400 * time.Millisecond
	// 机器人显示与隐藏的前几次变化写入启动器日志 便于排查启动后不显示的问题。
	standalonePresenceLogLimit = 8
	// 对应宿主彻底退出后自动退出独立应用：宿主消失超过宽限期才退出，短暂重启不算退出；
	// 进程探测节流到每 500ms 一次，避免每 100ms 轮询都枚举进程。
	standaloneHostExitGrace     = 5 * time.Second
	standaloneHostProbeInterval = 500 * time.Millisecond
	// CodeBuddy 关窗后可能留下父进程已退出、自己还活着的子进程，导致「还有进程」而误判宿主未退出。
	// 宿主主窗口消失超过这段缓冲后，强制结束已验证归属且父进程已消失的残留进程，再走正常跟随退出；
	// 缓冲留给宿主自己的优雅收尾，避免抢在保存消息/会话之前动手。
	standaloneForceCleanupDelay = 1500 * time.Millisecond

	// DWM_BLURBEHIND 的启用位与模糊区域位：传空区域让窗口背景完全透明 与 WebView2 透明页面配合做抗锯齿输出。
	dwmBbEnable     = 0x00000001
	dwmBbBlurRegion = 0x00000002
	nifMessage      = 0x0001
	nifIcon         = 0x0002
	nifTip          = 0x0004
	nimAdd          = 0
	nimDelete       = 2
	mfString        = 0x0000
	mfSeparator     = 0x0800
	tpmRightButton  = 0x0002
	tpmReturnCmd    = 0x0100

	standaloneTrayMenuOpenPanel = 1
	standaloneTrayMenuQuit      = 2
	standaloneTrayIconID        = 1
)

type point struct {
	X int32
	Y int32
}

type minMaxInfo struct {
	Reserved     point
	MaxSize      point
	MaxPosition  point
	MinTrackSize point
	MaxTrackSize point
}

type windowRect struct {
	Left   int32
	Top    int32
	Right  int32
	Bottom int32
}

type monitorInfo struct {
	Size    uint32
	Monitor windowRect
	Work    windowRect
	Flags   uint32
}

// notifyIconData 对应 Win32 NOTIFYICONDATAW（Vista+ 布局），字段顺序与对齐必须与系统头文件一致。
type notifyIconData struct {
	CbSize           uint32
	HWnd             uintptr
	UID              uint32
	UFlags           uint32
	UCallbackMessage uint32
	HIcon            uintptr
	SzTip            [128]uint16
	DwState          uint32
	DwStateMask      uint32
	SzInfo           [256]uint16
	UVersion         uint32
	SzInfoTitle      [64]uint16
	DwInfoFlags      uint32
	GuidItem         [16]byte
	HBalloonIcon     uintptr
}

var (
	standaloneOriginalProcs = map[uintptr]uintptr{}
	standaloneHookProc      = syscall.NewCallback(standaloneWndProc)

	// 两个窗口：面板窗口显示完整面板并可原生拖拽缩放；机器人窗口是透明小窗始终跟随宿主。
	standalonePanelHwnd     uintptr
	standaloneRobotHwnd     uintptr
	standalonePanelEval     func(string)
	standaloneRobotEval     func(string)
	standaloneUIDispatch    func(func())
	standalonePanelShow     func(bool) error
	standaloneRobotShow     func(bool) error
	standaloneWindowProfile string
	standaloneSizeSaveMu    sync.Mutex
	standaloneSizeSaveTimer *time.Timer

	// 面板窗口是否显示与当前形态；面板隐藏时窗口不销毁 只收起为悬浮机器人。
	standalonePanelVisible bool
	standaloneWindowMode   string
	// 最小化到托盘后连机器人也隐藏 只保留托盘图标 直到托盘打开面板。
	standaloneMinimizedToTray bool
	// 托盘菜单退出或宿主退出时主动结束程序 避免关闭消息再按偏好收进托盘。
	standaloneQuitRequested bool

	// 机器人外观 white/black（与面板设置同步）与面板关闭流程标记。
	standaloneRobotStyle = "white"
	standaloneClosing    bool

	// 宿主前台状态：机器人只在宿主前台时显示并置顶；宿主未启动或最小化时保持显示。
	standaloneHostActive          bool
	standaloneHostTracked         bool
	standaloneHostWindowHandle    uintptr
	standaloneHostActivatePending bool
	standaloneHostActivateUntil   time.Time
	// 启动后的短时间内机器人保持显示：前台切换可能被系统拒绝 这期间前台没变过就重试把宿主带到前台。
	standaloneStartupShowUntil      time.Time
	standaloneStartupRetryAt        time.Time
	standaloneStartupForegroundHwnd uintptr
	standalonePresenceLogCount      int
	// 悬浮机器人是否归当前产品显示：多个产品同时运行时只有一个产品显示机器人。
	standaloneRobotOwned bool
	standaloneStartedAt  time.Time

	// 宿主退出自动收尾：见过宿主后才开始判定，消失超过宽限期自动退出独立应用。
	standaloneHostExitTrack       standaloneHostExitState
	standaloneHostExitCheckAt     time.Time
	standaloneHostExitQuit        bool
	standaloneHostWindowGoneSince time.Time
	standaloneForceCleanupAt      time.Time

	// 四个产品共用的悬浮机器人状态读写锁。
	standaloneRobotSharedMu sync.Mutex

	// 机器人相对宿主窗口的锚点与自动贴边状态。
	standaloneRobotAnchor     robotAnchor
	standaloneRobotAutoDock   bool
	standaloneRobotDocked     bool
	standaloneRobotLastActive time.Time
	// 机器人常规位置（57x57 逻辑像素对应的屏幕物理像素矩形）。
	standaloneRobotRect windowRect
	// 面板矩形（显示时用于保存尺寸与位置）。
	standalonePanelRect windowRect

	// 页面正在拖动悬浮机器人期间暂停前台显隐与自动贴边判断。
	standaloneRobotDragActive bool

	// 从托盘或机器人展开面板后的失焦保护：展开瞬间焦点可能先落在宿主或托盘上 短时内不按失焦收起。
	standaloneExpandGuard      = 800 * time.Millisecond
	standaloneExpandGuardUntil time.Time

	// 枚举对应宿主主窗口时的临时累计。
	standaloneHostEnumNames        []string
	standaloneHostEnumProfile      string
	standaloneHostEnumBest         uintptr
	standaloneHostEnumArea         int64
	standaloneHostEnumProc         = syscall.NewCallback(standaloneHostEnumWindowProc)
	standaloneHostAnyWindowProfile string
	standaloneHostAnyWindowFound   bool
	standaloneHostAnyWindowProc    = syscall.NewCallback(standaloneHostAnyWindowEnumProc)

	// WebView2 渲染子窗口可见性：窗口以隐藏方式创建时 WebView2 会把渲染子窗口建为不可见，
	// 顶层窗口显示后仍保持不可见（内容全透明），需要切换控制器 IsVisible 才会真正显示。
	standaloneWebViewChildFound   bool
	standaloneWebViewChildVisible bool
	standalonePanelRevealed       bool
	standaloneRobotRevealed       bool
	standalonePanelRenderLogged   bool
	standaloneRobotRenderLogged   bool
	standalonePanelHiddenPolls    int
	standaloneRobotHiddenPolls    int
	standaloneWebViewEnumProc     = syscall.NewCallback(standaloneWebViewEnumWindowProc)

	standaloneForegroundHook   uintptr
	standaloneForegroundHookCb = syscall.NewCallback(standaloneForegroundHookProc)

	standaloneTrayAdded        bool
	standaloneTrayMenuOpen     bool
	standaloneTrayIcon         uintptr
	standaloneTaskbarCreatedID uint32
	standalonePresenceTimerOn  bool
)

// standaloneRobotAnchor 机器人相对宿主窗口的锚点：贴边侧 与该侧的水平距离 与宿主底边的垂直距离（逻辑像素）。
type robotAnchor struct {
	Side   string
	DX     int
	DY     int
	Placed bool
}

// enablePerMonitorDPI 让进程按显示器感知 DPI：窗口尺寸、最小尺寸与网页渲染都按当前缩放比例换算，
// 不会在高分屏上被系统拉伸发糊，跨屏移动时也能重新换算。
func enablePerMonitorDPI() {
	if err := procSetProcessDpiAwarenessContext.Find(); err == nil {
		if r, _, _ := procSetProcessDpiAwarenessContext.Call(dpiAwarenessPerMonitorV2); r != 0 {
			return
		}
	}
	if err := procSetProcessDpiAwareness.Find(); err == nil {
		procSetProcessDpiAwareness.Call(2) // PROCESS_PER_MONITOR_DPI_AWARE
	}
}

func currentSystemDPI() int32 {
	if err := procGetDpiForSystem.Find(); err == nil {
		if dpi, _, _ := procGetDpiForSystem.Call(); dpi >= 96 {
			return int32(dpi)
		}
	}
	return 96
}

func scaledStandaloneDimension(base int, dpi int32) int32 {
	if dpi < 96 {
		dpi = 96
	}
	return int32((int64(base)*int64(dpi) + 48) / 96)
}

func primaryWorkArea() windowRect {
	if err := procSystemParametersInfoW.Find(); err == nil {
		var rect windowRect
		if r, _, _ := procSystemParametersInfoW.Call(spiGetWorkArea, 0, uintptr(unsafe.Pointer(&rect)), 0); r != 0 && rect.Right > rect.Left && rect.Bottom > rect.Top {
			return rect
		}
	}
	w, _, _ := procGetSystemMetrics.Call(smCxScreen)
	h, _, _ := procGetSystemMetrics.Call(smCyScreen)
	return windowRect{Right: int32(w), Bottom: int32(h)}
}

// standaloneWindowPrefs 保存面板宽度高度与位置（宽度高度为逻辑像素 位置为屏幕物理像素）、悬浮机器人锚点与自动贴边开关。
type standaloneWindowPrefs struct {
	Height        int    `json:"height"`
	Width         int    `json:"width"`
	PanelX        int    `json:"panelX"`
	PanelY        int    `json:"panelY"`
	PanelPlaced   bool   `json:"panelPlaced"`
	RobotSide     string `json:"robotSide"`
	RobotDX       int    `json:"robotDX"`
	RobotDY       int    `json:"robotDY"`
	RobotPlaced   bool   `json:"robotPlaced"`
	RobotAutoDock bool   `json:"robotAutoDock"`
	// RobotAutoDockSet 记录用户是否手动切换过自动贴边：没有切换过时默认关闭 机器人停在宿主右下角。
	RobotAutoDockSet bool `json:"robotAutoDockSet"`
	// CloseAction 记录关闭窗口时的行为 exit 为退出程序 tray 为最小化到托盘，默认 tray。
	CloseAction string `json:"closeAction"`
}

// standaloneWindowSizeFile 返回保存上次窗口大小的文件路径（按产品数据目录隔离）。
func standaloneWindowSizeFile(profile string) string {
	if profile == "" {
		return ""
	}
	dir, err := dataDir(profile)
	if err != nil {
		return ""
	}
	return filepath.Join(dir, "window-size.json")
}

// loadStandaloneWindowPrefs 读取上次保存的面板尺寸与位置以及机器人锚点，宽度或高度缺失、非法时按默认值处理。
func loadStandaloneWindowPrefs(profile string) (standaloneWindowPrefs, bool) {
	file := standaloneWindowSizeFile(profile)
	if file == "" {
		return standaloneWindowPrefs{}, false
	}
	standaloneSizeSaveMu.Lock()
	defer standaloneSizeSaveMu.Unlock()
	data, err := os.ReadFile(file)
	if err != nil {
		return standaloneWindowPrefs{}, false
	}
	var prefs standaloneWindowPrefs
	if json.Unmarshal(data, &prefs) != nil {
		return standaloneWindowPrefs{}, false
	}
	if prefs.Height < standaloneMinHeight || prefs.Height > 10000 {
		prefs.Height = 0
	}
	if prefs.Width < standaloneMinWidth || prefs.Width > 10000 {
		prefs.Width = 0
	}
	return prefs, true
}

// savedStandaloneWindowSize 返回上次保存的面板逻辑宽度与高度，缺失或非法时用默认的 720 与 600。
func savedStandaloneWindowSize(profile string) (int, int) {
	width, height := standaloneWindowWidth, standaloneWindowHeight
	if prefs, ok := loadStandaloneWindowPrefs(profile); ok {
		if prefs.Width >= standaloneMinWidth && prefs.Width <= 10000 {
			width = prefs.Width
		}
		if prefs.Height >= standaloneMinHeight && prefs.Height <= 10000 {
			height = prefs.Height
		}
	}
	return width, height
}

// updateStandaloneWindowPrefs 在锁内读写窗口偏好，避免防抖保存与关闭保存互相覆盖。
func updateStandaloneWindowPrefs(profile string, update func(*standaloneWindowPrefs)) {
	file := standaloneWindowSizeFile(profile)
	if file == "" || update == nil {
		return
	}
	standaloneSizeSaveMu.Lock()
	defer standaloneSizeSaveMu.Unlock()
	var prefs standaloneWindowPrefs
	if data, err := os.ReadFile(file); err == nil {
		_ = json.Unmarshal(data, &prefs)
	}
	update(&prefs)
	data, err := json.Marshal(prefs)
	if err != nil {
		return
	}
	_ = os.MkdirAll(filepath.Dir(file), 0700)
	_ = os.WriteFile(file, data, 0600)
}

// saveStandaloneWindowSize 把面板窗口当前的宽度与高度换算成逻辑像素保存（高度含标题栏）；面板未显示时不覆盖。
func saveStandaloneWindowSize(profile string) {
	hwnd := standalonePanelHwnd
	if hwnd == 0 || profile == "" || !standalonePanelVisible {
		return
	}
	rect := windowScreenRect(hwnd)
	if rect.Right <= rect.Left || rect.Bottom <= rect.Top {
		return
	}
	dpi := windowDPI(hwnd)
	width := cssValue(rect.Right-rect.Left, dpi)
	height := cssValue(rect.Bottom-rect.Top, dpi)
	saveWidth := width >= standaloneMinWidth && width <= 10000
	saveHeight := height >= standaloneMinHeight && height <= 10000
	if !saveWidth && !saveHeight {
		return
	}
	updateStandaloneWindowPrefs(profile, func(prefs *standaloneWindowPrefs) {
		if saveWidth {
			prefs.Width = width
		}
		if saveHeight {
			prefs.Height = height
		}
	})
}

// scheduleStandaloneWindowSizeSave 在窗口拖动缩放停止一小段时间后保存尺寸，避免拖动过程中频繁写盘。
func scheduleStandaloneWindowSizeSave() {
	standaloneSizeSaveMu.Lock()
	if standaloneSizeSaveTimer != nil {
		standaloneSizeSaveTimer.Stop()
	}
	standaloneSizeSaveTimer = time.AfterFunc(500*time.Millisecond, func() {
		saveStandaloneWindowSize(standaloneWindowProfile)
	})
	standaloneSizeSaveMu.Unlock()
}

// saveStandalonePanelPosition 记住面板矩形左上角位置（屏幕物理像素）。
func saveStandalonePanelPosition(profile string, rect windowRect) {
	if profile == "" || rect.Right <= rect.Left || rect.Bottom <= rect.Top {
		return
	}
	updateStandaloneWindowPrefs(profile, func(prefs *standaloneWindowPrefs) {
		prefs.PanelX = int(rect.Left)
		prefs.PanelY = int(rect.Top)
		prefs.PanelPlaced = true
	})
}

// standalonePanelSize 计算面板矩形尺寸：宽度与高度取上次记住的值（默认 720 与 600 最小 520 与 460 高度含标题栏），
// 按 dpi 换算成物理像素；显示器工作区装不下时收窄到工作区尺寸。
func standalonePanelSize(profile string, dpi int32, work windowRect) (width, height int32) {
	baseW, baseH := savedStandaloneWindowSize(profile)
	width = scaledStandaloneDimension(baseW, dpi)
	height = scaledStandaloneDimension(baseH, dpi)
	if minW := scaledStandaloneDimension(standaloneMinWidth, dpi); width < minW {
		width = minW
	}
	if minH := scaledStandaloneDimension(standaloneMinHeight, dpi); height < minH {
		height = minH
	}
	workW := work.Right - work.Left
	workH := work.Bottom - work.Top
	if workW > 0 && width > workW {
		width = workW
	}
	if workH > 0 && height > workH {
		height = workH
	}
	return width, height
}

// standalonePanelRectForRobot 以机器人方块当前位置为基准展开面板 机器人位置始终不变：
// 贴在宿主右边缘的机器人面板在其左侧展开 贴在左边缘的在其右侧展开 面板垂直方向以机器人为中心；
// 没有贴边的机器人优先在上方展开 上方放不下时改到下方 上下都放不下时取空间较大的一侧并按可用高度收矮。
// 面板超出工作区时向内收 面板与贴边机器人不重叠 机器人保持可点击。
func standalonePanelRectForRobot(robot windowRect, width, height int32, dpi int32, work windowRect, dockSide string) windowRect {
	if dockSide == standaloneRobotSideLeft || dockSide == standaloneRobotSideRight {
		x := robot.Right
		if dockSide == standaloneRobotSideRight {
			x = robot.Left - width
		}
		y := robot.Top + (robot.Bottom-robot.Top)/2 - height/2
		x, y = clampRectWithinWork(x, y, width, height, work)
		return windowRect{Left: x, Top: y, Right: x + width, Bottom: y + height}
	}
	x := robot.Left + (robot.Right-robot.Left)/2 - width/2
	x, _ = clampRectWithinWork(x, work.Top, width, height, work)
	top := robot.Top - height
	if top < work.Top {
		roomAbove := robot.Top - work.Top
		roomBelow := work.Bottom - robot.Bottom
		// 下方放得下或下方空间更大时在下方展开 否则贴着工作区顶部向上展开
		if roomBelow >= height || roomBelow > roomAbove {
			top = robot.Bottom
			if height > roomBelow {
				height = roomBelow
			}
		} else {
			top = work.Top
			if height > roomAbove {
				height = roomAbove
			}
		}
		if floor := scaledStandaloneDimension(standalonePanelFloorHeight, dpi); height < floor {
			height = floor
		}
		if top+height > work.Bottom {
			top = work.Bottom - height
		}
		if top < work.Top {
			top = work.Top
			height = work.Bottom - work.Top
		}
	}
	return windowRect{Left: x, Top: top, Right: x + width, Bottom: top + height}
}

// standaloneRobotDockSide 机器人开启自动贴边时返回贴边侧；关闭自动贴边或宿主不在时返回空串。
func standaloneRobotDockSide() string {
	if !standaloneRobotAutoDock || !standaloneRobotAnchor.Placed {
		return ""
	}
	return standaloneRobotAnchor.Side
}

// standaloneRobotDockedRect 自动贴边收起时机器人小窗收成贴着宿主边缘的窄条：只留一条细窗口 其余区域让给宿主。
func standaloneRobotDockedRect(normal windowRect, dpi int32, side string) windowRect {
	dockW := scaledStandaloneDimension(standaloneRobotDockWidth, dpi)
	if dockW > normal.Right-normal.Left {
		dockW = normal.Right - normal.Left
	}
	if side == standaloneRobotSideLeft {
		return windowRect{Left: normal.Left, Top: normal.Top, Right: normal.Left + dockW, Bottom: normal.Bottom}
	}
	return windowRect{Left: normal.Right - dockW, Top: normal.Top, Right: normal.Right, Bottom: normal.Bottom}
}

func windowDPI(hwnd uintptr) int32 {
	if err := procGetDpiForWindow.Find(); err == nil && hwnd != 0 {
		if value, _, _ := procGetDpiForWindow.Call(hwnd); value >= 96 {
			return int32(value)
		}
	}
	return currentSystemDPI()
}

// windowScreenRect 返回窗口当前的屏幕矩形（物理像素），无效窗口返回零矩形。
func windowScreenRect(hwnd uintptr) windowRect {
	if hwnd == 0 {
		return windowRect{}
	}
	var rect windowRect
	if r, _, _ := procGetWindowRect.Call(hwnd, uintptr(unsafe.Pointer(&rect))); r == 0 {
		return windowRect{}
	}
	return rect
}

// monitorWorkArea 取窗口所在显示器的工作区（最大化时客户区对齐工作区 不超出屏幕）。
func monitorWorkArea(hwnd uintptr) windowRect {
	if err := procMonitorFromWindow.Find(); err == nil {
		if err := procGetMonitorInfoW.Find(); err == nil {
			monitor, _, _ := procMonitorFromWindow.Call(hwnd, monitorNearest)
			if monitor != 0 {
				var info monitorInfo
				info.Size = uint32(unsafe.Sizeof(info))
				if r, _, _ := procGetMonitorInfoW.Call(monitor, uintptr(unsafe.Pointer(&info))); r != 0 && info.Work.Right > info.Work.Left && info.Work.Bottom > info.Work.Top {
					return info.Work
				}
			}
		}
	}
	return primaryWorkArea()
}

// monitorWorkAreaForRect 取与给定矩形最近的显示器工作区。
func monitorWorkAreaForRect(rect windowRect) windowRect {
	if err := procMonitorFromRect.Find(); err == nil {
		if monitor, _, _ := procMonitorFromRect.Call(uintptr(unsafe.Pointer(&rect)), monitorNearest); monitor != 0 {
			if err := procGetMonitorInfoW.Find(); err == nil {
				var info monitorInfo
				info.Size = uint32(unsafe.Sizeof(info))
				if r, _, _ := procGetMonitorInfoW.Call(monitor, uintptr(unsafe.Pointer(&info))); r != 0 && info.Work.Right > info.Work.Left && info.Work.Bottom > info.Work.Top {
					return info.Work
				}
			}
		}
	}
	return primaryWorkArea()
}

// clampRectWithinWork 把窗口左上角夹进工作区 保证整个窗口可见。
func clampRectWithinWork(x, y, width, height int32, work windowRect) (int32, int32) {
	if maxX := work.Right - width; x > maxX {
		x = maxX
	}
	if x < work.Left {
		x = work.Left
	}
	if maxY := work.Bottom - height; y > maxY {
		y = maxY
	}
	if y < work.Top {
		y = work.Top
	}
	return x, y
}

func minInt32(a, b int32) int32 {
	if a < b {
		return a
	}
	return b
}

func maxInt32(a, b int32) int32 {
	if a > b {
		return a
	}
	return b
}

func absInt32(v int32) int32 {
	if v < 0 {
		return -v
	}
	return v
}

// cssValue 把物理像素换算成页面 CSS 像素（四舍五入）。
func cssValue(physical int32, dpi int32) int {
	if dpi < 96 {
		dpi = 96
	}
	return int((int64(physical)*96 + int64(dpi)/2) / int64(dpi))
}

// physicalValue 把页面 CSS 像素换算成物理像素（四舍五入）。
func physicalValue(css int, dpi int32) int32 {
	if dpi < 96 {
		dpi = 96
	}
	return int32((int64(css)*int64(dpi) + 48) / 96)
}

// standaloneHostProcessNames 返回当前产品宿主的可执行文件名集合：默认进程名加上 workbuddy-target.json 记录的全部进程名。
func standaloneHostProcessNames(profile string) []string {
	return mergeUniqueProcessNames(workBuddyProcessNames(profile), hostTargetProcessNames(profile))
}

func hostTargetProcessNames(profile string) []string {
	if target := configuredTarget(profile); len(target.ProcessNames) > 0 {
		return target.ProcessNames
	}
	return nil
}

func mergeUniqueProcessNames(lists ...[]string) []string {
	names := make([]string, 0, 6)
	seen := make(map[string]bool)
	for _, list := range lists {
		for _, name := range list {
			name = strings.TrimSpace(name)
			if name == "" {
				continue
			}
			key := strings.ToLower(name)
			if seen[key] {
				continue
			}
			seen[key] = true
			names = append(names, name)
		}
	}
	return names
}

// standaloneHostExitState 记录是否见过宿主以及从何时开始彻底消失。
type standaloneHostExitState struct {
	SawHost     bool
	AbsentSince time.Time
}

// nextStandaloneHostExit 更新宿主退出判定：宿主活着时记下见过宿主并清零消失计时；
// 从未见过宿主时不启动计时，避免启动阶段或未安装客户端时误退出；
// 宿主主动重启占位期间保持见过状态但不计时，占位结束后重新开始计时。
func nextStandaloneHostExit(previous standaloneHostExitState, hostAlive, held bool, now time.Time) standaloneHostExitState {
	if hostAlive {
		return standaloneHostExitState{SawHost: true}
	}
	if !previous.SawHost {
		return standaloneHostExitState{}
	}
	if held {
		return standaloneHostExitState{SawHost: true}
	}
	if previous.AbsentSince.IsZero() {
		previous.AbsentSince = now
	}
	return previous
}

// shouldAutoExitForHostExit 判断宿主是否已彻底退出超过宽限期。
func shouldAutoExitForHostExit(state standaloneHostExitState, now time.Time, grace time.Duration) bool {
	if grace <= 0 || !state.SawHost || state.AbsentSince.IsZero() {
		return false
	}
	return now.Sub(state.AbsentSince) >= grace
}

// standaloneHostNameMatches 判断进程名是否在当前产品的宿主进程名集合里。
func standaloneHostNameMatches(names []string, name string) bool {
	name = strings.TrimSpace(name)
	if name == "" {
		return false
	}
	for _, candidate := range names {
		if strings.EqualFold(name, strings.TrimSpace(candidate)) {
			return true
		}
	}
	return false
}

// standaloneHostProcessMatchesNames 判断进程名与可执行路径是否属于当前产品的宿主。
// 进程名命中但路径读不到时按宿主仍在运行处理：权限受限时宁可多等也不误判退出。
func standaloneHostProcessMatchesNames(names []string, profile, name, path string) bool {
	if !standaloneHostNameMatches(names, name) {
		return false
	}
	path = strings.TrimSpace(path)
	if path == "" {
		return true
	}
	return !isForeignProductInstall(profile, path)
}

// standaloneHostProcessAlive 轻量探测当前产品的宿主是否仍有进程在运行。
// 只对进程名命中的进程查询可执行路径，枚举失败按仍在运行处理，避免轮询开销与误退。
func standaloneHostProcessAlive(profile string) bool {
	names := standaloneHostProcessNames(profile)
	if len(names) == 0 {
		return false
	}
	snapshot, _, _ := procCreateToolhelp32Snapshot.Call(th32csSnapProcess, 0)
	if snapshot == uintptr(syscall.InvalidHandle) || snapshot == 0 {
		return true
	}
	defer syscall.CloseHandle(syscall.Handle(snapshot))
	entry := processEntry32{Size: uint32(unsafe.Sizeof(processEntry32{}))}
	result, _, _ := procProcess32FirstW.Call(snapshot, uintptr(unsafe.Pointer(&entry)))
	if result == 0 {
		return true
	}
	for {
		name := syscall.UTF16ToString(entry.ExeFile[:])
		if standaloneHostNameMatches(names, name) {
			if standaloneHostProcessMatchesNames(names, profile, name, queryProcessPath(entry.ProcessID)) {
				return true
			}
		}
		entry.Size = uint32(unsafe.Sizeof(processEntry32{}))
		result, _, _ = procProcess32NextW.Call(snapshot, uintptr(unsafe.Pointer(&entry)))
		if result == 0 {
			break
		}
	}
	return false
}

// standaloneHostRestartHeld 读取守护进程写下的宿主重启占位：主动退出并重启宿主期间
// 暂停自动退出倒计时，避免退出登录或恢复共享池时把面板一起关掉。
func standaloneHostRestartHeld(profile string, now time.Time) bool {
	dir, err := dataDir(profile)
	if err != nil {
		return false
	}
	data, err := os.ReadFile(filepath.Join(dir, "host-restart.json"))
	if err != nil {
		return false
	}
	var hold struct {
		Until int64 `json:"until"`
	}
	if json.Unmarshal(data, &hold) != nil || hold.Until <= 0 {
		return false
	}
	nowMs := now.UnixMilli()
	return hold.Until > nowMs && hold.Until-nowMs <= 10*60*1000
}

// standaloneCheckHostExit 定时探测对应宿主进程：宿主彻底退出超过宽限期后自动退出独立应用，
// 与托盘菜单的退出走同一条关闭流程；探测按 500ms 节流。
func standaloneCheckHostExit() bool {
	if standaloneHostExitQuit || standaloneClosing || standaloneWindowProfile == "" {
		return standaloneHostExitQuit
	}
	now := time.Now()
	if !standaloneHostExitCheckAt.IsZero() && now.Sub(standaloneHostExitCheckAt) < standaloneHostProbeInterval {
		return false
	}
	standaloneHostExitCheckAt = now
	profile := standaloneWindowProfile
	alive := standaloneHostProcessAlive(profile)
	held := standaloneHostRestartHeld(profile, now)
	if standaloneForceHostCleanupEnabled(profile) && alive && !held && standaloneHostExitTrack.SawHost {
		if standaloneHostWindow(profile) != 0 {
			standaloneHostWindowGoneSince = time.Time{}
		} else {
			if standaloneHostWindowGoneSince.IsZero() {
				standaloneHostWindowGoneSince = now
			}
			if now.Sub(standaloneHostWindowGoneSince) >= standaloneForceCleanupDelay &&
				(standaloneForceCleanupAt.IsZero() || now.Sub(standaloneForceCleanupAt) >= standaloneHostProbeInterval) {
				standaloneForceCleanupAt = now
				if standaloneForceCleanupHost(profile, now) > 0 {
					alive = standaloneHostProcessAlive(profile)
				}
			}
		}
	} else {
		standaloneHostWindowGoneSince = time.Time{}
	}
	standaloneHostExitTrack = nextStandaloneHostExit(standaloneHostExitTrack, alive, held, now)
	if !shouldAutoExitForHostExit(standaloneHostExitTrack, now, standaloneHostExitGrace) {
		return false
	}
	standaloneHostExitQuit = true
	if dir, err := dataDir(profile); err == nil {
		if file := appendLog(dir, "standalone auto exit: host exited"); file != nil {
			file.Close()
		}
	}
	standaloneRequestQuit()
	return true
}

// standaloneForceHostCleanupEnabled 只对已确认「关窗后残留子进程」的 CodeBuddy 宿主开启强制收尾，
// 避免影响其他产品的后台运行方式。
func standaloneForceHostCleanupEnabled(profile string) bool {
	return profile == profileCodeCN || profile == profileCodeIntl
}

// standaloneResidualHostRecords 从一次进程快照里挑出属于当前产品、且父进程已消失的残留宿主进程。
// 父进程还在的宿主子进程不动，宿主最小化到托盘或仍在运行时不会误杀子进程。
func standaloneResidualHostRecords(records []processRecord, profile string) []processRecord {
	live := make(map[uint32]bool, len(records))
	for _, record := range records {
		live[record.PID] = true
	}
	var residuals []processRecord
	for _, record := range records {
		path := strings.TrimSpace(record.Path)
		if path == "" || record.ParentPID == 0 || live[record.ParentPID] {
			continue
		}
		if !workBuddyProcessBelongsToProfile(profile, path) {
			continue
		}
		residuals = append(residuals, record)
	}
	return residuals
}

// standaloneForceCleanupHost 强制结束 CodeBuddy 关窗后的残留进程：
// 只在宿主主窗口已消失、没有任何顶层窗口（含托盘隐藏窗口）、且没有 daemon 主动重启占位时执行；
// 逐个复验路径与同用户令牌后才调用 TerminateProcess，权限不足或身份不符一律跳过，
// 绝不误伤其他产品或高权限进程。
func standaloneForceCleanupHost(profile string, now time.Time) int {
	if standaloneHostRestartHeld(profile, now) || standaloneHostHasAnyWindow(profile) {
		return 0
	}
	records, err := enumerateProcesses()
	if err != nil {
		return 0
	}
	cleaned := 0
	for _, record := range standaloneResidualHostRecords(records, profile) {
		terminated, _, termErr := terminateExactProcess(int(record.PID), record.Path, "host residual")
		if termErr != nil || !terminated {
			continue
		}
		cleaned++
	}
	if cleaned > 0 {
		if dir, err := dataDir(profile); err == nil {
			if file := appendLog(dir, "standalone force cleanup: terminated", cleaned, "residual host process(es)"); file != nil {
				file.Close()
			}
		}
	}
	return cleaned
}

// standaloneHostForeground 判断对应宿主当前是否为前台窗口：前台窗口属于宿主进程，或属于启动器自己
// （用户正点着面板或机器人时宿主暂时失去前台，不能因此把窗口藏掉或取消置顶）。
func standaloneHostForeground(profile string) bool {
	hwnd, _, _ := procGetForegroundWindow.Call()
	if hwnd == 0 {
		return false
	}
	var pid uint32
	procGetWindowThreadProcessId.Call(hwnd, uintptr(unsafe.Pointer(&pid)))
	if pid == 0 {
		return false
	}
	if pid == uint32(os.Getpid()) {
		return true
	}
	path := queryProcessPath(pid)
	if path == "" {
		return false
	}
	return workBuddyProcessBelongsToProfile(profile, path)
}

// showStandaloneWindow 确保窗口真正可见：SetWindowPos 的 SWP_SHOWWINDOW 直接置位 WS_VISIBLE，
// 不受进程首次 ShowWindow 被启动信息的隐藏标志覆盖 且不抢焦点。
func showStandaloneWindow(hwnd uintptr) {
	if hwnd == 0 {
		return
	}
	procSetWindowPos.Call(hwnd, 0, 0, 0, 0, 0, swpNoMove|swpNoSize|swpNoZOrder|swpNoActivate|swpShowWindow)
}

func windowClassName(hwnd uintptr) string {
	var buffer [96]uint16
	n, _, _ := procGetClassNameW.Call(hwnd, uintptr(unsafe.Pointer(&buffer[0])), uintptr(len(buffer)))
	return syscall.UTF16ToString(buffer[:n])
}

func standaloneWebViewEnumWindowProc(hwnd, _ uintptr) uintptr {
	if strings.HasPrefix(windowClassName(hwnd), "Chrome_") {
		standaloneWebViewChildFound = true
		if visible, _, _ := procIsWindowVisible.Call(hwnd); visible != 0 {
			standaloneWebViewChildVisible = true
			return 0
		}
	}
	return 1
}

// standaloneWebViewRendered 判断指定窗口的 WebView2 渲染子窗口是否已显示；子窗口尚未创建时按无需处理返回 true。
func standaloneWebViewRendered(hwnd uintptr) bool {
	if hwnd == 0 {
		return true
	}
	standaloneWebViewChildFound = false
	standaloneWebViewChildVisible = false
	procEnumChildWindows.Call(hwnd, standaloneWebViewEnumProc, 0)
	return !standaloneWebViewChildFound || standaloneWebViewChildVisible
}

// revealStandaloneWebView 让隐藏创建后显示的窗口真正渲染内容：顶层窗口可见的前提下把控制器
// IsVisible 先关再开 WebView2 才会把渲染子窗口显示出来；否则页面内容全透明只剩托盘图标。
func revealStandaloneWebView(hwnd uintptr, setVisible func(bool) error, revealed *bool, reason string) {
	if hwnd == 0 || setVisible == nil {
		return
	}
	if visible, _, _ := procIsWindowVisible.Call(hwnd); visible == 0 {
		return
	}
	errHide := setVisible(false)
	errShow := setVisible(true)
	if revealed != nil && !*revealed {
		*revealed = true
		logStandaloneWebViewState("reveal reason=" + reason + " err=" + errorText(errHide) + "/" + errorText(errShow))
	}
}

// logStandaloneWebViewState 把 WebView2 可见性关键状态写入启动器日志 只在状态首次出现时记录一次。
func logStandaloneWebViewState(state string) {
	if dir, err := dataDir(standaloneWindowProfile); err == nil {
		if file := appendLog(dir, "standalone webview "+state); file != nil {
			file.Close()
		}
	}
}

// showStandaloneAppWindow 显示指定窗口并让 WebView2 渲染子窗口同步可见。
func showStandaloneAppWindow(hwnd uintptr, setVisible func(bool) error, revealed *bool) {
	if hwnd == 0 {
		return
	}
	showStandaloneWindow(hwnd)
	revealStandaloneWebView(hwnd, setVisible, revealed, "show")
}

func errorText(err error) string {
	if err == nil {
		return "none"
	}
	return err.Error()
}

// bringStandaloneWindowToFront 把窗口带到前台：SetForegroundWindow 受前台锁限制时
// 临时附加当前前台窗口线程的输入队列后再设置 保证从托盘点击时宿主与面板真的提到最前。
func bringStandaloneWindowToFront(hwnd uintptr) {
	if hwnd == 0 {
		return
	}
	procSetForegroundWindow.Call(hwnd)
	if fg, _, _ := procGetForegroundWindow.Call(); fg == hwnd {
		return
	}
	if foreground, _, _ := procGetForegroundWindow.Call(); foreground != 0 {
		foregroundThread, _, _ := procGetWindowThreadProcessId.Call(foreground, 0)
		currentThread, _, _ := procGetCurrentThreadId.Call()
		if foregroundThread != 0 && currentThread != 0 && foregroundThread != currentThread {
			procAttachThreadInput.Call(currentThread, foregroundThread, 1)
			procSetForegroundWindow.Call(hwnd)
			procAttachThreadInput.Call(currentThread, foregroundThread, 0)
		}
	}
	if fg, _, _ := procGetForegroundWindow.Call(); fg == hwnd {
		return
	}
	procBringWindowToTop.Call(hwnd)
	procSetForegroundWindow.Call(hwnd)
}

// standaloneHostWindowScore 判断顶层窗口是否属于对应宿主的主窗口：只认可见且无所有者的窗口，
// 标题非空的窗口优先 再按面积取最大 避免选中后台辅助窗口。
func standaloneHostWindowScore(hwnd uintptr, names []string) (int64, bool) {
	if visible, _, _ := procIsWindowVisible.Call(hwnd); visible == 0 {
		return 0, false
	}
	if owner, _, _ := procGetWindow.Call(hwnd, gwOwner); owner != 0 {
		return 0, false
	}
	var wr windowRect
	if r, _, _ := procGetWindowRect.Call(hwnd, uintptr(unsafe.Pointer(&wr))); r == 0 {
		return 0, false
	}
	width, height := int64(wr.Right-wr.Left), int64(wr.Bottom-wr.Top)
	if width <= 0 || height <= 0 {
		return 0, false
	}
	var pid uint32
	procGetWindowThreadProcessId.Call(hwnd, uintptr(unsafe.Pointer(&pid)))
	if pid == 0 {
		return 0, false
	}
	path := queryProcessPath(pid)
	if path == "" {
		return 0, false
	}
	name := filepath.Base(path)
	if isForeignProductInstall(standaloneHostEnumProfile, path) {
		// 窗口属于其他产品的同名进程 例如国内版与 AI 版都有 WorkBuddy-app.exe
		return 0, false
	}
	matched := false
	for _, candidate := range names {
		if strings.EqualFold(name, candidate) {
			matched = true
			break
		}
	}
	if !matched {
		return 0, false
	}
	score := width * height
	var title [64]uint16
	if n, _, _ := procGetWindowTextW.Call(hwnd, uintptr(unsafe.Pointer(&title[0])), uintptr(len(title))); n > 0 {
		score += 1 << 45
	}
	return score, true
}

func standaloneHostEnumWindowProc(hwnd, _ uintptr) uintptr {
	if score, ok := standaloneHostWindowScore(hwnd, standaloneHostEnumNames); ok && score > standaloneHostEnumArea {
		standaloneHostEnumArea = score
		standaloneHostEnumBest = hwnd
	}
	return 1
}

// standaloneHostWindow 枚举顶层窗口找到对应宿主当前的主窗口 找不到时返回 0。
func standaloneHostWindow(profile string) uintptr {
	names := standaloneHostProcessNames(profile)
	if len(names) == 0 {
		return 0
	}
	standaloneHostEnumNames = names
	standaloneHostEnumProfile = profile
	standaloneHostEnumBest = 0
	standaloneHostEnumArea = 0
	procEnumWindows.Call(standaloneHostEnumProc, 0)
	return standaloneHostEnumBest
}

// standaloneHostAnyWindowEnumProc 枚举任意顶层窗口（含隐藏托盘窗口）是否属于当前产品宿主。
func standaloneHostAnyWindowEnumProc(hwnd, _ uintptr) uintptr {
	if standaloneHostAnyWindowFound {
		return 0
	}
	var pid uint32
	procGetWindowThreadProcessId.Call(hwnd, uintptr(unsafe.Pointer(&pid)))
	if pid != 0 {
		path := queryProcessPath(pid)
		if path != "" && workBuddyProcessBelongsToProfile(standaloneHostAnyWindowProfile, path) {
			standaloneHostAnyWindowFound = true
			return 0
		}
	}
	return 1
}

// standaloneHostHasAnyWindow 判断宿主是否还有任何顶层窗口（含最小到托盘时的隐藏窗口）。
// 有窗口就说明宿主仍由用户持有，不能因为主窗口不可见就强制清理。
func standaloneHostHasAnyWindow(profile string) bool {
	standaloneHostAnyWindowProfile = profile
	standaloneHostAnyWindowFound = false
	procEnumWindows.Call(standaloneHostAnyWindowProc, 0)
	return standaloneHostAnyWindowFound
}

// standaloneHostWindowUsable 判断缓存的宿主窗口句柄是否仍在用：可见 未最小化 且仍属于宿主进程。
func standaloneHostWindowUsable(hwnd uintptr, profile string) bool {
	if hwnd == 0 {
		return false
	}
	if visible, _, _ := procIsWindowVisible.Call(hwnd); visible == 0 {
		return false
	}
	if iconic, _, _ := procIsIconic.Call(hwnd); iconic != 0 {
		return false
	}
	var pid uint32
	procGetWindowThreadProcessId.Call(hwnd, uintptr(unsafe.Pointer(&pid)))
	if pid == 0 {
		return false
	}
	path := queryProcessPath(pid)
	return workBuddyProcessBelongsToProfile(profile, path)
}

// standaloneHostRect 返回宿主主窗口与所在显示器工作区的交集：悬浮机器人只在这个范围内活动，
// 宿主最小化或未启动时返回 false。
func standaloneHostRect(profile string) (windowRect, bool) {
	hwnd := standaloneHostWindowHandle
	if !standaloneHostWindowUsable(hwnd, profile) {
		hwnd = standaloneHostWindow(profile)
		standaloneHostWindowHandle = hwnd
	}
	if hwnd == 0 {
		return windowRect{}, false
	}
	var wr windowRect
	if r, _, _ := procGetWindowRect.Call(hwnd, uintptr(unsafe.Pointer(&wr))); r == 0 {
		return windowRect{}, false
	}
	work := monitorWorkArea(hwnd)
	rect := windowRect{
		Left: maxInt32(wr.Left, work.Left), Top: maxInt32(wr.Top, work.Top),
		Right: minInt32(wr.Right, work.Right), Bottom: minInt32(wr.Bottom, work.Bottom),
	}
	if rect.Right-rect.Left < 16 || rect.Bottom-rect.Top < 16 {
		return windowRect{}, false
	}
	return rect, true
}

// standaloneActivateHostWindow 把对应宿主窗口放到前台：最小化时先恢复 再置前 找不到宿主窗口返回 0。
func standaloneActivateHostWindow(profile string) uintptr {
	hwnd := standaloneHostWindow(profile)
	if hwnd == 0 {
		return 0
	}
	if iconic, _, _ := procIsIconic.Call(hwnd); iconic != 0 {
		procShowWindow.Call(hwnd, swRestore)
	}
	showStandaloneWindow(hwnd)
	bringStandaloneWindowToFront(hwnd)
	standaloneHostWindowHandle = hwnd
	return hwnd
}

// standaloneForegroundIsSelf 判断当前前台窗口是否属于启动器进程：自身窗口 托盘菜单与弹出的系统对话框都算自己。
func standaloneForegroundIsSelf() bool {
	hwnd, _, _ := procGetForegroundWindow.Call()
	if hwnd == 0 {
		return false
	}
	var pid uint32
	procGetWindowThreadProcessId.Call(hwnd, uintptr(unsafe.Pointer(&pid)))
	return pid != 0 && pid == uint32(os.Getpid())
}

// standaloneShouldCollapseOnBlur 判断窗口失去激活后是否收起为悬浮机器人：仅面板显示时 未在弹托盘菜单且前台已不是自己进程。
func standaloneShouldCollapseOnBlur(mode string, trayMenuOpen, foregroundIsSelf bool) bool {
	return mode == standaloneModePanel && !trayMenuOpen && !foregroundIsSelf
}

// setStandaloneToolWindow 切换 WS_EX_TOOLWINDOW：机器人小窗不进任务栏与 Alt+Tab 面板窗口正常显示在任务栏。
func setStandaloneToolWindow(hwnd uintptr, enabled bool) {
	if hwnd == 0 {
		return
	}
	ex, _, _ := procGetWindowLongPtrW.Call(hwnd, gwlExStyle)
	if enabled {
		ex |= wsExToolWindow
	} else {
		ex &^= wsExToolWindow
	}
	procSetWindowLongPtrW.Call(hwnd, gwlExStyle, ex)
}

// disableStandaloneMaximizeBox 去掉最大化按钮位：面板只支持拖拽缩放 不提供最大化。
func disableStandaloneMaximizeBox(hwnd uintptr) {
	if hwnd == 0 {
		return
	}
	style, _, _ := procGetWindowLongPtrW.Call(hwnd, gwlStyle)
	style &^= wsMaximizeBox
	procSetWindowLongPtrW.Call(hwnd, gwlStyle, style)
}

// disableStandaloneSnap 去掉可最大化与可缩放边框位：没有这两位的窗口拖到屏幕边缘时系统不会弹出贴靠浮层，
// 机器人小窗因此可以贴着屏幕边缘摆放。
func disableStandaloneSnap(hwnd uintptr) {
	if hwnd == 0 {
		return
	}
	style, _, _ := procGetWindowLongPtrW.Call(hwnd, gwlStyle)
	style &^= wsMaximizeBox | wsThickFrame
	procSetWindowLongPtrW.Call(hwnd, gwlStyle, style)
}

// dwmBlurBehind 对应 Win32 DWM_BLURBEHIND 结构；传入空模糊区域时窗口背景完全透明 按页面像素 alpha 合成。
type dwmBlurBehind struct {
	Flags                 uint32
	Enable                int32
	BlurRegion            uintptr
	TransitionOnMaximized int32
}

// enableStandaloneTransparentWindow 开启 DWM 透明合成：窗口不再裁 1 像素轮廓 圆角与投影由页面抗锯齿绘制。
func enableStandaloneTransparentWindow(hwnd uintptr) {
	if hwnd == 0 {
		return
	}
	empty, _, _ := procCreateRectRgn.Call(0, 0, ^uintptr(0), ^uintptr(0))
	bb := dwmBlurBehind{
		Flags:      dwmBbEnable | dwmBbBlurRegion,
		Enable:     1,
		BlurRegion: empty,
	}
	procDwmEnableBlurBehindWindow.Call(hwnd, uintptr(unsafe.Pointer(&bb)))
	if empty != 0 {
		procDeleteObject.Call(empty)
	}
}

// configureStandalonePanelFrame 让面板窗口只保留系统可缩放矩形，不画系统直角边框与系统圆角裁剪：
// 圆角、细边与投影全部由页面在透明边距内抗锯齿绘制；Win10 不支持这两个属性时忽略失败即可。
func configureStandalonePanelFrame(hwnd uintptr) {
	if hwnd == 0 || procDwmSetWindowAttribute.Find() != nil {
		return
	}
	corner := uint32(dwmwcpDoNotRound)
	procDwmSetWindowAttribute.Call(
		hwnd, dwmwaWindowCornerPreference,
		uintptr(unsafe.Pointer(&corner)), uintptr(unsafe.Sizeof(corner)),
	)
	border := uint32(dwmwaColorDefault)
	procDwmSetWindowAttribute.Call(
		hwnd, dwmwaBorderColor,
		uintptr(unsafe.Pointer(&border)), uintptr(unsafe.Sizeof(border)),
	)
}

// applyStandaloneWindowIcons 把窗口图标换成启动器自己的图标，任务栏与 Alt+Tab 显示产品图标。
func applyStandaloneWindowIcons(hwnd uintptr) {
	if exe, err := os.Executable(); err == nil {
		var big, small uintptr
		procExtractIconExW.Call(
			uintptr(unsafe.Pointer(utf16Ptr(exe))), 0,
			uintptr(unsafe.Pointer(&big)), uintptr(unsafe.Pointer(&small)), 1,
		)
		if big != 0 {
			procSendMessageW.Call(hwnd, wmSetIcon, iconBig, big)
		}
		if small != 0 {
			procSendMessageW.Call(hwnd, wmSetIcon, iconSmall, small)
		}
	}
}

// standaloneCloseAction 读取关闭窗口时的行为 默认 tray：点关闭最小化到托盘 选择 exit 后才退出程序 退出也可走托盘菜单。
func standaloneCloseAction() string {
	if prefs, ok := loadStandaloneWindowPrefs(standaloneWindowProfile); ok && prefs.CloseAction == standaloneCloseExit {
		return standaloneCloseExit
	}
	return standaloneCloseTray
}

// standaloneHideToTray 关闭窗口时最小化到托盘：保存面板几何后隐藏面板与机器人 只保留托盘图标。
func standaloneHideToTray() {
	panel := standalonePanelHwnd
	robot := standaloneRobotHwnd
	if panel == 0 && robot == 0 {
		return
	}
	if panel != 0 && standalonePanelVisible {
		standalonePanelRect = windowScreenRect(panel)
		saveStandaloneWindowSize(standaloneWindowProfile)
		saveStandalonePanelPosition(standaloneWindowProfile, standalonePanelRect)
		standalonePanelVisible = false
		procShowWindow.Call(panel, swHide)
	}
	standaloneMinimizedToTray = true
	standaloneWindowMode = standaloneModeRobot
	if robot != 0 {
		procShowWindow.Call(robot, swHide)
	}
}

// loadStandaloneRobotAutoDock 读取自动贴边开关 默认关闭：没有手动开启过时不自动吸附与收起。
func loadStandaloneRobotAutoDock(profile string) bool {
	prefs, ok := loadStandaloneWindowPrefs(profile)
	if !ok || !prefs.RobotAutoDockSet {
		return false
	}
	return prefs.RobotAutoDock
}

// loadStandaloneRobotAnchor 读取机器人相对宿主窗口的锚点：贴边侧 与该侧的水平距离 与宿主底边的垂直距离（逻辑像素）。
func loadStandaloneRobotAnchor(profile string) robotAnchor {
	anchor := robotAnchor{Side: standaloneRobotSideRight}
	if prefs, ok := loadStandaloneWindowPrefs(profile); ok && prefs.RobotPlaced {
		anchor.Placed = true
		if prefs.RobotSide == standaloneRobotSideLeft {
			anchor.Side = standaloneRobotSideLeft
		}
		anchor.DX = prefs.RobotDX
		anchor.DY = prefs.RobotDY
	}
	return anchor
}

// standaloneRobotPosition 按宿主窗口锚点算机器人窗口位置：记录过位置时按贴边侧与边距跟随宿主窗口移动 缩放与分屏，
// 没有记录时摆在宿主窗口右下角；自动贴边时水平方向贴住记录的一侧。
func standaloneRobotPosition(anchor windowRect, robot robotAnchor, autoDock bool, dpi int32) (int32, int32) {
	size := scaledStandaloneDimension(standaloneRobotWindowSize, dpi)
	x, y := int32(0), int32(0)
	if robot.Placed {
		dx := scaledStandaloneDimension(robot.DX, dpi)
		if autoDock {
			dx = 0
		}
		if robot.Side == standaloneRobotSideLeft {
			x = anchor.Left + dx
		} else {
			x = anchor.Right - dx - size
		}
		y = anchor.Bottom - scaledStandaloneDimension(robot.DY, dpi) - size
	} else {
		margin := scaledStandaloneDimension(standaloneRobotMargin, dpi)
		// 窗口四周带透明边距：视觉边缘仍与活动范围保持 22 像素 窗口按视觉外框加边距向外扩。
		visualRight := scaledStandaloneDimension(standaloneRobotVisualLeft+standaloneRobotVisualWidth, dpi)
		visualBottom := scaledStandaloneDimension(standaloneRobotVisualTop+standaloneRobotVisualWidth, dpi)
		x = anchor.Right - margin - visualRight
		y = anchor.Bottom - margin - visualBottom
		if autoDock {
			x = anchor.Right - size
		}
	}
	return clampRectWithinWork(x, y, size, size, anchor)
}

// standaloneRobotVisualRect 从机器人窗口矩形扣掉透明边距 返回视觉外框（用于面板锚点与位置对齐）。
func standaloneRobotVisualRect(rect windowRect, dpi int32) windowRect {
	left := scaledStandaloneDimension(standaloneRobotVisualLeft, dpi)
	top := scaledStandaloneDimension(standaloneRobotVisualTop, dpi)
	width := scaledStandaloneDimension(standaloneRobotVisualWidth, dpi)
	return windowRect{Left: rect.Left + left, Top: rect.Top + top, Right: rect.Left + left + width, Bottom: rect.Top + top + width}
}

// standaloneRobotAnchorFromWindow 按机器人方块当前位置算出相对宿主窗口的锚点：取距离更近的一侧记录水平边距 垂直方向记录与宿主底边的距离。
func standaloneRobotAnchorFromWindow(wr windowRect, anchor windowRect, dpi int32, autoDock bool) robotAnchor {
	size := wr.Right - wr.Left
	center := anchor.Left + (anchor.Right-anchor.Left)/2
	side := standaloneRobotSideRight
	dx := anchor.Right - wr.Right
	if wr.Left+size/2 < center {
		side = standaloneRobotSideLeft
		dx = wr.Left - anchor.Left
	}
	if autoDock {
		dx = 0
	}
	toLogical := func(value int32) int {
		return int(int64(value) * 96 / int64(dpi))
	}
	return robotAnchor{Side: side, DX: toLogical(dx), DY: toLogical(anchor.Bottom - wr.Bottom), Placed: true}
}

// saveStandaloneRobotAnchor 把机器人相对宿主窗口的锚点写入窗口偏好 下次启动与跟随宿主时沿用。
func saveStandaloneRobotAnchor(profile string, anchor robotAnchor) {
	if profile == "" || !anchor.Placed {
		return
	}
	updateStandaloneWindowPrefs(profile, func(prefs *standaloneWindowPrefs) {
		prefs.RobotSide = anchor.Side
		prefs.RobotDX = anchor.DX
		prefs.RobotDY = anchor.DY
		prefs.RobotPlaced = true
	})
}

// standaloneRobotAnchorRect 机器人活动范围：宿主主窗口与所在显示器工作区的交集；宿主未启动或已最小化时为窗口覆盖的工作区。
func standaloneRobotAnchorRect(profile string) (windowRect, bool) {
	if rect, ok := standaloneHostRect(profile); ok {
		return rect, true
	}
	return monitorWorkArea(standaloneRobotHwnd), false
}

// standalonePlaceRobot 按宿主锚点算出机器人方块的屏幕位置 并把机器人小窗移到该位置。
func standalonePlaceRobot() {
	anchorRect, _ := standaloneRobotAnchorRect(standaloneWindowProfile)
	dpi := windowDPI(standaloneRobotHwnd)
	size := scaledStandaloneDimension(standaloneRobotWindowSize, dpi)
	x, y := standaloneRobotPosition(anchorRect, standaloneRobotAnchor, standaloneRobotAutoDock, dpi)
	x, y = clampRectWithinWork(x, y, size, size, anchorRect)
	standaloneRobotRect = windowRect{Left: x, Top: y, Right: x + size, Bottom: y + size}
}

// standaloneSyncRobotWindowGeometry 把机器人小窗窗口按当前状态（常规方块或贴边窄条）摆到屏幕位置。
func standaloneSyncRobotWindowGeometry() {
	hwnd := standaloneRobotHwnd
	if hwnd == 0 {
		return
	}
	rect := standaloneRobotRect
	if rect.Right <= rect.Left || rect.Bottom <= rect.Top {
		return
	}
	if standaloneRobotDocked {
		rect = standaloneRobotDockedRect(rect, windowDPI(hwnd), standaloneRobotAnchor.Side)
	}
	procSetWindowPos.Call(hwnd, 0,
		uintptr(int64(rect.Left)), uintptr(int64(rect.Top)),
		uintptr(int64(rect.Right-rect.Left)), uintptr(int64(rect.Bottom-rect.Top)),
		swpNoZOrder|swpNoActivate)
}

// standaloneFollowHost 宿主窗口移动 缩放或分屏后 让机器人按锚点留在宿主窗口内 位置变化时同步小窗。
func standaloneFollowHost() {
	if standaloneRobotHwnd == 0 || standaloneRobotDragActive {
		return
	}
	if _, tracked := standaloneRobotAnchorRect(standaloneWindowProfile); !tracked {
		return
	}
	before := standaloneRobotRect
	standalonePlaceRobot()
	if standaloneRobotRect != before {
		standaloneSyncRobotWindowGeometry()
	}
}

// robotOwnerCandidate 一个正在运行的独立应用启动器：进程号 产品 宿主进程名与启动时间 用来判定悬浮机器人归谁显示。
type robotOwnerCandidate struct {
	PID     uint32   `json:"pid"`
	Profile string   `json:"profile"`
	Hosts   []string `json:"hosts"`
	Started int64    `json:"started"`
}

// robotSharedState 四个产品共用的悬浮机器人状态：上次使用的产品（没有宿主在前台时由它显示机器人）与机器人外观。
type robotSharedState struct {
	Active string `json:"active"`
	Style  string `json:"style"`
}

const (
	robotOwnersDirName   = "robot-owners"
	robotSharedStateName = "robot-shared.json"
	processStillActive   = 259
)

// robotSharedDir 四个产品共用的数据目录。
func robotSharedDir() (string, error) {
	return dataDir(profileCN)
}

// robotOwnerRegistryDir 存放每个运行中启动器登记文件的目录 文件名是进程号。
func robotOwnerRegistryDir() string {
	dir, err := robotSharedDir()
	if err != nil {
		return ""
	}
	return filepath.Join(dir, robotOwnersDirName)
}

// robotOwnerFile 登记文件路径 进程号为 0 时返回空串。
func robotOwnerFile(pid uint32) string {
	dir := robotOwnerRegistryDir()
	if dir == "" || pid == 0 {
		return ""
	}
	return filepath.Join(dir, strconv.FormatUint(uint64(pid), 10)+".json")
}

// registerRobotOwner 把当前启动器登记到共用目录 其他产品的启动器据此判定机器人归谁显示。
func registerRobotOwner(candidate robotOwnerCandidate) {
	file := robotOwnerFile(candidate.PID)
	if file == "" {
		return
	}
	standaloneRobotSharedMu.Lock()
	defer standaloneRobotSharedMu.Unlock()
	data, err := json.Marshal(candidate)
	if err != nil || os.MkdirAll(filepath.Dir(file), 0700) != nil {
		return
	}
	_ = os.WriteFile(file, data, 0600)
}

// unregisterRobotOwner 退出时删掉自己的登记。
func unregisterRobotOwner(pid uint32) {
	file := robotOwnerFile(pid)
	if file == "" {
		return
	}
	standaloneRobotSharedMu.Lock()
	defer standaloneRobotSharedMu.Unlock()
	_ = os.Remove(file)
}

// robotProcessAlive 判断登记的启动器进程是否仍在运行 进程号已被系统回收的登记按失效处理。
func robotProcessAlive(pid uint32) bool {
	handle, err := openProcess(pid, processQueryLimitedInformation)
	if err != nil {
		return false
	}
	defer syscall.CloseHandle(handle)
	var code uint32
	ok, _, _ := procGetExitCodeProcess.Call(uintptr(handle), uintptr(unsafe.Pointer(&code)))
	return ok != 0 && code == processStillActive
}

// loadRobotOwnerCandidates 读取登记在册且仍在运行的启动器 自己的登记总是以当前进程为准。
func loadRobotOwnerCandidates(self robotOwnerCandidate) []robotOwnerCandidate {
	standaloneRobotSharedMu.Lock()
	defer standaloneRobotSharedMu.Unlock()
	result := []robotOwnerCandidate{self}
	dir := robotOwnerRegistryDir()
	if dir == "" {
		return result
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return result
	}
	for _, entry := range entries {
		name := entry.Name()
		if entry.IsDir() || !strings.HasSuffix(name, ".json") {
			continue
		}
		number, err := strconv.ParseUint(strings.TrimSuffix(name, ".json"), 10, 32)
		if err != nil {
			continue
		}
		pid := uint32(number)
		if pid == self.PID {
			continue
		}
		if !robotProcessAlive(pid) {
			// 启动器异常退出留下的登记 顺手清掉
			_ = os.Remove(filepath.Join(dir, name))
			continue
		}
		data, err := os.ReadFile(filepath.Join(dir, name))
		var candidate robotOwnerCandidate
		if err != nil || json.Unmarshal(data, &candidate) != nil || candidate.PID != pid || strings.TrimSpace(candidate.Profile) == "" {
			continue
		}
		result = append(result, candidate)
	}
	return result
}

// robotOwnerBefore 同组候选的先后：上次使用的产品优先 其次启动早的 再次进程号小的。
func robotOwnerBefore(a, b robotOwnerCandidate, lastActive string) bool {
	aActive := a.Profile == lastActive
	bActive := b.Profile == lastActive
	if aActive != bActive {
		return aActive
	}
	if a.Started != b.Started {
		return a.Started < b.Started
	}
	return a.PID < b.PID
}

// robotOwnerHostForeground 判断候选产品的宿主或它自己的窗口是否为前台。
// foregroundPath 是前台进程的可执行文件路径：同名进程还要按安装目录区分属于哪个产品。
func robotOwnerHostForeground(candidate robotOwnerCandidate, foregroundPID uint32, foregroundPath string) bool {
	if candidate.PID == foregroundPID {
		return true
	}
	foregroundPath = strings.TrimSpace(foregroundPath)
	if foregroundPath == "" {
		return false
	}
	// 其他产品安装目录里的进程不算本产品的宿主 例如国内版与 AI 版都有 WorkBuddy-app.exe
	if isForeignProductInstall(candidate.Profile, foregroundPath) {
		return false
	}
	name := filepath.Base(foregroundPath)
	for _, host := range candidate.Hosts {
		if strings.EqualFold(strings.TrimSpace(host), name) {
			return true
		}
	}
	return false
}

// robotOwnerProfile 判定悬浮机器人归哪个产品显示：宿主在前台的产品优先（同一宿主有多个产品时取上次使用的）；
// 没有宿主在前台时归上次使用的产品；都没有时归最早启动的启动器。没有任何候选时返回空串。
func robotOwnerProfile(candidates []robotOwnerCandidate, foregroundPID uint32, foregroundPath, lastActive string) string {
	best := robotOwnerCandidate{}
	found := false
	for _, candidate := range candidates {
		if !robotOwnerHostForeground(candidate, foregroundPID, foregroundPath) {
			continue
		}
		if !found || robotOwnerBefore(candidate, best, lastActive) {
			best, found = candidate, true
		}
	}
	if found {
		return best.Profile
	}
	for _, candidate := range candidates {
		if !found || robotOwnerBefore(candidate, best, lastActive) {
			best, found = candidate, true
		}
	}
	if found {
		return best.Profile
	}
	return ""
}

// loadRobotSharedState 读取四个产品共用的机器人状态 文件缺失或损坏时按空状态处理。
func loadRobotSharedState() robotSharedState {
	var state robotSharedState
	dir, err := robotSharedDir()
	if err != nil {
		return state
	}
	data, err := os.ReadFile(filepath.Join(dir, robotSharedStateName))
	if err != nil {
		return state
	}
	_ = json.Unmarshal(data, &state)
	return state
}

// saveRobotSharedState 在现有共用状态上修改后整文件替换写回 返回写入后的状态。
func saveRobotSharedState(update func(*robotSharedState)) robotSharedState {
	standaloneRobotSharedMu.Lock()
	defer standaloneRobotSharedMu.Unlock()
	state := loadRobotSharedState()
	update(&state)
	dir, err := robotSharedDir()
	if err != nil {
		return state
	}
	data, err := json.Marshal(state)
	if err != nil {
		return state
	}
	target := filepath.Join(dir, robotSharedStateName)
	temp := target + ".tmp"
	if os.WriteFile(temp, data, 0600) == nil {
		_ = os.Rename(temp, target)
	}
	return state
}

// robotSharedStyle 共用外观只认白色与黑色 其他值按白色。
func robotSharedStyle(style string) string {
	if style == "black" {
		return "black"
	}
	return "white"
}

// standaloneForegroundProcess 返回前台窗口所属进程的进程号与可执行文件名。
func standaloneForegroundProcess() (uint32, string) {
	hwnd, _, _ := procGetForegroundWindow.Call()
	if hwnd == 0 {
		return 0, ""
	}
	var pid uint32
	procGetWindowThreadProcessId.Call(hwnd, uintptr(unsafe.Pointer(&pid)))
	if pid == 0 {
		return 0, ""
	}
	return pid, queryProcessPath(pid)
}

// standaloneRefreshRobotOwner 判定悬浮机器人是否归当前产品显示 并把共用外观同步到机器人小窗；
// 归自己且宿主在前台时把自己记为上次使用的产品。
func standaloneRefreshRobotOwner() {
	state := loadRobotSharedState()
	self := robotOwnerCandidate{
		PID: uint32(os.Getpid()), Profile: standaloneWindowProfile,
		Hosts: standaloneHostProcessNames(standaloneWindowProfile), Started: standaloneStartedAt.UnixMilli(),
	}
	foregroundPID, foregroundPath := standaloneForegroundProcess()
	standaloneRobotOwned = robotOwnerProfile(loadRobotOwnerCandidates(self), foregroundPID, foregroundPath, state.Active) == standaloneWindowProfile
	if standaloneRobotOwned && standaloneHostActive && state.Active != standaloneWindowProfile {
		state = saveRobotSharedState(func(shared *robotSharedState) { shared.Active = standaloneWindowProfile })
	}
	if style := robotSharedStyle(state.Style); style != standaloneRobotStyle {
		standaloneRobotStyle = style
		standalonePushRobotState()
	}
}

// standaloneRobotShouldShow 机器人只在对应宿主为前台窗口时显示：宿主切到后台立刻隐藏；宿主未启动或已最小化时保持显示 保证还能打开面板。
// 刚启动的一小段时间内也保持显示：把宿主带到前台可能要重试几次 这期间不闪现闪没。
// 多个产品同时运行时只有归当前产品显示的那一个机器人才会显示。
func standaloneRobotShouldShow() bool {
	if standaloneMinimizedToTray {
		return false
	}
	return standaloneRobotOwned && (standaloneHostActive || !standaloneHostTracked || time.Now().Before(standaloneStartupShowUntil))
}

// standaloneForegroundProcessName 返回当前前台窗口所属进程的可执行文件名 取不到时返回空串。
func standaloneForegroundProcessName() string {
	_, path := standaloneForegroundProcess()
	return filepath.Base(path)
}

// logStandalonePresence 把机器人显示或隐藏的原因写入启动器日志 只记录前几次变化。
func logStandalonePresence(state string) {
	if standalonePresenceLogCount >= standalonePresenceLogLimit {
		return
	}
	standalonePresenceLogCount++
	if dir, err := dataDir(standaloneWindowProfile); err == nil {
		if file := appendLog(dir, "standalone robot "+state, "foreground="+standaloneForegroundProcessName(),
			"hostActive="+strconv.FormatBool(standaloneHostActive), "hostTracked="+strconv.FormatBool(standaloneHostTracked)); file != nil {
			file.Close()
		}
	}
}

// standaloneApplyPresence 按宿主是否前台与当前形态调整显示与置顶：
// 机器人只在宿主前台时显示并置顶悬浮于宿主界面之上 其他窗口为前台时立即隐藏；
// 面板显示时 宿主前台时置顶 宿主切走后回到普通层；机器人始终盖在面板之上。
func standaloneApplyPresence() {
	if standaloneClosing {
		return
	}
	robot := standaloneRobotHwnd
	panel := standalonePanelHwnd
	robotShouldShow := standaloneRobotShouldShow()
	if robot != 0 {
		visible, _, _ := procIsWindowVisible.Call(robot)
		if robotShouldShow {
			if visible == 0 {
				showStandaloneAppWindow(robot, standaloneRobotShow, &standaloneRobotRevealed)
				logStandalonePresence("show")
			}
			target := hwndNoTopmost
			if standaloneHostActive {
				target = hwndTopmost
			}
			procSetWindowPos.Call(robot, target, 0, 0, 0, 0, swpNoMove|swpNoSize|swpNoActivate)
		} else if visible != 0 {
			procShowWindow.Call(robot, swHide)
			logStandalonePresence("hide")
		}
	}
	if panel != 0 {
		visible, _, _ := procIsWindowVisible.Call(panel)
		if standalonePanelVisible {
			if visible == 0 {
				showStandaloneAppWindow(panel, standalonePanelShow, &standalonePanelRevealed)
			}
			target := hwndNoTopmost
			if standaloneHostActive {
				target = hwndTopmost
			}
			procSetWindowPos.Call(panel, target, 0, 0, 0, 0, swpNoMove|swpNoSize|swpNoActivate)
			if robot != 0 && robotShouldShow {
				// 机器人始终盖在面板之上：同为置顶时把机器人提到置顶层顶部 非置顶时插在面板正上方
				after := hwndTopmost
				if !standaloneHostActive {
					after = panel
				}
				procSetWindowPos.Call(robot, after, 0, 0, 0, 0, swpNoMove|swpNoSize|swpNoActivate)
			}
		} else if visible != 0 {
			procShowWindow.Call(panel, swHide)
		}
	}
}

// standaloneSetRobotDocked 切换贴边收起：收起后机器人小窗缩成窄条 只留一条贴着宿主边缘的细条。
func standaloneSetRobotDocked(docked bool) {
	if docked == standaloneRobotDocked {
		return
	}
	standaloneRobotDocked = docked
	standaloneRobotLastActive = time.Now()
	standaloneSyncRobotWindowGeometry()
	standalonePushRobotState()
}

// standaloneUpdateRobotDock 自动贴边：鼠标离开机器人 5 秒后收成窄条 鼠标靠近立即展开。
func standaloneUpdateRobotDock() {
	hwnd := standaloneRobotHwnd
	if hwnd == 0 || standalonePanelVisible || !standaloneHostTracked || !standaloneHostActive {
		standaloneSetRobotDocked(false)
		return
	}
	if !standaloneRobotAutoDock {
		standaloneSetRobotDocked(false)
		return
	}
	margin := scaledStandaloneDimension(standaloneRobotRevealMargin, windowDPI(hwnd))
	wr := windowScreenRect(hwnd)
	if wr.Right <= wr.Left || wr.Bottom <= wr.Top {
		return
	}
	var cursor point
	procGetCursorPos.Call(uintptr(unsafe.Pointer(&cursor)))
	near := cursor.X >= wr.Left-margin && cursor.X <= wr.Right+margin && cursor.Y >= wr.Top-margin && cursor.Y <= wr.Bottom+margin
	if near {
		standaloneRobotLastActive = time.Now()
	}
	if !standaloneRobotDocked {
		if time.Since(standaloneRobotLastActive) >= standaloneRobotDockIdle {
			standaloneSetRobotDocked(true)
		}
		return
	}
	if near {
		standaloneSetRobotDocked(false)
	}
}

// standaloneRefreshPresence 刷新宿主前台状态：状态变化时立即调整显示与置顶 宿主换显示器时重新摆放机器人，
// 启动后宿主主窗口出现时把它带到前台 让机器人正确显示在宿主窗口里。
func standaloneRefreshPresence() {
	robot := standaloneRobotHwnd
	if robot == 0 || standaloneRobotDragActive || standaloneTrayMenuOpen || standaloneClosing {
		return
	}
	active := standaloneHostForeground(standaloneWindowProfile)
	_, tracked := standaloneHostRect(standaloneWindowProfile)
	if standaloneHostActivatePending {
		if time.Now().After(standaloneHostActivateUntil) {
			standaloneHostActivatePending = false
		} else if tracked {
			// 启动时宿主窗口才出现：把它带到前台 机器人随之在宿主窗口里显示
			standaloneHostActivatePending = false
			if standaloneActivateHostWindow(standaloneWindowProfile) != 0 {
				active = true
			}
		}
	}
	changed := active != standaloneHostActive || tracked != standaloneHostTracked
	if tracked && !active && standaloneRetryStartupActivate() {
		if standaloneActivateHostWindow(standaloneWindowProfile) != 0 {
			active = standaloneHostForeground(standaloneWindowProfile)
		}
	}
	standaloneHostActive = active
	standaloneHostTracked = tracked
	standaloneRefreshRobotOwner()
	if changed {
		standaloneRobotLastActive = time.Now()
	}
	standaloneFollowHost()
	if !standalonePanelVisible {
		standaloneUpdateRobotDock()
	}
	robotVisible, _, _ := procIsWindowVisible.Call(robot)
	panelVisible, _, _ := procIsWindowVisible.Call(standalonePanelHwnd)
	robotShouldShow := standaloneRobotShouldShow()
	if changed || (robotVisible != 0) != robotShouldShow || (panelVisible != 0) != standalonePanelVisible {
		standaloneApplyPresence()
	}
}

// standaloneRetryStartupActivate 判断是否需要重试把宿主带到前台：只在启动后的短时间内 并且前台窗口自启动以来没有变过
// （用户没有切到别的窗口）时重试 前台切换被系统拒绝一次不会让机器人在启动后不显示。
func standaloneRetryStartupActivate() bool {
	now := time.Now()
	if now.After(standaloneStartupShowUntil) || now.Before(standaloneStartupRetryAt) {
		return false
	}
	foreground, _, _ := procGetForegroundWindow.Call()
	if standaloneStartupForegroundHwnd == 0 {
		standaloneStartupForegroundHwnd = foreground
	} else if foreground != standaloneStartupForegroundHwnd {
		// 用户已经切到别的窗口 不再抢前台
		standaloneStartupShowUntil = time.Time{}
		return false
	}
	standaloneStartupRetryAt = now.Add(standaloneStartupRetryEvery)
	return true
}

// standaloneCheckWebViewVisibility 检查指定窗口的渲染子窗口可见性：连续两次轮询仍不可见时补切换一次控制器可见性。
func standaloneCheckWebViewVisibility(hwnd uintptr, setVisible func(bool) error, revealed *bool, polls *int, logged *bool, visible bool) {
	if hwnd == 0 || !visible {
		*polls = 0
		return
	}
	if standaloneWebViewRendered(hwnd) {
		*polls = 0
		if !*logged {
			*logged = true
			logStandaloneWebViewState("rendered=true")
		}
		return
	}
	*polls++
	if *polls >= 2 {
		revealStandaloneWebView(hwnd, setVisible, revealed, "poll")
	}
}

// standalonePollPresence 计时器轮询：补齐前台事件钩子可能漏掉的状态变化并自愈窗口可见性。
func standalonePollPresence() {
	// 拖动过程中不切换显隐 松手后再按宿主前台状态恢复轮询
	if standaloneRobotDragActive || standaloneClosing {
		return
	}
	if standaloneCheckHostExit() {
		return
	}
	panelVisibleFlag := false
	if standalonePanelHwnd != 0 {
		if v, _, _ := procIsWindowVisible.Call(standalonePanelHwnd); v != 0 {
			panelVisibleFlag = true
		}
	}
	robotVisibleFlag := false
	if standaloneRobotHwnd != 0 {
		if v, _, _ := procIsWindowVisible.Call(standaloneRobotHwnd); v != 0 {
			robotVisibleFlag = true
		}
	}
	standaloneCheckWebViewVisibility(standalonePanelHwnd, standalonePanelShow, &standalonePanelRevealed, &standalonePanelHiddenPolls, &standalonePanelRenderLogged, panelVisibleFlag)
	standaloneCheckWebViewVisibility(standaloneRobotHwnd, standaloneRobotShow, &standaloneRobotRevealed, &standaloneRobotHiddenPolls, &standaloneRobotRenderLogged, robotVisibleFlag)
	standaloneRefreshPresence()
}

// standaloneForegroundHookProc 前台窗口变化时通知自己的窗口过程立即刷新显隐 不等下一次轮询。
func standaloneForegroundHookProc(_, _, _, _, _, _, _ uintptr) uintptr {
	if standaloneRobotHwnd != 0 {
		procPostMessageW.Call(standaloneRobotHwnd, wmStandalonePresence, 0, 0)
	}
	return 0
}

// standaloneEvalOn 在界面线程执行页面脚本（把执行排到面板窗口消息循环所在线程 保证 WebView2 COM 调用安全）。
func standaloneEvalOn(eval func(string), script string) {
	if eval == nil {
		return
	}
	if standaloneUIDispatch != nil {
		standaloneUIDispatch(func() { eval(script) })
		return
	}
	eval(script)
}

// standaloneRobotStatePayload 返回悬浮机器人小窗需要同步的样式与贴边状态。
func standaloneRobotStatePayload() map[string]interface{} {
	style := standaloneRobotStyle
	if style != "black" {
		style = "white"
	}
	side := standaloneRobotSideRight
	if standaloneRobotAnchor.Side == standaloneRobotSideLeft {
		side = standaloneRobotSideLeft
	}
	return map[string]interface{}{"style": style, "docked": standaloneRobotDocked, "side": side}
}

// standalonePushRobotState 把最新机器人状态推送给机器人小窗页面（页面也有轮询兜底）。
func standalonePushRobotState() {
	if standaloneRobotEval == nil {
		return
	}
	data, err := json.Marshal(standaloneRobotStatePayload())
	if err != nil {
		return
	}
	standaloneEvalOn(standaloneRobotEval, "window.__wddApplyRobotState && window.__wddApplyRobotState("+string(data)+")")
}

// standaloneExpandWindow 在机器人当前位置展开面板窗口：面板按空间落在机器人旁边 尺寸取记住的宽高 由系统原生拖拽缩放。
func standaloneExpandWindow() {
	panel := standalonePanelHwnd
	if panel == 0 || standalonePanelVisible {
		return
	}
	if maintenanceLockActive(standaloneWindowProfile) {
		if dir, err := dataDir(standaloneWindowProfile); err == nil {
			if file := appendLog(dir, "update maintenance active, skip expand"); file != nil {
				file.Close()
			}
		}
		return
	}
	// 展开瞬间焦点可能先切到宿主或托盘 短时保护避免刚展开就被失焦检查收起
	standaloneExpandGuardUntil = time.Now().Add(standaloneExpandGuard)
	standaloneSetRobotDocked(false)
	work := monitorWorkAreaForRect(standaloneRobotRect)
	dpi := windowDPI(standaloneRobotHwnd)
	width, height := standalonePanelSize(standaloneWindowProfile, dpi, work)
	standalonePanelRect = standalonePanelRectForRobot(standaloneRobotRect, width, height, dpi, work, standaloneRobotDockSide())
	standalonePanelVisible = true
	standaloneWindowMode = standaloneModePanel
	setStandaloneToolWindow(panel, false)
	procSetWindowPos.Call(panel, 0,
		uintptr(int64(standalonePanelRect.Left)), uintptr(int64(standalonePanelRect.Top)),
		uintptr(int64(standalonePanelRect.Right-standalonePanelRect.Left)), uintptr(int64(standalonePanelRect.Bottom-standalonePanelRect.Top)),
		swpNoZOrder|swpNoActivate|swpShowWindow)
	showStandaloneWindow(panel)
	revealStandaloneWebView(panel, standalonePanelShow, &standalonePanelRevealed, "expand")
	saveStandalonePanelPosition(standaloneWindowProfile, standalonePanelRect)
	standaloneHostActive = standaloneHostForeground(standaloneWindowProfile)
	bringStandaloneWindowToFront(panel)
	standaloneApplyPresence()
}

// standaloneCollapseWindow 收起面板窗口：隐藏面板窗口 只留下悬浮机器人 机器人位置不变。
func standaloneCollapseWindow() {
	panel := standalonePanelHwnd
	if panel == 0 || !standalonePanelVisible {
		return
	}
	standalonePanelRect = windowScreenRect(panel)
	saveStandaloneWindowSize(standaloneWindowProfile)
	saveStandalonePanelPosition(standaloneWindowProfile, standalonePanelRect)
	standalonePanelVisible = false
	standaloneWindowMode = standaloneModeRobot
	procShowWindow.Call(panel, swHide)
	standaloneSetRobotDocked(false)
	standaloneRobotLastActive = time.Now()
	standaloneHostActive = standaloneHostForeground(standaloneWindowProfile)
	standaloneApplyPresence()
}

// standaloneRobotWindowClick 机器人小窗被单击（没有拖动）：贴边收起时先展开 否则在面板显示与收起之间切换。
func standaloneRobotWindowClick() {
	standaloneMinimizedToTray = false
	if standaloneRobotDocked {
		standaloneSetRobotDocked(false)
		standaloneRobotLastActive = time.Now()
		return
	}
	if standalonePanelVisible {
		standaloneCollapseWindow()
	} else {
		standaloneExpandWindow()
	}
}

// standaloneRobotWindowMoved 机器人小窗被系统拖动后 按落点吸附宿主边缘、夹进宿主窗口并保存锚点。
func standaloneRobotWindowMoved(rect windowRect) {
	hwnd := standaloneRobotHwnd
	if hwnd == 0 {
		return
	}
	dpi := windowDPI(hwnd)
	size := scaledStandaloneDimension(standaloneRobotWindowSize, dpi)
	anchorRect, _ := standaloneRobotAnchorRect(standaloneWindowProfile)
	left, top := rect.Left, rect.Top
	if standaloneRobotAutoDock {
		center := anchorRect.Left + (anchorRect.Right-anchorRect.Left)/2
		if left+size/2 < center {
			left = anchorRect.Left
		} else {
			left = anchorRect.Right - size
		}
	}
	left, top = clampRectWithinWork(left, top, size, size, anchorRect)
	standaloneRobotRect = windowRect{Left: left, Top: top, Right: left + size, Bottom: top + size}
	standaloneRobotAnchor = standaloneRobotAnchorFromWindow(standaloneRobotRect, anchorRect, dpi, standaloneRobotAutoDock)
	saveStandaloneRobotAnchor(standaloneWindowProfile, standaloneRobotAnchor)
	standaloneRobotLastActive = time.Now()
	standaloneRobotDocked = false
	standaloneSyncRobotWindowGeometry()
	standaloneHostActive = standaloneHostForeground(standaloneWindowProfile)
	standaloneApplyPresence()
	standalonePushRobotState()
}

// startNativeWindowLoop 把窗口交给系统原生的拖动或缩放循环：页面收到鼠标按下后调用，
// 先释放 WebView 子窗口的鼠标捕获 再向顶层窗口投递非客户区按下消息 之后由系统接管 直到松手。
func startNativeWindowLoop(hwnd uintptr, hitCode uintptr) {
	if hwnd == 0 || hitCode == 0 || standaloneUIDispatch == nil {
		return
	}
	standaloneUIDispatch(func() {
		procReleaseCapture.Call()
		procSendMessageW.Call(hwnd, wmNcLButtonDown, hitCode, 0)
	})
}

// standaloneRobotPointerDown 机器人页面鼠标按下：交给系统标题栏拖动循环 按住即可拖动小窗 松手位置没变算单击。
func standaloneRobotPointerDown() map[string]interface{} {
	startNativeWindowLoop(standaloneRobotHwnd, htCaption)
	return standaloneRobotState()
}

// standaloneRobotCaptionClick 机器人小窗收到标题栏按下：按住即可拖动小窗，
// 松手后位置没变（位移在 2 像素内）算单击 在展开与收起面板之间切换；位置改变则保存新锚点。
func standaloneRobotCaptionClick(lParam uintptr) {
	hwnd := standaloneRobotHwnd
	if hwnd == 0 {
		return
	}
	before := windowScreenRect(hwnd)
	standaloneRobotDragActive = true
	standaloneRobotLastActive = time.Now()
	orig := standaloneOriginalProcs[hwnd]
	if orig != 0 {
		procCallWindowProcW.Call(orig, hwnd, wmNcLButtonDown, htCaption, lParam)
	} else {
		procDefWindowProcW.Call(hwnd, wmNcLButtonDown, htCaption, lParam)
	}
	standaloneRobotDragActive = false
	after := windowScreenRect(hwnd)
	if after.Right <= after.Left || after.Bottom <= after.Top {
		return
	}
	if absInt32(after.Left-before.Left) <= 2 && absInt32(after.Top-before.Top) <= 2 {
		// 轻微抖动按单击处理 先放回原位
		procSetWindowPos.Call(hwnd, 0,
			uintptr(int64(before.Left)), uintptr(int64(before.Top)),
			uintptr(int64(before.Right-before.Left)), uintptr(int64(before.Bottom-before.Top)),
			swpNoZOrder|swpNoActivate)
		standaloneRobotWindowClick()
		return
	}
	standaloneRobotWindowMoved(after)
}

// standaloneResizeHitCode 把页面边缘缩放方向映射成系统非客户区命中码 交给系统原生缩放循环。
func standaloneResizeHitCode(action string) uintptr {
	switch action {
	case "resize-left":
		return htLeft
	case "resize-right":
		return htRight
	case "resize-top":
		return htTop
	case "resize-bottom":
		return htBottom
	case "resize-top-left":
		return htTopLeft
	case "resize-top-right":
		return htTopRight
	case "resize-bottom-left":
		return htBottomLeft
	case "resize-bottom-right":
		return htBottomRight
	}
	return 0
}

// standalonePanelHitTest 面板窗口的自绘标题栏与边缘命中：边缘与四角交给系统原生缩放循环 标题栏交给系统拖动，
// 右侧两个标题栏按钮区域交回页面接收点击，其余客户区交给 WebView。
func standalonePanelHitTest(hwnd, lParam uintptr) uintptr {
	x := int32(int16(uint16(lParam & 0xffff)))
	y := int32(int16(uint16((lParam >> 16) & 0xffff)))
	wr := windowScreenRect(hwnd)
	width := wr.Right - wr.Left
	height := wr.Bottom - wr.Top
	if width <= 0 || height <= 0 {
		return htClient
	}
	dpi := windowDPI(hwnd)
	cx := x - wr.Left
	cy := y - wr.Top
	border := scaledStandaloneDimension(standaloneResizeBorder, dpi)
	titlebar := scaledStandaloneDimension(standaloneTitlebarHeight, dpi)
	buttonsWidth := scaledStandaloneDimension(standaloneTitlebarButtonWidth*standaloneTitlebarButtonCount, dpi)
	inButtons := cx >= width-buttonsWidth && cx < width && cy >= 0 && cy < titlebar
	onLeft := cx >= 0 && cx < border
	onRight := cx < width && cx >= width-border
	onTop := cy >= 0 && cy < border && !inButtons
	onBottom := cy < height && cy >= height-border
	switch {
	case onTop && onLeft:
		return htTopLeft
	case onTop && onRight:
		return htTopRight
	case onBottom && onLeft:
		return htBottomLeft
	case onBottom && onRight:
		return htBottomRight
	case onLeft:
		return htLeft
	case onRight:
		return htRight
	case onTop:
		return htTop
	case onBottom:
		return htBottom
	}
	if cy >= 0 && cy < titlebar {
		if inButtons {
			return htClient
		}
		return htCaption
	}
	return htClient
}

// standalonePanelMinTrackSize 返回面板窗口可缩到的最小尺寸：宽度 520 高度 460（逻辑像素）按当前缩放换算 超过工作区时按工作区收窄。
func standalonePanelMinTrackSize(hwnd uintptr) (int32, int32) {
	dpi := windowDPI(hwnd)
	width := scaledStandaloneDimension(standaloneMinWidth, dpi)
	height := scaledStandaloneDimension(standaloneMinHeight, dpi)
	work := monitorWorkArea(hwnd)
	workW := work.Right - work.Left
	workH := work.Bottom - work.Top
	if workW > 0 && width > workW {
		width = workW
	}
	if workH > 0 && height > workH {
		height = workH
	}
	return width, height
}

// standaloneCallOriginal 把窗口消息交回 WebView2 原来的窗口过程（WebView2 依赖它调整渲染区域与销毁窗口）。
func standaloneCallOriginal(hwnd, msg, wParam, lParam uintptr) uintptr {
	if orig := standaloneOriginalProcs[hwnd]; orig != 0 {
		result, _, _ := procCallWindowProcW.Call(orig, hwnd, msg, wParam, lParam)
		return result
	}
	result, _, _ := procDefWindowProcW.Call(hwnd, msg, wParam, lParam)
	return result
}

// standaloneOtherWindow 返回另一个顶层窗口句柄。
func standaloneOtherWindow(hwnd uintptr) uintptr {
	if hwnd == standalonePanelHwnd {
		return standaloneRobotHwnd
	}
	if hwnd == standaloneRobotHwnd {
		return standalonePanelHwnd
	}
	return 0
}

// standaloneBeginClose 首次收到关闭消息时落盘面板尺寸与位置 停掉轮询与托盘 并通知另一个窗口一起关闭。
func standaloneBeginClose(hwnd uintptr) {
	if standaloneClosing {
		return
	}
	standaloneClosing = true
	if standalonePresenceTimerOn {
		if standaloneRobotHwnd != 0 {
			procKillTimer.Call(standaloneRobotHwnd, standalonePresenceTimerID)
		}
		standalonePresenceTimerOn = false
	}
	if standaloneForegroundHook != 0 {
		procUnhookWinEvent.Call(standaloneForegroundHook)
		standaloneForegroundHook = 0
	}
	if standalonePanelVisible && standalonePanelHwnd != 0 {
		standalonePanelRect = windowScreenRect(standalonePanelHwnd)
		saveStandaloneWindowSize(standaloneWindowProfile)
		saveStandalonePanelPosition(standaloneWindowProfile, standalonePanelRect)
	}
	standaloneRemoveTrayIcon(standaloneRobotHwnd)
	if other := standaloneOtherWindow(hwnd); other != 0 {
		procPostMessageW.Call(other, wmClose, 0, 0)
	}
}

// standaloneRequestQuit 请求退出整个独立应用：给面板窗口投递关闭消息 由关闭流程一起销毁两个窗口。
func standaloneRequestQuit() {
	standaloneQuitRequested = true
	if standalonePanelHwnd != 0 {
		procPostMessageW.Call(standalonePanelHwnd, wmClose, 0, 0)
		return
	}
	if standaloneRobotHwnd != 0 {
		procPostMessageW.Call(standaloneRobotHwnd, wmClose, 0, 0)
	}
}

// standaloneHandleDpiChanged 窗口跨显示器且 DPI 变化后：面板窗口按系统建议矩形重排并保存，机器人重新按锚点摆放。
func standaloneHandleDpiChanged(hwnd uintptr, lParam uintptr) {
	if hwnd == standalonePanelHwnd && standalonePanelVisible {
		if lParam != 0 {
			rect := (*windowRect)(unsafe.Pointer(lParam))
			procSetWindowPos.Call(hwnd, 0,
				uintptr(int64(rect.Left)), uintptr(int64(rect.Top)),
				uintptr(int64(rect.Right-rect.Left)), uintptr(int64(rect.Bottom-rect.Top)),
				swpNoZOrder|swpNoActivate)
			standalonePanelRect = *rect
			scheduleStandaloneWindowSizeSave()
		}
		return
	}
	if hwnd == standaloneRobotHwnd {
		standalonePlaceRobot()
		standaloneSyncRobotWindowGeometry()
		standaloneApplyPresence()
	}
}

func standaloneWndProc(hwnd, msg, wParam, lParam uintptr) uintptr {
	isRobot := hwnd == standaloneRobotHwnd
	isPanel := hwnd == standalonePanelHwnd
	switch msg {
	case wmTimer:
		if isRobot && wParam == standalonePresenceTimerID {
			standalonePollPresence()
		}
		return 0
	case wmStandalonePresence:
		// 前台窗口变化的事件钩子通知 立即刷新机器人显隐
		standaloneRefreshPresence()
		return 0
	case wmStandaloneShowPanel:
		standaloneShowPanelFromTray()
		return 0
	case standaloneTrayCallbackMsg:
		if isRobot {
			standaloneHandleTrayEvent(hwnd, lParam)
		}
		return 0
	case wmSysCommand:
		// 最小化即收起面板为悬浮机器人 不缩进任务栏；窗口不提供最大化 尺寸只由系统边缘拖拽调整
		command := wParam & 0xfff0
		if command == scMinimize {
			if isPanel && standalonePanelVisible {
				standaloneCollapseWindow()
			}
			return 0
		}
		if command == scMaximize {
			return 0
		}
	case wmActivate:
		// 面板失去激活时等前台切换完成再判断：用户点击别处（其他窗口或桌面）也收起面板 只留悬浮机器人
		if isPanel && wParam&0xffff == waInactive && standalonePanelVisible && !standaloneTrayMenuOpen {
			procPostMessageW.Call(hwnd, wmStandaloneBlurCheck, 0, 0)
		}
	case wmStandaloneBlurCheck:
		// 展开过渡期内先不收起 到保护时间后再补一次检查：期间用户点了别处仍会按时收起 点回面板则不收
		if remaining := time.Until(standaloneExpandGuardUntil); remaining > 0 {
			time.AfterFunc(remaining, func() {
				if standalonePanelHwnd != 0 {
					procPostMessageW.Call(standalonePanelHwnd, wmStandaloneBlurCheck, 0, 0)
				}
			})
			return 0
		}
		if standaloneShouldCollapseOnBlur(standaloneWindowMode, standaloneTrayMenuOpen, standaloneForegroundIsSelf()) {
			standaloneCollapseWindow()
		}
		return 0
	case wmNcCalcSize:
		// 去掉系统标题栏 让页面自绘标题栏覆盖整个窗口
		return 0
	case wmNcHitTest:
		if lParam == 0 {
			break
		}
		if isRobot {
			// 页面按下后启动器投递标题栏按下消息 系统拖动循环期间命中测试直接送到顶层窗口
			return htCaption
		}
		if isPanel {
			return standalonePanelHitTest(hwnd, lParam)
		}
	case wmNcLButtonDown:
		if isRobot && wParam == htCaption {
			standaloneRobotCaptionClick(lParam)
			return 0
		}
	case wmNcLButtonDbl:
		// 双击标题栏不触发最大化
		return 0
	case wmNcRButtonDown, wmNcRButtonUp, wmContextMenu:
		// 标题栏与机器人上不弹系统菜单
		return 0
	case wmClose:
		// Alt+F4 等系统关闭入口按同一设置分流；主动退出或已在关闭流程中才真正销毁窗口。
		if isPanel && !standaloneClosing && !standaloneQuitRequested && standaloneCloseAction() == standaloneCloseTray {
			standaloneHideToTray()
			return 0
		}
		standaloneBeginClose(hwnd)
	}
	result := standaloneCallOriginal(hwnd, msg, wParam, lParam)
	switch msg {
	case wmGetMinMaxInfo:
		// 先让默认窗口过程填好默认值，再覆盖最小拖拽尺寸
		if isPanel && lParam != 0 {
			if info := (*minMaxInfo)(unsafe.Pointer(lParam)); info != nil {
				minW, minH := standalonePanelMinTrackSize(hwnd)
				if minW > 0 && minH > 0 {
					info.MinTrackSize.X = minW
					info.MinTrackSize.Y = minH
				}
			}
		}
	case wmSize:
		// 普通状态下窗口尺寸变化后防抖保存 面板隐藏或最小化时不覆盖上次尺寸
		if isPanel && wParam != 1 && standalonePanelVisible {
			standalonePanelRect = windowScreenRect(hwnd)
			scheduleStandaloneWindowSizeSave()
		}
	case wmExitSizeMove:
		// 系统拖动缩放结束后立即保存最终尺寸与位置
		if isPanel && standalonePanelVisible {
			standalonePanelRect = windowScreenRect(hwnd)
			saveStandaloneWindowSize(standaloneWindowProfile)
			saveStandalonePanelPosition(standaloneWindowProfile, standalonePanelRect)
		}
	case wmDpiChanged:
		standaloneHandleDpiChanged(hwnd, lParam)
	}
	if standaloneTaskbarCreatedID != 0 && msg == uintptr(standaloneTaskbarCreatedID) {
		// 资源管理器重启后托盘图标会消失 重新注册一次
		standaloneTrayAdded = false
		if standaloneTrayIcon != 0 {
			procDestroyIcon.Call(standaloneTrayIcon)
			standaloneTrayIcon = 0
		}
		if standaloneRobotHwnd != 0 {
			standaloneAddTrayIcon(standaloneRobotHwnd)
		}
		return 0
	}
	return result
}

// installStandaloneWindowHook 接管窗口过程以响应命中测试 拖动缩放 关闭 与 DPI 变化，其余消息交回 WebView2 原窗口过程。
func installStandaloneWindowHook(hwnd uintptr) {
	if hwnd == 0 || procSetWindowLongPtrW.Find() != nil {
		return
	}
	original, _, _ := procSetWindowLongPtrW.Call(hwnd, gwlpWndProc, standaloneHookProc)
	if original != 0 {
		standaloneOriginalProcs[hwnd] = original
	}
}

func registerStandaloneTaskbarCreatedMessage() uint32 {
	message, _, _ := procRegisterWindowMessageW.Call(uintptr(unsafe.Pointer(utf16Ptr("TaskbarCreated"))))
	return uint32(message)
}

func standaloneTrayIconHandle() uintptr {
	if exe, err := os.Executable(); err == nil {
		var big uintptr
		procExtractIconExW.Call(uintptr(unsafe.Pointer(utf16Ptr(exe))), 0, uintptr(unsafe.Pointer(&big)), 0, 1)
		if big != 0 {
			return big
		}
	}
	if icon, _, _ := procLoadIconW.Call(0, 32512); icon != 0 {
		return icon
	}
	return 0
}

// standaloneAddTrayIcon 添加系统托盘图标：左键打开面板 右键弹出菜单；宿主重启资源管理器后由 TaskbarCreated 重新添加。
func standaloneAddTrayIcon(hwnd uintptr) {
	if hwnd == 0 || standaloneTrayAdded {
		return
	}
	if standaloneTrayIcon == 0 {
		standaloneTrayIcon = standaloneTrayIconHandle()
	}
	var data notifyIconData
	data.CbSize = uint32(unsafe.Sizeof(data))
	data.HWnd = hwnd
	data.UID = standaloneTrayIconID
	data.UFlags = nifMessage | nifIcon | nifTip
	data.UCallbackMessage = standaloneTrayCallbackMsg
	data.HIcon = standaloneTrayIcon
	if tip, err := syscall.UTF16FromString(productName(standaloneWindowProfile)); err == nil {
		copy(data.SzTip[:len(data.SzTip)-1], tip)
	}
	if r, _, _ := procShellNotifyIconW.Call(nimAdd, uintptr(unsafe.Pointer(&data))); r != 0 {
		standaloneTrayAdded = true
	}
}

func standaloneRemoveTrayIcon(hwnd uintptr) {
	if hwnd != 0 && standaloneTrayAdded {
		var data notifyIconData
		data.CbSize = uint32(unsafe.Sizeof(data))
		data.HWnd = hwnd
		data.UID = standaloneTrayIconID
		procShellNotifyIconW.Call(nimDelete, uintptr(unsafe.Pointer(&data)))
	}
	standaloneTrayAdded = false
	if standaloneTrayIcon != 0 {
		procDestroyIcon.Call(standaloneTrayIcon)
		standaloneTrayIcon = 0
	}
}

func standaloneAppendTrayMenu(menu, flags, id uintptr, label string) {
	procAppendMenuW.Call(menu, flags, id, uintptr(unsafe.Pointer(utf16Ptr(label))))
}

// standaloneShowTrayMenu 右键托盘图标弹出菜单：打开面板与退出。
func standaloneShowTrayMenu(hwnd uintptr) {
	menu, _, _ := procCreatePopupMenu.Call()
	if menu == 0 {
		return
	}
	defer procDestroyMenu.Call(menu)
	standaloneAppendTrayMenu(menu, mfString, standaloneTrayMenuOpenPanel, "打开面板")
	standaloneAppendTrayMenu(menu, mfSeparator, 0, "")
	standaloneAppendTrayMenu(menu, mfString, standaloneTrayMenuQuit, "退出")
	var cursor point
	procGetCursorPos.Call(uintptr(unsafe.Pointer(&cursor)))
	procSetForegroundWindow.Call(hwnd)
	standaloneTrayMenuOpen = true
	defer func() { standaloneTrayMenuOpen = false }()
	command, _, _ := procTrackPopupMenu.Call(menu, tpmReturnCmd|tpmRightButton, uintptr(cursor.X), uintptr(cursor.Y), 0, hwnd, 0)
	procPostMessageW.Call(hwnd, 0, 0, 0)
	switch command {
	case standaloneTrayMenuOpenPanel:
		standaloneShowPanelFromTray()
	case standaloneTrayMenuQuit:
		standaloneRequestQuit()
	}
}

// standaloneHandleTrayEvent 托盘图标左键打开面板 右键弹出菜单。
func standaloneHandleTrayEvent(hwnd, lParam uintptr) {
	switch lParam & 0xffff {
	case wmLButtonUp:
		standaloneShowPanelFromTray()
	case wmRButtonUp:
		standaloneShowTrayMenu(hwnd)
	}
}

// standaloneShowPanelFromTray 从托盘或重复点击启动器打开面板：先把对应宿主窗口带到前台 再展开面板。
func standaloneShowPanelFromTray() {
	if standalonePanelHwnd == 0 {
		return
	}
	if maintenanceLockActive(standaloneWindowProfile) {
		if dir, err := dataDir(standaloneWindowProfile); err == nil {
			if file := appendLog(dir, "update maintenance active, skip tray open"); file != nil {
				file.Close()
			}
		}
		return
	}
	standaloneMinimizedToTray = false
	// 先把对应宿主窗口带到前台 再展开面板 短时保护覆盖焦点从托盘切到宿主再切到面板的过渡
	standaloneExpandGuardUntil = time.Now().Add(standaloneExpandGuard)
	if standaloneActivateHostWindow(standaloneWindowProfile) != 0 {
		standaloneHostActive = true
		standaloneHostTracked = true
	}
	if standalonePanelVisible {
		bringStandaloneWindowToFront(standalonePanelHwnd)
		standaloneApplyPresence()
		return
	}
	standaloneExpandWindow()
	standaloneApplyPresence()
}

// standaloneWindowAction 处理面板页面的窗口操作：最小化收起为悬浮机器人 关闭按设置退出或最小化到托盘 标题栏拖动与边缘缩放交给系统原生循环。
func standaloneWindowAction(action string, payload ...string) map[string]interface{} {
	if standalonePanelHwnd == 0 && standaloneRobotHwnd == 0 {
		return map[string]interface{}{"ok": false}
	}
	switch action {
	case "state":
		// 只读状态
	case "minimize", "collapse":
		standaloneCollapseWindow()
	case "expand":
		standaloneExpandWindow()
	case "close":
		if standaloneCloseAction() == standaloneCloseTray {
			standaloneHideToTray()
		} else {
			standaloneRequestQuit()
		}
	case "set-close-action":
		if len(payload) > 0 && (payload[0] == standaloneCloseTray || payload[0] == standaloneCloseExit) {
			updateStandaloneWindowPrefs(standaloneWindowProfile, func(prefs *standaloneWindowPrefs) {
				prefs.CloseAction = payload[0]
			})
		}
	case "drag":
		if standalonePanelVisible {
			startNativeWindowLoop(standalonePanelHwnd, htCaption)
		}
	default:
		// 边缘缩放：页面上报 resize-left 等八个方向 交给系统原生缩放循环
		if code := standaloneResizeHitCode(action); code != 0 && standalonePanelVisible {
			startNativeWindowLoop(standalonePanelHwnd, code)
		}
	}
	return standaloneWindowState()
}

// standaloneWindowState 面板页面读取的窗口状态：形态 自动贴边开关与机器人外观。
func standaloneWindowState() map[string]interface{} {
	return map[string]interface{}{
		"ok": true, "mode": standaloneWindowMode, "autoDock": standaloneRobotAutoDock,
		"docked": standaloneRobotDocked, "style": standaloneRobotStyle,
		"closeAction": standaloneCloseAction(), "minimizedToTray": standaloneMinimizedToTray,
	}
}

// standaloneSetRobotAutoDock 设置悬浮机器人自动贴边：松手吸附到宿主窗口较近的一侧 闲置后收成窄条 鼠标靠近再展开。
func standaloneSetRobotAutoDock(enabled bool) map[string]interface{} {
	standaloneRobotAutoDock = enabled
	if profile := standaloneWindowProfile; profile != "" {
		updateStandaloneWindowPrefs(profile, func(prefs *standaloneWindowPrefs) {
			prefs.RobotAutoDock = enabled
			prefs.RobotAutoDockSet = true
		})
	}
	standaloneSetRobotDocked(false)
	hwnd := standaloneRobotHwnd
	if hwnd != 0 && !standaloneRobotDragActive {
		// 按机器人当前位置重算锚点：开启后立即吸附到较近的一侧 关闭后保持原位
		anchorRect, _ := standaloneRobotAnchorRect(standaloneWindowProfile)
		standaloneRobotAnchor = standaloneRobotAnchorFromWindow(standaloneRobotRect, anchorRect, windowDPI(hwnd), enabled)
		saveStandaloneRobotAnchor(standaloneWindowProfile, standaloneRobotAnchor)
		standalonePlaceRobot()
		standaloneSyncRobotWindowGeometry()
		standaloneApplyPresence()
	}
	standaloneRobotLastActive = time.Now()
	return standaloneWindowState()
}

// standaloneSetRobotStyle 保存页面选中机器人外观：外观由四个产品共用 写入共用状态后同步到机器人小窗。
func standaloneSetRobotStyle(style string) map[string]interface{} {
	style = robotSharedStyle(style)
	if style != loadRobotSharedState().Style {
		saveRobotSharedState(func(shared *robotSharedState) { shared.Style = style })
	}
	if style != standaloneRobotStyle {
		standaloneRobotStyle = style
		standalonePushRobotState()
	}
	return map[string]interface{}{"ok": true, "style": style}
}

// standaloneRobotState 机器人小窗轮询读取的状态：外观与贴边收起。
func standaloneRobotState() map[string]interface{} {
	state := standaloneRobotStatePayload()
	state["ok"] = true
	return state
}

// isStandaloneAppProfile 判断该产品是否使用独立应用窗口。
// 四个产品（WorkDaddy 系与 CodeDaddy 系）统一为独立应用窗口，不再向宿主客户端注入面板。
func isStandaloneAppProfile(profile string) bool {
	_ = profile
	return true
}

// standaloneAppUserModelID 让任务栏按产品分开显示：启动器文件名与当前产品一致时
// 直接使用启动器完整路径，和任务栏固定快捷方式（系统按目标路径生成的 AppID）合并；
// 同一份 exe 用 --profile 切到别的产品时退回按 profile 区分的显式身份，避免两个产品并成一组。
func standaloneAppUserModelID(profile string) string {
	if exe, err := os.Executable(); err == nil {
		if profileFromLauncherBaseName(filepath.Base(exe)) == profile {
			if resolved, absErr := filepath.Abs(exe); absErr == nil {
				return resolved
			}
			return exe
		}
	}
	return "WorkDaddy.Launcher." + profile
}

// setAppUserModelID 让任务栏按启动器自己的身份分组并显示启动器图标，而不是浏览器图标。
func setAppUserModelID(profile string) {
	id := standaloneAppUserModelID(profile)
	procSetCurrentProcessExplicitAppUserModelID.Call(uintptr(unsafe.Pointer(utf16Ptr(id))))
}

// standaloneUIURL 读取守护进程写入的 ui-port.json，拼出独立面板地址。
func standaloneUIURL(profile string) string {
	dir, err := dataDir(profile)
	if err != nil {
		return ""
	}
	port := persistedUiPort(profile, dir)
	if port <= 0 {
		return ""
	}
	return "http://127.0.0.1:" + strconv.Itoa(port) + "/panel"
}

// standaloneRobotUIURL 悬浮机器人小窗页面地址：只渲染机器人本身 与面板同源。
func standaloneRobotUIURL(profile string) string {
	panel := standaloneUIURL(profile)
	if panel == "" {
		return ""
	}
	return strings.TrimSuffix(panel, "/panel") + "/panel/robot"
}

// readPanelTicket 读取守护进程写在数据目录里的面板票据；缺失时返回空串。
// 面板页面内嵌 API token，守护进程只接受带票据的导航。
func readPanelTicket(dir string) string {
	data, err := os.ReadFile(filepath.Join(dir, ".panel-ticket"))
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(data))
}

// panelNavigationURL 在面板地址后附加票据；票据为空时保持原地址，兼容旧版守护进程。
func panelNavigationURL(dir, panelURL string) string {
	ticket := readPanelTicket(dir)
	if ticket == "" {
		return panelURL
	}
	return panelURL + "?ticket=" + ticket
}

// findStandaloneWindow 按窗口类名与标题前缀找到已打开的独立应用窗口，标题带版本号也能匹配。
func findStandaloneWindow(profile string) uintptr {
	prefix := productName(profile)
	classPtr := utf16Ptr("webview")
	var after uintptr
	for {
		hwnd, _, _ := procFindWindowExW.Call(0, after, uintptr(unsafe.Pointer(classPtr)), 0)
		if hwnd == 0 {
			return 0
		}
		after = hwnd
		buf := make([]uint16, 256)
		n, _, _ := procGetWindowTextW.Call(hwnd, uintptr(unsafe.Pointer(&buf[0])), uintptr(len(buf)))
		if n > 0 {
			title := syscall.UTF16ToString(buf[:n])
			if title == prefix || strings.HasPrefix(title, prefix+" v") {
				return hwnd
			}
		}
	}
}

// activateExistingStandaloneWindow 重复点击启动器时让已有实例展开面板并把宿主与面板带到前台。
func activateExistingStandaloneWindow(profile string) {
	hwnd := findStandaloneWindow(profile)
	if hwnd == 0 {
		return
	}
	procPostMessageW.Call(hwnd, wmStandaloneShowPanel, 0, 0)
}

// openFallbackBrowserWindow 缺少 WebView2 Runtime 时退回系统浏览器应用窗口，保证还能用。
func openFallbackBrowserWindow(profile string) bool {
	url := standaloneUIURL(profile)
	dir, err := dataDir(profile)
	if url == "" || err != nil {
		return false
	}
	profileDir := filepath.Join(dir, "wdd-panel-window")
	_ = os.MkdirAll(profileDir, 0700)
	candidates := make([]string, 0, 6)
	for _, root := range []string{os.Getenv("ProgramFiles(x86)"), os.Getenv("ProgramFiles"), os.Getenv("LOCALAPPDATA")} {
		if root == "" {
			continue
		}
		candidates = append(candidates,
			filepath.Join(root, "Microsoft", "Edge", "Application", "msedge.exe"),
			filepath.Join(root, "Google", "Chrome", "Application", "chrome.exe"),
		)
	}
	for _, exe := range candidates {
		if !pathExists(exe) {
			continue
		}
		appURL := panelNavigationURL(dir, url)
		if strings.Contains(appURL, "?") {
			appURL += "&window=1"
		} else {
			appURL += "?window=1"
		}
		cmd := exec.Command(exe,
			"--app="+appURL,
			"--user-data-dir="+profileDir,
			"--window-size="+strconv.Itoa(standaloneWindowWidth)+","+strconv.Itoa(standaloneWindowHeight),
			"--no-first-run",
		)
		if err := cmd.Start(); err == nil {
			return true
		}
	}
	return false
}

// windowTheme 只保留窗口标题栏需要的字段：深浅色与主题色表。
// Dark 为 nil 表示跟随系统 此时由 Windows 个性化设置决定深浅。
type windowTheme struct {
	Dark   *bool
	Colors map[string]string
}

// 宿主官方深色 浅色背景与文字色 主题没带色板（如跟随系统）时标题栏用这套颜色兜底。
const (
	hostDarkCaptionColor  = "#1f1f1f"
	hostDarkTextColor     = "#ffffff"
	hostLightCaptionColor = "#ffffff"
	hostLightTextColor    = "#000000"
)

// systemUsesDarkApps 读取 Windows 个性化里的应用深浅色设置 与独立页面 matchMedia 判断一致。
func systemUsesDarkApps() bool {
	subkey, err := syscall.UTF16PtrFromString(`Software\Microsoft\Windows\CurrentVersion\Themes\Personalize`)
	if err != nil {
		return false
	}
	valueName, err := syscall.UTF16PtrFromString("AppsUseLightTheme")
	if err != nil {
		return false
	}
	var key uintptr
	const hkeyCurrentUser = 0x80000001
	const keyRead = 0x20019
	if r, _, _ := procRegOpenKeyExW.Call(hkeyCurrentUser, uintptr(unsafe.Pointer(subkey)), 0, keyRead, uintptr(unsafe.Pointer(&key))); r != 0 {
		return false
	}
	defer procRegCloseKey.Call(key)
	var value uint32
	var size uint32 = 4
	if r, _, _ := procRegQueryValueExW.Call(key, uintptr(unsafe.Pointer(valueName)), 0, 0, uintptr(unsafe.Pointer(&value)), uintptr(unsafe.Pointer(&size))); r != 0 {
		return false
	}
	return value == 0
}

func themeIsDark(theme windowTheme) bool {
	if theme.Dark != nil {
		return *theme.Dark
	}
	return systemUsesDarkApps()
}

// fetchWindowTheme 从守护进程读取当前主题，独立页面与窗口标题栏共用同一份主题配置。
func fetchWindowTheme(panelURL string, timeout time.Duration) (windowTheme, bool) {
	if panelURL == "" {
		return windowTheme{}, false
	}
	themeURL := strings.TrimSuffix(panelURL, "/panel") + "/panel/theme"
	client := &http.Client{Timeout: timeout}
	resp, err := client.Get(themeURL)
	if err != nil {
		return windowTheme{}, false
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return windowTheme{}, false
	}
	var payload struct {
		OK     bool              `json:"ok"`
		Dark   *bool             `json:"dark"`
		Colors map[string]string `json:"colors"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(&payload); err != nil || !payload.OK {
		return windowTheme{}, false
	}
	return windowTheme{Dark: payload.Dark, Colors: payload.Colors}, true
}

// fetchWindowVersion 从守护进程读取版本号，用于在原生标题栏显示 WorkDaddy vX.Y.Z。
func fetchWindowVersion(panelURL string, timeout time.Duration) string {
	if panelURL == "" {
		return ""
	}
	versionURL := strings.TrimSuffix(panelURL, "/panel") + "/panel/version"
	client := &http.Client{Timeout: timeout}
	resp, err := client.Get(versionURL)
	if err != nil {
		return ""
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return ""
	}
	var payload struct {
		OK      bool   `json:"ok"`
		Version string `json:"version"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(&payload); err != nil || !payload.OK {
		return ""
	}
	return strings.TrimSpace(payload.Version)
}

// parseThemeColor 把主题里的 #rrggbb 转成 Win32 COLORREF（0x00BBGGRR），非纯色值返回 false。
func parseThemeColor(value string) (uint32, bool) {
	value = strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(value), "#"))
	if len(value) == 8 {
		value = value[:6]
	}
	if len(value) != 6 {
		return 0, false
	}
	raw, err := strconv.ParseUint(value, 16, 32)
	if err != nil {
		return 0, false
	}
	r := uint32((raw >> 16) & 0xff)
	g := uint32((raw >> 8) & 0xff)
	b := uint32(raw & 0xff)
	return r | (g << 8) | (b << 16), true
}

// applyTitleBarTheme 让窗口标题栏跟随面板主题：深色主题用深色标题栏并染成当前主题色。
func applyTitleBarTheme(hwnd uintptr, theme windowTheme) {
	if hwnd == 0 {
		return
	}
	if err := procDwmSetWindowAttribute.Find(); err != nil {
		return
	}
	dark := themeIsDark(theme)
	darkFlag := uint32(0)
	if dark {
		darkFlag = 1
	}
	hr, _, _ := procDwmSetWindowAttribute.Call(
		hwnd, dwmwaUseImmersiveDarkMode,
		uintptr(unsafe.Pointer(&darkFlag)), uintptr(unsafe.Sizeof(darkFlag)),
	)
	if hr != 0 {
		procDwmSetWindowAttribute.Call(
			hwnd, dwmwaUseImmersiveDarkModeLegacy,
			uintptr(unsafe.Pointer(&darkFlag)), uintptr(unsafe.Sizeof(darkFlag)),
		)
	}
	// Windows 11 支持直接指定标题栏与标题文字颜色；主题没带色板时用宿主官方配色兜底
	captionHex := theme.Colors["--wb-bg-primary"]
	textHex := theme.Colors["--wb-color-text-primary"]
	if captionHex == "" || textHex == "" {
		if dark {
			if captionHex == "" {
				captionHex = hostDarkCaptionColor
			}
			if textHex == "" {
				textHex = hostDarkTextColor
			}
		} else {
			if captionHex == "" {
				captionHex = hostLightCaptionColor
			}
			if textHex == "" {
				textHex = hostLightTextColor
			}
		}
	}
	caption := uint32(dwmwaColorDefault)
	if value, ok := parseThemeColor(captionHex); ok {
		caption = value
	}
	procDwmSetWindowAttribute.Call(hwnd, dwmwaCaptionColor, uintptr(unsafe.Pointer(&caption)), uintptr(unsafe.Sizeof(caption)))
	textColor := uint32(dwmwaColorDefault)
	if value, ok := parseThemeColor(textHex); ok {
		textColor = value
	}
	procDwmSetWindowAttribute.Call(hwnd, dwmwaTextColor, uintptr(unsafe.Pointer(&textColor)), uintptr(unsafe.Sizeof(textColor)))
	// 通知窗口框架重绘标题栏，切换主题后立即生效
	procSetWindowPos.Call(hwnd, 0, 0, 0, 0, 0, swpNoMove|swpNoSize|swpNoZOrder|swpNoActivate|swpFrameChanged)
}

func windowThemeSignature(theme windowTheme) string {
	return strconv.FormatBool(themeIsDark(theme)) + "|" + theme.Colors["--wb-bg-primary"] + "|" + theme.Colors["--wb-color-text-primary"]
}

// watchWindowTheme 轮询当前主题，用户在面板里切换主题后顶部标题栏跟着变色。
func watchWindowTheme(hwnd uintptr, panelURL string, initial windowTheme, done <-chan struct{}) {
	last := windowThemeSignature(initial)
	ticker := time.NewTicker(1200 * time.Millisecond)
	defer ticker.Stop()
	for {
		select {
		case <-done:
			return
		case <-ticker.C:
			theme, ok := fetchWindowTheme(panelURL, 900*time.Millisecond)
			if !ok {
				continue
			}
			signature := windowThemeSignature(theme)
			if signature == last {
				continue
			}
			last = signature
			applyTitleBarTheme(hwnd, theme)
		}
	}
}

// runStandaloneAppWindow 创建独立应用的两个原生窗口：面板窗口可拖拽缩放 机器人小窗透明悬浮。
// 窗口属于 WorkDaddyLauncher.exe 自己，任务栏与顶栏显示的都是启动器图标；两个窗口共用同一个消息循环。
func runStandaloneAppWindow(appDir, profile string) int {
	// 两个 WebView2 控制器与窗口消息循环都要求在同一 UI 线程上创建与调用 锁定当前系统线程。
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	setAppUserModelID(profile)
	enablePerMonitorDPI()
	url := standaloneUIURL(profile)
	if url == "" {
		messageBox(productName(profile), "无法确定本地服务端口，请查看 native-launcher.log 后重试。", mbOK|mbIconError)
		return exitFailure
	}
	robotURL := standaloneRobotUIURL(profile)
	if robotURL == "" {
		messageBox(productName(profile), "无法确定本地服务端口，请查看 native-launcher.log 后重试。", mbOK|mbIconError)
		return exitFailure
	}
	dir, err := dataDir(profile)
	if err != nil {
		messageBox(productName(profile), "无法确定数据目录："+err.Error(), mbOK|mbIconError)
		return exitFailure
	}
	webData := filepath.Join(dir, "webview2")
	_ = os.MkdirAll(webData, 0700)
	initialTheme, _ := fetchWindowTheme(url, 900*time.Millisecond)
	windowTitle := productName(profile)
	if version := fetchWindowVersion(url, 900*time.Millisecond); version != "" {
		windowTitle += " v" + version
	}
	// 从 WebView2 环境创建前就声明透明背景 页面首帧之前也不会闪白底
	_ = os.Setenv("WEBVIEW2_DEFAULT_BACKGROUND_COLOR", "00000000")

	// 重置全局状态（同进程只运行一次 便于测试与重复初始化）。
	standalonePanelHwnd = 0
	standaloneRobotHwnd = 0
	standalonePanelEval = nil
	standaloneRobotEval = nil
	standaloneUIDispatch = nil
	standalonePanelShow = nil
	standaloneRobotShow = nil
	standaloneWindowProfile = profile
	standalonePanelVisible = false
	standaloneWindowMode = standaloneModeRobot
	standaloneRobotStyle = robotSharedStyle(loadRobotSharedState().Style)
	standaloneRobotOwned = false
	standaloneStartedAt = time.Now()
	standaloneClosing = false
	standaloneRobotDragActive = false
	standaloneRobotDocked = false
	standaloneHostActive = false
	standaloneHostTracked = false
	standaloneHostWindowHandle = 0
	standaloneHostActivatePending = false
	standaloneHostExitTrack = standaloneHostExitState{}
	standaloneHostExitCheckAt = time.Time{}
	standaloneHostExitQuit = false
	standaloneHostWindowGoneSince = time.Time{}
	standaloneForceCleanupAt = time.Time{}
	standaloneTrayAdded = false
	standaloneTrayMenuOpen = false
	standalonePresenceTimerOn = false
	standalonePanelRevealed = false
	standaloneRobotRevealed = false
	standalonePanelRenderLogged = false
	standaloneRobotRenderLogged = false
	standalonePanelHiddenPolls = 0
	standaloneRobotHiddenPolls = 0
	standalonePanelRect = windowRect{}
	standaloneRobotRect = windowRect{}
	standaloneOriginalProcs = map[uintptr]uintptr{}
	standaloneRobotAnchor = loadStandaloneRobotAnchor(profile)
	standaloneRobotAutoDock = loadStandaloneRobotAutoDock(profile)
	standaloneRobotLastActive = time.Now()

	systemDPI := currentSystemDPI()
	panelWidth, panelHeight := standalonePanelSize(profile, systemDPI, primaryWorkArea())
	robotSize := scaledStandaloneDimension(standaloneRobotWindowSize, systemDPI)

	// 面板窗口：可拖拽缩放的整窗面板。
	panelWV := webview2.NewWithOptions(webview2.WebViewOptions{
		Debug:                 false,
		DataPath:              webData,
		AutoFocus:             true,
		TransparentBackground: true,
		WindowOptions: webview2.WindowOptions{
			Title:  windowTitle,
			Width:  uint(panelWidth),
			Height: uint(panelHeight),
			Center: false,
			Hidden: true,
		},
	})
	if panelWV == nil {
		if openFallbackBrowserWindow(profile) {
			return 0
		}
		messageBox(productName(profile), "无法创建面板窗口。\n\n请确认系统已安装 Microsoft Edge WebView2 Runtime 后重试。", mbOK|mbIconError)
		return exitFailure
	}
	defer panelWV.Destroy()

	// 机器人窗口：透明小窗 只画悬浮机器人 不进任务栏。
	robotWV := webview2.NewWithOptions(webview2.WebViewOptions{
		Debug:                 false,
		DataPath:              webData,
		AutoFocus:             false,
		TransparentBackground: true,
		WindowOptions: webview2.WindowOptions{
			Title:  windowTitle,
			Width:  uint(robotSize),
			Height: uint(robotSize),
			Center: false,
			Hidden: true,
		},
	})
	if robotWV == nil {
		if openFallbackBrowserWindow(profile) {
			return 0
		}
		messageBox(productName(profile), "无法创建悬浮机器人窗口。\n\n请确认系统已安装 Microsoft Edge WebView2 Runtime 后重试。", mbOK|mbIconError)
		return exitFailure
	}
	defer robotWV.Destroy()

	panelHandle := uintptr(panelWV.Window())
	robotHandle := uintptr(robotWV.Window())
	if panelHandle == 0 || robotHandle == 0 {
		messageBox(productName(profile), "无法创建应用窗口，请确认系统已安装 Microsoft Edge WebView2 Runtime 后重试。", mbOK|mbIconError)
		return exitFailure
	}
	standalonePanelHwnd = panelHandle
	standaloneRobotHwnd = robotHandle
	standalonePanelEval = panelWV.Eval
	standaloneRobotEval = robotWV.Eval
	standaloneUIDispatch = panelWV.Dispatch
	standalonePanelShow = panelWV.SetVisible
	standaloneRobotShow = robotWV.SetVisible

	_ = panelWV.Bind("wddWindowAction", standaloneWindowAction)
	_ = panelWV.Bind("wddSetRobotAutoDock", standaloneSetRobotAutoDock)
	_ = panelWV.Bind("wddSetRobotStyle", standaloneSetRobotStyle)
	_ = robotWV.Bind("wddRobotState", standaloneRobotState)
	_ = robotWV.Bind("wddRobotPointerDown", standaloneRobotPointerDown)

	installStandaloneWindowHook(panelHandle)
	installStandaloneWindowHook(robotHandle)
	applyTitleBarTheme(panelHandle, initialTheme)
	applyStandaloneWindowIcons(panelHandle)
	applyStandaloneWindowIcons(robotHandle)
	disableStandaloneMaximizeBox(panelHandle)
	disableStandaloneSnap(robotHandle)
	enableStandaloneTransparentWindow(panelHandle)
	configureStandalonePanelFrame(panelHandle)
	enableStandaloneTransparentWindow(robotHandle)
	setStandaloneToolWindow(panelHandle, false)
	setStandaloneToolWindow(robotHandle, true)

	standaloneTaskbarCreatedID = registerStandaloneTaskbarCreatedMessage()
	// 登记到共用目录：多个产品同时运行时按宿主前台与上次使用判定悬浮机器人归谁显示 退出时删除登记。
	registerRobotOwner(robotOwnerCandidate{
		PID: uint32(os.Getpid()), Profile: profile,
		Hosts: standaloneHostProcessNames(profile), Started: standaloneStartedAt.UnixMilli(),
	})
	defer unregisterRobotOwner(uint32(os.Getpid()))
	standaloneAddTrayIcon(robotHandle)
	if timerID, _, _ := procSetTimer.Call(robotHandle, standalonePresenceTimerID, standalonePresenceIntervalMs, 0); timerID != 0 {
		standalonePresenceTimerOn = true
	}
	// 前台窗口切换时事件钩子立即通知窗口过程 机器人随宿主前台与否即时显隐
	standaloneForegroundHook, _, _ = procSetWinEventHook.Call(eventSystemForeground, eventSystemForeground, 0, standaloneForegroundHookCb, 0, 0, wineventOutOfContext)

	// 先按记住的锚点摆好机器人小窗 再按宿主前台状态决定显示与置顶。
	standalonePlaceRobot()
	standaloneSyncRobotWindowGeometry()
	standaloneHostActive = standaloneHostForeground(profile)
	_, standaloneHostTracked = standaloneHostRect(profile)
	if standaloneActivateHostWindow(profile) != 0 {
		// 宿主窗口已在运行：直接把它带到前台 机器人随后显示在宿主窗口里。
		standaloneHostActive = true
		standaloneHostTracked = true
	} else {
		// 宿主主窗口还没出现：等它出现时再带到前台 让机器人显示在宿主窗口里。
		standaloneHostActivatePending = true
		standaloneHostActivateUntil = time.Now().Add(30 * time.Second)
	}
	// 启动后的几秒内机器人保持显示 期间前台没变过就把宿主再带到前台
	standaloneStartupShowUntil = time.Now().Add(standaloneStartupShowDuration)
	standaloneStartupRetryAt = time.Time{}
	standaloneStartupForegroundHwnd = 0
	standalonePresenceLogCount = 0
	standaloneApplyPresence()
	if file := appendLog(dir,
		"standalone window dpi="+strconv.Itoa(int(windowDPI(panelHandle))),
		"panel="+strconv.FormatInt(int64(standalonePanelRect.Left), 10)+","+strconv.FormatInt(int64(standalonePanelRect.Top), 10),
		"robot="+strconv.FormatInt(int64(standaloneRobotRect.Left), 10)+","+strconv.FormatInt(int64(standaloneRobotRect.Top), 10),
		"hostActive="+strconv.FormatBool(standaloneHostActive), "hostTracked="+strconv.FormatBool(standaloneHostTracked),
		"foreground="+standaloneForegroundProcessName(),
	); file != nil {
		file.Close()
	}
	done := make(chan struct{})
	defer close(done)
	go watchWindowTheme(panelHandle, url, initialTheme, done)

	panelWV.Navigate(panelNavigationURL(dir, url))
	robotWV.Navigate(panelNavigationURL(dir, robotURL))
	// 一个消息循环驱动两个窗口（Go 侧所有窗口消息与 WebView2 回调都在当前线程）。面板窗口关闭即退出应用。
	panelWV.Run()
	return 0
}
