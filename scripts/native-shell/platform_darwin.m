// macOS 原生窗口壳实现：AppKit 双窗口（面板 + 悬浮机器人透明小窗）、WKWebView 页面桥接、
// 菜单栏托盘、宿主前台识别与窗口跟随、原生拖动/缩放（页面指针事件驱动）。
#import <Cocoa/Cocoa.h>
#import <WebKit/WebKit.h>
#import <ApplicationServices/ApplicationServices.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <signal.h>
#include <errno.h>
#include <math.h>
#include <dispatch/dispatch.h>
#include <libproc.h>
#include "_cgo_export.h"

extern void platform_eval(int which, const char* js);

@class WddShell;

@interface WddPanelWindow : NSWindow
@end
@implementation WddPanelWindow
- (BOOL)canBecomeKeyWindow { return YES; }
- (BOOL)canBecomeMainWindow { return YES; }
@end

@interface WddRobotPanel : NSPanel
@end
@implementation WddRobotPanel
- (BOOL)canBecomeKeyWindow { return NO; }
- (BOOL)canBecomeMainWindow { return NO; }
@end

@interface WddWebView : WKWebView
@end
@implementation WddWebView
- (BOOL)acceptsFirstMouse:(NSEvent *)event { return YES; }
@end

typedef struct { double x, y, w, h; } WddRectTL;

static CGFloat primaryScreenHeight(void) {
  NSScreen *first = [NSScreen screens].firstObject;
  return first ? first.frame.size.height : 0.0;
}

static WddRectTL cocoaToTop(NSRect cocoa) {
  CGFloat h = primaryScreenHeight();
  WddRectTL r;
  r.x = cocoa.origin.x;
  r.y = h - (cocoa.origin.y + cocoa.size.height);
  r.w = cocoa.size.width;
  r.h = cocoa.size.height;
  return r;
}

static NSRect topToCocoa(WddRectTL top) {
  CGFloat h = primaryScreenHeight();
  return NSMakeRect(top.x, h - (top.y + top.h), top.w, top.h);
}

// 原生壳内嵌页面的本机服务端口：导航白名单与脚本消息来源校验都以它为基准。
static NSInteger g_allowedPort = 0;

static BOOL wddAllowedPageURL(NSURL *url) {
  if (!url) return NO;
  NSString *scheme = url.scheme.lowercaseString;
  if ([scheme isEqualToString:@"about"] && [url.absoluteString.lowercaseString isEqualToString:@"about:blank"]) return YES;
  if (![scheme isEqualToString:@"http"]) return NO;
  if (g_allowedPort <= 0) return NO;
  NSString *host = url.host.lowercaseString;
  if (![host isEqualToString:@"127.0.0.1"] && ![host isEqualToString:@"localhost"]) return NO;
  return url.port.integerValue == g_allowedPort;
}

static BOOL wddAllowedExternalURL(NSURL *url) {
  if (!url) return NO;
  NSString *scheme = url.scheme.lowercaseString;
  return [scheme isEqualToString:@"http"] || [scheme isEqualToString:@"https"];
}

static NSString *profileDefaultHostBin(NSString *profile) {
  NSDictionary *map = @{
    @"workbuddy-cn": @"/Applications/WorkBuddy.app/Contents/MacOS/Electron",
    @"workbuddy-ai": @"/Applications/WorkBuddy AI.app/Contents/MacOS/Electron",
    @"codebuddy-cn": @"/Applications/CodeBuddy CN.app/Contents/MacOS/Electron",
    @"codebuddy-intl": @"/Applications/CodeBuddy.app/Contents/MacOS/Electron",
  };
  NSString *value = map[profile];
  return value ? value : @"";
}

