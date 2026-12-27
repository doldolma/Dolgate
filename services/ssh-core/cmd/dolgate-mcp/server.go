package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"io"
	"maps"
	"slices"
	"sync"
	"sync/atomic"
	"unicode/utf8"
)

const (
	// maxLine is the longest request line, newline included.
	maxLine = 1<<20 - 1
	// Up to maxRunning tool calls run at once. Once maxQueued are running or
	// waiting, the next call runs on the reading goroutine, which stops
	// reading until it is done.
	maxRunning = 12
	maxQueued  = 64

	latestProtocol = "2025-11-25"
)

var protocols = []string{"2024-11-05", "2025-03-26", "2025-06-18", latestProtocol}

var byteOrderMark = []byte("\xef\xbb\xbf")

// nextSteps tell the agent what to do about a failure of the bridge itself.
// Dolgate gives the nextStep for every reason it reports, and a reply that
// has one (even null) keeps it.
var nextSteps = map[string]string{
	"app_unreachable":   "Open Dolgate. If it is already open, ask the user to check this client's registration in Dolgate's MCP menu > Setup. If a request may have been sent, check get_operation with the original requestId before retrying.",
	"app_closed":        "The user closed Dolgate while you were using it, so it was not opened again. Ask the user to open it if you should go on.",
	"mcp_disabled":      "MCP is turned off in Dolgate, so Dolgate was not opened. Ask the user to open it and turn on MCP in its MCP menu.",
	"protocol_mismatch": "Restart the MCP client to load the current Dolgate bridge.",
	"unverified_server": "Dolgate could not be verified. Ask the user to restart Dolgate and register this client again in Dolgate's MCP menu > Setup.",
	"invalid_path":      "The Dolgate socket path in this client's MCP settings is invalid. Ask the user to register this client again in Dolgate's MCP menu > Setup.",
}

type server struct {
	out     *lineWriter
	tools   *catalog
	forward func(name string, arguments json.RawMessage) reply
	desktop desktopCalls
}

type response struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id"`
	Result  any             `json:"result,omitempty"`
	Error   *rpcError       `json:"error,omitempty"`
}

type rpcError struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
}

type initializeResult struct {
	ProtocolVersion string         `json:"protocolVersion"`
	Capabilities    map[string]any `json:"capabilities"`
	ServerInfo      serverInfo     `json:"serverInfo"`
	Instructions    string         `json:"instructions"`
}

type serverInfo struct {
	Name    string `json:"name"`
	Version string `json:"version"`
}

type toolsResult struct {
	Tools json.RawMessage `json:"tools"`
}

type toolResult struct {
	Content []any `json:"content"`
	IsError bool  `json:"isError"`
}

type textContent struct {
	Type string `json:"type"`
	Text string `json:"text"`
}

type notification struct {
	JSONRPC string `json:"jsonrpc"`
	Method  string `json:"method"`
	Params  any    `json:"params"`
}

type progressParams struct {
	ProgressToken json.RawMessage `json:"progressToken"`
	Progress      int             `json:"progress"`
	Message       json.RawMessage `json:"message"`
}

// serve answers JSON-RPC requests, one per line, until in ends. It returns the
// exit code: 0 after the last call finished, 2 for a line that is too long
// or not terminated.
func (s *server) serve(in io.Reader) int {
	calls := make(chan map[string]json.RawMessage, maxQueued)
	var queued atomic.Int32
	var running sync.WaitGroup
	for range maxRunning {
		running.Go(func() {
			for req := range calls {
				s.respond(req)
				queued.Add(-1)
			}
		})
	}
	code := s.read(bufio.NewReaderSize(in, maxLine+1), calls, &queued)
	close(calls)
	s.cancelAll()
	if code == 0 {
		running.Wait()
		s.desktop.cancelling.Wait()
	}
	return code
}

