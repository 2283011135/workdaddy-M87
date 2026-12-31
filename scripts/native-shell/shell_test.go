package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

type fakeBackend struct {
	panelRect      Rect
	panelRectValid bool
	robotRect      Rect
	panelShown     bool
	robotShown     bool
	panelTop       bool
	robotTop       bool
	hostFG         bool
	hostAlive      bool
	hostRect       Rect
	hostRectValid  bool
	selfFG         bool
	fgPID          int
	mouseX, mouseY int
	work           Rect
	evals          []string
	quit           bool
	panelDrag      int
	panelResize    string
	robotDrag      int
	logs           []string
}

func (f *fakeBackend) SetPanelRect(r Rect)                { f.panelRect = r; f.panelRectValid = r.Valid() }
func (f *fakeBackend) ShowPanel(show bool)                { f.panelShown = show }
func (f *fakeBackend) SetPanelTopmost(top bool)           { f.panelTop = top }
func (f *fakeBackend) FocusPanel()                        { f.selfFG = true }
func (f *fakeBackend) SetRobotRect(r Rect)                { f.robotRect = r }
func (f *fakeBackend) ShowRobot(show bool)                { f.robotShown = show }
func (f *fakeBackend) SetRobotTopmost(top bool)           { f.robotTop = top }
func (f *fakeBackend) BeginPanelDrag()                    { f.panelDrag++ }
func (f *fakeBackend) BeginPanelResize(edge string)       { f.panelResize = edge }
func (f *fakeBackend) BeginRobotDrag()                    { f.robotDrag++ }
func (f *fakeBackend) ActivateHost(profile string)        {}
func (f *fakeBackend) HostForeground(profile string) bool { return f.hostFG }
func (f *fakeBackend) HostAlive(profile string) bool      { return f.hostAlive }
func (f *fakeBackend) HostWindowRect(profile string) (Rect, bool) {
	if f.hostRectValid {
		return f.hostRect, true
	}
	return Rect{}, false
}
func (f *fakeBackend) SelfForeground() bool        { return f.selfFG }
func (f *fakeBackend) ForegroundPID() int          { return f.fgPID }
func (f *fakeBackend) ProcessAlive(pid int) bool   { return true }
func (f *fakeBackend) TrayMenuOpen() bool          { return false }
func (f *fakeBackend) MousePos() (int, int, bool)  { return f.mouseX, f.mouseY, true }
func (f *fakeBackend) WorkAreaForRect(r Rect) Rect { return f.work }
func (f *fakeBackend) PanelRect() (Rect, bool) {
	if f.panelRectValid {
		return f.panelRect, true
	}
	return Rect{}, false
}
func (f *fakeBackend) EvalPanel(js string) { f.evals = append(f.evals, "panel:"+js) }
func (f *fakeBackend) EvalRobot(js string) { f.evals = append(f.evals, "robot:"+js) }
func (f *fakeBackend) Log(line string)     { f.logs = append(f.logs, line) }
func (f *fakeBackend) Quit()               { f.quit = true }

func newTestShell(t *testing.T, backend *fakeBackend) *Shell {
	t.Helper()
	dir := t.TempDir()
	shell := NewShell("workbuddy-cn", dir, 47832, "", "")
	shell.AttachBackend(backend)
	return shell
}

func intersects(a, b Rect) bool {
	return a.Left < b.Right && a.Right > b.Left && a.Top < b.Bottom && a.Bottom > b.Top
}

