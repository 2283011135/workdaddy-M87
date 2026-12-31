// native-shell：macOS 与 Linux 独立应用的原生窗口壳（Go 共享逻辑）。
// 与 Windows windows-native/window.go 对齐：面板窗口 + 悬浮机器人透明小窗双窗口，
// 面板按机器人位置避让展开，支持置顶、托盘、自动贴边、四产品共用外观与归属、窗口尺寸与锚点记忆。
// 平台层（Cocoa/WebKit 与 GTK/WebKit2GTK）只负责创建与移动原生窗口、页面桥接和系统查询。
package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Rect 使用屏幕逻辑坐标（左上角原点，x 向右、y 向下），与 Windows windowRect 同向。
type Rect struct {
	Left   int
	Top    int
	Right  int
	Bottom int
}

func (r Rect) Width() int  { return r.Right - r.Left }
func (r Rect) Height() int { return r.Bottom - r.Top }
func (r Rect) Valid() bool {
	return r.Right > r.Left && r.Bottom > r.Top
}

const (
	panelDefaultWidth  = 720
	panelDefaultHeight = 600
	panelMinWidth      = 520
	panelMinHeight     = 460
	panelFloorHeight   = 120

	robotWindowSize    = 57
	robotVisualLeft    = 9
	robotVisualTop     = 7
	robotVisualWidth   = 41
	robotDockWidth     = 12
	robotMargin        = 22
	robotDockIdle      = 5 * time.Second
	robotRevealMargin  = 12
	startupShowGrace   = 4 * time.Second
	expandGuardWindow  = 800 * time.Millisecond
	hostExitGrace      = 5 * time.Second
	hostRestartHoldMax = 10 * time.Minute

	sideLeft  = "left"
	sideRight = "right"

	closeActionExit = "exit"
	closeActionTray = "tray"

	modeRobot = "robot"
	modePanel = "panel"

	robotSharedStateName = "robot-shared.json"
	robotOwnersDirName   = "robot-owners"
	hostRestartFileName  = "host-restart.json"
	windowPrefsFileName  = "window-size.json"
)

// 与 scripts/profiles.js 的 appName 保持一致。
var productAppNames = map[string]string{
	"workbuddy-cn":   "WorkDaddy",
	"workbuddy-ai":   "WorkDaddy AI",
	"codebuddy-cn":   "CodeDaddy CN",
	"codebuddy-intl": "CodeDaddy",
}

// 面板窗口偏好，字段名与 Windows 的 window-size.json 完全一致。
type Prefs struct {
	Height           int    `json:"height"`
	Width            int    `json:"width"`
	PanelX           int    `json:"panelX"`
	PanelY           int    `json:"panelY"`
	PanelPlaced      bool   `json:"panelPlaced"`
	RobotSide        string `json:"robotSide"`
	RobotDX          int    `json:"robotDX"`
	RobotDY          int    `json:"robotDY"`
	RobotPlaced      bool   `json:"robotPlaced"`
	RobotAutoDock    bool   `json:"robotAutoDock"`
	RobotAutoDockSet bool   `json:"robotAutoDockSet"`
	CloseAction      string `json:"closeAction"`
}

type RobotAnchor struct {
	Side   string
	DX     int
	DY     int
	Placed bool
}

type RobotSharedState struct {
	Active string `json:"active"`
	Style  string `json:"style"`
}

type OwnerCandidate struct {
	PID     int    `json:"pid"`
	Profile string `json:"profile"`
	Started int64  `json:"started"`
}

// Backend 平台窗口能力，macOS 与 Linux 各自实现。
type Backend interface {
	SetPanelRect(r Rect)
	ShowPanel(show bool)
	SetPanelTopmost(top bool)
	FocusPanel()
	SetRobotRect(r Rect)
	ShowRobot(show bool)
	SetRobotTopmost(top bool)
	BeginPanelDrag()
	BeginPanelResize(edge string)
	BeginRobotDrag()
	ActivateHost(profile string)
	HostForeground(profile string) bool
	HostAlive(profile string) bool
	HostWindowRect(profile string) (Rect, bool)
	SelfForeground() bool
	ForegroundPID() int
	ProcessAlive(pid int) bool
	TrayMenuOpen() bool
	MousePos() (int, int, bool)
	WorkAreaForRect(r Rect) Rect
	PanelRect() (Rect, bool)
	EvalPanel(js string)
	EvalRobot(js string)
	Log(line string)
	Quit()
}

