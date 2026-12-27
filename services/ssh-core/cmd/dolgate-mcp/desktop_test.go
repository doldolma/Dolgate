package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"reflect"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"
)

// asked is one call that the bridge forwarded.
type asked struct {
	name      string
	arguments map[string]any
	at        time.Duration
}

// app stands in for Dolgate: answer gives the reply to each forwarded call.
type app struct {
	mu     sync.Mutex
	start  time.Time
	calls  []asked
	answer func(call asked, n int) string
}

func (a *app) forward(name string, arguments json.RawMessage) reply {
	call := asked{name: name}
	_ = json.Unmarshal(arguments, &call.arguments)
	a.mu.Lock()
	call.at = time.Since(a.start)
	a.calls = append(a.calls, call)
	n := len(a.calls)
	a.mu.Unlock()
	return replyOf(a.answer(call, n))
}

func (a *app) named(name string) []asked {
	a.mu.Lock()
	defer a.mu.Unlock()
	found := []asked{}
	for _, call := range a.calls {
		if call.name == name {
			found = append(found, call)
		}
	}
	return found
}

func toolCall(id, name, arguments string) string {
	return fmt.Sprintf(`{"jsonrpc":"2.0","id":%s,"method":"tools/call","params":{"name":%q,"arguments":%s}}`+"\n", id, name, arguments)
}

// session runs the server over a pipe that stays open, so a test can send
// lines while calls run.
func session(t *testing.T, a *app) (send func(string), out *lockedBuffer, end func()) {
	t.Helper()
	a.start = time.Now()
	reader, writer := io.Pipe()
	out = &lockedBuffer{}
	s := &server{out: &lineWriter{w: out}, tools: testCatalog(t), forward: a.forward}
	done := make(chan int)
	go func() { done <- s.serve(reader) }()
	send = func(line string) { _, _ = io.WriteString(writer, line) }
	return send, out, func() {
		writer.Close()
		if code := <-done; code != 0 {
			t.Errorf("exit %d", code)
		}
	}
}

// ask sends one call and returns its answer. The input stays open meanwhile:
// its end means that the client is gone, which stops the call.
func ask(t *testing.T, forward func(string, json.RawMessage) reply, name, arguments string) map[string]any {
	t.Helper()
	var out lockedBuffer
	reader, writer := io.Pipe()
	defer writer.Close()
	go (&server{out: &lineWriter{w: &out}, tools: testCatalog(t), forward: forward}).serve(reader)
	_, _ = io.WriteString(writer, toolCall("1", name, arguments))
	waitFor(t, func() bool { return out.String() != "" })
	return messagesOf(t, &out)["1"]
}

func messagesOf(t *testing.T, out *lockedBuffer) map[string]map[string]any {
	t.Helper()
	return byID(readLines(t, strings.NewReader(out.String())))
}

func TestPictureBecomesAnImage(t *testing.T) {
	for _, tc := range []struct {
		reply, text string
		isError     bool
	}{
		// The picture leaves the text; the other fields keep Dolgate's order.
		{`{"version":1,"state":"succeeded","image":{"frameId":"f1"},"picture":{"data":"QUJD","mimeType":"image/png"},"retryAfterMs":1}`,
			`{"version":1,"state":"succeeded","image":{"frameId":"f1"},"retryAfterMs":1}`, false},
		{`{"picture":{"data":"QUJD","mimeType":"image/png"},"state":"succeeded"}`, `{"state":"succeeded"}`, false},
		{`{"state":"succeeded","picture":{"data":"QUJD","mimeType":"image/png"}}`, `{"state":"succeeded"}`, false},
		// Claude Code would drop the picture of an error.
		{`{"state":"failed","reason":"wait_timeout","picture":{"data":"QUJD","mimeType":"image/jpeg"}}`, `{"state":"failed","reason":"wait_timeout"}`, false},
	} {
		message := mustTranscript(t, fixed(tc.reply), "desktop_list_sessions")
		result := message["result"].(map[string]any)
		content := result["content"].([]any)
		if len(content) != 2 {
			t.Fatalf("%s: content %v", tc.reply, content)
		}
		if text := content[0].(map[string]any)["text"]; text != tc.text {
			t.Errorf("text %v, want %s", text, tc.text)
		}
		image := content[1].(map[string]any)
		if image["type"] != "image" || image["data"] != "QUJD" || !strings.HasPrefix(image["mimeType"].(string), "image/") {
			t.Errorf("image %v", image)
		}
		if result["isError"] != tc.isError {
			t.Errorf("%s: isError %v", tc.reply, result["isError"])
		}
		if _, ok := result["structuredContent"]; ok {
			t.Error("Codex drops the picture next to structuredContent")
		}
	}
	// Without a picture a failure stays an error.
	if _, isError := toolText(t, mustTranscript(t, fixed(`{"state":"failed","reason":"session_closed"}`), "desktop_list_sessions")); !isError {
		t.Error("a failure without a picture is an error")
	}
}