func TestPanelRectForRobotAvoidsRobot(t *testing.T) {
	work := Rect{0, 0, 1440, 900}
	robot := Rect{1369, 809, 1426, 866} // 右下角 57x57
	rect := PanelRectForRobot(robot, 720, 600, work, "")
	if !rect.Valid() {
		t.Fatalf("invalid rect: %+v", rect)
	}
	if intersects(rect, robot) {
		t.Fatalf("panel overlaps robot: panel=%+v robot=%+v", rect, robot)
	}
	if rect.Bottom != robot.Top || rect.Top < work.Top {
		t.Fatalf("panel should open above robot when there is room: %+v", rect)
	}
	if rect.Left < work.Left || rect.Right > work.Right {
		t.Fatalf("panel out of work area: %+v", rect)
	}
	// 紧贴顶部时改到机器人下方
	topRobot := Rect{400, 0, 457, 57}
	below := PanelRectForRobot(topRobot, 720, 600, work, "")
	if below.Top != topRobot.Bottom || below.Bottom > work.Bottom {
		t.Fatalf("panel should open below top robot: %+v", below)
	}
	// 上下都放不下时按可用高度收矮且不与机器人重叠
	shortWork := Rect{0, 0, 1440, 260}
	midRobot := Rect{700, 132, 757, 189}
	short := PanelRectForRobot(midRobot, 720, 600, shortWork, "")
	if short.Height() < panelFloorHeight || intersects(short, midRobot) {
		t.Fatalf("panel should shrink to available height and avoid robot: %+v", short)
	}
	// 贴边机器人在内侧展开且垂直居中
	rightDocked := RobotDockedRect(robot, sideRight)
	side := PanelRectForRobot(rightDocked, 720, 600, work, sideRight)
	if side.Right != rightDocked.Left || intersects(side, rightDocked) {
		t.Fatalf("panel should open on the inner side of right-docked robot: %+v robot=%+v", side, rightDocked)
	}
	leftDocked := RobotDockedRect(Rect{0, 300, 57, 357}, sideLeft)
	leftSide := PanelRectForRobot(leftDocked, 720, 600, work, sideLeft)
	if leftSide.Left != leftDocked.Right || intersects(leftSide, leftDocked) {
		t.Fatalf("panel should open right of left-docked robot: %+v robot=%+v", leftSide, leftDocked)
	}
}

func TestRobotPositionAndAnchor(t *testing.T) {
	host := Rect{100, 100, 1300, 800}
	x, y := RobotPosition(host, RobotAnchor{Side: sideRight}, false)
	if x != host.Right-robotMargin-50 || y != host.Bottom-robotMargin-48 {
		t.Fatalf("default robot pos = %d,%d", x, y)
	}
	robot := Rect{x, y, x + robotWindowSize, y + robotWindowSize}
	anchor := RobotAnchorFromWindow(robot, host, false)
	if !anchor.Placed || anchor.Side != sideRight {
		t.Fatalf("anchor = %+v", anchor)
	}
	x2, y2 := RobotPosition(host, anchor, false)
	if x2 != x || y2 != y {
		t.Fatalf("anchor roundtrip = %d,%d want %d,%d", x2, y2, x, y)
	}
	// 宿主移动后机器人跟随，保持相对右下角位置
	moved := Rect{200, 150, 1400, 850}
	x3, y3 := RobotPosition(moved, anchor, false)
	if x3 != x+100 || y3 != y+50 {
		t.Fatalf("follow host = %d,%d", x3, y3)
	}
	// 自动贴边贴住宿主右边缘
	dockedX, _ := RobotPosition(moved, anchor, true)
	if dockedX != moved.Right-robotWindowSize {
		t.Fatalf("docked x = %d", dockedX)
	}
	// 左半边拖动记录左侧锚点
	leftRobot := Rect{host.Left + 4, host.Bottom - 80, host.Left + 4 + robotWindowSize, host.Bottom - 23}
	leftAnchor := RobotAnchorFromWindow(leftRobot, host, false)
	if leftAnchor.Side != sideLeft || leftAnchor.DX != 4 {
		t.Fatalf("left anchor = %+v", leftAnchor)
	}
}

