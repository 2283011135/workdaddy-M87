// Linux 原生窗口壳实现：GTK3 + WebKit2GTK 双窗口（面板 + 悬浮机器人透明小窗）、
// 页面桥接、托盘、X11 宿主前台识别与窗口跟随、原生拖动/缩放（页面指针事件驱动）。
// Wayland 下客户端无法定位别家窗口，宿主识别与窗口定位降级为尽力而为，X11 完整支持。
#include <gtk/gtk.h>
#include <webkit2/webkit2.h>
#include <jsc/jsc.h>
#include <gdk/gdk.h>
#ifdef GDK_WINDOWING_X11
#include <gdk/gdkx.h>
#include <X11/Xlib.h>
#include <X11/Xatom.h>
#endif
#include <math.h>
#include <stdlib.h>
#include <string.h>
#include <stdio.h>
#include <unistd.h>
#include <signal.h>
#include <errno.h>
#include <dirent.h>
#include <ctype.h>
#include <limits.h>
#include "_cgo_export.h"

extern void platform_eval(int which, const char* js);

static GtkWidget *g_panel = NULL;
static GtkWidget *g_robot = NULL;
static WebKitWebView *g_panel_view = NULL;
static WebKitWebView *g_robot_view = NULL;
static GtkStatusIcon *g_tray = NULL;
static GtkWidget *g_tray_menu = NULL;
static gboolean g_tray_menu_open = FALSE;
static gboolean g_panel_shown = FALSE;
static gboolean g_robot_shown = FALSE;
static gboolean g_panel_top = FALSE;
static gboolean g_robot_top = FALSE;
static gboolean g_quitting = FALSE;
static char g_profile[128] = "workbuddy-cn";
static char g_host_bin[PATH_MAX] = "";
// 原生壳内嵌页面的本机服务端口：导航白名单与脚本消息来源校验都以它为基准。
static int g_allowed_port = 0;

static int g_panel_x = 200, g_panel_y = 120, g_panel_w = 720, g_panel_h = 600;
static int g_robot_x = 100, g_robot_y = 100, g_robot_w = 57, g_robot_h = 57;
static gboolean g_robot_has_pos = FALSE;

// 拖动状态：0 无，1 面板移动，2 面板缩放，3 机器人拖动
static int g_drag_mode = 0;
static int g_drag_edge_mask = 0;
static gboolean g_drag_native = FALSE; // Wayland 交给合成器拖动
static int g_drag_start_mouse_x = 0, g_drag_start_mouse_y = 0;
static int g_drag_start_x = 0, g_drag_start_y = 0, g_drag_start_w = 0, g_drag_start_h = 0;
static guint g_drag_timer = 0;
static gboolean g_robot_drag_moved = FALSE;

// ---------------- 基础工具 ----------------

static int wdd_url_port(const char *url) {
  if (!url) return 0;
  const char *scheme = strstr(url, "://");
  if (!scheme) return 0;
  const char *host = scheme + 3;
  const char *end = host;
  while (*end && *end != '/' && *end != '?' && *end != '#') end++;
  const char *colon = NULL;
  for (const char *cursor = host; cursor < end; cursor++) {
    if (*cursor == ':') colon = cursor;
  }
  if (!colon) return 0;
  int port = 0;
  for (const char *cursor = colon + 1; cursor < end; cursor++) {
    if (*cursor < '0' || *cursor > '9') return 0;
    port = port * 10 + (*cursor - '0');
    if (port > 65535) return 0;
  }
  return port;
}

// 只允许本机面板服务的 http://127.0.0.1:<port> 与 http://localhost:<port>（另放行 about:blank）。
static gboolean wdd_navigation_allowed(const char *uri) {
  if (!uri || !*uri) return FALSE;
  if (strcmp(uri, "about:blank") == 0) return TRUE;
  if (g_allowed_port <= 0) return FALSE;
  if (strncmp(uri, "http://", 7) != 0) return FALSE;
  const char *rest = uri + 7;
  const char *end = rest;
  while (*end && *end != '/' && *end != '?' && *end != '#') end++;
  size_t len = (size_t)(end - rest);
  if (len == 0 || len >= 256) return FALSE;
  char authority[256];
  memcpy(authority, rest, len);
  authority[len] = '\0';
  char local[64], loopback[64];
  snprintf(local, sizeof(local), "127.0.0.1:%d", g_allowed_port);
  snprintf(loopback, sizeof(loopback), "localhost:%d", g_allowed_port);
  return strcmp(authority, local) == 0 || strcmp(authority, loopback) == 0;
}

static gboolean wdd_external_url_allowed(const char *uri) {
  if (!uri) return FALSE;
  return g_ascii_strncasecmp(uri, "http://", 7) == 0 || g_ascii_strncasecmp(uri, "https://", 8) == 0;
}

static gboolean is_x11_display(void) {
#ifdef GDK_WINDOWING_X11
  GdkDisplay *display = gdk_display_get_default();
  return display && GDK_IS_X11_DISPLAY(display);
#else
  return FALSE;
#endif
}

static GdkDevice *get_pointer_device(void) {
  GdkSeat *seat = gdk_display_get_default_seat(gdk_display_get_default());
  return seat ? gdk_seat_get_pointer(seat) : NULL;
}

static gboolean get_pointer_pos(int *x, int *y) {
  GdkDevice *ptr = get_pointer_device();
  if (!ptr) return FALSE;
  gint px = 0, py = 0;
  gdk_device_get_position(ptr, NULL, &px, &py);
  *x = px;
  *y = py;
  return TRUE;
}

static gboolean pointer_button_down(void) {
  GdkDevice *ptr = get_pointer_device();
  if (!ptr) return FALSE;
  GdkWindow *root = gdk_get_default_root_window();
  if (!root) return FALSE;
  GdkModifierType mask = 0;
  gdk_device_get_state(ptr, root, NULL, &mask);
  return (mask & GDK_BUTTON1_MASK) != 0;
}

