//go:build darwin

package main

/*
#cgo darwin LDFLAGS: -framework Cocoa -framework WebKit
#include <stdlib.h>

int platform_main(const char* profile, const char* appName, const char* panelURL, const char* robotURL,
                  const char* panelJS, const char* robotJS, const char* hostBin, const char* iconPath);
void platform_set_panel_rect(int x, int y, int w, int h);
void platform_show_panel(int show);
void platform_panel_topmost(int top);
void platform_focus_panel(void);
void platform_set_robot_rect(int x, int y, int w, int h);
void platform_show_robot(int show);
void platform_robot_topmost(int top);
void platform_begin_panel_drag(void);
void platform_begin_panel_resize(const char* edge);
void platform_begin_robot_drag(void);
void platform_activate_host(const char* profile);
int platform_host_foreground(const char* profile);
int platform_host_alive(const char* profile);
int platform_host_window_rect(const char* profile, int* x, int* y, int* w, int* h);
int platform_self_foreground(void);
int platform_foreground_pid(void);
int platform_process_alive(int pid);
int platform_tray_menu_open(void);
int platform_mouse_pos(int* x, int* y);
void platform_work_area_for(int rx, int ry, int rw, int rh, int* x, int* y, int* w, int* h);
int platform_panel_rect(int* x, int* y, int* w, int* h);
void platform_eval(int which, const char* js);
void platform_quit(void);
int platform_process_path(int pid, char* out, int size);
*/
import "C"

import (
	"os"
	"path/filepath"
	"time"
	"unsafe"
)

type darwinBackend struct{}

func cString(value string) *C.char { return C.CString(value) }

func (darwinBackend) SetPanelRect(r Rect) {
	C.platform_set_panel_rect(C.int(r.Left), C.int(r.Top), C.int(r.Width()), C.int(r.Height()))
}

func (darwinBackend) ShowPanel(show bool) {
	if show {
		C.platform_show_panel(1)
	} else {
		C.platform_show_panel(0)
	}
}

func (darwinBackend) SetPanelTopmost(top bool) {
	if top {
		C.platform_panel_topmost(1)
	} else {
		C.platform_panel_topmost(0)
	}
}

func (darwinBackend) FocusPanel() { C.platform_focus_panel() }

func (darwinBackend) SetRobotRect(r Rect) {
	C.platform_set_robot_rect(C.int(r.Left), C.int(r.Top), C.int(r.Width()), C.int(r.Height()))
}

func (darwinBackend) ShowRobot(show bool) {
	if show {
		C.platform_show_robot(1)
	} else {
		C.platform_show_robot(0)
	}
}

func (darwinBackend) SetRobotTopmost(top bool) {
	if top {
		C.platform_robot_topmost(1)
	} else {
		C.platform_robot_topmost(0)
	}
}

func (darwinBackend) BeginPanelDrag() { C.platform_begin_panel_drag() }

func (darwinBackend) BeginPanelResize(edge string) {
	c := cString(edge)
	defer C.free(unsafe.Pointer(c))
	C.platform_begin_panel_resize(c)
}

func (darwinBackend) BeginRobotDrag() { C.platform_begin_robot_drag() }

func (darwinBackend) ActivateHost(profile string) {
	c := cString(profile)
	defer C.free(unsafe.Pointer(c))
	C.platform_activate_host(c)
}

func (darwinBackend) HostForeground(profile string) bool {
	c := cString(profile)
	defer C.free(unsafe.Pointer(c))
	return C.platform_host_foreground(c) != 0
}

func (darwinBackend) HostAlive(profile string) bool {
	c := cString(profile)
	defer C.free(unsafe.Pointer(c))
	return C.platform_host_alive(c) != 0
}

func (darwinBackend) HostWindowRect(profile string) (Rect, bool) {
	c := cString(profile)
	defer C.free(unsafe.Pointer(c))
	var x, y, w, h C.int
	if C.platform_host_window_rect(c, &x, &y, &w, &h) == 0 {
		return Rect{}, false
	}
	rect := Rect{int(x), int(y), int(x + w), int(y + h)}
	return rect, rect.Valid()
}

func (darwinBackend) SelfForeground() bool { return C.platform_self_foreground() != 0 }

func (darwinBackend) ForegroundPID() int { return int(C.platform_foreground_pid()) }

