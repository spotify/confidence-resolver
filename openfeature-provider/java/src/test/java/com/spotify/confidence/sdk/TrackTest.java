package com.spotify.confidence.sdk;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

import com.spotify.confidence.flags.wasm.v1.TrackedEvents;
import com.spotify.confidence.flags.wasm.v1.WriteFlagLogsRequest;
import com.spotify.confidence.sdk.internal.engine.ExposureMode;
import com.spotify.confidence.sdk.internal.testutil.TestBackend;
import dev.openfeature.sdk.ImmutableContext;
import dev.openfeature.sdk.MutableContext;
import dev.openfeature.sdk.MutableTrackingEventDetails;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;

/**
 * Tracked events are best-effort telemetry delivered with the module's flag logs, as
 * WriteFlagLogsRequest.tracked_events; nothing here may throw or log an assignment.
 */
class TrackTest {

  private final List<Object> cleanup = new ArrayList<>();

  @AfterEach
  void tearDown() {
    for (int i = cleanup.size() - 1; i >= 0; i--) {
      Object c = cleanup.get(i);
      try {
        if (c instanceof OpenFeatureLocalResolveProvider p) {
          p.shutdown();
        } else if (c instanceof AutoCloseable a) {
          a.close();
        }
      } catch (Exception ignored) {
        // cleanup only
      }
    }
  }

  private record Started(OpenFeatureLocalResolveProvider provider, TestBackend backend) {}

  private Started started() {
    TestBackend backend = new TestBackend();
    cleanup.add(backend);
    backend.publish(TestBackend.module("basic.wasm"), "log-token", "\"v1\"");
    OpenFeatureLocalResolveProvider provider =
        new OpenFeatureLocalResolveProvider(
            LocalProviderConfig.builder()
                .httpClientFactory(() -> backend.client())
                .cdnBaseUrl(backend.cdnUrl())
                .ingestBaseUrl(backend.ingestUrl())
                .retryInterval(Duration.ofMillis(5))
                .statePollInterval(Duration.ofMillis(10))
                .initializationTimeout(Duration.ofSeconds(5))
                .exposureMode(ExposureMode.DEDUPLICATED)
                .instances(2)
                .build(),
            TestBackend.SECRET,
            backend.hexKey());
    cleanup.add(provider);
    provider.initialize(new ImmutableContext());
    return new Started(provider, backend);
  }

  private List<TrackedEvents> tracked(TestBackend backend) {
    List<TrackedEvents> out = new ArrayList<>();
    for (WriteFlagLogsRequest req : backend.logs()) {
      out.addAll(req.getTrackedEventsList());
    }
    return out;
  }

  @Test
  void deliversTrackedEventsWithTheFlagLogs() {
    Started started = started();
    MutableContext user = new MutableContext("user-1").add("email", "user@example.com");
    started
        .provider()
        .track("purchased", user, new MutableTrackingEventDetails(9.99d).add("sku", "ABC-123"));
    // An explicit 0 stays a value; a value-less event goes out without one.
    started
        .provider()
        .track("seen-page", new MutableContext("user-2"), new MutableTrackingEventDetails(0d));
    started.provider().track("background-tick", null, null);
    started.provider().shutdown();

    List<TrackedEvents> records = tracked(started.backend());
    assertEquals(3, records.size());

    TrackedEvents first = records.get(0);
    assertEquals("user-1", first.getContext().getFieldsMap().get("targeting_key").getStringValue());
    assertEquals(
        "user@example.com", first.getContext().getFieldsMap().get("email").getStringValue());
    TrackedEvents.Event event = first.getEvents(0);
    assertEquals("eventDefinitions/purchased", event.getEventDefinition());
    assertEquals(9.99, event.getPayload().getFieldsMap().get("value").getNumberValue(), 1e-9);
    assertEquals("ABC-123", event.getPayload().getFieldsMap().get("sku").getStringValue());
    assertTrue(event.getEventTime().getSeconds() > 0, "the module stamps its current time");

    TrackedEvents second = records.get(1);
    assertEquals(
        "user-2", second.getContext().getFieldsMap().get("targeting_key").getStringValue());
    assertEquals(
        0d, second.getEvents(0).getPayload().getFieldsMap().get("value").getNumberValue(), 1e-9);

    TrackedEvents third = records.get(2);
    assertEquals("eventDefinitions/background-tick", third.getEvents(0).getEventDefinition());
    assertFalse(third.getEvents(0).getPayload().getFieldsMap().containsKey("value"));

    // Tracking is not evaluation: no assignment was logged.
    for (WriteFlagLogsRequest req : started.backend().logs()) {
      assertTrue(req.getFlagAssignedList().isEmpty());
    }
  }
}