type Shell struct {
	backend  Backend
	profile  string
	appName  string
	dataDir  string
	ticket   string
	port     int
	hostBin  string
	iconPath string
	prefsMu  sync.Mutex

	robotStyle  string
	autoDock    bool
	autoDockSet bool
	closeAction string
	anchor      RobotAnchor

	robotRect        Rect
	panelRect        Rect
	panelVisible     bool
	docked           bool
	robotDragActive  bool
	minimizedToTray  bool
	robotOwned       bool
	hostActive       bool
	hostTracked      bool
	robotLastActive  time.Time
	expandGuardUntil time.Time
	startedAt        time.Time
	startupShowUntil time.Time
	sawHost          bool
	hostAbsentSince  time.Time
	closing          bool
	ownerRegistered  bool

	// 单次 Tick 内缓存宿主窗口矩形，避免一次轮询三次跨进程窗口枚举。
	hostRectCache    Rect
	hostRectCached   bool
	hostRectValidNow bool
}

func NewShell(profile, dataDir string, port int, hostBin, iconPath string) *Shell {
	if profile == "" {
		profile = "workbuddy-cn"
	}
	appName := productAppNames[profile]
	if appName == "" {
		appName = "WorkDaddy"
	}
	cleanDir := filepath.Clean(dataDir)
	ticket := ""
	if raw, err := os.ReadFile(filepath.Join(cleanDir, ".panel-ticket")); err == nil {
		ticket = strings.TrimSpace(string(raw))
	}
	return &Shell{
		profile:     profile,
		appName:     appName,
		dataDir:     cleanDir,
		ticket:      ticket,
		port:        port,
		hostBin:     hostBin,
		iconPath:    iconPath,
		robotStyle:  "white",
		closeAction: closeActionTray,
		anchor:      RobotAnchor{Side: sideRight},
	}
}

func (s *Shell) AttachBackend(b Backend) { s.backend = b }

func (s *Shell) PanelURL() string {
	base := "http://127.0.0.1:" + strconv.Itoa(s.port) + "/panel?window=1"
	if s.ticket != "" {
		base += "&ticket=" + escapeQuery(s.ticket)
	}
	return base
}

func (s *Shell) RobotURL() string {
	base := "http://127.0.0.1:" + strconv.Itoa(s.port) + "/panel/robot"
	if s.ticket != "" {
		base += "?ticket=" + escapeQuery(s.ticket)
	}
	return base
}

