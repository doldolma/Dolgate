package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"io"
	"os"
	"os/exec"
	"reflect"
	"regexp"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
	"unicode/utf8"
)

// TestMain lets a test run the real command in a child process:
// DOLGATE_MCP_RUN holds its arguments as a JSON array, and
// DOLGATE_MCP_RELEASE=true makes it a release build. DOLGATE_MCP_HELPER
// names one of helpers to run instead.
func TestMain(m *testing.M) {
	if name := os.Getenv("DOLGATE_MCP_HELPER"); name != "" {
		os.Exit(helpers[name]())
	}
	if os.Getenv("DOLGATE_MCP_RELEASE") == "true" {
		releaseBuild = "true"
	}
	if encoded := os.Getenv("DOLGATE_MCP_RUN"); encoded != "" {
		var args []string
		if err := json.Unmarshal([]byte(encoded), &args); err != nil {
			os.Exit(99)
		}
		os.Exit(run(args))
	}
	os.Exit(m.Run())
}

// helpers are jobs other than the command that a test runs in a child
// process.
var helpers = map[string]func() int{}

// childCommand runs the command with args in a child process.
func childCommand(t *testing.T, args ...string) *exec.Cmd {
	t.Helper()
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	encoded, _ := json.Marshal(args)
	cmd := exec.Command(self, "-test.run=^$")
	cmd.Env = append(os.Environ(), "DOLGATE_MCP_RUN="+string(encoded))
	return cmd
}

func testCatalog(t *testing.T) *catalog {
	t.Helper()
	tools, err := loadCatalog()
	if err != nil {
		t.Fatal(err)
	}
	return tools
}

// transcript runs the server over the given lines and returns every output
// line decoded, in order, with the exit code.
func transcript(t *testing.T, forward func(string, json.RawMessage) reply, lines ...string) ([]map[string]any, int) {
	t.Helper()
	var out bytes.Buffer
	s := &server{out: &lineWriter{w: &out}, tools: testCatalog(t), forward: forward}
	code := s.serve(strings.NewReader(strings.Join(lines, "")))
	var messages []map[string]any
	for _, line := range strings.Split(strings.TrimSuffix(out.String(), "\n"), "\n") {
		if line == "" {
			continue
		}
		var message map[string]any
		if err := json.Unmarshal([]byte(line), &message); err != nil {
			t.Fatalf("output is not JSON: %q", line)
		}
		messages = append(messages, message)
	}
	return messages, code
}

func replyOf(raw string) reply {
	var fields map[string]json.RawMessage
	if err := json.Unmarshal([]byte(raw), &fields); err != nil {
		panic(err)
	}
	return reply{raw: []byte(raw), fields: fields}
}

func fixed(raw string) func(string, json.RawMessage) reply {
	return func(string, json.RawMessage) reply { return replyOf(raw) }
}

func byID(messages []map[string]any) map[string]map[string]any {
	found := map[string]map[string]any{}
	for _, message := range messages {
		if id, ok := message["id"]; ok {
			encoded, _ := json.Marshal(id)
			found[string(encoded)] = message
		}
	}
	return found
}

func toolText(t *testing.T, message map[string]any) (map[string]any, bool) {
	t.Helper()
	result, ok := message["result"].(map[string]any)
	if !ok {
		t.Fatalf("no result in %v", message)
	}
	content := result["content"].([]any)
	if len(content) != 1 {
		t.Fatalf("content = %v", content)
	}
	item := content[0].(map[string]any)
	if item["type"] != "text" {
		t.Fatalf("content type = %v", item["type"])
	}
	var value map[string]any
	if err := json.Unmarshal([]byte(item["text"].(string)), &value); err != nil {
		t.Fatalf("text is not a JSON object: %v", item["text"])
	}
	return value, result["isError"].(bool)
}