@interface WddShell : NSObject <NSApplicationDelegate, NSWindowDelegate, WKScriptMessageHandler, WKUIDelegate, WKNavigationDelegate, NSMenuDelegate>
@property (nonatomic, retain) WddPanelWindow *panelWindow;
@property (nonatomic, retain) WddRobotPanel *robotWindow;
@property (nonatomic, retain) WddWebView *panelWebView;
@property (nonatomic, retain) WddWebView *robotWebView;
@property (nonatomic, retain) NSStatusItem *statusItem;
@property (nonatomic, retain) NSTimer *tickTimer;
@property (nonatomic, retain) NSTimer *dragTimer;
@property (nonatomic, copy) NSString *profile;
@property (nonatomic, copy) NSString *appName;
@property (nonatomic, copy) NSString *hostBin;
@property (nonatomic, copy) NSString *iconPath;
@property (nonatomic, assign) BOOL trayMenuOpen;
@property (nonatomic, assign) BOOL quitting;
@property (nonatomic, assign) BOOL panelShown;
@property (nonatomic, assign) BOOL robotShown;
@property (nonatomic, assign) BOOL robotShouldFloat;
// 拖动状态：1 面板移动 2 面板缩放 3 机器人拖动
@property (nonatomic, assign) NSInteger dragMode;
@property (nonatomic, assign) NSPoint dragStartMouse;
@property (nonatomic, assign) WddRectTL dragStartRect;
@property (nonatomic, assign) int dragEdgeMask;
@end

@interface WddShell (Private)
- (void)startTimers;
- (void)beginDragMode:(NSInteger)mode edgeMask:(int)mask;
- (void)dragTick;
- (void)stopAll;
- (void)onMenuOpen:(id)sender;
- (void)onMenuQuit:(id)sender;
@end

static WddShell *gShell = nil;

static NSString *hostBinForProfile(NSString *profile) {
  if (gShell && [profile isEqualToString:gShell.profile] && gShell.hostBin.length > 0) {
    return gShell.hostBin;
  }
  return profileDefaultHostBin(profile);
}

static BOOL appMatchesHost(NSRunningApplication *app, NSString *profile) {
  if (!app || [app isTerminated]) return NO;
  NSString *hostBin = hostBinForProfile(profile);
  if (hostBin.length == 0) return NO;
  NSString *exe = app.executableURL.path;
  if (exe.length > 0 && [exe isEqualToString:hostBin]) return YES;
  NSString *bundle = app.bundleURL.path;
  NSRange appRange = [hostBin rangeOfString:@".app/"];
  if (bundle.length > 0 && appRange.location != NSNotFound) {
    NSString *prefix = [hostBin substringToIndex:appRange.location + 4];
    if ([bundle isEqualToString:prefix]) return YES;
  }
  return NO;
}

static NSArray<NSRunningApplication *> *hostApplications(NSString *profile) {
  NSMutableArray<NSRunningApplication *> *result = [NSMutableArray array];
  for (NSRunningApplication *app in [[NSWorkspace sharedWorkspace] runningApplications]) {
    if (appMatchesHost(app, profile)) [result addObject:app];
  }
  return result;
}

static void showWindowTracked(WddShell *shell, BOOL panel, BOOL show) {
  if (panel) {
    if (show == shell.panelShown) return;
    shell.panelShown = show;
    if (show) {
      [shell.panelWindow orderFrontRegardless];
    } else {
      [shell.panelWindow orderOut:nil];
    }
  } else {
    if (show == shell.robotShown) return;
    shell.robotShown = show;
    if (show) {
      [shell.robotWindow orderFrontRegardless];
    } else {
      [shell.robotWindow orderOut:nil];
    }
  }
}

@implementation WddShell