static void apply_transparent_css(GtkWidget *win) {
  GtkCssProvider *css = gtk_css_provider_new();
  GError *error = NULL;
  gtk_css_provider_load_from_data(css, "window { background-color: rgba(0,0,0,0); }", -1, &error);
  if (error) g_error_free(error);
  gtk_style_context_add_provider(gtk_widget_get_style_context(win), GTK_STYLE_PROVIDER(css), GTK_STYLE_PROVIDER_PRIORITY_APPLICATION);
  g_object_unref(css);
}

static void enable_rgba(GtkWidget *win) {
  GdkScreen *screen = gtk_widget_get_screen(win);
  if (!screen) return;
  if (gdk_screen_is_composited(screen)) {
    GdkVisual *visual = gdk_screen_get_rgba_visual(screen);
    if (visual) gtk_widget_set_visual(win, visual);
  }
  gtk_widget_set_app_paintable(win, TRUE);
}

// ---------------- 宿主进程与窗口识别 ----------------

static gboolean host_bin_matches_profile(const char *exe, const char *profile, gboolean own_profile) {
  if (!exe || !*exe) return FALSE;
  const char *base = strrchr(exe, '/');
  base = base ? base + 1 : exe;
  if (own_profile && g_host_bin[0] && strcmp(exe, g_host_bin) == 0) return TRUE;
  char lower[PATH_MAX];
  size_t n = strlen(exe);
  if (n >= sizeof(lower)) n = sizeof(lower) - 1;
  for (size_t i = 0; i < n; i++) lower[i] = (char)tolower((unsigned char)exe[i]);
  lower[n] = '\0';
  if (strstr(lower, "workbuddy") || strstr(lower, "work-buddy") || strstr(lower, "work buddy")) {
    gboolean has_ai = strstr(lower, "workbuddy ai") != NULL || strstr(lower, "workbuddy-ai") != NULL || strstr(lower, "workbuddyai") != NULL || strstr(lower, "workbuddy_ai") != NULL;
    if (strcmp(profile, "workbuddy-ai") == 0) return has_ai || strstr(base, "ai") != NULL;
    return !has_ai;
  }
  if (strstr(lower, "codebuddy") || strstr(lower, "code-buddy")) {
    return strncmp(profile, "codebuddy", 9) == 0;
  }
  return FALSE;
}

static int read_proc_exe(int pid, char *out, size_t size) {
  char link_path[64];
  snprintf(link_path, sizeof(link_path), "/proc/%d/exe", pid);
  ssize_t len = readlink(link_path, out, size - 1);
  if (len > 0) {
    out[len] = '\0';
    return 1;
  }
  snprintf(link_path, sizeof(link_path), "/proc/%d/cmdline", pid);
  FILE *file = fopen(link_path, "rb");
  if (!file) return 0;
  size_t got = fread(out, 1, size - 1, file);
  fclose(file);
  if (got == 0) return 0;
  out[got] = '\0';
  return 1;
}

// 宿主进程缓存：每个 tick 会多次询问宿主状态，缓存 300ms 避免反复扫 /proc。
#define MAX_HOST_PIDS 16
typedef struct {
  char profile[128];
  gint64 at_ms;
  pid_t pids[MAX_HOST_PIDS];
  int count;
} HostPidCache;
static HostPidCache g_host_cache = {{0}, 0, {0}, 0};

static int collect_host_pids(const char *profile, pid_t *out, int max) {
  gint64 now = g_get_monotonic_time() / 1000;
  if (g_host_cache.at_ms > 0 && strcmp(g_host_cache.profile, profile) == 0 && now - g_host_cache.at_ms < 300) {
    int count = g_host_cache.count < max ? g_host_cache.count : max;
    for (int i = 0; i < count; i++) out[i] = g_host_cache.pids[i];
    return count;
  }
  int count = 0;
  DIR *dir = opendir("/proc");
  if (!dir) return 0;
  gboolean own = strcmp(profile, g_profile) == 0;
  struct dirent *entry;
  while ((entry = readdir(dir)) != NULL) {
    if (!isdigit((unsigned char)entry->d_name[0])) continue;
    int pid = atoi(entry->d_name);
    if (pid <= 1 || pid == (int)getpid()) continue;
    char exe[PATH_MAX];
    if (!read_proc_exe(pid, exe, sizeof(exe))) continue;
    if (host_bin_matches_profile(exe, profile, own)) {
      if (count < max) out[count] = (pid_t)pid;
      count++;
    }
  }
  closedir(dir);
  if (count > max) count = max;
  strncpy(g_host_cache.profile, profile, sizeof(g_host_cache.profile) - 1);
  g_host_cache.profile[sizeof(g_host_cache.profile) - 1] = '\0';
  g_host_cache.at_ms = now;
  g_host_cache.count = count;
  for (int i = 0; i < count; i++) g_host_cache.pids[i] = out[i];
  return count;
}

static gboolean pid_in_list(pid_t pid, const pid_t *list, int count) {
  for (int i = 0; i < count; i++) {
    if (list[i] == pid) return TRUE;
  }
  return FALSE;
}

#ifdef GDK_WINDOWING_X11
static Display *x11_display(void) {
  GdkDisplay *display = gdk_display_get_default();
  if (!display || !GDK_IS_X11_DISPLAY(display)) return NULL;
  return GDK_DISPLAY_XDISPLAY(display);
}