func TestCatalog(t *testing.T) {
	tools := testCatalog(t)
	want := []string{"get_status", "list_hosts", "get_host", "run_command", "list_files", "upload_file", "download_file", "get_operation", "cancel_operation",
		"list_port_forwards", "port_forward", "save_host", "delete_host", "list_credentials", "list_groups", "save_group", "delete_group", "save_notes", "list_snippets", "snippet",
		"desktop_list_sessions", "desktop_connect", "desktop_get_info", "desktop_screenshot", "desktop_execute_actions", "desktop_wait", "desktop_disconnect"}
	if !reflect.DeepEqual(tools.names, want) {
		t.Fatalf("tools = %v", tools.names)
	}
	for _, text := range []string{"get_operation", "requestId", "If a result says truncated, narrow the output with head, tail or grep and run again."} {
		if !strings.Contains(tools.instructions, text) {
			t.Errorf("instructions lack %q", text)
		}
	}
	// Some clients cut the instructions after 2,000 characters.
	if n := utf8.RuneCountInString(tools.instructions); n > 2000 {
		t.Errorf("instructions have %d characters", n)
	}
	if bytes.ContainsAny(tools.tools, "\n\r") {
		t.Error("tools/list must stay on one line")
	}
	var definitions []json.RawMessage
	if err := json.Unmarshal(tools.tools, &definitions); err != nil {
		t.Fatal(err)
	}
	for i, definition := range definitions {
		// Codex drops every description of a longer one.
		if len(definition) > 5000 {
			t.Errorf("%s: %d bytes", tools.names[i], len(definition))
		}
	}
	var list []struct {
		Name        string `json:"name"`
		Description string `json:"description"`
		InputSchema struct {
			Type                 string                     `json:"type"`
			Properties           map[string]json.RawMessage `json:"properties"`
			Required             []string                   `json:"required"`
			AdditionalProperties *bool                      `json:"additionalProperties"`
		} `json:"inputSchema"`
	}
	if err := json.Unmarshal(tools.tools, &list); err != nil {
		t.Fatal(err)
	}
	descriptions := map[string]string{}
	for _, tool := range list {
		descriptions[tool.Name] = tool.Description
		schema := tool.InputSchema
		if schema.Type != "object" || schema.Required == nil || schema.AdditionalProperties == nil || *schema.AdditionalProperties {
			t.Errorf("%s: schema %+v", tool.Name, schema)
		}
		for _, field := range schema.Required {
			if _, ok := schema.Properties[field]; !ok {
				t.Errorf("%s requires unknown %s", tool.Name, field)
			}
		}
		if tool.Name == "list_files" {
			var remotePath struct{ Description string }
			_ = json.Unmarshal(schema.Properties["remotePath"], &remotePath)
			if remotePath.Description != "Omit to list the SFTP home. Otherwise an absolute SFTP path; it may differ from shell paths." {
				t.Errorf("list_files remotePath: %q", remotePath.Description)
			}
		}
	}
	for _, text := range []string{"one non-interactive command", "SSH host saved in Dolgate", "truncated:true means the output was cut"} {
		if !strings.Contains(descriptions["run_command"], text) {
			t.Errorf("run_command description lacks %q", text)
		}
	}
}

