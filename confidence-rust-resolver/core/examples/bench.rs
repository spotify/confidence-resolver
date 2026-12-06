//! Rough resolve throughput: one instance per thread, one shared memory.
//! cargo run --release --example bench -- [threads]

use std::collections::BTreeMap;
use std::time::Instant;

use confidence_resolver_core::pb::confidence::flags::resolver::v1::ResolveFlagsRequest;
use confidence_resolver_core::pb::confidence::flags::wasm::v1::EvaluateRequest;
use confidence_resolver_core::*;
use prost::Message;
use prost_types::{value::Kind, Struct, Value};

fn main() {
    let threads: usize = std::env::args().nth(1).map_or(1, |a| a.parse().unwrap());
    let wasm = std::fs::read(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../openfeature-provider/testdata/modules/basic.wasm"
    ))
    .unwrap();
    let engine = new_engine().unwrap();
    let g = Generation::new(&engine, &wasm, Config::default()).unwrap();
    g.instance().unwrap().warm().unwrap();
    let iters = 200_000;
    let start = Instant::now();
    std::thread::scope(|s| {
        for t in 0..threads {
            let g = g.clone();
            s.spawn(move || {
                let mut inst = g.instance().unwrap();
                let evals = [EvaluateRequest {
                    flag_key: "plain.count".into(),
                    default_value: Some(Value {
                        kind: Some(Kind::NumberValue(0.0)),
                    }),
                    expected_schema: None,
                }];
                for i in 0..iters {
                    let req = ResolveFlagsRequest {
                        flags: vec!["flags/plain".into()],
                        evaluation_context: Some(Struct {
                            fields: BTreeMap::from([(
                                "targeting_key".into(),
                                Value {
                                    kind: Some(Kind::StringValue(format!("t{t}-{i}"))),
                                },
                            )]),
                        }),
                        client_secret: "test-secret".into(),
                        apply: true,
                        ..Default::default()
                    };
                    match inst.resolve(&req.encode_to_vec(), &evals, false).unwrap() {
                        Step::Resolved(_) => {}
                        Step::Suspended(s) => inst.discard(s),
                    }
                    if i % 10_000 == 0 && t == 0 {
                        inst.flush_logs().unwrap();
                    }
                }
            });
        }
    });
    let total = (iters * threads) as f64;
    let el = start.elapsed();
    println!(
        "{threads} threads: {:.0} resolves/s, {:.2} µs/resolve/thread",
        total / el.as_secs_f64(),
        el.as_micros() as f64 * threads as f64 / total
    );
}
