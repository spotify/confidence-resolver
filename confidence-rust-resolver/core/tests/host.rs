//! Host-layer tests against the shared provider fixtures (openfeature-provider/testdata).

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};

use confidence_resolver_core::pb::confidence::flags::resolver::v1::{
    ResolveFlagsRequest, ResolveFlagsResponse, ResolveReason,
};
use confidence_resolver_core::pb::confidence::flags::wasm::v1::materialization::Record;
use confidence_resolver_core::pb::confidence::flags::wasm::v1::resolve_process_response::error::Code;
use confidence_resolver_core::pb::confidence::flags::wasm::v1::{
    ErrorCode, EvaluateRequest, WriteFlagLogsRequest,
};
use confidence_resolver_core::*;
use prost::Message;
use prost_types::{value::Kind, Struct, Value};

const SECRET: &str = "test-secret";

fn fixture(name: &str) -> Vec<u8> {
    let path = format!(
        "{}/../../openfeature-provider/testdata/modules/{name}",
        env!("CARGO_MANIFEST_DIR")
    );
    std::fs::read(&path).unwrap_or_else(|e| panic!("{path}: {e}"))
}

fn generation(cfg: Config) -> Generation {
    Generation::new(&new_engine().unwrap(), &fixture("basic.wasm"), cfg).unwrap()
}

fn s(v: &str) -> Value {
    Value {
        kind: Some(Kind::StringValue(v.into())),
    }
}

fn n(v: f64) -> Value {
    Value {
        kind: Some(Kind::NumberValue(v)),
    }
}

fn request(unit: &str, flags: &[&str]) -> Vec<u8> {
    ResolveFlagsRequest {
        flags: flags.iter().map(|f| f.to_string()).collect(),
        evaluation_context: Some(Struct {
            fields: BTreeMap::from([("targeting_key".to_string(), s(unit))]),
        }),
        client_secret: SECRET.into(),
        apply: true,
        ..Default::default()
    }
    .encode_to_vec()
}

fn eval(key: &str, default: Value) -> EvaluateRequest {
    EvaluateRequest {
        flag_key: key.into(),
        default_value: Some(default),
        expected_schema: None,
    }
}

fn resolved(step: Step) -> Resolved {
    match step {
        Step::Resolved(r) => r,
        Step::Suspended(s) => panic!("unexpected suspension {s:?}"),
    }
}

fn kind(d: &confidence_resolver_core::pb::confidence::flags::wasm::v1::ResolutionDetails) -> &Kind {
    d.value
        .as_ref()
        .and_then(|v| v.kind.as_ref())
        .expect("value")
}

#[test]
fn evaluates_struct_flag() {
    let mut inst = generation(Config::default()).instance().unwrap();
    let r = resolved(
        inst.resolve(
            &request("u1", &["flags/plain"]),
            &[
                eval("plain.nested.label", s("x")),
                eval("plain.count", n(0.0)),
                eval(
                    "plain.message",
                    Value {
                        kind: Some(Kind::BoolValue(true)),
                    },
                ),
            ],
            true,
        )
        .unwrap(),
    );
    assert_eq!(kind(&r.details[0]), &Kind::StringValue("inner".into()));
    assert_eq!(kind(&r.details[1]), &Kind::NumberValue(42.0));
    assert_eq!(r.details[1].variant, "flags/plain/variants/on");
    assert_eq!(r.details[1].reason(), ResolveReason::Match);
    assert_eq!(r.details[2].error_code(), ErrorCode::TypeMismatch);
    let response = ResolveFlagsResponse::decode(r.response.unwrap().as_slice()).unwrap();
    assert_eq!(response.resolved_flags.len(), 1);
}

#[test]
fn suspends_for_materializations_and_resumes() {
    let g = generation(Config::default());
    let (mut a, mut b) = (g.instance().unwrap(), g.instance().unwrap());
    let record = Record {
        unit: "u1".into(),
        materialization: "materializedSegments/sticky".into(),
        rule: "flags/sticky/rules/paused".into(),
        variant: "flags/sticky/variants/sticky".into(),
    };
    for (records, want, variant) in [
        (vec![record], 99.99, "flags/sticky/variants/sticky"),
        (vec![], 1.0, "flags/sticky/variants/fresh"),
    ] {
        let evals = [eval("sticky.value", n(-1.0))];
        let Step::Suspended(susp) = a
            .resolve(&request("u1", &["flags/sticky"]), &evals, false)
            .unwrap()
        else {
            panic!("expected suspension");
        };
        assert!(!susp.reads.is_empty());
        // Resume on another instance: the process lives in shared memory.
        let r = b.resume(susp, records, &evals, false).unwrap();
        assert_eq!(kind(&r.details[0]), &Kind::NumberValue(want));
        assert_eq!(r.details[0].variant, variant);
    }
}

#[test]
fn discards_suspension() {
    let mut inst = generation(Config::default()).instance().unwrap();
    for _ in 0..3 {
        let Step::Suspended(susp) = inst
            .resolve(&request("u1", &["flags/sticky"]), &[], false)
            .unwrap()
        else {
            panic!("expected suspension");
        };
        inst.discard(susp);
    }
    let r = resolved(
        inst.resolve(&request("u1", &["flags/plain"]), &[], false)
            .unwrap(),
    );
    assert!(r.details.is_empty());
}