// The hints say what a tool really does: clients decide from them whether to
// ask the user first, so a tool that changes something must never be listed as
// read only here.
func TestAnnotations(t *testing.T) {
	type hints struct {
		ReadOnly    *bool `json:"readOnlyHint"`
		Destructive *bool `json:"destructiveHint"`
		Idempotent  *bool `json:"idempotentHint"`
		OpenWorld   *bool `json:"openWorldHint"`
	}
	var list []struct {
		Name        string `json:"name"`
		Annotations hints  `json:"annotations"`
	}
	if err := json.Unmarshal(testCatalog(t).tools, &list); err != nil {
		t.Fatal(err)
	}
	readOnly := []string{"get_status", "list_hosts", "get_host", "list_files", "get_operation", "list_port_forwards", "list_credentials", "list_groups", "list_snippets",
		"desktop_list_sessions", "desktop_get_info", "desktop_screenshot", "desktop_wait"}
	// Tools that only add something: they never overwrite, delete or stop.
	// What save_notes replaces stays in the notes' history, where the user can restore it.
	// Leaving a desktop closes only what Dolgate opened for the agent, and the remote session goes on.
	additive := []string{"upload_file", "download_file", "save_notes", "desktop_connect", "desktop_disconnect"}
	// Tools that reach a remote host. The others stay in Dolgate.
	remote := []string{"run_command", "list_files", "upload_file", "download_file", "cancel_operation", "port_forward",
		"desktop_connect", "desktop_screenshot", "desktop_execute_actions", "desktop_wait"}
	for _, tool := range list {
		a := tool.Annotations
		if a.ReadOnly == nil || a.Destructive == nil || a.Idempotent == nil || a.OpenWorld == nil {
			t.Errorf("%s: a hint is missing", tool.Name)
			continue
		}
		reads := slices.Contains(readOnly, tool.Name)
		if *a.ReadOnly != reads {
			t.Errorf("%s: readOnlyHint %v", tool.Name, *a.ReadOnly)
		}
		if want := !reads && !slices.Contains(additive, tool.Name); *a.Destructive != want {
			t.Errorf("%s: destructiveHint %v", tool.Name, *a.Destructive)
		}
		if *a.OpenWorld != slices.Contains(remote, tool.Name) {
			t.Errorf("%s: openWorldHint %v", tool.Name, *a.OpenWorld)
		}
		if reads && !*a.Idempotent {
			t.Errorf("%s: a read is idempotent", tool.Name)
		}
		if tool.Name == "run_command" && *a.Idempotent {
			t.Error("run_command: running a command again may do more")
		}
	}
}

// Some model APIs refuse a tool whose schema has oneOf, anyOf or allOf at the
// top, and an object argument without properties tells an agent nothing about
// what goes into it.
func TestSchemas(t *testing.T) {
	var list []struct {
		Name        string                     `json:"name"`
		InputSchema map[string]json.RawMessage `json:"inputSchema"`
	}
	if err := json.Unmarshal(testCatalog(t).tools, &list); err != nil {
		t.Fatal(err)
	}
	for _, tool := range list {
		for _, key := range []string{"oneOf", "anyOf", "allOf", "not", "enum"} {
			if _, ok := tool.InputSchema[key]; ok {
				t.Errorf("%s: %s at the top of the schema", tool.Name, key)
			}
		}
		var properties map[string]struct {
			Type       string                     `json:"type"`
			Properties map[string]json.RawMessage `json:"properties"`
		}
		if err := json.Unmarshal(tool.InputSchema["properties"], &properties); err != nil {
			t.Fatal(err)
		}
		for name, property := range properties {
			if property.Type == "" || property.Type == "object" && len(property.Properties) == 0 {
				t.Errorf("%s.%s says nothing about its value", tool.Name, name)
			}
		}
	}
}

func TestInitialize(t *testing.T) {
	for requested, expected := range map[string]string{
		`"2024-11-05"`: "2024-11-05",
		`"2025-03-26"`: "2025-03-26",
		`"2025-06-18"`: "2025-06-18",
		`"2025-11-25"`: "2025-11-25",
		`"2099-01-01"`: latestProtocol,
		`20250618`:     latestProtocol,
		`null`:         latestProtocol,
	} {
		messages, _ := transcript(t, nil, `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":`+requested+`}}`+"\n")
		result := messages[0]["result"].(map[string]any)
		if result["protocolVersion"] != expected {
			t.Errorf("%s: protocolVersion %v", requested, result["protocolVersion"])
		}
		if !reflect.DeepEqual(result["capabilities"], map[string]any{"tools": map[string]any{}}) ||
			!reflect.DeepEqual(result["serverInfo"], map[string]any{"name": "dolgate", "version": "0.1.0"}) ||
			result["instructions"] != testCatalog(t).instructions {
			t.Errorf("initialize result %v", result)
		}
	}
	messages, _ := transcript(t, nil, `{"id":1,"method":"initialize"}`+"\n", `{"id":2,"method":"initialize","params":[1]}`+"\n")
	for _, message := range messages {
		if message["result"].(map[string]any)["protocolVersion"] != latestProtocol {
			t.Errorf("without params: %v", message)
		}
	}
}