func (darwinBackend) ProcessAlive(pid int) bool { return C.platform_process_alive(C.int(pid)) != 0 }

func (darwinBackend) TrayMenuOpen() bool { return C.platform_tray_menu_open() != 0 }

func (darwinBackend) MousePos() (int, int, bool) {
	var x, y C.int
	if C.platform_mouse_pos(&x, &y) == 0 {
		return 0, 0, false
	}
	return int(x), int(y), true
}

func (darwinBackend) WorkAreaForRect(r Rect) Rect {
	var x, y, w, h C.int
	C.platform_work_area_for(C.int(r.Left), C.int(r.Top), C.int(r.Width()), C.int(r.Height()), &x, &y, &w, &h)
	return Rect{int(x), int(y), int(x + w), int(y + h)}
}

func (darwinBackend) PanelRect() (Rect, bool) {
	var x, y, w, h C.int
	if C.platform_panel_rect(&x, &y, &w, &h) == 0 {
		return Rect{}, false
	}
	return Rect{int(x), int(y), int(x + w), int(y + h)}, true
}

func (darwinBackend) EvalPanel(js string) {
	c := cString(js)
	defer C.free(unsafe.Pointer(c))
	C.platform_eval(0, c)
}

func (darwinBackend) EvalRobot(js string) {
	c := cString(js)
	defer C.free(unsafe.Pointer(c))
	C.platform_eval(1, c)
}

func (darwinBackend) Log(line string) {
	if activeShell == nil || activeShell.dataDir == "" {
		return
	}
	file := filepath.Join(activeShell.dataDir, "native-shell.log")
	if f, err := os.OpenFile(file, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600); err == nil {
		_, _ = f.WriteString(time.Now().Format("2006-01-02T15:04:05 ") + line + "\n")
		_ = f.Close()
	}
}

func (darwinBackend) Quit() { C.platform_quit() }

// ProcessPath 返回进程可执行文件路径，用于核对实例锁里的 PID 未被系统复用。
func (darwinBackend) ProcessPath(pid int) string {
	var buffer [4096]C.char
	if C.platform_process_path(C.int(pid), &buffer[0], C.int(len(buffer))) <= 0 {
		return ""
	}
	return C.GoString(&buffer[0])
}

//export goShellReady
func goShellReady() {
	if activeShell != nil {
		activeShell.Start()
	}
}

//export goShellTick
func goShellTick() {
	if activeShell != nil {
		activeShell.Tick()
	}
}

//export goShellMessage
func goShellMessage(which C.int, msg *C.char) {
	if activeShell == nil || msg == nil {
		return
	}
	activeShell.HandleMessage(int(which), C.GoString(msg))
}

//export goShellTrayOpen
func goShellTrayOpen() {
	if activeShell != nil {
		activeShell.TrayOpen()
	}
}

//export goShellTrayQuit
func goShellTrayQuit() {
	if activeShell != nil {
		activeShell.TrayQuit()
	}
}

//export goShellCloseRequest
func goShellCloseRequest() {
	if activeShell != nil {
		activeShell.RequestClose()
	}
}

//export goShellRobotDragEnd
func goShellRobotDragEnd(x, y, moved C.int) {
	if activeShell != nil {
		activeShell.FinishRobotDrag(int(x), int(y), moved != 0)
	}
}

func runPlatform(shell *Shell) int {
	activeShell = shell
	shell.AttachBackend(darwinBackend{})
	if !shell.AcquireInstanceLock() {
		return 0
	}

	profile := cString(shell.profile)
	defer C.free(unsafe.Pointer(profile))
	appName := cString(shell.appName)
	defer C.free(unsafe.Pointer(appName))
	panelURL := cString(shell.PanelURL())
	defer C.free(unsafe.Pointer(panelURL))
	robotURL := cString(shell.RobotURL())
	defer C.free(unsafe.Pointer(robotURL))
	panelJS := cString(PanelBridgeScript())
	defer C.free(unsafe.Pointer(panelJS))
	robotJS := cString(RobotBridgeScript())
	defer C.free(unsafe.Pointer(robotJS))
	hostBin := cString(shell.HostBinPath())
	defer C.free(unsafe.Pointer(hostBin))
	icon := cString(shell.iconPath)
	defer C.free(unsafe.Pointer(icon))

	code := C.platform_main(profile, appName, panelURL, robotURL, panelJS, robotJS, hostBin, icon)
	return int(code)
}