- (instancetype)initWithProfile:(NSString *)profile
                        appName:(NSString *)appName
                      panelURL:(NSString *)panelURL
                      robotURL:(NSString *)robotURL
                       panelJS:(NSString *)panelJS
                       robotJS:(NSString *)robotJS
                        hostBin:(NSString *)hostBin
                       iconPath:(NSString *)iconPath {
  self = [super init];
  if (!self) return nil;
  self.profile = profile;
  self.appName = appName;
  self.hostBin = hostBin;
  self.iconPath = iconPath;

  [NSApp setActivationPolicy:NSApplicationActivationPolicyAccessory];

  // 面板窗口：无边框可缩放，透明背景由页面绘制圆角卡片与自绘标题栏。
  WddRectTL panelTL = {200, 120, 720, 600};
  WddPanelWindow *panel = [[WddPanelWindow alloc] initWithContentRect:topToCocoa(panelTL)
                                                            styleMask:(NSWindowStyleMaskBorderless | NSWindowStyleMaskResizable)
                                                              backing:NSBackingStoreBuffered
                                                                defer:NO];
  panel.opaque = NO;
  panel.backgroundColor = [NSColor clearColor];
  panel.hasShadow = NO;
  panel.releasedWhenClosed = NO;
  panel.level = NSNormalWindowLevel;
  panel.hidesOnDeactivate = NO;
  panel.collectionBehavior = NSWindowCollectionBehaviorCanJoinAllSpaces | NSWindowCollectionBehaviorFullScreenAuxiliary;
  panel.minSize = NSMakeSize(520, 460);
  panel.title = appName;
  panel.delegate = self;
  self.panelWindow = panel;

  WKWebViewConfiguration *panelCfg = [[WKWebViewConfiguration alloc] init];
  WKUserContentController *panelUcc = [[WKUserContentController alloc] init];
  [panelUcc addScriptMessageHandler:self name:@"wdd"];
  [panelUcc addUserScript:[[WKUserScript alloc] initWithSource:panelJS injectionTime:WKUserScriptInjectionTimeAtDocumentStart forMainFrameOnly:YES]];
  panelCfg.userContentController = panelUcc;
  WddWebView *panelView = [[WddWebView alloc] initWithFrame:panel.contentView.bounds configuration:panelCfg];
  panelView.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
  @try { [panelView setValue:@NO forKey:@"drawsBackground"]; } @catch (NSException *e) {}
  panelView.UIDelegate = self;
  panelView.navigationDelegate = self;
  panel.contentView = panelView;
  self.panelWebView = panelView;
  [panelView loadRequest:[NSURLRequest requestWithURL:[NSURL URLWithString:panelURL]]];

  // 悬浮机器人小窗：非激活面板，透明无边框、置顶悬浮、不进 Dock 与 Cmd+Tab。
  WddRectTL robotTL = {100, 100, 57, 57};
  WddRobotPanel *robot = [[WddRobotPanel alloc] initWithContentRect:topToCocoa(robotTL)
                                                          styleMask:(NSWindowStyleMaskBorderless | NSWindowStyleMaskNonactivatingPanel)
                                                            backing:NSBackingStoreBuffered
                                                              defer:NO];
  robot.opaque = NO;
  robot.backgroundColor = [NSColor clearColor];
  robot.hasShadow = NO;
  robot.releasedWhenClosed = NO;
  robot.level = NSFloatingWindowLevel;
  robot.hidesOnDeactivate = NO;
  robot.becomesKeyOnlyIfNeeded = YES;
  robot.floatingPanel = YES;
  robot.worksWhenModal = YES;
  robot.collectionBehavior = NSWindowCollectionBehaviorCanJoinAllSpaces | NSWindowCollectionBehaviorFullScreenAuxiliary | NSWindowCollectionBehaviorStationary | NSWindowCollectionBehaviorIgnoresCycle;
  robot.title = appName;
  self.robotWindow = robot;

  WKWebViewConfiguration *robotCfg = [[WKWebViewConfiguration alloc] init];
  WKUserContentController *robotUcc = [[WKUserContentController alloc] init];
  [robotUcc addScriptMessageHandler:self name:@"wdd"];
  [robotUcc addUserScript:[[WKUserScript alloc] initWithSource:robotJS injectionTime:WKUserScriptInjectionTimeAtDocumentStart forMainFrameOnly:YES]];
  robotCfg.userContentController = robotUcc;
  WddWebView *robotView = [[WddWebView alloc] initWithFrame:robot.contentView.bounds configuration:robotCfg];
  robotView.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
  @try { [robotView setValue:@NO forKey:@"drawsBackground"]; } @catch (NSException *e) {}
  robotView.navigationDelegate = self;
  robot.contentView = robotView;
  self.robotWebView = robotView;
  [robotView loadRequest:[NSURLRequest requestWithURL:[NSURL URLWithString:robotURL]]];

  // 菜单栏托盘
  self.statusItem = [[NSStatusBar systemStatusBar] statusItemWithLength:NSVariableStatusItemLength];
  NSString *shortTitle = appName.length > 12 ? [appName substringToIndex:12] : appName;
  self.statusItem.button.title = shortTitle.length > 0 ? shortTitle : @"WorkDaddy";
  self.statusItem.button.font = [NSFont systemFontOfSize:12];
  NSMenu *menu = [[NSMenu alloc] init];
  menu.delegate = self;
  NSMenuItem *openItem = [[NSMenuItem alloc] initWithTitle:@"打开面板" action:@selector(onMenuOpen:) keyEquivalent:@""];
  openItem.target = self;
  [menu addItem:openItem];
  [menu addItem:[NSMenuItem separatorItem]];
  NSMenuItem *quitItem = [[NSMenuItem alloc] initWithTitle:@"退出" action:@selector(onMenuQuit:) keyEquivalent:@""];
  quitItem.target = self;
  [menu addItem:quitItem];
  self.statusItem.menu = menu;

  return self;
}