func TestMessages(t *testing.T) {
	var calls atomic.Int32
	forward := func(string, json.RawMessage) reply {
		calls.Add(1)
		return replyOf(`{"version":1,"ready":true,"reason":null}`)
	}
	messages, code := transcript(t, forward,
		`{"jsonrpc":"2.0","method":"notifications/initialized"}`+"\n",
		`{"jsonrpc":"2.0","method":"tools/call","params":{"name":"get_status"}}`+"\n",
		`{"jsonrpc":"2.0","id":null,"method":"ping"}`+"\n",
		`{"jsonrpc":"2.0","id":"a","method":"ping"}`+"\n",
		"not json\n",
		"[1,2]\n",
		"null\n",
		"\n",
		`{"jsonrpc":"2.0","id":3,"method":"resources/list"}`+"\n",
		`{"jsonrpc":"2.0","id":4,"method":7}`+"\n",
		`{"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"rm_rf"}}`+"\n",
		`{"jsonrpc":"2.0","id":6,"method":"tools/call"}`+"\n",
		`{"jsonrpc":"2.0","id":7,"method":"tools/list"}`+"\n",
		`{"jsonrpc":"2.0","id":8,"method":"tools/call","params":{"name":"get_status"}}`+"\r\n",
	)
	if code != 0 {
		t.Fatalf("exit %d", code)
	}
	if calls.Load() != 1 {
		t.Errorf("forwarded %d calls, want 1 (requests without id are ignored)", calls.Load())
	}
	parseErrors, nullPings := 0, 0
	for _, message := range messages {
		if message["jsonrpc"] != "2.0" {
			t.Errorf("jsonrpc missing: %v", message)
		}
		if id, ok := message["id"]; ok && id == nil {
			switch {
			case reflect.DeepEqual(message["error"], map[string]any{"code": -32700.0, "message": "Parse error"}):
				parseErrors++
			case reflect.DeepEqual(message["result"], map[string]any{}):
				nullPings++
			default:
				t.Errorf("unexpected %v", message)
			}
		}
	}
	if parseErrors != 4 || nullPings != 1 {
		t.Errorf("parse errors = %d, want 4; pings with a null id = %d, want 1", parseErrors, nullPings)
	}
	found := byID(messages)
	if result := found[`"a"`]["result"]; !reflect.DeepEqual(result, map[string]any{}) {
		t.Errorf("ping: %v", found[`"a"`])
	}
	for _, id := range []string{"3", "4", "5", "6"} {
		if !reflect.DeepEqual(found[id]["error"], map[string]any{"code": -32601.0, "message": "Unsupported method or tool"}) {
			t.Errorf("id %s: %v", id, found[id])
		}
	}
	if tools := found["7"]["result"].(map[string]any)["tools"].([]any); len(tools) != 27 {
		t.Errorf("tools/list returned %d tools", len(tools))
	}
	if value, isError := toolText(t, found["8"]); isError || value["ready"] != true {
		t.Errorf("get_status: %v %v", value, isError)
	}
}