func TestOwnerProfileRules(t *testing.T) {
	cands := []OwnerCandidate{
		{PID: 10, Profile: "workbuddy-cn", Started: 100},
		{PID: 20, Profile: "codebuddy-cn", Started: 200},
	}
	if got := OwnerProfile(cands, 0, map[string]bool{"codebuddy-cn": true}, "workbuddy-cn"); got != "codebuddy-cn" {
		t.Fatalf("host foreground should win: %s", got)
	}
	if got := OwnerProfile(cands, 0, nil, "workbuddy-cn"); got != "workbuddy-cn" {
		t.Fatalf("last active should win: %s", got)
	}
	if got := OwnerProfile(cands, 0, nil, ""); got != "workbuddy-cn" {
		t.Fatalf("earlier started should win: %s", got)
	}
	if got := OwnerProfile(cands, 20, nil, "workbuddy-cn"); got != "codebuddy-cn" {
		t.Fatalf("focused launcher should win: %s", got)
	}
	if got := OwnerProfile(nil, 0, nil, ""); got != "" {
		t.Fatalf("empty candidates = %q", got)
	}
}

func TestShellExpandCollapseAndRobotClick(t *testing.T) {
	backend := &fakeBackend{
		hostFG: true, hostAlive: true, hostRectValid: true,
		hostRect: Rect{100, 100, 1300, 800},
		work:     Rect{0, 0, 1440, 900},
	}
	shell := newTestShell(t, backend)
	shell.Start()
	shell.Tick()
	if !shell.robotOwned || !backend.robotShown || !backend.robotTop {
		t.Fatalf("robot should show & topmost when host foreground: owned=%v shown=%v top=%v", shell.robotOwned, backend.robotShown, backend.robotTop)
	}
	robotBefore := backend.robotRect
	if !robotBefore.Valid() {
		t.Fatalf("robot rect not set")
	}
	// 点击机器人展开面板：面板不盖住机器人，机器人保持可点击
	shell.RobotClick()
	if !shell.panelVisible || !backend.panelShown {
		t.Fatalf("panel should be visible after robot click")
	}
	panel := backend.panelRect
	if !panel.Valid() || intersects(panel, robotBefore) {
		t.Fatalf("panel should not cover robot: panel=%+v robot=%+v", panel, robotBefore)
	}
	if backend.robotRect != robotBefore {
		t.Fatalf("robot position changed on expand: %+v -> %+v", robotBefore, backend.robotRect)
	}
	// 点击别处（自身与宿主都不在前台）收起面板，仅留机器人
	backend.selfFG = false
	backend.hostFG = false
	shell.expandGuardUntil = time.Now().Add(-time.Second)
	shell.Tick()
	if shell.panelVisible || backend.panelShown {
		t.Fatalf("panel should collapse when focus leaves")
	}
	// 面板关闭时记住宽高
	prefs := shell.LoadPrefs()
	if prefs.Width != 720 || prefs.Height != 600 || !prefs.PanelPlaced {
		t.Fatalf("panel prefs not saved: %+v", prefs)
	}
	// 宿主不在前台时机器人隐藏（启动宽限期过后）
	shell.startupShowUntil = time.Now().Add(-time.Second)
	shell.Tick()
	if backend.robotShown {
		t.Fatalf("robot should hide when host & self are not foreground")
	}
	// 宿主回到前台机器人重新显示并置顶
	backend.hostFG = true
	shell.Tick()
	if !backend.robotShown || !backend.robotTop {
		t.Fatalf("robot should show again when host returns")
	}
}

func TestShellRobotDragMovedAndClick(t *testing.T) {
	backend := &fakeBackend{
		hostFG: true, hostAlive: true, hostRectValid: true,
		hostRect: Rect{0, 0, 1200, 800},
		work:     Rect{0, 0, 1440, 900},
	}
	shell := newTestShell(t, backend)
	shell.Start()
	shell.Tick()
	start := backend.robotRect
	// 小于等于 2 像素按单击处理：展开面板
	shell.BeginRobotDrag()
	shell.FinishRobotDrag(start.Left+1, start.Top+1, false)
	if !shell.panelVisible {
		t.Fatalf("small movement should count as click and expand panel")
	}
	shell.Collapse()
	// 拖到左侧：保存左侧锚点与偏好
	target := Rect{180, 640, 180 + robotWindowSize, 640 + robotWindowSize}
	shell.BeginRobotDrag()
	shell.FinishRobotDrag(target.Left, target.Top, true)
	if backend.robotRect != target {
		t.Fatalf("robot rect after move = %+v", backend.robotRect)
	}
	if shell.anchor.Side != sideLeft || !shell.anchor.Placed {
		t.Fatalf("anchor after move = %+v", shell.anchor)
	}
	prefs := shell.LoadPrefs()
	if !prefs.RobotPlaced || prefs.RobotSide != sideLeft || prefs.RobotDX != 180 {
		t.Fatalf("prefs after move = %+v", prefs)
	}
	// 宿主窗口缩放后机器人按左侧锚点跟随
	backend.hostRect = Rect{40, 20, 1000, 700}
	shell.Tick()
	if backend.robotRect.Left != 40+180 {
		t.Fatalf("robot should follow host left anchor: %+v", backend.robotRect)
	}
}