func escapeQuery(value string) string {
	var b strings.Builder
	for i := 0; i < len(value); i++ {
		c := value[i]
		switch {
		case (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '-' || c == '_' || c == '.' || c == '~':
			b.WriteByte(c)
		default:
			b.WriteString("%")
			const hex = "0123456789ABCDEF"
			b.WriteByte(hex[c>>4])
			b.WriteByte(hex[c&0x0f])
		}
	}
	return b.String()
}

// ---------- 纯几何逻辑（与 windows-native/window.go 对齐，测试直接覆盖） ----------

func ClampRectWithinWork(x, y, width, height int, work Rect) (int, int) {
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

// PanelSize 计算面板尺寸：取记住的宽高（默认 720x600，最小 520x460），显示器工作区装不下时收到工作区大小。
func PanelSize(prefs Prefs, work Rect) (int, int) {
	width, height := panelDefaultWidth, panelDefaultHeight
	if prefs.Width >= panelMinWidth && prefs.Width <= 10000 {
		width = prefs.Width
	}
	if prefs.Height >= panelMinHeight && prefs.Height <= 10000 {
		height = prefs.Height
	}
	if width < panelMinWidth {
		width = panelMinWidth
	}
	if height < panelMinHeight {
		height = panelMinHeight
	}
	if workW := work.Width(); workW > 0 && width > workW {
		width = workW
	}
	if workH := work.Height(); workH > 0 && height > workH {
		height = workH
	}
	return width, height
}

// PanelRectForRobot 以机器人方块当前位置为基准展开面板且不与机器人重叠：
// 贴边机器人在其内侧展开；未贴边优先在机器人上方，上方放不下改下方，上下都不够取空间大的一侧收矮。
func PanelRectForRobot(robot Rect, width, height int, work Rect, dockSide string) Rect {
	if dockSide == sideLeft || dockSide == sideRight {
		x := robot.Right
		if dockSide == sideRight {
			x = robot.Left - width
		}
		y := robot.Top + (robot.Bottom-robot.Top)/2 - height/2
		x, y = ClampRectWithinWork(x, y, width, height, work)
		return Rect{Left: x, Top: y, Right: x + width, Bottom: y + height}
	}
	x := robot.Left + (robot.Right-robot.Left)/2 - width/2
	x, _ = ClampRectWithinWork(x, work.Top, width, height, work)
	top := robot.Top - height
	if top < work.Top {
		roomAbove := robot.Top - work.Top
		roomBelow := work.Bottom - robot.Bottom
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
		if height < panelFloorHeight {
			height = panelFloorHeight
		}
		if top+height > work.Bottom {
			top = work.Bottom - height
		}
		if top < work.Top {
			top = work.Top
			height = work.Bottom - work.Top
		}
	}
	return Rect{Left: x, Top: top, Right: x + width, Bottom: top + height}
}

// RobotPosition 按宿主窗口锚点计算机器人窗口位置（未记录时放宿主右下角 22 逻辑像素边距处）。
func RobotPosition(anchorRect Rect, anchor RobotAnchor, autoDock bool) (int, int) {
	size := robotWindowSize
	var x, y int
	if anchor.Placed {
		dx := anchor.DX
		if autoDock {
			dx = 0
		}
		if anchor.Side == sideLeft {
			x = anchorRect.Left + dx
		} else {
			x = anchorRect.Right - dx - size
		}
		y = anchorRect.Bottom - anchor.DY - size
	} else {
		visualRight := robotVisualLeft + robotVisualWidth
		visualBottom := robotVisualTop + robotVisualWidth
		x = anchorRect.Right - robotMargin - visualRight
		y = anchorRect.Bottom - robotMargin - visualBottom
		if autoDock {
			x = anchorRect.Right - size
		}
	}
	x, y = ClampRectWithinWork(x, y, size, size, anchorRect)
	return x, y
}

func RobotVisualRect(rect Rect) Rect {
	return Rect{Left: rect.Left + robotVisualLeft, Top: rect.Top + robotVisualTop, Right: rect.Left + robotVisualLeft + robotVisualWidth, Bottom: rect.Top + robotVisualTop + robotVisualWidth}
}

// RobotAnchorFromWindow 按机器人当前位置算相对宿主窗口的锚点：记录离哪侧更近、水平边距与离宿主底边的距离。
func RobotAnchorFromWindow(robotRect, anchorRect Rect, autoDock bool) RobotAnchor {
	size := robotRect.Width()
	center := anchorRect.Left + anchorRect.Width()/2
	side := sideRight
	dx := anchorRect.Right - robotRect.Right
	if robotRect.Left+size/2 < center {
		side = sideLeft
		dx = robotRect.Left - anchorRect.Left
	}
	if autoDock {
		dx = 0
	}
	return RobotAnchor{Side: side, DX: dx, DY: anchorRect.Bottom - robotRect.Bottom, Placed: true}
}

// RobotDockedRect 自动贴边收起时机器人小窗收成贴着宿主边缘的窄条。
func RobotDockedRect(normal Rect, side string) Rect {
	dockW := robotDockWidth
	if dockW > normal.Width() {
		dockW = normal.Width()
	}
	if side == sideLeft {
		return Rect{Left: normal.Left, Top: normal.Top, Right: normal.Left + dockW, Bottom: normal.Bottom}
	}
	return Rect{Left: normal.Right - dockW, Top: normal.Top, Right: normal.Right, Bottom: normal.Bottom}
}

func NormalizeRobotStyle(style string) string {
	if style == "black" {
		return "black"
	}
	return "white"
}

func NormalizeCloseAction(action string) string {
	if action == closeActionExit {
		return closeActionExit
	}
	return closeActionTray
}

// RobotOwnerBefore 同组候选先后：上次使用的产品优先，其次启动早的，再次进程号小的。
func RobotOwnerBefore(a, b OwnerCandidate, lastActive string) bool {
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

// OwnerProfile 判定悬浮机器人归哪个产品显示：宿主在前台的产品优先（同一宿主多产品取上次使用），
// 否则归上次使用的产品，都没有时归最早启动的启动器。
func OwnerProfile(candidates []OwnerCandidate, foregroundPID int, hostForeground map[string]bool, lastActive string) string {
	best := OwnerCandidate{}
	found := false
	for _, c := range candidates {
		isForeground := c.PID == foregroundPID || hostForeground[c.Profile]
		if !isForeground {
			continue
		}
		if !found || RobotOwnerBefore(c, best, lastActive) {
			best, found = c, true
		}
	}
	if found {
		return best.Profile
	}
	for _, c := range candidates {
		if !found || RobotOwnerBefore(c, best, lastActive) {
			best, found = c, true
		}
	}
	if found {
		return best.Profile
	}
	return ""
}

// ---------- 文件读写 ----------

func (s *Shell) SharedDir() string {
	if s.profile == "workbuddy-cn" {
		return s.dataDir
	}
	parent := filepath.Dir(s.dataDir)
	if filepath.Base(parent) == "profiles" {
		return filepath.Dir(parent)
	}
	return s.dataDir
}

func (s *Shell) prefsFile() string { return filepath.Join(s.dataDir, windowPrefsFileName) }

func writeFileAtomic(target string, data []byte) error {
	if err := os.MkdirAll(filepath.Dir(target), 0o700); err != nil {
		return err
	}
	temp := target + ".tmp." + strconv.Itoa(os.Getpid())
	if err := os.WriteFile(temp, data, 0o600); err != nil {
		return err
	}
	if err := os.Rename(temp, target); err != nil {
		_ = os.Remove(temp)
		return err
	}
	return nil
}

func (s *Shell) LoadPrefs() Prefs {
	s.prefsMu.Lock()
	defer s.prefsMu.Unlock()
	return s.loadPrefsLocked()
}

func (s *Shell) loadPrefsLocked() Prefs {
	var prefs Prefs
	data, err := os.ReadFile(s.prefsFile())
	if err != nil {
		return prefs
	}
	if json.Unmarshal(data, &prefs) != nil {
		return Prefs{}
	}
	if prefs.Height < panelMinHeight || prefs.Height > 10000 {
		prefs.Height = 0
	}
	if prefs.Width < panelMinWidth || prefs.Width > 10000 {
		prefs.Width = 0
	}
	return prefs
}

func (s *Shell) updatePrefs(update func(*Prefs)) Prefs {
	s.prefsMu.Lock()
	defer s.prefsMu.Unlock()
	prefs := s.loadPrefsLocked()
	update(&prefs)
	if data, err := json.Marshal(prefs); err == nil {
		_ = writeFileAtomic(s.prefsFile(), data)
	}
	return prefs
}

func (s *Shell) saveWindowSize(rect Rect) {
	if !rect.Valid() {
		return
	}
	width, height := rect.Width(), rect.Height()
	saveW := width >= panelMinWidth && width <= 10000
	saveH := height >= panelMinHeight && height <= 10000
	if !saveW && !saveH {
		return
	}
	s.updatePrefs(func(p *Prefs) {
		if saveW {
			p.Width = width
		}
		if saveH {
			p.Height = height
		}
	})
}

func (s *Shell) savePanelPosition(rect Rect) {
	if !rect.Valid() {
		return
	}
	s.updatePrefs(func(p *Prefs) {
		p.PanelX = rect.Left
		p.PanelY = rect.Top
		p.PanelPlaced = true
	})
}

func (s *Shell) saveAnchor(anchor RobotAnchor) {
	if !anchor.Placed {
		return
	}
	s.updatePrefs(func(p *Prefs) {
		p.RobotSide = anchor.Side
		p.RobotDX = anchor.DX
		p.RobotDY = anchor.DY
		p.RobotPlaced = true
	})
}

func (s *Shell) loadSharedState() RobotSharedState {
	var state RobotSharedState
	data, err := os.ReadFile(filepath.Join(s.SharedDir(), robotSharedStateName))
	if err != nil {
		return state
	}
	_ = json.Unmarshal(data, &state)
	return state
}

func (s *Shell) saveSharedState(update func(*RobotSharedState)) RobotSharedState {
	state := s.loadSharedState()
	update(&state)
	if data, err := json.Marshal(state); err == nil {
		_ = writeFileAtomic(filepath.Join(s.SharedDir(), robotSharedStateName), data)
	}
	return state
}

func (s *Shell) registerOwner() {
	dir := filepath.Join(s.SharedDir(), robotOwnersDirName)
	self := OwnerCandidate{PID: os.Getpid(), Profile: s.profile, Started: s.startedAt.UnixMilli()}
	data, err := json.Marshal(self)
	if err != nil {
		return
	}
	if os.MkdirAll(dir, 0o700) != nil {
		return
	}
	if os.WriteFile(filepath.Join(dir, strconv.Itoa(self.PID)+".json"), data, 0o600) == nil {
		s.ownerRegistered = true
	}
}

func (s *Shell) unregisterOwner() {
	if !s.ownerRegistered {
		return
	}
	_ = os.Remove(filepath.Join(s.SharedDir(), robotOwnersDirName, strconv.Itoa(os.Getpid())+".json"))
	s.ownerRegistered = false
}

func (s *Shell) loadOwnerCandidates() []OwnerCandidate {
	self := OwnerCandidate{PID: os.Getpid(), Profile: s.profile, Started: s.startedAt.UnixMilli()}
	result := []OwnerCandidate{self}
	dir := filepath.Join(s.SharedDir(), robotOwnersDirName)
	entries, err := os.ReadDir(dir)
	if err != nil {
		return result
	}
	for _, entry := range entries {
		name := entry.Name()
		if entry.IsDir() || !strings.HasSuffix(name, ".json") {
			continue
		}
		pid, convErr := strconv.Atoi(strings.TrimSuffix(name, ".json"))
		if convErr != nil || pid <= 0 || pid == self.PID {
			continue
		}
		file := filepath.Join(dir, name)
		if !s.backend.ProcessAlive(pid) {
			_ = os.Remove(file)
			continue
		}
		data, readErr := os.ReadFile(file)
		var candidate OwnerCandidate
		if readErr != nil || json.Unmarshal(data, &candidate) != nil || candidate.PID != pid || strings.TrimSpace(candidate.Profile) == "" {
			continue
		}
		result = append(result, candidate)
	}
	return result
}

func (s *Shell) hostRestartHeld(now time.Time) bool {
	data, err := os.ReadFile(filepath.Join(s.dataDir, hostRestartFileName))
	if err != nil {
		return false
	}
	var payload struct {
		Until int64 `json:"until"`
	}
	if json.Unmarshal(data, &payload) != nil {
		return false
	}
	if payload.Until <= now.UnixMilli() {
		return false
	}
	return payload.Until-now.UnixMilli() <= hostRestartHoldMax.Milliseconds()
}

// ---------- 生命周期与状态机 ----------

func (s *Shell) Start() {
	prefs := s.LoadPrefs()
	s.autoDock = prefs.RobotAutoDock
	s.autoDockSet = prefs.RobotAutoDockSet
	s.closeAction = NormalizeCloseAction(prefs.CloseAction)
	if prefs.RobotPlaced {
		side := sideRight
		if prefs.RobotSide == sideLeft {
			side = sideLeft
		}
		s.anchor = RobotAnchor{Side: side, DX: prefs.RobotDX, DY: prefs.RobotDY, Placed: true}
	} else {
		s.anchor = RobotAnchor{Side: sideRight}
	}
	s.robotStyle = NormalizeRobotStyle(s.loadSharedState().Style)
	s.startedAt = time.Now()
	s.startupShowUntil = s.startedAt.Add(startupShowGrace)
	s.robotLastActive = s.startedAt
	s.registerOwner()
	s.placeRobot()
	s.syncRobotGeometry()
	s.pushRobotState()
	s.hostActive = s.backend.SelfForeground() || s.backend.HostForeground(s.profile)
	_, s.hostTracked = s.backend.HostWindowRect(s.profile)
	if !s.hostTracked && s.backend.HostForeground(s.profile) {
		s.hostTracked = true
	}
	s.applyPresence()
	s.backend.Log("standalone shell start profile=" + s.profile + " robot=" + strconv.Itoa(s.robotRect.Left) + "," + strconv.Itoa(s.robotRect.Top) + " hostActive=" + strconv.FormatBool(s.hostActive) + " hostTracked=" + strconv.FormatBool(s.hostTracked))
}

func (s *Shell) Tick() {
	if s.closing {
		return
	}
	now := time.Now()
	if s.robotDragActive {
		return
	}
	// 宿主彻底退出后自动退出：短暂重启（退出登录、共享池恢复）期间有占位不计时。
	alive := s.backend.HostAlive(s.profile)
	held := s.hostRestartHeld(now)
	if alive {
		s.sawHost = true
		s.hostAbsentSince = time.Time{}
	} else if held {
		s.hostAbsentSince = time.Time{}
	} else if s.sawHost {
		if s.hostAbsentSince.IsZero() {
			s.hostAbsentSince = now
		} else if now.Sub(s.hostAbsentSince) >= hostExitGrace {
			s.Quit()
			return
		}
	}
	// 点击面板外任意位置（含切回宿主）收起为悬浮机器人；展开瞬间给 800ms 保护。
	if s.panelVisible && now.After(s.expandGuardUntil) && !s.backend.SelfForeground() && !s.backend.TrayMenuOpen() {
		s.Collapse()
	}
	active := s.backend.SelfForeground() || s.backend.HostForeground(s.profile)
	hostRect, tracked := s.backend.HostWindowRect(s.profile)
	s.hostRectCache, s.hostRectValidNow, s.hostRectCached = hostRect, tracked, true
	if !tracked {
		tracked = s.backend.HostForeground(s.profile)
	}
	changed := active != s.hostActive || tracked != s.hostTracked
	s.hostActive, s.hostTracked = active, tracked
	s.refreshRobotOwner()
	if changed {
		s.robotLastActive = now
	}
	s.followHost()
	if !s.panelVisible {
		s.updateRobotDock()
	}
	s.applyPresence()
	s.hostRectCached = false
}

// hostWindowRect 返回宿主主窗口矩形；Tick 期间复用本轮已查询的结果。
func (s *Shell) hostWindowRect() (Rect, bool) {
	if s.hostRectCached {
		return s.hostRectCache, s.hostRectValidNow
	}
	return s.backend.HostWindowRect(s.profile)
}

func (s *Shell) refreshRobotOwner() {
	state := s.loadSharedState()
	candidates := s.loadOwnerCandidates()
	foregroundPID := s.backend.ForegroundPID()
	hostForeground := map[string]bool{}
	for _, candidate := range candidates {
		if candidate.PID == foregroundPID && s.backend.SelfForeground() {
			continue
		}
		if s.backend.HostForeground(candidate.Profile) {
			hostForeground[candidate.Profile] = true
		}
	}
	if s.backend.SelfForeground() {
		foregroundPID = os.Getpid()
	}
	owner := OwnerProfile(candidates, foregroundPID, hostForeground, state.Active)
	s.robotOwned = owner == s.profile
	if s.robotOwned && s.hostActive && state.Active != s.profile {
		state = s.saveSharedState(func(shared *RobotSharedState) { shared.Active = s.profile })
	}
	if style := NormalizeRobotStyle(state.Style); style != s.robotStyle {
		s.robotStyle = style
		s.pushRobotState()
	}
}

func (s *Shell) anchorRect() (Rect, bool) {
	if rect, ok := s.hostWindowRect(); ok {
		return rect, true
	}
	return s.backend.WorkAreaForRect(s.robotRect), false
}

func (s *Shell) placeRobot() {
	anchorRect, _ := s.anchorRect()
	x, y := RobotPosition(anchorRect, s.anchor, s.autoDock)
	x, y = ClampRectWithinWork(x, y, robotWindowSize, robotWindowSize, anchorRect)
	s.robotRect = Rect{Left: x, Top: y, Right: x + robotWindowSize, Bottom: y + robotWindowSize}
}

func (s *Shell) syncRobotGeometry() {
	if !s.robotRect.Valid() {
		return
	}
	rect := s.robotRect
	if s.docked {
		rect = RobotDockedRect(rect, s.anchor.Side)
	}
	s.backend.SetRobotRect(rect)
}

func (s *Shell) followHost() {
	if s.robotDragActive {
		return
	}
	if _, tracked := s.hostWindowRect(); !tracked {
		return
	}
	before := s.robotRect
	s.placeRobot()
	if s.robotRect != before {
		s.syncRobotGeometry()
	}
}

func (s *Shell) robotShouldShow() bool {
	if s.minimizedToTray {
		return false
	}
	return s.robotOwned && (s.hostActive || !s.hostTracked || time.Now().Before(s.startupShowUntil))
}

func (s *Shell) applyPresence() {
	showRobot := s.robotShouldShow()
	if s.panelVisible {
		s.backend.ShowPanel(true)
		s.backend.SetPanelTopmost(s.hostActive)
	} else {
		s.backend.ShowPanel(false)
	}
	// 机器人在面板之后设置层级：同为置顶时保持在面板之上。
	s.backend.ShowRobot(showRobot)
	s.backend.SetRobotTopmost(s.hostActive)
}

func (s *Shell) setDocked(docked bool) {
	if docked == s.docked {
		return
	}
	s.docked = docked
	s.robotLastActive = time.Now()
	s.syncRobotGeometry()
	s.pushRobotState()
}

func (s *Shell) updateRobotDock() {
	if !s.hostTracked || !s.hostActive || s.panelVisible {
		s.setDocked(false)
		return
	}
	if !s.autoDock {
		s.setDocked(false)
		return
	}
	wr := s.robotRect
	if !wr.Valid() {
		return
	}
	x, y, ok := s.backend.MousePos()
	if !ok {
		return
	}
	near := x >= wr.Left-robotRevealMargin && x <= wr.Right+robotRevealMargin && y >= wr.Top-robotRevealMargin && y <= wr.Bottom+robotRevealMargin
	if near {
		s.robotLastActive = time.Now()
	}
	if !s.docked {
		if time.Since(s.robotLastActive) >= robotDockIdle {
			s.setDocked(true)
		}
		return
	}
	if near {
		s.setDocked(false)
	}
}

func (s *Shell) robotDockSide() string {
	if !s.autoDock || !s.anchor.Placed {
		return ""
	}
	return s.anchor.Side
}

func (s *Shell) Expand() {
	if s.panelVisible {
		return
	}
	now := time.Now()
	s.expandGuardUntil = now.Add(expandGuardWindow)
	s.setDocked(false)
	work := s.backend.WorkAreaForRect(s.robotRect)
	width, height := PanelSize(s.LoadPrefs(), work)
	s.panelRect = PanelRectForRobot(s.robotRect, width, height, work, s.robotDockSide())
	s.panelVisible = true
	s.backend.SetPanelRect(s.panelRect)
	s.backend.ShowPanel(true)
	s.backend.FocusPanel()
	s.savePanelPosition(s.panelRect)
	s.hostActive = s.backend.SelfForeground() || s.backend.HostForeground(s.profile)
	s.applyPresence()
}

func (s *Shell) Collapse() {
	if !s.panelVisible {
		return
	}
	if rect, ok := s.backend.PanelRect(); ok && rect.Valid() {
		s.panelRect = rect
	}
	s.saveWindowSize(s.panelRect)
	s.savePanelPosition(s.panelRect)
	s.panelVisible = false
	s.backend.ShowPanel(false)
	s.setDocked(false)
	s.robotLastActive = time.Now()
	s.hostActive = s.backend.SelfForeground() || s.backend.HostForeground(s.profile)
	s.applyPresence()
}

func (s *Shell) RobotClick() {
	s.minimizedToTray = false
	if s.docked {
		s.setDocked(false)
		s.robotLastActive = time.Now()
		return
	}
	if s.panelVisible {
		s.Collapse()
	} else {
		s.Expand()
	}
}

func (s *Shell) RobotMoved(rect Rect) {
	size := robotWindowSize
	anchorRect, _ := s.anchorRect()
	left, top := rect.Left, rect.Top
	if s.autoDock {
		center := anchorRect.Left + anchorRect.Width()/2
		if left+size/2 < center {
			left = anchorRect.Left
		} else {
			left = anchorRect.Right - size
		}
	}
	left, top = ClampRectWithinWork(left, top, size, size, anchorRect)
	s.robotRect = Rect{Left: left, Top: top, Right: left + size, Bottom: top + size}
	s.anchor = RobotAnchorFromWindow(s.robotRect, anchorRect, s.autoDock)
	s.saveAnchor(s.anchor)
	s.robotLastActive = time.Now()
	s.docked = false
	s.syncRobotGeometry()
	s.hostActive = s.backend.SelfForeground() || s.backend.HostForeground(s.profile)
	s.applyPresence()
	s.pushRobotState()
}

func (s *Shell) BeginRobotDrag() {
	s.robotDragActive = true
	s.robotLastActive = time.Now()
	s.backend.BeginRobotDrag()
}

// FinishRobotDrag 由平台在机器人小窗松手时回调：位移不超过 2 像素按单击，否则保存新锚点。
func (s *Shell) FinishRobotDrag(x, y int, moved bool) {
	s.robotDragActive = false
	if !moved {
		s.RobotClick()
		return
	}
	s.RobotMoved(Rect{Left: x, Top: y, Right: x + robotWindowSize, Bottom: y + robotWindowSize})
}

func (s *Shell) SetRobotAutoDock(enabled bool) map[string]interface{} {
	s.autoDock = enabled
	s.autoDockSet = true
	s.updatePrefs(func(p *Prefs) {
		p.RobotAutoDock = enabled
		p.RobotAutoDockSet = true
	})
	s.setDocked(false)
	if !s.robotDragActive && s.robotRect.Valid() {
		anchorRect, _ := s.anchorRect()
		s.anchor = RobotAnchorFromWindow(s.robotRect, anchorRect, enabled)
		s.saveAnchor(s.anchor)
		s.placeRobot()
		s.syncRobotGeometry()
		s.applyPresence()
	}
	s.robotLastActive = time.Now()
	return s.WindowState()
}

func (s *Shell) SetRobotStyle(style string) map[string]interface{} {
	style = NormalizeRobotStyle(style)
	if style != s.loadSharedState().Style {
		s.saveSharedState(func(shared *RobotSharedState) { shared.Style = style })
	}
	if style != s.robotStyle {
		s.robotStyle = style
		s.pushRobotState()
	}
	return map[string]interface{}{"ok": true, "style": style}
}

func (s *Shell) RobotStatePayload() map[string]interface{} {
	style := NormalizeRobotStyle(s.robotStyle)
	side := sideRight
	if s.anchor.Side == sideLeft {
		side = sideLeft
	}
	return map[string]interface{}{"style": style, "docked": s.docked, "side": side}
}

func (s *Shell) pushRobotState() {
	data, err := json.Marshal(s.RobotStatePayload())
	if err != nil {
		return
	}
	s.backend.EvalRobot("window.__wddApplyRobotState && window.__wddApplyRobotState(" + string(data) + ")")
}

func (s *Shell) WindowState() map[string]interface{} {
	mode := modeRobot
	if s.panelVisible {
		mode = modePanel
	}
	return map[string]interface{}{
		"ok": true, "mode": mode, "autoDock": s.autoDock, "docked": s.docked, "style": s.robotStyle,
		"closeAction": s.closeAction, "minimizedToTray": s.minimizedToTray,
	}
}

func (s *Shell) HideToTray() {
	if s.panelVisible {
		if rect, ok := s.backend.PanelRect(); ok && rect.Valid() {
			s.panelRect = rect
		}
		s.saveWindowSize(s.panelRect)
		s.savePanelPosition(s.panelRect)
	}
	s.minimizedToTray = true
	s.panelVisible = false
	s.backend.ShowPanel(false)
	s.applyPresence()
}

func (s *Shell) TrayOpen() {
	s.minimizedToTray = false
	s.backend.ActivateHost(s.profile)
	if s.panelVisible {
		s.backend.FocusPanel()
		s.applyPresence()
		return
	}
	s.Expand()
}

func (s *Shell) TrayQuit() { s.Quit() }

func (s *Shell) RequestClose() { s.WindowAction("close") }

func (s *Shell) WindowAction(action string, payload ...string) map[string]interface{} {
	if s.closing {
		return map[string]interface{}{"ok": false}
	}
	switch action {
	case "state":
	case "minimize", "collapse":
		s.Collapse()
	case "expand":
		s.Expand()
	case "close":
		if s.closeAction == closeActionTray {
			s.HideToTray()
		} else {
			s.Quit()
		}
	case "set-close-action":
		if len(payload) > 0 && (payload[0] == closeActionTray || payload[0] == closeActionExit) {
			s.closeAction = payload[0]
			s.updatePrefs(func(p *Prefs) { p.CloseAction = payload[0] })
		}
	case "drag":
		if s.panelVisible {
			s.backend.BeginPanelDrag()
		}
	case "notify", "dismiss":
		return map[string]interface{}{"ok": true}
	default:
		if strings.HasPrefix(action, "resize-") && s.panelVisible {
			s.backend.BeginPanelResize(action)
		}
	}
	return s.WindowState()
}

func (s *Shell) Quit() {
	if s.closing {
		return
	}
	s.closing = true
	if s.panelVisible {
		if rect, ok := s.backend.PanelRect(); ok && rect.Valid() {
			s.panelRect = rect
		}
		s.saveWindowSize(s.panelRect)
		s.savePanelPosition(s.panelRect)
	}
	s.unregisterOwner()
	s.releaseInstanceLock()
	s.backend.Quit()
}

func (s *Shell) lockFile() string { return filepath.Join(s.dataDir, "native-shell.pid") }

// processPathBackend 平台层可选能力：查询进程可执行文件路径，用来确认锁文件里的 PID 没被系统复用。
type processPathBackend interface {
	ProcessPath(pid int) string
}

func selfExecutablePath() string {
	exe, err := os.Executable()
	if err != nil {
		return ""
	}
	if resolved, resolveErr := filepath.EvalSymlinks(exe); resolveErr == nil {
		exe = resolved
	}
	return filepath.Clean(exe)
}

// parseLockData 解析锁文件：首行 PID，可选第二行进程可执行路径（兼容只有 PID 的旧格式）。
func parseLockData(data string) (int, string) {
	lines := strings.SplitN(strings.TrimSpace(data), "\n", 2)
	pid, err := strconv.Atoi(strings.TrimSpace(lines[0]))
	if err != nil || pid <= 0 {
		return 0, ""
	}
	lockedPath := ""
	if len(lines) > 1 {
		lockedPath = strings.TrimSpace(lines[1])
	}
	return pid, lockedPath
}

// lockOwnerRecycled 判断锁文件记录的 PID 是否已被系统复用给其他可执行文件；查不到时保守当作仍是原进程。
func lockOwnerRecycled(backend Backend, pid int, lockedPath string) bool {
	if lockedPath == "" {
		return false
	}
	provider, ok := backend.(processPathBackend)
	if !ok {
		return false
	}
	actual := strings.TrimSpace(provider.ProcessPath(pid))
	if actual == "" {
		return false
	}
	return filepath.Clean(actual) != filepath.Clean(lockedPath)
}

// AcquireInstanceLock 同一产品已有原生壳在运行时退出本次启动，避免重复托盘与机器人。
func (s *Shell) AcquireInstanceLock() bool {
	exe := selfExecutablePath()
	if data, err := os.ReadFile(s.lockFile()); err == nil {
		pid, lockedPath := parseLockData(string(data))
		if pid > 0 && pid != os.Getpid() && s.backend.ProcessAlive(pid) && !lockOwnerRecycled(s.backend, pid, lockedPath) {
			return false
		}
	}
	content := strconv.Itoa(os.Getpid())
	if exe != "" {
		content += "\n" + exe
	}
	_ = os.WriteFile(s.lockFile(), []byte(content+"\n"), 0o600)
	return true
}

func (s *Shell) releaseInstanceLock() {
	data, err := os.ReadFile(s.lockFile())
	if err != nil {
		return
	}
	pid, _ := parseLockData(string(data))
	if pid == os.Getpid() {
		_ = os.Remove(s.lockFile())
	}
}

// HostBinPath 返回配置的宿主可执行文件（workbuddy-target.json 的 binary 或启动参数），供平台层识别宿主。
func (s *Shell) HostBinPath() string {
	if s.hostBin != "" {
		return s.hostBin
	}
	data, err := os.ReadFile(filepath.Join(s.dataDir, "workbuddy-target.json"))
	if err != nil {
		return ""
	}
	var target struct {
		Binary string `json:"binary"`
	}
	if json.Unmarshal(data, &target) != nil {
		return ""
	}
	return strings.TrimSpace(target.Binary)
}