// TestMalformedLines checks lines that no client should send, against what
// the first bridge did with them.
func TestMalformedLines(t *testing.T) {
	var calls atomic.Int32
	forward := func(string, json.RawMessage) reply {
		calls.Add(1)
		return replyOf(`{"version":1,"ready":true}`)
	}
	var out bytes.Buffer
	s := &server{out: &lineWriter{w: &out}, tools: testCatalog(t), forward: forward}
	code := s.serve(strings.NewReader(strings.Join([]string{
		"\xef\xbb\xbf" + `{"jsonrpc":"2.0","id":"bom","method":"ping"}`,
		`{"jsonrpc":"2.0","id":"a\xff","method":"ping"}`,
		`{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"run_command","arguments":{"command":"\xc3"}}}`,
		`{"jsonrpc":"2.0","id":2,"method":"ping","pad":"\x00"}`,
		"\xef\xbb\xbf",
		`{"jsonrpc":"2.0","id":"after","method":"ping"}`,
	}, "\n") + "\n"))
	if code != 0 || calls.Load() != 0 {
		t.Fatalf("exit %d after forwarding %d calls", code, calls.Load())
	}
	if !utf8.Valid(out.Bytes()) {
		t.Errorf("output is not UTF-8: %q", out.String())
	}
	parseError := `{"jsonrpc":"2.0","id":null,"error":{"code":-32700,"message":"Parse error"}}`
	want := []string{
		`{"jsonrpc":"2.0","id":"bom","result":{}}`,
		parseError,
		parseError,
		parseError,
		parseError,
		`{"jsonrpc":"2.0","id":"after","result":{}}`,
	}
	if got := strings.Split(strings.TrimSuffix(out.String(), "\n"), "\n"); !reflect.DeepEqual(got, want) {
		t.Errorf("got\n%s\nwant\n%s", strings.Join(got, "\n"), strings.Join(want, "\n"))
	}
}

func TestForwardedArguments(t *testing.T) {
	var mu sync.Mutex
	got := map[string]string{}
	forward := func(name string, arguments json.RawMessage) reply {
		mu.Lock()
		defer mu.Unlock()
		got[name] = string(arguments)
		return replyOf(`{"version":1,"state":"succeeded"}`)
	}
	transcript(t, forward,
		`{"id":1,"method":"tools/call","params":{"name":"list_hosts"}}`+"\n",
		`{"id":2,"method":"tools/call","params":{"name":"get_status","arguments":null}}`+"\n",
		`{"id":3,"method":"tools/call","params":{"name":"run_command","arguments":{"hostId":"h","command":"echo <a> & b"}}}`+"\n",
	)
	want := map[string]string{"list_hosts": "{}", "get_status": "null", "run_command": `{"hostId":"h","command":"echo <a> & b"}`}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("forwarded %v", got)
	}
}

func TestProgress(t *testing.T) {
	for _, tc := range []struct {
		meta, reply string
		token       any
		message     any
	}{
		{`{"progressToken":7}`, `{"version":1,"state":"pending"}`, 7.0, "pending"},
		{`{"progressToken":"abc"}`, `{"version":1,"ready":true}`, "abc", "Response received"},
		{`{"progressToken":-1.5}`, `{"version":1,"state":null}`, -1.5, nil},
		{`{"progressToken":false}`, `{"version":1}`, false, "Response received"},
		{`{"progressToken":null}`, `{"version":1}`, nil, nil},
		{`{"progressToken":{"a":1}}`, `{"version":1}`, nil, nil},
		{`{}`, `{"version":1}`, nil, nil},
		{`[7]`, `{"version":1}`, nil, nil},
	} {
		messages, _ := transcript(t, fixed(tc.reply), `{"id":1,"method":"tools/call","params":{"name":"list_hosts","_meta":`+tc.meta+`}}`+"\n")
		if tc.token == nil {
			if len(messages) != 1 {
				t.Errorf("%s: got %v", tc.meta, messages)
			}
			continue
		}
		if len(messages) != 3 || messages[2]["id"] != 1.0 {
			t.Fatalf("%s: got %v", tc.meta, messages)
		}
		for i, want := range []map[string]any{
			{"progressToken": tc.token, "progress": 0.0, "message": "Contacting Dolgate"},
			{"progressToken": tc.token, "progress": 1.0, "message": tc.message},
		} {
			if messages[i]["method"] != "notifications/progress" || !reflect.DeepEqual(messages[i]["params"], want) {
				t.Errorf("%s: notification %d = %v", tc.meta, i, messages[i])
			}
			if _, ok := messages[i]["id"]; ok {
				t.Errorf("notification has an id: %v", messages[i])
			}
		}
	}
}