- (void)startTimers {
  NSTimer *tick = [NSTimer timerWithTimeInterval:0.1 repeats:YES block:^(NSTimer *timer) {
    @autoreleasepool {
      if (self.quitting) return;
      goShellTick();
    }
  }];
  self.tickTimer = tick;
  [[NSRunLoop mainRunLoop] addTimer:tick forMode:NSRunLoopCommonModes];
}

- (void)onMenuOpen:(id)sender { goShellTrayOpen(); }
- (void)onMenuQuit:(id)sender { goShellTrayQuit(); }
- (void)menuWillOpen:(NSMenu *)menu { self.trayMenuOpen = YES; }
- (void)menuDidClose:(NSMenu *)menu { self.trayMenuOpen = NO; }

- (BOOL)windowShouldClose:(NSWindow *)sender {
  goShellCloseRequest();
  return NO;
}

// 页面桥接：面板页（0）与机器人页（1）共用消息名 wdd；只接受来自本机面板页面的消息。
- (void)userContentController:(WKUserContentController *)userContentController didReceiveScriptMessage:(WKScriptMessage *)message {
  if (![message.name isEqualToString:@"wdd"]) return;
  if (!wddAllowedPageURL(message.frameInfo.request.URL)) return;
  NSString *body = [message.body isKindOfClass:[NSString class]] ? (NSString *)message.body : @"";
  int which = (message.webView == self.panelWebView) ? 0 : 1;
  goShellMessage(which, (char *)[body UTF8String]);
}

// 主框架只允许本机面板服务；外部链接交给系统默认浏览器（仅 http/https），不加载进窗口。
- (void)webView:(WKWebView *)webView decidePolicyForNavigationAction:(WKNavigationAction *)navigationAction decisionHandler:(void (^)(WKNavigationActionPolicy))decisionHandler {
  (void)webView;
  NSURL *url = navigationAction.request.URL;
  if (wddAllowedPageURL(url)) {
    decisionHandler(WKNavigationActionPolicyAllow);
    return;
  }
  if (wddAllowedExternalURL(url)) {
    [[NSWorkspace sharedWorkspace] openURL:url];
  }
  decisionHandler(WKNavigationActionPolicyCancel);
}

// 页面里的外部链接（问题反馈、官网）用系统默认浏览器打开，不在窗口内新开空白页；仅允许 http/https。
- (WKWebView *)webView:(WKWebView *)webView createWebViewWithConfiguration:(WKWebViewConfiguration *)configuration forNavigationAction:(WKNavigationAction *)navigationAction windowFeatures:(WKWindowFeatures *)windowFeatures {
  (void)webView; (void)configuration; (void)windowFeatures;
  NSURL *url = navigationAction.request.URL;
  if (wddAllowedExternalURL(url)) [[NSWorkspace sharedWorkspace] openURL:url];
  return nil;
}

// ---------------- 原生拖动与缩放 (页面指针事件驱动，主线程定时采样鼠标) ----------------
- (void)beginDragMode:(NSInteger)mode edgeMask:(int)mask {
  [self.dragTimer invalidate];
  self.dragTimer = nil;
  self.dragMode = mode;
  self.dragEdgeMask = mask;
  self.dragStartMouse = [NSEvent mouseLocation];
  NSWindow *w = mode == 3 ? self.robotWindow : self.panelWindow;
  self.dragStartRect = cocoaToTop(w.frame);
  NSTimer *timer = [NSTimer timerWithTimeInterval:1.0 / 120.0 repeats:YES block:^(NSTimer *t) {
    @autoreleasepool {
      [self dragTick];
    }
  }];
  self.dragTimer = timer;
  [[NSRunLoop mainRunLoop] addTimer:timer forMode:NSRunLoopCommonModes];
}