static unsigned char *x11_get_property(Display *dpy, Window win, const char *name, Atom req_type, int *format_out, unsigned long *nitems_out) {
  Atom atom = XInternAtom(dpy, name, False);
  Atom actual_type = None;
  int actual_format = 0;
  unsigned long nitems = 0, bytes_after = 0;
  unsigned char *prop = NULL;
  if (XGetWindowProperty(dpy, win, atom, 0, 4096, False, req_type, &actual_type, &actual_format, &nitems, &bytes_after, &prop) != Success) return NULL;
  if (!prop) return NULL;
  if (format_out) *format_out = actual_format;
  if (nitems_out) *nitems_out = nitems;
  return prop;
}

static Window x11_active_window(Display *dpy) {
  unsigned long nitems = 0;
  unsigned char *prop = x11_get_property(dpy, DefaultRootWindow(dpy), "_NET_ACTIVE_WINDOW", AnyPropertyType, NULL, &nitems);
  if (!prop || nitems < 1) {
    if (prop) XFree(prop);
    return 0;
  }
  Window win = (Window)(*(unsigned long *)prop);
  XFree(prop);
  return win;
}

static pid_t x11_window_pid(Display *dpy, Window win) {
  if (!win) return 0;
  unsigned long nitems = 0;
  int format = 0;
  unsigned char *prop = x11_get_property(dpy, win, "_NET_WM_PID", XA_CARDINAL, &format, &nitems);
  if (!prop || nitems < 1 || format != 32) {
    if (prop) XFree(prop);
    return 0;
  }
  pid_t pid = (pid_t)(*(unsigned long *)prop);
  XFree(prop);
  return pid;
}

static Window *x11_client_windows(Display *dpy, unsigned long *count_out) {
  *count_out = 0;
  unsigned long nitems = 0;
  unsigned char *prop = x11_get_property(dpy, DefaultRootWindow(dpy), "_NET_CLIENT_LIST_STACKING", XA_WINDOW, NULL, &nitems);
  if (!prop) prop = x11_get_property(dpy, DefaultRootWindow(dpy), "_NET_CLIENT_LIST", XA_WINDOW, NULL, &nitems);
  if (!prop || nitems == 0) {
    if (prop) XFree(prop);
    return NULL;
  }
  Window *wins = (Window *)malloc(sizeof(Window) * nitems);
  if (!wins) {
    XFree(prop);
    return NULL;
  }
  for (unsigned long i = 0; i < nitems; i++) wins[i] = (Window)(((unsigned long *)prop)[i]);
  XFree(prop);
  *count_out = nitems;
  return wins;
}

static gboolean x11_window_rect(Display *dpy, Window win, int *x, int *y, int *w, int *h) {
  XWindowAttributes attr;
  if (!XGetWindowAttributes(dpy, win, &attr)) return FALSE;
  if (attr.map_state == IsUnmapped) return FALSE;
  int rx = 0, ry = 0;
  Window child = 0;
  if (!XTranslateCoordinates(dpy, win, DefaultRootWindow(dpy), 0, 0, &rx, &ry, &child)) return FALSE;
  *x = rx;
  *y = ry;
  *w = attr.width;
  *h = attr.height;
  return TRUE;
}
#endif

// x11_host_window_for 返回宿主主窗口的 X11 窗口 id 与矩形（矩形出参均可为 NULL），找不到返回 0。
static unsigned long x11_host_window_for(const char *profile, int *x, int *y, int *w, int *h) {
#ifdef GDK_WINDOWING_X11
  Display *dpy = x11_display();
  if (!dpy) return 0;
  pid_t pids[MAX_HOST_PIDS];
  int count = collect_host_pids(profile, pids, MAX_HOST_PIDS);
  if (count <= 0) return 0;
  unsigned long total = 0;
  Window *wins = x11_client_windows(dpy, &total);
  if (!wins) return 0;
  double best_area = -1;
  Window best = 0;
  int bx = 0, by = 0, bw = 0, bh = 0;
  for (unsigned long i = 0; i < total; i++) {
    pid_t pid = x11_window_pid(dpy, wins[i]);
    if (!pid || !pid_in_list(pid, pids, count)) continue;
    int wx = 0, wy = 0, ww = 0, wh = 0;
    if (!x11_window_rect(dpy, wins[i], &wx, &wy, &ww, &wh)) continue;
    if (ww < 200 || wh < 200) continue;
    double area = (double)ww * (double)wh;
    if (area > best_area) {
      best_area = area;
      best = wins[i];
      bx = wx; by = wy; bw = ww; bh = wh;
    }
  }
  free(wins);
  if (best_area <= 0 || !best) return 0;
  if (x) *x = bx;
  if (y) *y = by;
  if (w) *w = bw;
  if (h) *h = bh;
  return (unsigned long)best;
#else
  (void)profile; (void)x; (void)y; (void)w; (void)h;
  return 0;
#endif
}

static gboolean host_window_rect_for(const char *profile, int *x, int *y, int *w, int *h) {
  return x11_host_window_for(profile, x, y, w, h) != 0 ? TRUE : FALSE;
}

// ---------------- 页面桥接 ----------------

static void on_wdd_message(WebKitUserContentManager *manager, WebKitJavascriptResult *result, gpointer user_data) {
  (void)manager;
  if (!result || !user_data) return;
  WebKitWebView *view = WEBKIT_WEB_VIEW(user_data);
  int which = GPOINTER_TO_INT(g_object_get_data(G_OBJECT(view), "wdd-which"));
  const char *uri = webkit_web_view_get_uri(view);
  if (!wdd_navigation_allowed(uri)) return;
  JSCValue *value = webkit_javascript_result_get_js_value(result);
  if (!value) return;
  gchar *text = jsc_value_to_string(value);
  if (!text) return;
  goShellMessage(which, text);
  g_free(text);
}