func TestIsError(t *testing.T) {
	for _, tc := range []struct {
		name, reply string
		isError     bool
	}{
		{"get_status", `{"version":1,"ready":false,"reason":"mcp_disabled"}`, false},
		{"get_status", `{"version":1,"state":"failed"}`, false},
		{"list_hosts", `{"version":1,"reason":"mcp_disabled"}`, true},
		{"list_hosts", `{"version":1,"reason":false}`, true},
		{"list_hosts", `{"version":1,"reason":null}`, false},
		{"list_hosts", `{"version":1,"items":[]}`, false},
		{"run_command", `{"version":1,"state":"succeeded","reason":"x"}`, false},
		{"run_command", `{"version":1,"state":"pending"}`, false},
		{"run_command", `{"version":1,"state":"waiting_auth","reason":"credentials_required"}`, false},
		{"run_command", `{"version":1,"state":"failed"}`, true},
		{"run_command", `{"version":1,"state":"unknown"}`, true},
		{"run_command", `{"version":1,"state":"cancelled"}`, true},
		{"run_command", `{"version":1,"state":null,"reason":"x"}`, false},
	} {
		messages, _ := transcript(t, fixed(tc.reply), `{"id":1,"method":"tools/call","params":{"name":"`+tc.name+`"}}`+"\n")
		if _, isError := toolText(t, messages[0]); isError != tc.isError {
			t.Errorf("%s %s: isError %v", tc.name, tc.reply, isError)
		}
	}
	if _, isError := toolText(t, mustTranscript(t, func(string, json.RawMessage) reply { return failure("app_unreachable") }, "get_status")); isError {
		t.Error("get_status failure is not a tool error")
	}
	if _, isError := toolText(t, mustTranscript(t, func(string, json.RawMessage) reply { return failure("app_unreachable") }, "list_files")); !isError {
		t.Error("a failed list_files is a tool error")
	}
}

func mustTranscript(t *testing.T, forward func(string, json.RawMessage) reply, name string) map[string]any {
	t.Helper()
	messages, _ := transcript(t, forward, `{"id":1,"method":"tools/call","params":{"name":"`+name+`"}}`+"\n")
	return messages[0]
}