func TestShellAutoDockIdleAndReveal(t *testing.T) {
	backend := &fakeBackend{
		hostFG: true, hostAlive: true, hostRectValid: true,
		hostRect: Rect{0, 0, 1200, 800},
		work:     Rect{0, 0, 1440, 900},
		mouseX:   10, mouseY: 10,
	}
	shell := newTestShell(t, backend)
	shell.Start()
	shell.Tick()
	state := shell.SetRobotAutoDock(true)
	if state["autoDock"] != true {
		t.Fatalf("autoDock state = %+v", state)
	}
	if backend.robotRect.Right != 1200 {
		t.Fatalf("auto dock should snap robot to host right edge: %+v", backend.robotRect)
	}
	// 鼠标远离超过 5 秒后收成 12 宽窄条
	shell.robotLastActive = time.Now().Add(-robotDockIdle - time.Second)
	shell.Tick()
	if !shell.docked || backend.robotRect.Width() != robotDockWidth {
		t.Fatalf("robot should dock to %d wide: docked=%v rect=%+v", robotDockWidth, shell.docked, backend.robotRect)
	}
	// 鼠标靠近立即展开
	backend.mouseX = backend.robotRect.Right - 4
	backend.mouseY = backend.robotRect.Top + 10
	shell.Tick()
	if shell.docked || backend.robotRect.Width() != robotWindowSize {
		t.Fatalf("robot should undock when mouse near: docked=%v rect=%+v", shell.docked, backend.robotRect)
	}
	// 贴边展开时面板在机器人左侧且不重叠（鼠标移走超过 5 秒后再次收起）
	backend.mouseX, backend.mouseY = 10, 10
	shell.robotLastActive = time.Now().Add(-robotDockIdle - time.Second)
	shell.Tick()
	if !shell.docked {
		t.Fatalf("robot should dock again")
	}
	shell.RobotClick()
	if shell.docked || shell.panelVisible || backend.robotRect.Width() != robotWindowSize {
		t.Fatalf("clicking docked robot should first undock to full robot: docked=%v panel=%v rect=%+v", shell.docked, shell.panelVisible, backend.robotRect)
	}
	shell.RobotClick()
	if !shell.panelVisible {
		t.Fatalf("second click should expand panel")
	}
	if intersects(backend.panelRect, backend.robotRect) || backend.panelRect.Right != backend.robotRect.Left {
		t.Fatalf("panel should open on inner side of docked robot: panel=%+v robot=%+v", backend.panelRect, backend.robotRect)
	}
}