// The bridge names the request, and a line that is sent twice carries the same
// name, so the app acts once (client.send resends the line as it is).
func TestDesktopRequestID(t *testing.T) {
	a := &app{answer: func(asked, int) string { return `{"version":1,"state":"succeeded","operationId":"op"}` }}
	for _, name := range append([]string{"desktop_list_sessions", "desktop_get_info", "run_command"}, desktopTools...) {
		ask(t, a.forward, name, `{"sessionId":"d7k2","requestId":"agent"}`)
	}
	// Arguments that are no object go on as they are, and Dolgate refuses them.
	ask(t, a.forward, "desktop_wait", "null")
	seen := map[any]bool{}
	for _, call := range a.calls {
		id := call.arguments["requestId"]
		switch {
		case call.arguments == nil:
		case !strings.HasPrefix(call.name, "desktop_") || call.name == "desktop_list_sessions" || call.name == "desktop_get_info":
			if id != "agent" {
				t.Errorf("%s: requestId %v", call.name, id)
			}
		case id == "agent" || len(id.(string)) != 36 || seen[id] || call.arguments["sessionId"] != "d7k2":
			t.Errorf("%s: arguments %v", call.name, call.arguments)
		}
		seen[id] = true
	}
	if len(a.calls) != len(desktopTools)+4 {
		t.Errorf("%d calls", len(a.calls))
	}
}

const goesOn = `{"version":1,"state":"running","operationId":"op","retryAfterMs":1500}`

// slowly answers a call after the time that Dolgate waits for an operation.
func slowly(raw string) string {
	time.Sleep(appPatience)
	return raw
}

func TestAsksUntilTheOperationEnds(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		a := &app{answer: func(call asked, n int) string {
			if n < 3 {
				return slowly(goesOn)
			}
			return `{"version":1,"state":"succeeded","operationId":"op","changed":true}`
		}}
		send, out, end := session(t, a)
		send(toolCall("1", "desktop_wait", `{"sessionId":"d7k2","until":"change","timeoutMs":60000}`))
		synctest.Wait()
		time.Sleep(30 * time.Second)
		end()
		if polls := a.named("get_operation"); len(polls) != 2 || !reflect.DeepEqual(polls[0].arguments, map[string]any{"operationId": "op"}) {
			t.Errorf("polls %v", polls)
		}
		if value, isError := toolText(t, messagesOf(t, out)["1"]); isError || value["state"] != "succeeded" {
			t.Errorf("answer %v", value)
		}
	})
}

func TestAnswersBeforeTheClientGivesUp(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		var ended atomic.Bool
		a := &app{answer: func(call asked, n int) string {
			if ended.Load() {
				return `{"version":1,"state":"succeeded","operationId":"op","picture":{"data":"QUJD","mimeType":"image/png"}}`
			}
			return slowly(goesOn)
		}}
		send, out, end := session(t, a)
		send(toolCall("1", "desktop_execute_actions", `{"sessionId":"d7k2"}`))
		synctest.Wait()
		time.Sleep(callLimit)
		value, isError := toolText(t, messagesOf(t, out)["1"])
		if isError || value["state"] != "running" {
			t.Fatalf("after %v: %v", callLimit, value)
		}
		if n := len(a.named("get_operation")); n != 3 {
			t.Errorf("asked on %d times", n)
		}
		// The agent's own question is answered in the same way, for this operation only.
		send(toolCall("2", "get_operation", `{"operationId":"op"}`))
		send(toolCall("3", "get_operation", `{"operationId":"other"}`))
		synctest.Wait()
		time.Sleep(appPatience + time.Second)
		if messages := messagesOf(t, out); messages["2"] != nil || messages["3"] == nil {
			t.Errorf("answers %v", messages)
		}
		ended.Store(true)
		time.Sleep(appPatience)
		if content := messagesOf(t, out)["2"]["result"].(map[string]any)["content"].([]any); len(content) != 2 {
			t.Errorf("the picture of the operation: %v", content)
		}
		// It ended, so asking again is an ordinary call.
		ended.Store(false)
		send(toolCall("4", "get_operation", `{"operationId":"op"}`))
		synctest.Wait()
		time.Sleep(appPatience)
		synctest.Wait()
		if messagesOf(t, out)["4"] == nil {
			t.Error("an operation that ended is asked on")
		}
		end()
	})
}

// Opening Dolgate counts too: what is left of the time decides.
func TestOpeningDolgateCounts(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		a := &app{answer: func(call asked, n int) string {
			if n == 1 {
				time.Sleep(30 * time.Second)
			}
			return slowly(goesOn)
		}}
		send, out, end := session(t, a)
		send(toolCall("1", "desktop_connect", `{"hostId":"h"}`))
		synctest.Wait()
		time.Sleep(callLimit)
		if messagesOf(t, out)["1"] == nil || len(a.named("get_operation")) != 0 {
			t.Errorf("answers %v after %d questions", messagesOf(t, out), len(a.named("get_operation")))
		}
		end()
	})
}

