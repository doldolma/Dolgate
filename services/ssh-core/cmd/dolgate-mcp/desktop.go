package main

import (
	"bytes"
	"encoding/json"
	"slices"
	"sync"
	"sync/atomic"
	"time"

	"github.com/google/uuid"
)

// A call that works on a remote desktop differs from the others. The bridge
// names the request, so that a line sent twice clicks once. It keeps asking
// until the operation is done, because each question an agent has to ask costs
// a model call. It gives the picture as an image, and it stops the operation
// when the client gives up on the call.

// desktopTools take a requestId that agents do not see. The other desktop
// tools answer at once.
var desktopTools = []string{"desktop_connect", "desktop_disconnect", "desktop_screenshot", "desktop_execute_actions", "desktop_wait"}

const (
	// callLimit bounds such a call. Some clients give up after a minute.
	callLimit = 50 * time.Second
	// appPatience is how long Dolgate waits for an operation before it answers
	// that it goes on (DESKTOP_PATIENCE_MS in external-mcp/operations.ts).
	appPatience = 12 * time.Second
)

// desktopSteps replace nextSteps for these calls: an agent does not know their
// requestId, and what counts is what the screen shows now.
var desktopSteps = map[string]string{
	"app_unreachable": "Open Dolgate. If it is already open, ask the user to check this client's registration in Dolgate's MCP menu > Setup. The actions may have been sent, so look with desktop_screenshot before you repeat any of them.",
}

// desktopCall is a call that works on a remote desktop, from when it was read.
type desktopCall struct {
	requestID string
	// operation names what to cancel, as cancel_operation takes it.
	operation json.RawMessage
	cancelled atomic.Bool
}

// desktopCalls are the calls in progress by JSON-RPC id, and the operations
// that went on after their call was answered.
type desktopCalls struct {
	mu         sync.Mutex
	calls      map[string]*desktopCall
	unfinished map[string]bool
	cancelling sync.WaitGroup
}

// track notes a tools/call that works on a remote desktop when it is read,
// so that a cancel finds it even while it waits for its turn.
func (d *desktopCalls) track(req map[string]json.RawMessage) {
	var params struct {
		Name      string `json:"name"`
		Arguments struct {
			OperationID string `json:"operationId"`
		} `json:"arguments"`
	}
	_ = json.Unmarshal(req["params"], &params)
	d.mu.Lock()
	defer d.mu.Unlock()
	call := &desktopCall{}
	switch {
	case slices.Contains(desktopTools, params.Name):
		call.requestID = uuid.NewString()
		call.operation = encodeValue(map[string]string{"requestId": call.requestID})
	case params.Name == "get_operation" && d.unfinished[params.Arguments.OperationID]:
		call.operation = encodeValue(map[string]string{"operationId": params.Arguments.OperationID})
	default:
		return
	}
	if d.calls == nil {
		d.calls, d.unfinished = map[string]*desktopCall{}, map[string]bool{}
	}
	d.calls[string(req["id"])] = call
}

func (d *desktopCalls) of(id json.RawMessage) *desktopCall {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.calls[string(id)]
}

func (d *desktopCalls) done(id json.RawMessage) {
	d.mu.Lock()
	defer d.mu.Unlock()
	delete(d.calls, string(id))
}

// remember keeps the id of an operation that goes on, so that the agent's
// get_operation is answered in the same way.
func (d *desktopCalls) remember(answer reply) {
	id := stringField(answer.fields, "operationId")
	if id == "" {
		return
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	if answer.ended() {
		delete(d.unfinished, id)
	} else {
		d.unfinished[id] = true
	}
}

// cancel handles notifications/cancelled for a call in progress.
func (s *server) cancel(params json.RawMessage) {
	var fields map[string]json.RawMessage
	if json.Unmarshal(params, &fields) == nil {
		s.stop(s.desktop.of(fields["requestId"]))
	}
}

// cancelAll stops what still works on a remote desktop when the client is gone.
func (s *server) cancelAll() {
	s.desktop.mu.Lock()
	calls := []*desktopCall{}
	for _, call := range s.desktop.calls {
		calls = append(calls, call)
	}
	s.desktop.mu.Unlock()
	for _, call := range calls {
		s.stop(call)
	}
}

func (s *server) stop(call *desktopCall) {
	if call == nil || call.cancelled.Swap(true) {
		return
	}
	// The reading goroutine must not wait for Dolgate.
	s.desktop.cancelling.Go(func() { s.forward("cancel_operation", call.operation) })
}

// operate forwards the call and asks on until the operation has ended, a
// person has to do something, or the client may give up.
func (s *server) operate(name string, arguments json.RawMessage, call *desktopCall) reply {
	start := time.Now()
	if call.cancelled.Load() {
		return reply{}
	}
	if call.requestID != "" {
		arguments = withRequestID(arguments, call.requestID)
	}
	answer := s.forward(name, arguments)
	for answer.goesOn() {
		ask := encodeValue(map[string]string{"operationId": stringField(answer.fields, "operationId")})
		if call.cancelled.Load() {
			// The cancel may have come before Dolgate knew the operation.
			s.forward("cancel_operation", ask)
			break
		}
		if time.Since(start)+appPatience > callLimit {
			break
		}
		asked := time.Now()
		answer = s.forward("get_operation", ask)
		if answer.goesOn() && time.Since(asked) < time.Second {
			time.Sleep(time.Second)
		}
	}
	s.desktop.remember(answer)
	return answer
}

func withRequestID(arguments json.RawMessage, id string) json.RawMessage {
	var fields map[string]json.RawMessage
	if json.Unmarshal(arguments, &fields) != nil || fields == nil {
		return arguments
	}
	fields["requestId"] = encodeValue(id)
	return encodeValue(fields)
}

// goesOn reports an operation that has not ended and does not wait for a person.
func (r reply) goesOn() bool {
	return stringField(r.fields, "operationId") != "" && !r.ended() && stringField(r.fields, "state") != "waiting_auth"
}

func (r reply) ended() bool {
	switch stringField(r.fields, "state") {
	case "queued", "connecting", "running", "waiting_auth", "cancelling":
		return false
	}
	return true
}

type imageContent struct {
	Type     string `json:"type"`
	Data     string `json:"data"`
	MimeType string `json:"mimeType"`
}

// takePicture takes the picture out of the reply. Models see one only when it
// is an image of its own.
func (r reply) takePicture() (reply, *imageContent) {
	picture, ok := r.fields["picture"]
	image := &imageContent{}
	if !ok || json.Unmarshal(picture, image) != nil || image.Data == "" {
		return r, nil
	}
	image.Type = "image"
	before, after, _ := bytes.Cut(r.raw, append([]byte(`"picture":`), picture...))
	if trimmed, ok := bytes.CutSuffix(before, []byte(",")); ok {
		before = trimmed
	} else {
		after = bytes.TrimPrefix(after, []byte(","))
	}
	return reply{raw: slices.Concat(before, after), fields: r.fields}, image
}