func TestShellBridgeAndSharedStyle(t *testing.T) {
	backend := &fakeBackend{
		hostFG: true, hostAlive: true, hostRectValid: true,
		hostRect: Rect{0, 0, 1200, 800},
		work:     Rect{0, 0, 1440, 900},
	}
	shell := newTestShell(t, backend)
	shell.Start()
	shell.Tick()
	// 面板页查询窗口状态
	shell.HandleMessage(0, `{"id":"c1","name":"wddWindowAction","args":["state"]}`)
	if len(backend.evals) == 0 {
		t.Fatalf("state response not evaluated: %v", backend.evals)
	}
	last := backend.evals[len(backend.evals)-1]
	if !strings.Contains(last, "__wddResolve") || !strings.Contains(last, "panel:") || !strings.Contains(last, "closeAction") || !strings.Contains(last, "tray") {
		t.Fatalf("state response = %s", last)
	}
	// 切换外观写入共用状态并推送到机器人小窗
	backend.evals = nil
	shell.HandleMessage(0, `{"id":"c2","name":"wddSetRobotStyle","args":["black"]}`)
	shared := shell.loadSharedState()
	if shared.Style != "black" || shell.robotStyle != "black" {
		t.Fatalf("shared style = %+v", shared)
	}
	foundRobotPush := false
	for _, item := range backend.evals {
		if strings.HasPrefix(item, "robot:") && strings.Contains(item, `"style":"black"`) {
			foundRobotPush = true
		}
	}
	if !foundRobotPush {
		t.Fatalf("robot page should receive pushed style: %v", backend.evals)
	}
	// 标题栏拖动与边缘缩放转给平台原生拖动循环
	shell.RobotClick()
	shell.HandleMessage(0, `{"id":"c3","name":"wddWindowAction","args":["drag"]}`)
	shell.HandleMessage(0, `{"id":"c4","name":"wddWindowAction","args":["resize-top-left"]}`)
	if backend.panelDrag != 1 || backend.panelResize != "resize-top-left" {
		t.Fatalf("drag/resize not forwarded: drag=%d resize=%q", backend.panelDrag, backend.panelResize)
	}
	// 关闭行为设为退出
	shell.HandleMessage(0, `{"id":"c5","name":"wddWindowAction","args":["set-close-action","exit"]}`)
	shell.HandleMessage(0, `{"id":"c6","name":"wddWindowAction","args":["close"]}`)
	if !backend.quit || shell.LoadPrefs().CloseAction != "exit" {
		t.Fatalf("close-action exit should quit: quit=%v prefs=%+v", backend.quit, shell.LoadPrefs())
	}
}

func TestShellPrefsShareWithBrokenDataAndOwnerRegistry(t *testing.T) {
	backend := &fakeBackend{
		hostFG: true, hostAlive: true, hostRectValid: true,
		hostRect: Rect{0, 0, 1200, 800},
		work:     Rect{0, 0, 1440, 900},
	}
	shell := newTestShell(t, backend)
	// 损坏文件不崩溃并按默认值处理
	_ = os.WriteFile(filepath.Join(shell.dataDir, windowPrefsFileName), []byte("{broken"), 0o600)
	prefs := shell.LoadPrefs()
	if w, h := PanelSize(prefs, Rect{0, 0, 1440, 900}); w != 720 || h != 600 {
		t.Fatalf("broken prefs should fall back to defaults: %d x %d", w, h)
	}
	// 另一个产品的运行中启动器登记应被读取并参与归属判定
	shared := shell.SharedDir()
	_ = os.MkdirAll(filepath.Join(shared, robotOwnersDirName), 0o700)
	// 进程存活由 fakeBackend 固定返回 true；文件 pid 需与文件名一致
	other, _ := json.Marshal(OwnerCandidate{PID: 999999, Profile: "codebuddy-cn", Started: 1})
	_ = os.WriteFile(filepath.Join(shared, robotOwnersDirName, "999999.json"), other, 0o600)
	candidates := shell.loadOwnerCandidates()
	if len(candidates) != 2 {
		t.Fatalf("owner candidates = %+v", candidates)
	}
	// 宿主前台时当前产品胜出；没有宿主时上次使用（codebuddy-cn，启动更早）胜出
	if got := OwnerProfile(candidates, 0, map[string]bool{"workbuddy-cn": true}, "codebuddy-cn"); got != "workbuddy-cn" {
		t.Fatalf("foreground host winner = %s", got)
	}
	if got := OwnerProfile(candidates, 0, nil, "codebuddy-cn"); got != "codebuddy-cn" {
		t.Fatalf("last active winner = %s", got)
	}
}
