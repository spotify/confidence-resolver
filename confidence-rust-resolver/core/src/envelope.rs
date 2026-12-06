//! The part of a ResolveProcessResponse the host acts on. The resolved ResolveFlagsResponse is not
//! decoded: `evaluate` reads it in place from module memory, and callers that want it get its raw
//! bytes.

use prost::bytes::Buf;
use prost::encoding::{decode_key, decode_varint, WireType};
use prost::Message;

use crate::pb::confidence::flags::wasm::v1::{materialization::Record, resolve_process_response};
use crate::{Error, Result};

pub(crate) enum Envelope {
    Resolved {
        response: Vec<u8>,
        writes: Vec<Record>,
        client_index: u32,
    },
    Suspended {
        process_id: u32,
        reads: Vec<Record>,
    },
    Error(resolve_process_response::Error),
}

// ResolveProcessResponse field numbers.
const RESOLVED: u32 = 1;
const SUSPENDED: u32 = 2;
const ERROR: u32 = 3;
// Resolved
const RESPONSE: u32 = 1;
const WRITES: u32 = 2;
const CLIENT_INDEX: u32 = 3;
// Suspended
const PROCESS_ID: u32 = 1;
const READS: u32 = 2;

enum Value<'a> {
    Bytes(&'a [u8]),
    Varint(u64),
    Other,
}

/// Calls f for every field in b.
fn each_field<'a>(mut b: &'a [u8], mut f: impl FnMut(u32, Value<'a>) -> Result<()>) -> Result<()> {
    let bad = |_| Error::BadEnvelope;
    while b.has_remaining() {
        let (tag, wire) = decode_key(&mut b).map_err(bad)?;
        let value = match wire {
            WireType::Varint => Value::Varint(decode_varint(&mut b).map_err(bad)?),
            WireType::LengthDelimited => {
                let len = decode_varint(&mut b).map_err(bad)? as usize;
                if len > b.len() {
                    return Err(Error::BadEnvelope);
                }
                let (v, rest) = b.split_at(len);
                b = rest;
                Value::Bytes(v)
            }
            WireType::SixtyFourBit | WireType::ThirtyTwoBit => {
                let n = if wire == WireType::SixtyFourBit { 8 } else { 4 };
                if n > b.len() {
                    return Err(Error::BadEnvelope);
                }
                b = &b[n..];
                Value::Other
            }
            WireType::StartGroup | WireType::EndGroup => return Err(Error::BadEnvelope),
        };
        f(tag, value)?;
    }
    Ok(())
}

pub(crate) fn decode(b: &[u8]) -> Result<Envelope> {
    let mut out = None;
    each_field(b, |num, v| {
        match (num, v) {
            (RESOLVED, Value::Bytes(v)) => {
                let (mut response, mut writes, mut client_index) = (Vec::new(), Vec::new(), 0);
                each_field(v, |num, v| {
                    match (num, v) {
                        (RESPONSE, Value::Bytes(v)) => response = v.to_vec(),
                        (WRITES, Value::Bytes(v)) => writes.push(Record::decode(v)?),
                        (CLIENT_INDEX, Value::Varint(v)) => client_index = v as u32,
                        _ => {}
                    }
                    Ok(())
                })?;
                out = Some(Envelope::Resolved {
                    response,
                    writes,
                    client_index,
                });
            }
            (SUSPENDED, Value::Bytes(v)) => {
                let (mut process_id, mut reads) = (0, Vec::new());
                each_field(v, |num, v| {
                    match (num, v) {
                        (PROCESS_ID, Value::Varint(v)) => process_id = v as u32,
                        (READS, Value::Bytes(v)) => reads.push(Record::decode(v)?),
                        _ => {}
                    }
                    Ok(())
                })?;
                out = Some(Envelope::Suspended { process_id, reads });
            }
            (ERROR, Value::Bytes(v)) => {
                out = Some(Envelope::Error(resolve_process_response::Error::decode(v)?))
            }
            _ => {}
        }
        Ok(())
    })?;
    out.ok_or(Error::BadEnvelope)
}
