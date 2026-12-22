package ingest

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"

	"google.golang.org/protobuf/proto"

	"github.com/spotify/confidence-resolver/openfeature-provider/go/confidence/internal/s2wpb/wasmpb"
)

type server struct {
	mu       sync.Mutex
	statuses []int // served in order; 200 once exhausted
	got      []request
	block    chan struct{}
}

type request struct {
	path, auth, contentType, body string
}

func (s *server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if s.block != nil {
		<-s.block
	}
	body, _ := io.ReadAll(r.Body)
	s.mu.Lock()
	s.got = append(s.got, request{r.URL.Path, r.Header.Get("Authorization"), r.Header.Get("Content-Type"), string(body)})
	status := 200
	if len(s.statuses) > 0 {
		status, s.statuses = s.statuses[0], s.statuses[1:]
	}
	s.mu.Unlock()
	w.WriteHeader(status)
}

func newShipper(t *testing.T, s *server, queue int) *Shipper {
	srv := httptest.NewServer(s)
	t.Cleanup(srv.Close)
	sh := New(Config{BaseURL: srv.URL, Client: srv.Client(), QueueSize: queue})
	sh.backoff = time.Millisecond
	return sh
}

// Every delivery, retries included, carries the batch merged with the host's send time on one
// WriteFlagLogsRequest (protobuf concatenation), so ingestion can correct host clock skew.
func TestShipsWithSendTime(t *testing.T) {
	s := &server{}
	sh := newShipper(t, s, 0)
	batch, err := proto.Marshal(&wasmpb.WriteFlagLogsRequest{Telemetry: []*wasmpb.ResolverTelemetry{{}}})
	if err != nil {
		t.Fatal(err)
	}
	before := time.Now()
	sh.Enqueue(batch, "tok-a")
	sh.Enqueue(batch, "tok-b")
	if err := sh.Close(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(s.got) != 2 {
		t.Fatalf("requests: %d", len(s.got))
	}
	for i, want := range []string{"Bearer tok-a", "Bearer tok-b"} {
		if s.got[i].path != "/v1/flagLogs:write" || s.got[i].auth != want || s.got[i].contentType != "application/x-protobuf" {
			t.Errorf("request %d: %+v", i, s.got[i])
		}
		var req wasmpb.WriteFlagLogsRequest
		if err := proto.Unmarshal([]byte(s.got[i].body), &req); err != nil {
			t.Fatal(err)
		}
		if len(req.GetTelemetry()) != 1 {
			t.Errorf("body %q: the batch's fields were lost", s.got[i].body)
		}
		sent := req.GetSendTime().AsTime()
		if sent.Before(before) || time.Now().Before(sent) {
			t.Errorf("send time %v outside [%v, %v]", sent, before, time.Now())
		}
	}
}

func TestRetries(t *testing.T) {
	for name, tc := range map[string]struct {
		statuses []int
		requests int
		failed   uint64
	}{
		"5xx then ok":        {[]int{503, 500}, 3, 0},
		"429 then ok":        {[]int{429}, 2, 0},
		"exhausted":          {[]int{503, 503, 503}, 3, 1},
		"4xx is not retried": {[]int{400}, 1, 1},
	} {
		t.Run(name, func(t *testing.T) {
			s := &server{statuses: tc.statuses}
			sh := newShipper(t, s, 0)
			sh.Enqueue([]byte{}, "t") // a valid (empty) WriteFlagLogsRequest
			if err := sh.Close(context.Background()); err != nil {
				t.Fatal(err)
			}
			if len(s.got) != tc.requests || sh.Failed() != tc.failed {
				t.Errorf("requests=%d failed=%d, want %d %d", len(s.got), sh.Failed(), tc.requests, tc.failed)
			}
			for _, r := range s.got { // every attempt, retries included, is stamped
				var req wasmpb.WriteFlagLogsRequest
				if err := proto.Unmarshal([]byte(r.body), &req); err != nil {
					t.Fatal(err)
				}
				if req.GetSendTime().AsTime().IsZero() {
					t.Errorf("attempt body %q carries no send time", r.body)
				}
			}
		})
	}
}

func TestFullQueueDropsWithoutBlocking(t *testing.T) {
	s := &server{block: make(chan struct{})}
	sh := newShipper(t, s, 1)
	sent := 0
	for range 10 {
		if sh.Enqueue([]byte("b"), "t") {
			sent++
		}
	}
	// One batch in flight (blocked in the server), one queued; the rest dropped.
	if sh.Dropped() < 8 || sent+int(sh.Dropped()) != 10 {
		t.Errorf("sent=%d dropped=%d", sent, sh.Dropped())
	}
	close(s.block)
	if err := sh.Close(context.Background()); err != nil {
		t.Fatal(err)
	}
	if sh.Enqueue([]byte("late"), "t") {
		t.Error("enqueue after close accepted")
	}
}

func TestCloseHonoursDeadline(t *testing.T) {
	s := &server{block: make(chan struct{})}
	defer close(s.block)
	sh := newShipper(t, s, 0)
	sh.Enqueue([]byte("b"), "t")
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
	defer cancel()
	if err := sh.Close(ctx); err == nil {
		t.Error("Close returned before the queue drained")
	}
}