// 主框架只允许本机面板服务；外部链接交给系统默认浏览器（仅 http/https），不加载进窗口。
static gboolean on_decide_policy(WebKitWebView *view, WebKitPolicyDecision *decision, WebKitPolicyDecisionType decision_type, gpointer data) {
  (void)view; (void)data;
  const char *uri = NULL;
  if (decision_type == WEBKIT_POLICY_DECISION_TYPE_NAVIGATION_ACTION) {
    WebKitNavigationAction *action = webkit_navigation_policy_decision_get_navigation_action(WEBKIT_NAVIGATION_POLICY_DECISION(decision));
    WebKitURIRequest *request = action ? webkit_navigation_action_get_request(action) : NULL;
    uri = request ? webkit_uri_request_get_uri(request) : NULL;
  } else if (decision_type == WEBKIT_POLICY_DECISION_TYPE_RESPONSE) {
    WebKitURIRequest *request = webkit_response_policy_decision_get_request(WEBKIT_RESPONSE_POLICY_DECISION(decision));
    uri = request ? webkit_uri_request_get_uri(request) : NULL;
  } else {
    return FALSE;
  }
  if (wdd_navigation_allowed(uri)) return FALSE;
  if (wdd_external_url_allowed(uri)) {
    GError *error = NULL;
    g_app_info_launch_default_for_uri(uri, NULL, &error);
    if (error) g_error_free(error);
  }
  webkit_policy_decision_ignore(decision);
  return TRUE;
}

static GtkWidget *on_webview_create(WebKitWebView *view, WebKitNavigationAction *action, gpointer data) {
  (void)view; (void)data;
  if (!action) return NULL;
  WebKitURIRequest *request = webkit_navigation_action_get_request(action);
  const char *uri = request ? webkit_uri_request_get_uri(request) : NULL;
  if (wdd_external_url_allowed(uri)) {
    GError *error = NULL;
    g_app_info_launch_default_for_uri(uri, NULL, &error);
    if (error) g_error_free(error);
  }
  return NULL;
}

static WebKitWebView *make_webview(int which, const char *url, const char *js) {
  WebKitUserContentManager *ucm = webkit_user_content_manager_new();
  webkit_user_content_manager_register_script_message_handler(ucm, "wdd");
  WebKitUserScript *script = webkit_user_script_new(js ? js : "", WEBKIT_USER_CONTENT_INJECT_TOP_FRAME, WEBKIT_USER_SCRIPT_INJECT_AT_DOCUMENT_START, NULL, NULL);
  webkit_user_content_manager_add_script(ucm, script);
  webkit_user_script_unref(script);
  GtkWidget *widget = webkit_web_view_new_with_user_content_manager(ucm);
  g_object_set_data(G_OBJECT(widget), "wdd-which", GINT_TO_POINTER(which));
  g_signal_connect(ucm, "script-message-received::wdd", G_CALLBACK(on_wdd_message), widget);
  g_object_unref(ucm);
  g_signal_connect(widget, "decide-policy", G_CALLBACK(on_decide_policy), NULL);
  GdkRGBA transparent = {0.0, 0.0, 0.0, 0.0};
  webkit_web_view_set_background_color(WEBKIT_WEB_VIEW(widget), &transparent);
  webkit_web_view_load_uri(WEBKIT_WEB_VIEW(widget), url ? url : "");
  return WEBKIT_WEB_VIEW(widget);
}

// ---------------- 窗口显示与层级 ----------------

static void set_panel_shown(gboolean show) {
  if (show == g_panel_shown) return;
  g_panel_shown = show;
  if (show) {
    if (g_panel_view) gtk_widget_show(GTK_WIDGET(g_panel_view));
    gtk_widget_show(g_panel);
    gtk_window_move(GTK_WINDOW(g_panel), g_panel_x, g_panel_y);
  } else {
    gtk_widget_hide(g_panel);
  }
}

static void set_robot_shown(gboolean show) {
  if (show == g_robot_shown) return;
  g_robot_shown = show;
  if (show) {
    if (g_robot_view) gtk_widget_show(GTK_WIDGET(g_robot_view));
    gtk_widget_show(g_robot);
    if (g_robot_has_pos) gtk_window_move(GTK_WINDOW(g_robot), g_robot_x, g_robot_y);
    gtk_window_set_keep_above(GTK_WINDOW(g_robot), g_robot_top ? TRUE : FALSE);
  } else {
    gtk_widget_hide(g_robot);
  }
}

static void apply_topmost(GtkWidget *win, gboolean *state, gboolean top, gboolean robot) {
  if (*state == top) {
    if (top && robot && gtk_widget_get_window(win)) gdk_window_raise(gtk_widget_get_window(win));
    return;
  }
  *state = top;
  gtk_window_set_keep_above(GTK_WINDOW(win), top ? TRUE : FALSE);
  if (top && gtk_widget_get_window(win)) gdk_window_raise(gtk_widget_get_window(win));
}

static gboolean on_delete_event(GtkWidget *widget, GdkEvent *event, gpointer data) {
  (void)widget; (void)event; (void)data;
  goShellCloseRequest();
  return TRUE;
}

static gboolean on_panel_configure(GtkWidget *widget, GdkEventConfigure *event, gpointer data) {
  (void)widget; (void)data;
  g_panel_x = event->x;
  g_panel_y = event->y;
  g_panel_w = event->width;
  g_panel_h = event->height;
  return FALSE;
}

static gboolean on_robot_configure(GtkWidget *widget, GdkEventConfigure *event, gpointer data) {
  (void)widget; (void)data;
  g_robot_x = event->x;
  g_robot_y = event->y;
  g_robot_w = event->width;
  g_robot_h = event->height;
  return FALSE;
}

// ---------------- 拖动与缩放 ----------------