func (s *server) read(in *bufio.Reader, calls chan<- map[string]json.RawMessage, queued *atomic.Int32) int {
	for {
		line, err := in.ReadSlice('\n')
		if err == bufio.ErrBufferFull || len(line) > maxLine || (err == io.EOF && len(line) > 0) {
			return 2
		}
		if err != nil {
			return 0
		}
		// Like the first bridge, take a line that starts with a byte order mark
		// and refuse one that is not UTF-8. encoding/json still differs from it
		// for input no client sends: a repeated key keeps its last value, a
		// lone surrogate escape (\ud800) passes through, and a NUL byte is a
		// parse error where the first bridge exited.
		line = bytes.TrimPrefix(line, byteOrderMark)
		var req map[string]json.RawMessage
		if !utf8.Valid(line) || json.Unmarshal(line, &req) != nil || req == nil {
			s.out.write(response{JSONRPC: "2.0", ID: json.RawMessage("null"), Error: &rpcError{Code: -32700, Message: "Parse error"}})
			continue
		}
		method := stringField(req, "method")
		if _, ok := req["id"]; !ok {
			if method == "notifications/cancelled" {
				s.cancel(req["params"])
			}
			continue
		}
		if method == "tools/call" {
			s.desktop.track(req)
		}
		if method == "tools/call" && queued.Load() < maxQueued {
			queued.Add(1)
			calls <- req
		} else {
			s.respond(req)
		}
	}
}

func (s *server) respond(req map[string]json.RawMessage) {
	call := s.desktop.of(req["id"])
	result, ok := s.handle(req, call)
	if call != nil {
		s.desktop.done(req["id"])
		if call.cancelled.Load() {
			// The client no longer waits for an answer.
			return
		}
	}
	if ok {
		s.out.write(response{JSONRPC: "2.0", ID: req["id"], Result: result})
	} else {
		s.out.write(response{JSONRPC: "2.0", ID: req["id"], Error: &rpcError{Code: -32601, Message: "Unsupported method or tool"}})
	}
}

func (s *server) handle(req map[string]json.RawMessage, call *desktopCall) (any, bool) {
	var params map[string]json.RawMessage
	if json.Unmarshal(req["params"], &params) != nil {
		params = nil
	}
	switch stringField(req, "method") {
	case "initialize":
		version := stringField(params, "protocolVersion")
		if !slices.Contains(protocols, version) {
			version = latestProtocol
		}
		return initializeResult{
			ProtocolVersion: version,
			Capabilities:    map[string]any{"tools": map[string]any{}},
			ServerInfo:      serverInfo{Name: "dolgate", Version: "0.1.0"},
			Instructions:    s.tools.instructions,
		}, true
	case "ping":
		return struct{}{}, true
	case "tools/list":
		return toolsResult{Tools: s.tools.tools}, true
	case "tools/call":
		return s.call(params, call)
	}
	return nil, false
}

// call runs one tool. desktop is set when it works on a remote desktop.
func (s *server) call(params map[string]json.RawMessage, desktop *desktopCall) (any, bool) {
	name := stringField(params, "name")
	if !s.tools.has(name) {
		return nil, false
	}
	token := progressToken(params["_meta"])
	if token != nil {
		s.out.write(notification{JSONRPC: "2.0", Method: "notifications/progress", Params: progressParams{ProgressToken: token, Progress: 0, Message: json.RawMessage(`"Contacting Dolgate"`)}})
	}
	arguments, ok := params["arguments"]
	if !ok {
		arguments = json.RawMessage("{}")
	}
	var value reply
	if desktop != nil {
		value = s.operate(name, arguments, desktop).withNextStep(desktopSteps)
	} else {
		value = s.forward(name, arguments)
	}
	value, image := value.withNextStep(nextSteps).takePicture()
	if token != nil {
		message, ok := value.fields["state"]
		if !ok {
			message = json.RawMessage(`"Response received"`)
		}
		s.out.write(notification{JSONRPC: "2.0", Method: "notifications/progress", Params: progressParams{ProgressToken: token, Progress: 1, Message: message}})
	}
	content := []any{textContent{Type: "text", Text: string(value.raw)}}
	if image != nil {
		content = append(content, image)
	}
	return toolResult{
		Content: content,
		// Claude Code drops the picture of a result that is an error.
		IsError: name != "get_status" && image == nil && value.failed(),
	}, true
}

