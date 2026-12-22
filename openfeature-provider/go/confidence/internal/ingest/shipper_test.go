package ingest

import (
	"context"
	"encoding/base64"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"

	"google.golang.org/protobuf/proto"

	resolverpb "github.com/spotify/confidence-resolver/openfeature-provider/go/confidence/internal/s2wpb/resolverpb"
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

// newTwoDestShipper wires the primary and Cloudflare fallback destinations to separate servers.
func newTwoDestShipper(t *testing.T, primary, fallback *server) *Shipper {
	psrv := httptest.NewServer(primary)
	t.Cleanup(psrv.Close)
	fsrv := httptest.NewServer(fallback)
	t.Cleanup(fsrv.Close)
	sh := New(Config{
		BaseURL: psrv.URL, FallbackBaseURL: fsrv.URL, Client: psrv.Client(),
		ClientSecret: "s3cret",
	})
	sh.backoff = time.Millisecond
	return sh
}

// logToken returns a bare Ed25519-shaped JWT whose signed `sub` claim names the account,
// as the state-to-wasm compiler issues them. The shipper reads the claim without
// verifying the signature.
func logToken(account string) string {
	payload := fmt.Sprintf(`{"sub":%q,"scope":"logs:write"}`, account)
	return "eyJhbGciOiJFZDI1NTE5IiwidHlwIjoiSldUIn0." +
		base64.RawURLEncoding.EncodeToString([]byte(payload)) + ".c2lnbmF0dXJl"
}

func TestShipsVerbatimWithToken(t *testing.T) {
	s := &server{}
	sh := newShipper(t, s, 0)
	sh.Enqueue([]byte("batch-1"), "tok-a")
	sh.Enqueue([]byte("batch-2"), "tok-b")
	if err := sh.Close(context.Background()); err != nil {
		t.Fatal(err)
	}
	want := []request{
		{"/v1/flagLogs:write", "Bearer tok-a", "application/x-protobuf", "batch-1"},
		{"/v1/flagLogs:write", "Bearer tok-b", "application/x-protobuf", "batch-2"},
	}
	if len(s.got) != 2 || s.got[0] != want[0] || s.got[1] != want[1] {
		t.Errorf("got %+v", s.got)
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
			sh.Enqueue([]byte("b"), "t")
			if err := sh.Close(context.Background()); err != nil {
				t.Fatal(err)
			}
			if len(s.got) != tc.requests || sh.Failed() != tc.failed {
				t.Errorf("requests=%d failed=%d, want %d %d", len(s.got), sh.Failed(), tc.requests, tc.failed)
			}
		})
	}
}

// The primary exhausted its retries: the batch is re-wrapped and retried on the fallback.
func TestFallbackAfterPrimaryExhaustsRetries(t *testing.T) {
	primary := &server{statuses: []int{503, 503, 503}}
	fb := &server{}
	sh := newTwoDestShipper(t, primary, fb)
	sh.Enqueue([]byte("batch-1"), logToken("acc-1"))
	if err := sh.Close(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(primary.got) != 3 {
		t.Errorf("primary requests=%d, want 3", len(primary.got))
	}
	if len(fb.got) != 1 {
		t.Fatalf("fallback requests=%d, want 1", len(fb.got))
	}
	got := fb.got[0]
	if got.path != "/v1/flagLogs:ingest" || got.auth != "ClientSecret s3cret" || got.contentType != "application/x-protobuf" {
		t.Errorf("fallback request %+v", got)
	}
	var wrapped resolverpb.IngestFlagLogsRequest
	if err := proto.Unmarshal([]byte(got.body), &wrapped); err != nil {
		t.Fatal(err)
	}
	if wrapped.AccountId != "acc-1" || string(wrapped.Batch) != "batch-1" {
		t.Errorf("wrapped payload account=%q batch=%q", wrapped.AccountId, wrapped.Batch)
	}
	if sh.Failed() != 0 {
		t.Errorf("Failed()=%d, want 0", sh.Failed())
	}
}

func TestFallbackRetriesAndThenSucceeds(t *testing.T) {
	primary := &server{statuses: []int{503, 503, 503}}
	fb := &server{statuses: []int{503, 503}}
	sh := newTwoDestShipper(t, primary, fb)
	sh.Enqueue([]byte("b"), logToken("acc-1"))
	if err := sh.Close(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(fb.got) != 3 || sh.Failed() != 0 {
		t.Errorf("fallback requests=%d failed=%d, want 3 0", len(fb.got), sh.Failed())
	}
}

// A non-retryable rejection from the primary is still a primary failure: the fallback is tried.
func TestFallbackTriggeredByNonRetryableStatus(t *testing.T) {
	primary := &server{statuses: []int{400}}
	fb := &server{}
	sh := newTwoDestShipper(t, primary, fb)
	sh.Enqueue([]byte("b"), logToken("acc-1"))
	if err := sh.Close(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(primary.got) != 1 || len(fb.got) != 1 || sh.Failed() != 0 {
		t.Errorf("primary=%d fallback=%d failed=%d, want 1 1 0", len(primary.got), len(fb.got), sh.Failed())
	}
}

func TestNoFallbackWhenTokenHasNoAccount(t *testing.T) {
	primary := &server{statuses: []int{503, 503, 503}}
	fb := &server{}
	sh := newTwoDestShipper(t, primary, fb)
	sh.Enqueue([]byte("b"), "t") // not a JWT: no account to attribute the batch to
	if err := sh.Close(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(primary.got) != 3 || len(fb.got) != 0 || sh.Failed() != 1 {
		t.Errorf("primary=%d fallback=%d failed=%d, want 3 0 1", len(primary.got), len(fb.got), sh.Failed())
	}
}

func TestBothDestinationsFailCountsOnce(t *testing.T) {
	primary := &server{statuses: []int{503, 503, 503}}
	fb := &server{statuses: []int{503, 503, 503}}
	sh := newTwoDestShipper(t, primary, fb)
	sh.Enqueue([]byte("b"), logToken("acc-1"))
	if err := sh.Close(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(primary.got) != 3 || len(fb.got) != 3 || sh.Failed() != 1 {
		t.Errorf("primary=%d fallback=%d failed=%d, want 3 3 1", len(primary.got), len(fb.got), sh.Failed())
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