static gboolean start_manual_drag(int mode, int edge_mask) {
  int mx = 0, my = 0;
  if (!get_pointer_pos(&mx, &my)) return FALSE;
  if (g_drag_timer) {
    g_source_remove(g_drag_timer);
    g_drag_timer = 0;
  }
  g_drag_mode = mode;
  g_drag_edge_mask = edge_mask;
  g_drag_native = FALSE;
  g_drag_start_mouse_x = mx;
  g_drag_start_mouse_y = my;
  g_robot_drag_moved = FALSE;
  if (mode == 1 || mode == 2) {
    g_drag_start_x = g_panel_x;
    g_drag_start_y = g_panel_y;
    g_drag_start_w = g_panel_w;
    g_drag_start_h = g_panel_h;
  } else if (mode == 3) {
    g_drag_start_x = g_robot_x;
    g_drag_start_y = g_robot_y;
    g_drag_start_w = g_robot_w;
    g_drag_start_h = g_robot_h;
  }
  return TRUE;
}

static gboolean on_drag_tick(gpointer data) {
  (void)data;
  if (g_drag_mode == 0) {
    g_drag_timer = 0;
    return G_SOURCE_REMOVE;
  }
  int mx = 0, my = 0;
  gboolean has_pos = get_pointer_pos(&mx, &my);
  gboolean down = pointer_button_down();
  if (has_pos) {
    int dx = mx - g_drag_start_mouse_x;
    int dy = my - g_drag_start_mouse_y;
    if (g_drag_mode == 1 && !g_drag_native) {
      gtk_window_move(GTK_WINDOW(g_panel), g_drag_start_x + dx, g_drag_start_y + dy);
    } else if (g_drag_mode == 2 && !g_drag_native) {
      int x = g_drag_start_x, y = g_drag_start_y, w = g_drag_start_w, h = g_drag_start_h;
      if (g_drag_edge_mask & 1) { x += dx; w -= dx; }
      if (g_drag_edge_mask & 2) { w += dx; }
      if (g_drag_edge_mask & 4) { y += dy; h -= dy; }
      if (g_drag_edge_mask & 8) { h += dy; }
      if (w < 520) { if (g_drag_edge_mask & 1) x = g_drag_start_x + g_drag_start_w - 520; w = 520; }
      if (h < 460) { if (g_drag_edge_mask & 4) y = g_drag_start_y + g_drag_start_h - 460; h = 460; }
      gtk_window_move(GTK_WINDOW(g_panel), x, y);
      gtk_window_resize(GTK_WINDOW(g_panel), w, h);
    } else if (g_drag_mode == 3) {
      if (!g_drag_native) {
        if (abs(dx) > 2 || abs(dy) > 2) g_robot_drag_moved = TRUE;
        gtk_window_move(GTK_WINDOW(g_robot), g_drag_start_x + dx, g_drag_start_y + dy);
      } else if (abs(g_robot_x - g_drag_start_x) > 2 || abs(g_robot_y - g_drag_start_y) > 2) {
        g_robot_drag_moved = TRUE;
      }
    }
  }
  if (!down) {
    g_drag_timer = 0;
    int mode = g_drag_mode;
    g_drag_mode = 0;
    if (mode == 3) {
      if (!g_robot_drag_moved) {
        gtk_window_move(GTK_WINDOW(g_robot), g_drag_start_x, g_drag_start_y);
        goShellRobotDragEnd(g_drag_start_x, g_drag_start_y, 0);
      } else if (!g_drag_native && has_pos) {
        int fx = g_drag_start_x + (mx - g_drag_start_mouse_x);
        int fy = g_drag_start_y + (my - g_drag_start_mouse_y);
        goShellRobotDragEnd(fx, fy, 1);
      } else {
        int rx = g_robot_x, ry = g_robot_y;
        gtk_window_get_position(GTK_WINDOW(g_robot), &rx, &ry);
        goShellRobotDragEnd(rx, ry, 1);
      }
    }
    return G_SOURCE_REMOVE;
  }
  return G_SOURCE_CONTINUE;
}

static void ensure_drag_timer(void) {
  if (!g_drag_timer) g_drag_timer = g_timeout_add(16, on_drag_tick, NULL);
}

// ---------------- 托盘 ----------------

static void on_tray_menu_open(GtkMenuItem *item, gpointer data) {
  (void)item; (void)data;
  g_tray_menu_open = FALSE;
  goShellTrayOpen();
}

static void on_tray_menu_quit(GtkMenuItem *item, gpointer data) {
  (void)item; (void)data;
  g_tray_menu_open = FALSE;
  goShellTrayQuit();
}

static void on_tray_menu_hide(GtkMenuShell *menu, gpointer data) {
  (void)menu; (void)data;
  g_tray_menu_open = FALSE;
}

static void on_tray_activate(GtkStatusIcon *icon, gpointer data) {
  (void)icon; (void)data;
  g_tray_menu_open = FALSE;
  goShellTrayOpen();
}

static void on_tray_popup(GtkStatusIcon *icon, guint button, guint activate_time, gpointer data) {
  (void)data;
  if (g_tray_menu) {
    gtk_widget_destroy(g_tray_menu);
    g_tray_menu = NULL;
  }
  g_tray_menu = gtk_menu_new();
  GtkWidget *open_item = gtk_menu_item_new_with_label("打开面板");
  GtkWidget *quit_item = gtk_menu_item_new_with_label("退出");
  g_signal_connect(open_item, "activate", G_CALLBACK(on_tray_menu_open), NULL);
  g_signal_connect(quit_item, "activate", G_CALLBACK(on_tray_menu_quit), NULL);
  gtk_menu_shell_append(GTK_MENU_SHELL(g_tray_menu), open_item);
  gtk_menu_shell_append(GTK_MENU_SHELL(g_tray_menu), quit_item);
  g_signal_connect(g_tray_menu, "hide", G_CALLBACK(on_tray_menu_hide), NULL);
  gtk_widget_show_all(g_tray_menu);
  g_tray_menu_open = TRUE;
  gtk_menu_popup(GTK_MENU(g_tray_menu), NULL, NULL, gtk_status_icon_position_menu, icon, button, activate_time);
}