// progressToken returns params._meta.progressToken when it is a string or a
// number; other values get no progress notifications. Booleans pass too, as
// they did with the first bridge, which read them as numbers.
func progressToken(meta json.RawMessage) json.RawMessage {
	var fields map[string]json.RawMessage
	if json.Unmarshal(meta, &fields) != nil {
		return nil
	}
	token := fields["progressToken"]
	if len(token) == 0 {
		return nil
	}
	switch c := token[0]; {
	case c == '"', c == '-', c >= '0' && c <= '9', c == 't', c == 'f':
		return token
	}
	return nil
}

// stringField returns fields[key] when it is a JSON string, else "".
func stringField(fields map[string]json.RawMessage, key string) string {
	var value string
	if json.Unmarshal(fields[key], &value) != nil {
		return ""
	}
	return value
}

// reply is one JSON object from Dolgate, or a failure made by the bridge. The
// object is kept as Dolgate wrote it, so agents see Dolgate's own field order
// and values.
type reply struct {
	raw    []byte // compact JSON object
	fields map[string]json.RawMessage
}

func failure(reason string) reply {
	raw := []byte(`{"ready":false,"reason":` + string(encodeValue(reason)) + `,"appRunning":null,"mcpEnabled":null,"authenticated":null,"vaultUnlocked":null}`)
	var fields map[string]json.RawMessage
	_ = json.Unmarshal(raw, &fields)
	return reply{raw: raw, fields: fields}
}

// failed reports whether a tool result is an error: a refusal (a reason and
// no state) or an operation that failed, has an unknown outcome or was
// cancelled.
func (r reply) failed() bool {
	if _, ok := r.fields["state"]; !ok {
		reason, ok := r.fields["reason"]
		return ok && string(reason) != "null"
	}
	switch stringField(r.fields, "state") {
	case "failed", "unknown", "cancelled":
		return true
	}
	return false
}

// withNextStep adds the nextStep that steps has for the reason, unless the
// reply has one.
func (r reply) withNextStep(steps map[string]string) reply {
	if _, ok := r.fields["nextStep"]; ok {
		return r
	}
	hint, ok := steps[stringField(r.fields, "reason")]
	if !ok {
		return r
	}
	value := encodeValue(hint)
	raw := make([]byte, 0, len(r.raw)+len(value)+12)
	raw = append(raw, r.raw[:len(r.raw)-1]...)
	if len(r.fields) > 0 {
		raw = append(raw, ',')
	}
	raw = append(raw, `"nextStep":`...)
	raw = append(raw, value...)
	raw = append(raw, '}')
	fields := make(map[string]json.RawMessage, len(r.fields)+1)
	maps.Copy(fields, r.fields)
	fields["nextStep"] = value
	return reply{raw: raw, fields: fields}
}

// lineWriter writes whole lines, so concurrent calls never interleave.
type lineWriter struct {
	mu sync.Mutex
	w  io.Writer
}

func (o *lineWriter) write(v any) {
	line := encodeLine(v)
	o.mu.Lock()
	defer o.mu.Unlock()
	_, _ = o.w.Write(line)
}

// encodeLine encodes v as one line of JSON. Like the app, it leaves <, > and &
// unescaped so command output stays readable.
func encodeLine(v any) []byte {
	var b bytes.Buffer
	encoder := json.NewEncoder(&b)
	encoder.SetEscapeHTML(false)
	if encoder.Encode(v) != nil {
		return nil
	}
	return b.Bytes()
}

func encodeValue(v any) []byte {
	return bytes.TrimSuffix(encodeLine(v), []byte("\n"))
}