- (void)dragTick {
  if (self.dragMode == 0) {
    [self.dragTimer invalidate];
    self.dragTimer = nil;
    return;
  }
  NSPoint mouse = [NSEvent mouseLocation];
  BOOL down = ([NSEvent pressedMouseButtons] & 1) != 0;
  double dx = mouse.x - self.dragStartMouse.x;
  double dyTop = -(mouse.y - self.dragStartMouse.y);
  NSWindow *w = self.dragMode == 3 ? self.robotWindow : self.panelWindow;
  if (self.dragMode == 1 || self.dragMode == 3) {
    WddRectTL rect = self.dragStartRect;
    rect.x += dx;
    rect.y += dyTop;
    [w setFrame:topToCocoa(rect) display:YES];
  } else if (self.dragMode == 2) {
    WddRectTL rect = self.dragStartRect;
    int mask = self.dragEdgeMask;
    if (mask & 1) { rect.x += dx; rect.w -= dx; }
    if (mask & 2) { rect.w += dx; }
    if (mask & 4) { rect.y += dyTop; rect.h -= dyTop; }
    if (mask & 8) { rect.h += dyTop; }
    const double minW = 520.0, minH = 460.0;
    if (rect.w < minW) {
      if (mask & 1) rect.x = self.dragStartRect.x + self.dragStartRect.w - minW;
      rect.w = minW;
    }
    if (rect.h < minH) {
      if (mask & 4) rect.y = self.dragStartRect.y + self.dragStartRect.h - minH;
      rect.h = minH;
    }
    [w setFrame:topToCocoa(rect) display:YES];
  }
  if (!down) {
    [self.dragTimer invalidate];
    self.dragTimer = nil;
    NSInteger mode = self.dragMode;
    self.dragMode = 0;
    if (mode == 3) {
      WddRectTL finalRect = cocoaToTop(w.frame);
      int moved = (fabs(finalRect.x - self.dragStartRect.x) > 2.0 || fabs(finalRect.y - self.dragStartRect.y) > 2.0) ? 1 : 0;
      if (!moved) {
        [w setFrame:topToCocoa(self.dragStartRect) display:YES];
      }
      goShellRobotDragEnd((int)llround(finalRect.x), (int)llround(finalRect.y), moved);
    }
  }
}

- (void)stopAll {
  [self.tickTimer invalidate];
  self.tickTimer = nil;
  [self.dragTimer invalidate];
  self.dragTimer = nil;
  [self.panelWindow orderOut:nil];
  [self.robotWindow orderOut:nil];
  self.panelShown = NO;
  self.robotShown = NO;
  if (self.statusItem) {
    [[NSStatusBar systemStatusBar] removeStatusItem:self.statusItem];
    self.statusItem = nil;
  }
}

@end

// ---------------- Go 侧调用的 C 接口 ----------------