func TestNextStep(t *testing.T) {
	// The bridge advises on its own failures only.
	want := map[string]string{
		"app_unreachable":   "Open Dolgate. If it is already open, ask the user to check this client's registration in Dolgate's MCP menu > Setup. If a request may have been sent, check get_operation with the original requestId before retrying.",
		"app_closed":        "The user closed Dolgate while you were using it, so it was not opened again. Ask the user to open it if you should go on.",
		"mcp_disabled":      "MCP is turned off in Dolgate, so Dolgate was not opened. Ask the user to open it and turn on MCP in its MCP menu.",
		"protocol_mismatch": "Restart the MCP client to load the current Dolgate bridge.",
		"unverified_server": "Dolgate could not be verified. Ask the user to restart Dolgate and register this client again in Dolgate's MCP menu > Setup.",
		"invalid_path":      "The Dolgate socket path in this client's MCP settings is invalid. Ask the user to register this client again in Dolgate's MCP menu > Setup.",
	}
	if len(nextSteps) != len(want) {
		t.Errorf("nextSteps %v", nextSteps)
	}
	for reason, text := range want {
		raw := `{"version":1,"ready":false,"reason":"` + reason + `"}`
		message := mustTranscript(t, fixed(raw), "list_hosts")
		item := message["result"].(map[string]any)["content"].([]any)[0].(map[string]any)
		expected := raw[:len(raw)-1] + `,"nextStep":` + string(encodeValue(text)) + "}"
		if item["text"] != expected {
			t.Errorf("%s:\n got %s\nwant %s", reason, item["text"], expected)
		}
	}
	// Dolgate gives the nextStep for the reasons it reports.
	for _, reason := range []string{"app_starting", "unverified_client", "access_denied", "approval_required", "login_required", "vault_locked"} {
		raw := `{"version":1,"ready":false,"reason":"` + reason + `"}`
		message := mustTranscript(t, fixed(raw), "list_hosts")
		if item := message["result"].(map[string]any)["content"].([]any)[0].(map[string]any); item["text"] != raw {
			t.Errorf("%s: %s", reason, item["text"])
		}
	}
	for raw, expected := range map[string]string{
		`{"version":1,"reason":"approval_required","nextStep":"Dolgate's own"}`: `{"version":1,"reason":"approval_required","nextStep":"Dolgate's own"}`,
		`{"version":1,"reason":"app_unreachable","nextStep":"Dolgate's own"}`:   `{"version":1,"reason":"app_unreachable","nextStep":"Dolgate's own"}`,
		`{"version":1,"reason":"protocol_mismatch","nextStep":null}`:            `{"version":1,"reason":"protocol_mismatch","nextStep":null}`,
		`{"version":1,"reason":"not_found"}`:                                    `{"version":1,"reason":"not_found"}`,
		`{"version":1,"reason":null}`:                                           `{"version":1,"reason":null}`,
		`{"version":1,"state":"succeeded"}`:                                     `{"version":1,"state":"succeeded"}`,
		`{"reason":"protocol_mismatch"}`:                                        `{"reason":"protocol_mismatch","nextStep":"Restart the MCP client to load the current Dolgate bridge."}`,
	} {
		message := mustTranscript(t, fixed(raw), "list_hosts")
		item := message["result"].(map[string]any)["content"].([]any)[0].(map[string]any)
		if item["text"] != expected {
			t.Errorf("got %s, want %s", item["text"], expected)
		}
	}
	if got := string(replyOf(`{}`).withNextStep(nextSteps).raw); got != `{}` {
		t.Errorf("empty reply: %s", got)
	}
	if got := string(failure("app_unreachable").withNextStep(nextSteps).raw); !strings.HasPrefix(got, `{"ready":false,"reason":"app_unreachable","appRunning":null,"mcpEnabled":null,"authenticated":null,"vaultUnlocked":null,"nextStep":"Open Dolgate.`) {
		t.Errorf("failure: %s", got)
	}
}

func TestOutputKeepsTextReadable(t *testing.T) {
	message := mustTranscript(t, fixed(`{"version":1,"state":"succeeded","stdout":"a < b && c > d"}`), "run_command")
	var out bytes.Buffer
	(&lineWriter{w: &out}).write(message)
	if !strings.Contains(out.String(), `a < b && c > d`) {
		t.Errorf("escaped output: %s", out.String())
	}
}

func TestLineLimits(t *testing.T) {
	ping := func(length int) string {
		head := `{"id":1,"method":"ping","pad":"`
		return head + strings.Repeat("x", length-len(head)-3) + "\"}\n"
	}
	if line := ping(maxLine); len(line) != maxLine {
		t.Fatalf("line is %d bytes", len(line))
	}
	if messages, code := transcript(t, nil, ping(maxLine)); code != 0 || len(messages) != 1 {
		t.Errorf("longest line: exit %d, %v", code, messages)
	}
	if _, code := transcript(t, nil, ping(maxLine+1)); code != 2 {
		t.Errorf("line one byte too long: exit %d", code)
	}
	if _, code := transcript(t, nil, ping(4<<20)); code != 2 {
		t.Errorf("4 MiB line: exit %d", code)
	}
	if messages, code := transcript(t, nil, `{"id":1,"method":"ping"}`+"\n", `{"id":2,"method":"ping"}`); code != 2 || len(messages) != 1 {
		t.Errorf("unterminated last line: exit %d, %v", code, messages)
	}
	if _, code := transcript(t, nil); code != 0 {
		t.Errorf("empty input: exit %d", code)
	}
}