// ---------------- 定时器 ----------------

static gboolean on_tick(gpointer data) {
  (void)data;
  if (!g_quitting) goShellTick();
  return G_SOURCE_CONTINUE;
}

// ---------------- 平台入口与导出函数 ----------------

int platform_main(const char *profile, const char *appName, const char *panelURL, const char *robotURL,
                  const char *panelJS, const char *robotJS, const char *hostBin, const char *iconPath) {
  if (profile) {
    strncpy(g_profile, profile, sizeof(g_profile) - 1);
    g_profile[sizeof(g_profile) - 1] = '\0';
  }
  if (hostBin) {
    strncpy(g_host_bin, hostBin, sizeof(g_host_bin) - 1);
    g_host_bin[sizeof(g_host_bin) - 1] = '\0';
  }
  g_allowed_port = wdd_url_port(panelURL);
  if (g_allowed_port <= 0) g_allowed_port = wdd_url_port(robotURL);
  int argc = 1;
  char *argv[] = {(char *)"workdaddy-shell", NULL};
  char **argv_ptr = argv;
  gtk_init(&argc, &argv_ptr);

  // 面板窗口：无边框可缩放，页面绘制圆角卡片与自绘标题栏，窗口背景透明。
  g_panel = gtk_window_new(GTK_WINDOW_TOPLEVEL);
  gtk_window_set_decorated(GTK_WINDOW(g_panel), FALSE);
  gtk_window_set_resizable(GTK_WINDOW(g_panel), TRUE);
  gtk_window_set_title(GTK_WINDOW(g_panel), appName ? appName : "WorkDaddy");
  gtk_window_set_default_size(GTK_WINDOW(g_panel), g_panel_w, g_panel_h);
  gtk_window_move(GTK_WINDOW(g_panel), g_panel_x, g_panel_y);
  gtk_window_set_wmclass(GTK_WINDOW(g_panel), "workdaddy-panel", "workdaddy-panel");
  if (iconPath && *iconPath) {
    GError *icon_error = NULL;
    gtk_window_set_icon_from_file(GTK_WINDOW(g_panel), iconPath, &icon_error);
    if (icon_error) g_error_free(icon_error);
  }
  enable_rgba(g_panel);
  apply_transparent_css(g_panel);

  // 悬浮机器人小窗：透明无边框、不接受焦点、不进任务栏。
  g_robot = gtk_window_new(GTK_WINDOW_TOPLEVEL);
  gtk_window_set_decorated(GTK_WINDOW(g_robot), FALSE);
  gtk_window_set_resizable(GTK_WINDOW(g_robot), TRUE);
  gtk_window_set_type_hint(GTK_WINDOW(g_robot), GDK_WINDOW_TYPE_HINT_UTILITY);
  gtk_window_set_skip_taskbar_hint(GTK_WINDOW(g_robot), TRUE);
  gtk_window_set_skip_pager_hint(GTK_WINDOW(g_robot), TRUE);
  gtk_window_set_accept_focus(GTK_WINDOW(g_robot), FALSE);
  gtk_window_set_focus_on_map(GTK_WINDOW(g_robot), FALSE);
  gtk_window_set_title(GTK_WINDOW(g_robot), appName ? appName : "WorkDaddy");
  gtk_window_set_default_size(GTK_WINDOW(g_robot), 57, 57);
  gtk_window_set_wmclass(GTK_WINDOW(g_robot), "workdaddy-robot", "workdaddy-robot");
  enable_rgba(g_robot);
  apply_transparent_css(g_robot);

  g_panel_view = make_webview(0, panelURL, panelJS);
  g_robot_view = make_webview(1, robotURL, robotJS);
  gtk_container_add(GTK_CONTAINER(g_panel), GTK_WIDGET(g_panel_view));
  gtk_container_add(GTK_CONTAINER(g_robot), GTK_WIDGET(g_robot_view));
  g_signal_connect(g_panel_view, "create", G_CALLBACK(on_webview_create), NULL);
  g_signal_connect(g_robot_view, "create", G_CALLBACK(on_webview_create), NULL);
  g_signal_connect(g_panel, "delete-event", G_CALLBACK(on_delete_event), NULL);
  g_signal_connect(g_robot, "delete-event", G_CALLBACK(on_delete_event), NULL);
  g_signal_connect(g_panel, "configure-event", G_CALLBACK(on_panel_configure), NULL);
  g_signal_connect(g_robot, "configure-event", G_CALLBACK(on_robot_configure), NULL);

  // 托盘：有图标文件用图标，没有则用系统图标；没有托盘的环境只影响托盘入口。
  if (iconPath && *iconPath && g_file_test(iconPath, G_FILE_TEST_EXISTS)) {
    g_tray = gtk_status_icon_new_from_file(iconPath);
  } else {
    g_tray = gtk_status_icon_new_from_icon_name("applications-system");
  }
  if (g_tray) {
    gtk_status_icon_set_tooltip_text(g_tray, appName ? appName : "WorkDaddy");
    gtk_status_icon_set_visible(g_tray, TRUE);
    g_signal_connect(g_tray, "activate", G_CALLBACK(on_tray_activate), NULL);
    g_signal_connect(g_tray, "popup-menu", G_CALLBACK(on_tray_popup), NULL);
  }

  g_timeout_add(100, on_tick, NULL);
  goShellReady();
  gtk_main();

  if (g_tray) {
    gtk_status_icon_set_visible(g_tray, FALSE);
    g_object_unref(g_tray);
    g_tray = NULL;
  }
  return 0;
}