int platform_main(const char* profile, const char* appName, const char* panelURL, const char* robotURL,
                  const char* panelJS, const char* robotJS, const char* hostBin, const char* iconPath) {
  @autoreleasepool {
    [NSApplication sharedApplication];
    NSString *nsProfile = [NSString stringWithUTF8String:profile ? profile : ""];
    NSString *nsAppName = [NSString stringWithUTF8String:appName ? appName : "WorkDaddy"];
    NSString *nsPanelURL = [NSString stringWithUTF8String:panelURL ? panelURL : ""];
    NSString *nsRobotURL = [NSString stringWithUTF8String:robotURL ? robotURL : ""];
    NSString *nsPanelJS = [NSString stringWithUTF8String:panelJS ? panelJS : ""];
    NSString *nsRobotJS = [NSString stringWithUTF8String:robotJS ? robotJS : ""];
    NSString *nsHostBin = [NSString stringWithUTF8String:hostBin ? hostBin : ""];
    NSString *nsIconPath = [NSString stringWithUTF8String:iconPath ? iconPath : ""];
    NSURL *panelURLObject = [NSURL URLWithString:nsPanelURL];
    NSNumber *panelPort = panelURLObject.port;
    g_allowedPort = panelPort ? panelPort.integerValue : 0;
    gShell = [[WddShell alloc] initWithProfile:nsProfile appName:nsAppName panelURL:nsPanelURL robotURL:nsRobotURL
                                       panelJS:nsPanelJS robotJS:nsRobotJS hostBin:nsHostBin iconPath:nsIconPath];
    if (!gShell) return 1;
    // 菜单栏快捷键：无 Dock 图标的后台应用也要支持输入框的复制粘贴与全选。
    NSMenu *mainMenu = [[NSMenu alloc] init];
    NSMenuItem *appMenuItem = [[NSMenuItem alloc] init];
    [mainMenu addItem:appMenuItem];
    NSMenu *appMenu = [[NSMenu alloc] initWithTitle:nsAppName];
    NSMenuItem *quitMenuItem = [[NSMenuItem alloc] initWithTitle:@"退出" action:@selector(onMenuQuit:) keyEquivalent:@"q"];
    quitMenuItem.target = gShell;
    [appMenu addItem:quitMenuItem];
    [appMenuItem setSubmenu:appMenu];
    NSMenuItem *editMenuItem = [[NSMenuItem alloc] init];
    [mainMenu addItem:editMenuItem];
    NSMenu *editMenu = [[NSMenu alloc] initWithTitle:@"编辑"];
    [editMenu addItem:[[NSMenuItem alloc] initWithTitle:@"撤销" action:@selector(undo:) keyEquivalent:@"z"]];
    [editMenu addItem:[NSMenuItem separatorItem]];
    [editMenu addItem:[[NSMenuItem alloc] initWithTitle:@"剪切" action:@selector(cut:) keyEquivalent:@"x"]];
    [editMenu addItem:[[NSMenuItem alloc] initWithTitle:@"拷贝" action:@selector(copy:) keyEquivalent:@"c"]];
    [editMenu addItem:[[NSMenuItem alloc] initWithTitle:@"粘贴" action:@selector(paste:) keyEquivalent:@"v"]];
    [editMenu addItem:[[NSMenuItem alloc] initWithTitle:@"全选" action:@selector(selectAll:) keyEquivalent:@"a"]];
    [editMenuItem setSubmenu:editMenu];
    [NSApp setMainMenu:mainMenu];
    [gShell startTimers];
    // 等事件循环真正启动后再初始化窗口状态与页面交互。
    dispatch_async(dispatch_get_main_queue(), ^{
      @autoreleasepool {
        goShellReady();
      }
    });
    [NSApp run];
    [gShell stopAll];
    gShell = nil;
    return 0;
  }
}

void platform_set_panel_rect(int x, int y, int w, int h) {
  WddShell *shell = gShell;
  if (!shell) return;
  WddRectTL rect = {x, y, w, h};
  [shell.panelWindow setFrame:topToCocoa(rect) display:YES];
}

void platform_show_panel(int show) {
  WddShell *shell = gShell;
  if (!shell) return;
  showWindowTracked(shell, YES, show != 0);
}

void platform_panel_topmost(int top) {
  WddShell *shell = gShell;
  if (!shell) return;
  shell.panelWindow.level = top ? NSFloatingWindowLevel : NSNormalWindowLevel;
  if (shell.panelShown) [shell.panelWindow orderFrontRegardless];
}

void platform_focus_panel(void) {
  WddShell *shell = gShell;
  if (!shell) return;
  [NSApp activateIgnoringOtherApps:YES];
  [shell.panelWindow makeKeyAndOrderFront:nil];
  shell.panelShown = YES;
}

void platform_set_robot_rect(int x, int y, int w, int h) {
  WddShell *shell = gShell;
  if (!shell) return;
  if (w < 1) w = 1;
  if (h < 1) h = 1;
  WddRectTL rect = {x, y, w, h};
  [shell.robotWindow setFrame:topToCocoa(rect) display:YES];
}