func TestEndOfInputWaitsForCalls(t *testing.T) {
	forward := func(string, json.RawMessage) reply {
		time.Sleep(100 * time.Millisecond)
		return replyOf(`{"version":1,"state":"succeeded"}`)
	}
	lines := []string{}
	for id := range 5 {
		lines = append(lines, `{"id":`+string(encodeValue(id))+`,"method":"tools/call","params":{"name":"get_operation"}}`+"\n")
	}
	messages, code := transcript(t, forward, lines...)
	if code != 0 || len(messages) != 5 {
		t.Errorf("exit %d after %d responses", code, len(messages))
	}
}

// TestConcurrency checks that 12 calls run at once and that the 65th waiting
// call runs on the reader, which then reads nothing more until it is done.
func TestConcurrency(t *testing.T) {
	var started atomic.Int32
	release := make(chan struct{})
	forward := func(string, json.RawMessage) reply {
		started.Add(1)
		<-release
		return replyOf(`{"version":1,"state":"succeeded"}`)
	}
	reader, writer := io.Pipe()
	var out lockedBuffer
	s := &server{out: &lineWriter{w: &out}, tools: testCatalog(t), forward: forward}
	done := make(chan int)
	go func() { done <- s.serve(reader) }()
	go func() {
		for id := range maxQueued + 2 {
			if _, err := io.WriteString(writer, `{"id":`+string(encodeValue(id))+`,"method":"tools/call","params":{"name":"run_command"}}`+"\n"); err != nil {
				return
			}
		}
		_, _ = io.WriteString(writer, `{"id":"ping","method":"ping"}`+"\n")
		writer.Close()
	}()
	waitFor(t, func() bool { return started.Load() == maxRunning+1 })
	time.Sleep(200 * time.Millisecond)
	if n := started.Load(); n != maxRunning+1 {
		t.Fatalf("%d calls started, want %d running and one on the reader", n, maxRunning+1)
	}
	if strings.Contains(out.String(), `"ping"`) {
		t.Fatal("the reader went on while it ran a call")
	}
	close(release)
	if code := <-done; code != 0 {
		t.Fatalf("exit %d", code)
	}
	if lines := strings.Count(out.String(), "\n"); lines != maxQueued+3 {
		t.Errorf("%d responses, want %d", lines, maxQueued+3)
	}
}

func TestRunArguments(t *testing.T) {
	for _, args := range [][]string{nil, {"--socket"}, {"--socket", "a", "b"}, {"--serve", "x"}, {"socket", "x"}} {
		if code := run(args); code != 2 {
			t.Errorf("%q: exit %d", args, code)
		}
	}
}

func TestOwner(t *testing.T) {
	pattern := regexp.MustCompile(`^[0-9A-F]{8}-[0-9A-F]{4}-4[0-9A-F]{3}-[89AB][0-9A-F]{3}-[0-9A-F]{12}$`)
	first, second := newClient("x").owner, newClient("x").owner
	if !pattern.MatchString(first) || first == second {
		t.Errorf("owners %s %s", first, second)
	}
}

type lockedBuffer struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (l *lockedBuffer) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.b.Write(p)
}

func (l *lockedBuffer) String() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.b.String()
}

func waitFor(t *testing.T, condition func() bool) {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for !condition() {
		if time.Now().After(deadline) {
			t.Fatal("timed out")
		}
		time.Sleep(5 * time.Millisecond)
	}
}

// readLines decodes JSON lines from r until it ends.
func readLines(t *testing.T, r io.Reader) []map[string]any {
	t.Helper()
	var messages []map[string]any
	scanner := bufio.NewScanner(r)
	scanner.Buffer(nil, 16<<20)
	for scanner.Scan() {
		var message map[string]any
		if err := json.Unmarshal(scanner.Bytes(), &message); err != nil {
			t.Fatalf("output is not JSON: %q", scanner.Text())
		}
		messages = append(messages, message)
	}
	return messages
}
