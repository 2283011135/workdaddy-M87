// 页面桥接：向独立面板页与机器人页注入与 Windows 启动器同名的全局绑定，
// 页面代码（scripts/standalone-app.js 与 inject.js）无需区分平台。
package main

import (
	"encoding/json"
	"strconv"
	"strings"
)

const bridgePrelude = `(function () {
  if (window.__wddNativeBridge) return;
  window.__wddNativeBridge = 1;
  var seq = 0;
  var pending = {};
  function callNative(name, args) {
    return new Promise(function (resolve) {
      var id = 'c' + (++seq);
      pending[id] = resolve;
      var payload = JSON.stringify({ id: id, name: name, args: args || [] });
      try {
        if (window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.wdd) {
          window.webkit.messageHandlers.wdd.postMessage(payload);
        } else {
          delete pending[id];
          resolve({ ok: false });
        }
      } catch (e) {
        delete pending[id];
        resolve({ ok: false });
      }
    });
  }
  window.__wddResolve = function (id, json) {
    var fn = pending[id];
    if (!fn) return;
    delete pending[id];
    var value = null;
    try { value = JSON.parse(json); } catch (e) { value = null; }
    fn(value);
  };
  %EXTRA%
})();`

const panelBridgeExtra = `window.wddWindowAction = function (action) {
    return callNative('wddWindowAction', Array.prototype.slice.call(arguments));
  };
  window.wddSetRobotAutoDock = function (enabled) {
    return callNative('wddSetRobotAutoDock', [!!enabled]);
  };
  window.wddSetRobotStyle = function (style) {
    return callNative('wddSetRobotStyle', [String(style || '')]);
  };`

const robotBridgeExtra = `window.wddRobotState = function () { return callNative('wddRobotState', []); };
  window.wddRobotPointerDown = function () { return callNative('wddRobotPointerDown', []); };`

func PanelBridgeScript() string {
	return strings.Replace(bridgePrelude, "%EXTRA%", panelBridgeExtra, 1)
}

func RobotBridgeScript() string {
	return strings.Replace(bridgePrelude, "%EXTRA%", robotBridgeExtra, 1)
}

type bridgeMessage struct {
	ID   string            `json:"id"`
	Name string            `json:"name"`
	Args []json.RawMessage `json:"args"`
}

func stringArg(raw json.RawMessage) string {
	var text string
	if json.Unmarshal(raw, &text) == nil {
		return text
	}
	var num json.Number
	if json.Unmarshal(raw, &num) == nil {
		return num.String()
	}
	var flag bool
	if json.Unmarshal(raw, &flag) == nil {
		return strconv.FormatBool(flag)
	}
	return ""
}

func boolArg(raw json.RawMessage) bool {
	var flag bool
	if json.Unmarshal(raw, &flag) == nil {
		return flag
	}
	var text string
	if json.Unmarshal(raw, &text) == nil {
		return text == "true" || text == "1"
	}
	return false
}

// JsQuote 把任意文本转成合法的 JS 双引号字符串字面量。
func JsQuote(value string) string {
	data, _ := json.Marshal(value)
	out := string(data)
	out = strings.ReplaceAll(out, "\u2028", "\\u2028")
	out = strings.ReplaceAll(out, "\u2029", "\\u2029")
	return out
}

func ResolveScript(id string, result interface{}) string {
	data, err := json.Marshal(result)
	if err != nil {
		data = []byte("null")
	}
	return "window.__wddResolve && window.__wddResolve(" + JsQuote(id) + ", " + JsQuote(string(data)) + ")"
}

// HandleMessage 处理来自面板（which=0）或机器人页（which=1）的桥接消息。
func (s *Shell) HandleMessage(which int, raw string) {
	var msg bridgeMessage
	if json.Unmarshal([]byte(raw), &msg) != nil || msg.ID == "" {
		return
	}
	eval := s.backend.EvalPanel
	if which == 1 {
		eval = s.backend.EvalRobot
	}
	var result interface{} = map[string]interface{}{"ok": false}
	switch msg.Name {
	case "wddWindowAction":
		if which != 0 {
			return
		}
		args := make([]string, 0, len(msg.Args))
		for _, item := range msg.Args {
			args = append(args, stringArg(item))
		}
		action := ""
		if len(args) > 0 {
			action = args[0]
			args = args[1:]
		}
		result = s.WindowAction(action, args...)
		eval(ResolveScript(msg.ID, result))
	case "wddSetRobotAutoDock":
		if which != 0 {
			return
		}
		enabled := false
		if len(msg.Args) > 0 {
			enabled = boolArg(msg.Args[0])
		}
		result = s.SetRobotAutoDock(enabled)
		eval(ResolveScript(msg.ID, result))
	case "wddSetRobotStyle":
		if which != 0 {
			return
		}
		style := ""
		if len(msg.Args) > 0 {
			style = stringArg(msg.Args[0])
		}
		result = s.SetRobotStyle(style)
		eval(ResolveScript(msg.ID, result))
	case "wddRobotState":
		if which != 1 {
			return
		}
		state := s.RobotStatePayload()
		state["ok"] = true
		eval(ResolveScript(msg.ID, state))
	case "wddRobotPointerDown":
		if which != 1 {
			return
		}
		state := s.RobotStatePayload()
		state["ok"] = true
		eval(ResolveScript(msg.ID, state))
		s.BeginRobotDrag()
	}
}