#[test]
fn rejects_unknown_client() {
    let mut inst = generation(Config::default()).instance().unwrap();
    let mut req = ResolveFlagsRequest::decode(request("u1", &["flags/plain"]).as_slice()).unwrap();
    req.client_secret = "nope".into();
    match inst.resolve(&req.encode_to_vec(), &[], false) {
        Err(Error::Rejected {
            code: Code::Unauthenticated,
            ..
        }) => {}
        Err(e) => panic!("unexpected error {e}"),
        Ok(_) => panic!("expected rejection"),
    }
}

fn logging_config() -> (Config, Arc<Mutex<Vec<WriteFlagLogsRequest>>>) {
    let logs = Arc::new(Mutex::new(Vec::new()));
    let sink = logs.clone();
    let cfg = Config {
        write_logs: Arc::new(move |b: Vec<u8>| {
            sink.lock()
                .unwrap()
                .push(WriteFlagLogsRequest::decode(b.as_slice()).unwrap())
        }),
        report_failure: Arc::new(|e| panic!("host failure: {e}")),
        ..Config::default()
    };
    (cfg, logs)
}

#[test]
fn flushes_logs_from_any_instance() {
    let (cfg, logs) = logging_config();
    let g = generation(cfg);
    let (mut a, mut b) = (g.instance().unwrap(), g.instance().unwrap());
    for unit in ["u1", "u2", "u3"] {
        resolved(
            a.resolve(&request(unit, &["flags/plain"]), &[], false)
                .unwrap(),
        );
    }
    // Logs live in shared memory: flushing on b emits what a resolved.
    b.flush_logs().unwrap();
    let logs = logs.lock().unwrap();
    let assigned: usize = logs.iter().map(|l| l.flag_assigned.len()).sum();
    assert!(assigned >= 1, "no assignments logged: {logs:?}");
}

#[test]
fn dedupe_filter_suppresses_repeat_applies() {
    let engine = new_engine().unwrap();
    let count = |filter: Filter| {
        let (mut cfg, logs) = logging_config();
        cfg.apply_filter = filter;
        let g = Generation::new(&engine, &fixture("basic.wasm"), cfg).unwrap();
        let mut inst = g.instance().unwrap();
        for _ in 0..5 {
            resolved(
                inst.resolve(&request("u1", &["flags/plain"]), &[], false)
                    .unwrap(),
            );
        }
        inst.flush_logs().unwrap();
        let n: usize = logs
            .lock()
            .unwrap()
            .iter()
            .map(|l| l.flag_assigned.len())
            .sum();
        n
    };
    let never = count(Filter::NeverSeen);
    let dedupe = count(Filter::Dedupe(DedupeFilter::new(&engine, 16).unwrap()));
    let always = count(Filter::AlwaysSeen);
    assert!(never > dedupe, "never={never} dedupe={dedupe}");
    assert_eq!(always, 0);
}

#[test]
fn instances_on_many_threads_share_one_memory() {
    let (cfg, logs) = logging_config();
    let g = generation(cfg);
    let threads: Vec<_> = (0..8)
        .map(|t| {
            let g = g.clone();
            std::thread::spawn(move || {
                let mut inst = g.instance().unwrap();
                inst.warm().unwrap();
                for i in 0..500 {
                    let unit = format!("t{t}-u{i}");
                    let r = resolved(
                        inst.resolve(
                            &request(&unit, &["flags/plain"]),
                            &[eval("plain.count", n(0.0))],
                            false,
                        )
                        .unwrap(),
                    );
                    assert_eq!(kind(&r.details[0]), &Kind::NumberValue(42.0));
                }
                inst
            })
        })
        .collect();
    let mut instances: Vec<_> = threads.into_iter().map(|t| t.join().unwrap()).collect();
    instances[0].flush_logs().unwrap();
    for inst in instances {
        inst.destroy().unwrap();
    }
    assert!(!g.poisoned());
    let assigned: usize = logs
        .lock()
        .unwrap()
        .iter()
        .map(|l| l.flag_assigned.len())
        .sum();
    assert!(assigned > 0);
}

#[test]
fn metrics_snapshot() {
    let g = generation(Config::default());
    let mut inst = g.instance().unwrap();
    resolved(
        inst.resolve(&request("u1", &["flags/plain"]), &[], false)
            .unwrap(),
    );
    if g.optional().metrics_snapshot {
        let text = inst.metrics(false).unwrap().unwrap();
        assert!(!text.is_empty());
    }
}

#[test]
fn rejects_single_threaded_module() {
    match Generation::new(
        &new_engine().unwrap(),
        &fixture("basic-st.wasm"),
        Config::default(),
    ) {
        Err(Error::InvalidModule(msg)) => assert!(
            msg.contains("shared") || msg.contains("host.memory"),
            "{msg}"
        ),
        Err(e) => panic!("unexpected error {e}"),
        Ok(_) => panic!("accepted a single-threaded module"),
    }
}

#[test]
fn resumes_without_store() {
    let mut inst = generation(Config::default()).instance().unwrap();
    let evals = [eval("sticky.value", n(-1.0))];
    let Step::Suspended(susp) = inst
        .resolve(&request("u1", &["flags/sticky"]), &evals, false)
        .unwrap()
    else {
        panic!("expected suspension");
    };
    let r = inst.resume_without_store(susp, &evals, false).unwrap();
    assert_eq!(kind(&r.details[0]), &Kind::NumberValue(-1.0));
    assert_eq!(
        r.details[0].reason(),
        ResolveReason::MaterializationNotSupported
    );
    assert_eq!(r.details[0].error_code(), ErrorCode::General);
    // The instance stays usable.
    resolved(
        inst.resolve(&request("u1", &["flags/plain"]), &[], false)
            .unwrap(),
    );
}