void platform_set_panel_rect(int x, int y, int w, int h) {
  if (!g_panel) return;
  if (w < 1) w = 1;
  if (h < 1) h = 1;
  g_panel_x = x; g_panel_y = y; g_panel_w = w; g_panel_h = h;
  gtk_window_resize(GTK_WINDOW(g_panel), w, h);
  gtk_window_move(GTK_WINDOW(g_panel), x, y);
}

void platform_show_panel(int show) {
  if (!g_panel) return;
  set_panel_shown(show != 0);
}

void platform_panel_topmost(int top) {
  if (!g_panel) return;
  apply_topmost(g_panel, &g_panel_top, top != 0, FALSE);
}

void platform_focus_panel(void) {
  if (!g_panel) return;
  if (!g_panel_shown) set_panel_shown(TRUE);
  gtk_window_present(GTK_WINDOW(g_panel));
  gtk_window_move(GTK_WINDOW(g_panel), g_panel_x, g_panel_y);
}

void platform_set_robot_rect(int x, int y, int w, int h) {
  if (!g_robot) return;
  if (w < 1) w = 1;
  if (h < 1) h = 1;
  g_robot_x = x; g_robot_y = y; g_robot_w = w; g_robot_h = h;
  g_robot_has_pos = TRUE;
  gtk_window_resize(GTK_WINDOW(g_robot), w, h);
  gtk_window_move(GTK_WINDOW(g_robot), x, y);
}

void platform_show_robot(int show) {
  if (!g_robot) return;
  set_robot_shown(show != 0);
}

void platform_robot_topmost(int top) {
  if (!g_robot) return;
  apply_topmost(g_robot, &g_robot_top, top != 0, TRUE);
}

void platform_begin_panel_drag(void) {
  if (!g_panel) return;
  if (is_x11_display()) {
    if (!start_manual_drag(1, 0)) return;
    ensure_drag_timer();
    return;
  }
  int mx = 0, my = 0;
  if (!get_pointer_pos(&mx, &my)) return;
  gtk_window_begin_move_drag(GTK_WINDOW(g_panel), 1, mx, my, GDK_CURRENT_TIME);
}

void platform_begin_panel_resize(const char *edge) {
  if (!g_panel || !edge) return;
  int mask = 0;
  if (strstr(edge, "left")) mask |= 1;
  if (strstr(edge, "right")) mask |= 2;
  if (strstr(edge, "top")) mask |= 4;
  if (strstr(edge, "bottom")) mask |= 8;
  if (!mask) return;
  if (is_x11_display()) {
    if (!start_manual_drag(2, mask)) return;
    ensure_drag_timer();
    return;
  }
  GdkWindowEdge gdk_edge = GDK_WINDOW_EDGE_NORTH_WEST;
  if (mask == 1) gdk_edge = GDK_WINDOW_EDGE_WEST;
  else if (mask == 2) gdk_edge = GDK_WINDOW_EDGE_EAST;
  else if (mask == 4) gdk_edge = GDK_WINDOW_EDGE_NORTH;
  else if (mask == 8) gdk_edge = GDK_WINDOW_EDGE_SOUTH;
  else if (mask == 5) gdk_edge = GDK_WINDOW_EDGE_NORTH_WEST;
  else if (mask == 6) gdk_edge = GDK_WINDOW_EDGE_NORTH_EAST;
  else if (mask == 9) gdk_edge = GDK_WINDOW_EDGE_SOUTH_WEST;
  else if (mask == 10) gdk_edge = GDK_WINDOW_EDGE_SOUTH_EAST;
  int mx = 0, my = 0;
  if (!get_pointer_pos(&mx, &my)) return;
  gtk_window_begin_resize_drag(GTK_WINDOW(g_panel), gdk_edge, 1, mx, my, GDK_CURRENT_TIME);
}

void platform_begin_robot_drag(void) {
  if (!g_robot) return;
  if (is_x11_display()) {
    if (!start_manual_drag(3, 0)) {
      goShellRobotDragEnd(g_robot_x, g_robot_y, 0);
      return;
    }
    ensure_drag_timer();
    return;
  }
  // Wayland：交给合成器拖动，定时轮询按键状态与窗口位置来区分单击与移动。
  int mx = 0, my = 0;
  if (!get_pointer_pos(&mx, &my)) {
    goShellRobotDragEnd(g_robot_x, g_robot_y, 0);
    return;
  }
  if (g_drag_timer) {
    g_source_remove(g_drag_timer);
    g_drag_timer = 0;
  }
  g_drag_mode = 3;
  g_drag_native = TRUE;
  g_robot_drag_moved = FALSE;
  g_drag_start_x = g_robot_x;
  g_drag_start_y = g_robot_y;
  if (g_robot_has_pos) gtk_window_move(GTK_WINDOW(g_robot), g_robot_x, g_robot_y);
  gtk_window_begin_move_drag(GTK_WINDOW(g_robot), 1, mx, my, GDK_CURRENT_TIME);
  ensure_drag_timer();
}

void platform_activate_host(const char *profile) {
  if (!profile) return;
#ifdef GDK_WINDOWING_X11
  Display *dpy = x11_display();
  if (!dpy) return;
  Window target = (Window)x11_host_window_for(profile, NULL, NULL, NULL, NULL);
  if (!target) return;
  Atom net_active = XInternAtom(dpy, "_NET_ACTIVE_WINDOW", False);
  XEvent event;
  memset(&event, 0, sizeof(event));
  event.xclient.type = ClientMessage;
  event.xclient.window = target;
  event.xclient.message_type = net_active;
  event.xclient.format = 32;
  event.xclient.data.l[0] = 2; // 来源 pager（不抢焦点标记）
  event.xclient.data.l[1] = CurrentTime;
  event.xclient.data.l[2] = 0;
  XSendEvent(dpy, DefaultRootWindow(dpy), False, SubstructureRedirectMask | SubstructureNotifyMask, &event);
  XSetInputFocus(dpy, target, RevertToParent, CurrentTime);
  XFlush(dpy);
#else
  (void)profile;
#endif
}