void platform_show_robot(int show) {
  WddShell *shell = gShell;
  if (!shell) return;
  showWindowTracked(shell, NO, show != 0);
}

void platform_robot_topmost(int top) {
  WddShell *shell = gShell;
  if (!shell) return;
  shell.robotWindow.level = top ? (NSFloatingWindowLevel + 1) : NSNormalWindowLevel;
  if (shell.robotShown) [shell.robotWindow orderFrontRegardless];
}

void platform_begin_panel_drag(void) {
  WddShell *shell = gShell;
  if (!shell) return;
  [shell beginDragMode:1 edgeMask:0];
}

void platform_begin_panel_resize(const char* edge) {
  WddShell *shell = gShell;
  if (!shell || !edge) return;
  NSString *name = [NSString stringWithUTF8String:edge];
  int mask = 0;
  if ([name containsString:@"left"]) mask |= 1;
  if ([name containsString:@"right"]) mask |= 2;
  if ([name containsString:@"top"]) mask |= 4;
  if ([name containsString:@"bottom"]) mask |= 8;
  if (mask == 0) return;
  [shell beginDragMode:2 edgeMask:mask];
}

void platform_begin_robot_drag(void) {
  WddShell *shell = gShell;
  if (!shell) return;
  [shell beginDragMode:3 edgeMask:0];
}

void platform_activate_host(const char* profile) {
  if (!profile) return;
  NSString *nsProfile = [NSString stringWithUTF8String:profile];
  for (NSRunningApplication *app in hostApplications(nsProfile)) {
    if ([app isHidden]) [app unhide];
    [app activateWithOptions:NSApplicationActivateIgnoringOtherApps];
    break;
  }
}

int platform_host_foreground(const char* profile) {
  if (!profile) return 0;
  NSString *nsProfile = [NSString stringWithUTF8String:profile];
  NSRunningApplication *front = [NSWorkspace sharedWorkspace].frontmostApplication;
  return appMatchesHost(front, nsProfile) ? 1 : 0;
}

int platform_host_alive(const char* profile) {
  if (!profile) return 0;
  NSString *nsProfile = [NSString stringWithUTF8String:profile];
  return hostApplications(nsProfile).count > 0 ? 1 : 0;
}

int platform_host_window_rect(const char* profile, int* x, int* y, int* w, int* h) {
  if (!profile || !x || !y || !w || !h) return 0;
  NSString *nsProfile = [NSString stringWithUTF8String:profile];
  NSArray<NSRunningApplication *> *apps = hostApplications(nsProfile);
  if (apps.count == 0) return 0;
  NSMutableSet<NSNumber *> *pids = [NSMutableSet set];
  for (NSRunningApplication *app in apps) [pids addObject:@(app.processIdentifier)];
  CFArrayRef windows = CGWindowListCopyWindowInfo(kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements, kCGNullWindowID);
  if (!windows) return 0;
  NSArray *list = (NSArray *)windows;
  double bestArea = -1;
  CGRect best = CGRectZero;
  for (NSDictionary *dict in list) {
    NSNumber *owner = dict[(id)kCGWindowOwnerPID];
    if (!owner || ![pids containsObject:owner]) continue;
    NSNumber *layer = dict[(id)kCGWindowLayer];
    if (layer && layer.intValue != 0) continue;
    CGRect bounds = CGRectZero;
    NSDictionary *boundsDict = dict[(id)kCGWindowBounds];
    if (!boundsDict || !CGRectMakeWithDictionaryRepresentation((CFDictionaryRef)boundsDict, &bounds)) continue;
    if (bounds.size.width < 200 || bounds.size.height < 200) continue;
    double area = bounds.size.width * bounds.size.height;
    if (area > bestArea) {
      bestArea = area;
      best = bounds;
    }
  }
  CFRelease(windows);
  if (bestArea <= 0) return 0;
  *x = (int)llround(best.origin.x);
  *y = (int)llround(best.origin.y);
  *w = (int)llround(best.size.width);
  *h = (int)llround(best.size.height);
  return 1;
}

