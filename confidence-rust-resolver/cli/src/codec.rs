//! proto3 JSON ⇄ protobuf for the API messages, by reflection over core's descriptor set. The
//! protobuf path never goes through here.

use prost::Message;
use prost_reflect::{DescriptorPool, DeserializeOptions, DynamicMessage, MessageDescriptor};

pub struct Codec {
    pub resolve_request: MessageDescriptor,
    pub resolve_response: MessageDescriptor,
    pub apply_request: MessageDescriptor,
    pub apply_response: MessageDescriptor,
}

impl Codec {
    pub fn new() -> Self {
        let pool = DescriptorPool::decode(confidence_resolver_core::pb::FILE_DESCRIPTOR_SET)
            .expect("core descriptor set");
        let get = |name: &str| {
            pool.get_message_by_name(name)
                .unwrap_or_else(|| panic!("missing {name}"))
        };
        Self {
            resolve_request: get("confidence.flags.resolver.v1.ResolveFlagsRequest"),
            resolve_response: get("confidence.flags.resolver.v1.ResolveFlagsResponse"),
            apply_request: get("confidence.flags.resolver.v1.ApplyFlagsRequest"),
            apply_response: get("confidence.flags.resolver.v1.ApplyFlagsResponse"),
        }
    }

    /// Parses proto3 JSON into protobuf bytes. Unknown fields are ignored.
    pub fn from_json(&self, desc: &MessageDescriptor, json: &[u8]) -> Result<Vec<u8>, String> {
        let mut de = serde_json::Deserializer::from_slice(json);
        let msg = DynamicMessage::deserialize_with_options(
            desc.clone(),
            &mut de,
            &DeserializeOptions::new().deny_unknown_fields(false),
        )
        .map_err(|e| e.to_string())?;
        de.end().map_err(|e| e.to_string())?;
        Ok(msg.encode_to_vec())
    }

    /// Renders protobuf bytes as proto3 JSON.
    pub fn to_json(&self, desc: &MessageDescriptor, bytes: &[u8]) -> Result<Vec<u8>, String> {
        let msg = DynamicMessage::decode(desc.clone(), bytes).map_err(|e| e.to_string())?;
        serde_json::to_vec(&msg).map_err(|e| e.to_string())
    }
}

impl Default for Codec {
    fn default() -> Self {
        Self::new()
    }
}