int platform_host_foreground(const char *profile) {
  if (!profile) return 0;
#ifdef GDK_WINDOWING_X11
  Display *dpy = x11_display();
  if (!dpy) return 0;
  Window active = x11_active_window(dpy);
  if (!active) return 0;
  pid_t pid = x11_window_pid(dpy, active);
  if (pid <= 0) return 0;
  if (pid == getpid()) return 0;
  pid_t pids[MAX_HOST_PIDS];
  int count = collect_host_pids(profile, pids, MAX_HOST_PIDS);
  return pid_in_list(pid, pids, count) ? 1 : 0;
#else
  (void)profile;
  return 0;
#endif
}

int platform_host_alive(const char *profile) {
  if (!profile) return 0;
  pid_t pids[MAX_HOST_PIDS];
  return collect_host_pids(profile, pids, MAX_HOST_PIDS) > 0 ? 1 : 0;
}

int platform_host_window_rect(const char *profile, int *x, int *y, int *w, int *h) {
  if (!profile || !x || !y || !w || !h) return 0;
  return host_window_rect_for(profile, x, y, w, h) ? 1 : 0;
}

int platform_self_foreground(void) {
  if (g_quitting) return 0;
#ifdef GDK_WINDOWING_X11
  if (is_x11_display()) {
    Display *dpy = x11_display();
    Window active = dpy ? x11_active_window(dpy) : 0;
    if (active && x11_window_pid(dpy, active) == getpid()) return 1;
  }
#endif
  if (g_panel && gtk_window_is_active(GTK_WINDOW(g_panel))) return 1;
  if (g_robot && gtk_window_is_active(GTK_WINDOW(g_robot))) return 1;
  return 0;
}

int platform_foreground_pid(void) {
#ifdef GDK_WINDOWING_X11
  Display *dpy = x11_display();
  if (dpy) {
    Window active = x11_active_window(dpy);
    if (active) return (int)x11_window_pid(dpy, active);
  }
#endif
  if (g_panel && gtk_window_is_active(GTK_WINDOW(g_panel))) return (int)getpid();
  return 0;
}

int platform_process_alive(int pid) {
  if (pid <= 0) return 0;
  if (kill((pid_t)pid, 0) == 0) return 1;
  return errno == EPERM ? 1 : 0;
}

int platform_process_path(int pid, char *out, int size) {
  if (pid <= 0 || !out || size <= 1) return 0;
  char link_path[64];
  snprintf(link_path, sizeof(link_path), "/proc/%d/exe", pid);
  ssize_t len = readlink(link_path, out, (size_t)(size - 1));
  if (len <= 0) return 0;
  const char deleted[] = " (deleted)";
  size_t deleted_len = sizeof(deleted) - 1;
  if ((size_t)len > deleted_len && strcmp(out + len - deleted_len, deleted) == 0) len -= (ssize_t)deleted_len;
  out[len] = '\0';
  return (int)len;
}

int platform_tray_menu_open(void) {
  return g_tray_menu_open ? 1 : 0;
}

int platform_mouse_pos(int *x, int *y) {
  if (!x || !y) return 0;
  return get_pointer_pos(x, y) ? 1 : 0;
}

void platform_work_area_for(int rx, int ry, int rw, int rh, int *x, int *y, int *w, int *h) {
  if (!x || !y || !w || !h) return;
  GdkDisplay *display = gdk_display_get_default();
  GdkMonitor *monitor = NULL;
  if (display) {
    if (rw <= 0 || rh <= 0) {
      monitor = gdk_display_get_primary_monitor(display);
      if (!monitor) monitor = gdk_display_get_monitor(display, 0);
    } else {
      monitor = gdk_display_get_monitor_at_point(display, rx + rw / 2, ry + rh / 2);
      if (!monitor) monitor = gdk_display_get_primary_monitor(display);
      if (!monitor) monitor = gdk_display_get_monitor(display, 0);
    }
  }
  GdkRectangle area = {0, 0, 1440, 900};
  if (monitor) gdk_monitor_get_workarea(monitor, &area);
  *x = area.x;
  *y = area.y;
  *w = area.width;
  *h = area.height;
}

int platform_panel_rect(int *x, int *y, int *w, int *h) {
  if (!g_panel || !x || !y || !w || !h) return 0;
  int lx = 0, ly = 0, lw = 0, lh = 0;
  gtk_window_get_position(GTK_WINDOW(g_panel), &lx, &ly);
  gtk_window_get_size(GTK_WINDOW(g_panel), &lw, &lh);
  if (lw > 0 && lh > 0) {
    *x = lx;
    *y = ly;
    *w = lw;
    *h = lh;
    return 1;
  }
  if (g_panel_w <= 0 || g_panel_h <= 0) return 0;
  *x = g_panel_x;
  *y = g_panel_y;
  *w = g_panel_w;
  *h = g_panel_h;
  return 1;
}

void platform_eval(int which, const char *js) {
  if (!js) return;
  WebKitWebView *view = which == 0 ? g_panel_view : g_robot_view;
  if (!view) return;
#ifdef WDD_WEBKIT_NEW_API
  webkit_web_view_evaluate_javascript(view, js, -1, NULL, NULL, NULL, NULL, NULL);
#else
  webkit_web_view_run_javascript(view, js, NULL, NULL, NULL);
#endif
}

void platform_quit(void) {
  if (g_quitting) return;
  g_quitting = TRUE;
  gtk_main_quit();
}