int platform_self_foreground(void) {
  if ([NSApp isActive]) return 1;
  NSRunningApplication *front = [NSWorkspace sharedWorkspace].frontmostApplication;
  return front && front.processIdentifier == getpid() ? 1 : 0;
}

int platform_foreground_pid(void) {
  NSRunningApplication *front = [NSWorkspace sharedWorkspace].frontmostApplication;
  return front ? (int)front.processIdentifier : 0;
}

int platform_process_alive(int pid) {
  if (pid <= 0) return 0;
  if (kill((pid_t)pid, 0) == 0) return 1;
  return errno == EPERM ? 1 : 0;
}

int platform_tray_menu_open(void) {
  WddShell *shell = gShell;
  return shell && shell.trayMenuOpen ? 1 : 0;
}

int platform_mouse_pos(int* x, int* y) {
  if (!x || !y) return 0;
  NSPoint m = [NSEvent mouseLocation];
  *x = (int)llround(m.x);
  *y = (int)llround(primaryScreenHeight() - m.y);
  return 1;
}

void platform_work_area_for(int rx, int ry, int rw, int rh, int* x, int* y, int* w, int* h) {
  if (!x || !y || !w || !h) return;
  WddRectTL target = {rx, ry, rw, rh};
  NSScreen *best = nil;
  double bestArea = -1;
  for (NSScreen *screen in [NSScreen screens]) {
    WddRectTL vf = cocoaToTop(screen.visibleFrame);
    double ix = fmax(vf.x, target.x);
    double iy = fmax(vf.y, target.y);
    double ax = fmin(vf.x + vf.w, target.x + target.w);
    double ay = fmin(vf.y + vf.h, target.y + target.h);
    double area = (ax > ix && ay > iy) ? (ax - ix) * (ay - iy) : 0.0;
    if (area > bestArea) {
      bestArea = area;
      best = screen;
    }
  }
  if (!best) best = [NSScreen mainScreen] ?: [NSScreen screens].firstObject;
  if (!best) {
    *x = 0; *y = 0; *w = 1440; *h = 900;
    return;
  }
  WddRectTL vf = cocoaToTop(best.visibleFrame);
  *x = (int)llround(vf.x);
  *y = (int)llround(vf.y);
  *w = (int)llround(vf.w);
  *h = (int)llround(vf.h);
}

int platform_panel_rect(int* x, int* y, int* w, int* h) {
  WddShell *shell = gShell;
  if (!shell || !x || !y || !w || !h) return 0;
  WddRectTL rect = cocoaToTop(shell.panelWindow.frame);
  if (rect.w <= 0 || rect.h <= 0) return 0;
  *x = (int)llround(rect.x);
  *y = (int)llround(rect.y);
  *w = (int)llround(rect.w);
  *h = (int)llround(rect.h);
  return 1;
}

static void evalOnView(WKWebView *view, NSString *script) {
  if (!view || !script) return;
  if ([NSThread isMainThread]) {
    [view evaluateJavaScript:script completionHandler:nil];
  } else {
    dispatch_async(dispatch_get_main_queue(), ^{
      [view evaluateJavaScript:script completionHandler:nil];
    });
  }
}

void platform_eval(int which, const char* js) {
  if (!js) return;
  NSString *script = [NSString stringWithUTF8String:js];
  WKWebView *view = which == 0 ? gShell.panelWebView : gShell.robotWebView;
  evalOnView(view, script);
}

int platform_process_path(int pid, char* out, int size) {
  if (pid <= 0 || !out || size <= 1) return 0;
  int len = proc_pidpath((pid_t)pid, out, (uint32_t)(size - 1));
  if (len <= 0 || len >= size) return 0;
  out[len] = '\0';
  return len;
}

void platform_quit(void) {
  WddShell *shell = gShell;
  if (!shell) {
    exit(0);
    return;
  }
  if (shell.quitting) return;
  shell.quitting = YES;
  [NSApp stop:nil];
  NSEvent *event = [NSEvent otherEventWithType:NSEventTypeApplicationDefined
                                     location:NSZeroPoint
                                modifierFlags:0
                                    timestamp:0
                                 windowNumber:0
                                      context:nil
                                      subtype:0
                                        data1:0
                                        data2:0];
  [NSApp postEvent:event atStart:YES];
}