func TestAnswersAtOnceWhenAPersonIsNeeded(t *testing.T) {
	a := &app{answer: func(asked, int) string {
		return `{"version":1,"state":"waiting_auth","reason":"certificate","operationId":"op"}`
	}}
	value, isError := toolText(t, ask(t, a.forward, "desktop_connect", "{}"))
	if isError || value["reason"] != "certificate" || len(a.calls) != 1 {
		t.Errorf("%v after %d calls", value, len(a.calls))
	}
}

func TestLostAnswer(t *testing.T) {
	forward := func(string, json.RawMessage) reply { return failure("app_unreachable") }
	for name, want := range map[string]string{"desktop_execute_actions": "desktop_screenshot", "run_command": "original requestId"} {
		value, isError := toolText(t, ask(t, forward, name, "{}"))
		if step, _ := value["nextStep"].(string); !isError || !strings.Contains(step, want) {
			t.Errorf("%s: %v", name, value)
		}
	}
	value, _ := toolText(t, ask(t, func(string, json.RawMessage) reply { return failure("app_closed") }, "desktop_wait", "{}"))
	if value["nextStep"] != nextSteps["app_closed"] {
		t.Errorf("other reasons keep their step: %v", value)
	}
}

func cancelled(id string) string {
	return `{"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":` + id + `,"reason":"user"}}` + "\n"
}

func TestCancelStopsTheOperation(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		stop := make(chan struct{})
		a := &app{answer: func(call asked, n int) string {
			switch call.name {
			case "cancel_operation":
				close(stop)
				return `{"version":1,"state":"cancelling","operationId":"op"}`
			case "run_command":
				return slowly(`{"version":1,"state":"succeeded"}`)
			}
			select {
			case <-stop:
				return `{"version":1,"state":"cancelled","operationId":"op"}`
			case <-time.After(appPatience):
				return goesOn
			}
		}}
		send, out, end := session(t, a)
		send(toolCall("7", "desktop_execute_actions", `{"sessionId":"d7k2"}`))
		send(toolCall(`"b"`, "run_command", `{}`))
		synctest.Wait()
		time.Sleep(5 * time.Second)
		send(cancelled("7"))
		send(cancelled("7"))
		// Other calls, and ids that are unknown, are left alone.
		send(cancelled(`"b"`))
		send(cancelled("99"))
		send(`{"jsonrpc":"2.0","method":"notifications/cancelled"}` + "\n")
		synctest.Wait()
		cancels := a.named("cancel_operation")
		if len(cancels) != 1 || cancels[0].at != 5*time.Second ||
			cancels[0].arguments["requestId"] != a.named("desktop_execute_actions")[0].arguments["requestId"] {
			t.Errorf("cancels %v", cancels)
		}
		time.Sleep(appPatience)
		end()
		// A cancelled call gets no answer.
		if messages := messagesOf(t, out); messages["7"] != nil || messages[`"b"`] == nil {
			t.Errorf("answers %v", messages)
		}
	})
}

// A cancel can arrive before Dolgate knows the operation. It is sent again
// once the operation has an id.
func TestCancelThatCameTooEarly(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		a := &app{answer: func(call asked, n int) string {
			if call.name == "cancel_operation" && call.arguments["operationId"] == nil {
				return `{"version":1,"reason":"not_found"}`
			}
			if call.name == "cancel_operation" {
				return `{"version":1,"state":"cancelling","operationId":"op"}`
			}
			return slowly(goesOn)
		}}
		send, out, end := session(t, a)
		send(toolCall("1", "desktop_wait", `{}`))
		synctest.Wait()
		send(cancelled("1"))
		synctest.Wait()
		time.Sleep(appPatience)
		synctest.Wait()
		if cancels := a.named("cancel_operation"); len(cancels) != 2 || cancels[1].arguments["operationId"] != "op" {
			t.Errorf("cancels %v", cancels)
		}
		end()
		if out.String() != "" {
			t.Errorf("answered %s", out.String())
		}
	})
}

// A client that is gone cannot stop its actions any more.
func TestEndOfInputStopsDesktops(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		a := &app{answer: func(call asked, n int) string {
			if call.name == "desktop_wait" {
				return slowly(goesOn)
			}
			return `{"version":1,"state":"cancelled","operationId":"op"}`
		}}
		send, _, end := session(t, a)
		send(toolCall("1", "desktop_wait", `{}`))
		synctest.Wait()
		end()
		if cancels := a.named("cancel_operation"); len(cancels) == 0 || cancels[0].at != 0 {
			t.Errorf("cancels %v", cancels)
		}
	})
}

func TestBigPicture(t *testing.T) {
	data := strings.Repeat("QUJD", 300_000)
	raw := `{"version":1,"state":"succeeded","image":{"frameId":"f1"},"picture":{"data":"` + data + `","mimeType":"image/png"}}`
	value, image := parseReply([]byte(raw)).takePicture()
	if image == nil || image.Data != data || !bytes.Equal(value.raw, []byte(`{"version":1,"state":"succeeded","image":{"frameId":"f1"}}`)) {
		t.Errorf("text %.200s", value.raw)
	}
}
