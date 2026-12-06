//! Where callers keep instances between calls. An [`InstanceSlot`] holds at most one instance and
//! follows the engine's generations; callers decide how many slots exist and who may use them:
//! one per thread (the sidecar), or a [`SlotPool`] (the OpenFeature provider).

use std::sync::{Arc, Mutex};

use crate::engine::{GenState, Lease};
use crate::{Instance, Result};

/// Holds one instance of some generation, replacing it when the generation changes.
///
/// The slot keeps its generation alive until the slot is next used with a newer one: an idle slot
/// pins a retired generation's memory (its logs are flushed regardless).
#[derive(Default)]
pub struct InstanceSlot {
    current: Option<(Arc<GenState>, Instance)>,
}

impl InstanceSlot {
    pub const fn new() -> Self {
        Self { current: None }
    }

    /// Runs f on an instance of the lease's generation.
    ///
    /// A slot on an older generation is upgraded. A slot already on a newer generation than the
    /// lease (a suspended resolve resuming on another thread after a swap) is left as is, and f
    /// runs on a short-lived instance of the lease's generation.
    pub fn with<R>(&mut self, lease: &Lease, f: impl FnOnce(&mut Instance) -> R) -> Result<R> {
        let g = lease.state();
        match &self.current {
            Some((cur, _)) if Arc::ptr_eq(cur, g) => {}
            Some((cur, _)) if cur.id > g.id => {
                let mut tmp = g.generation.instance()?;
                let out = f(&mut tmp);
                let _ = tmp.destroy();
                return Ok(out);
            }
            _ => {
                let inst = g.generation.instance()?;
                if let Some((_, old)) = self.current.replace((g.clone(), inst)) {
                    // Its generation may be retired; destroy only frees the instance's own state.
                    let _ = old.destroy();
                }
            }
        }
        let (_, inst) = self.current.as_mut().expect("slot filled above");
        Ok(f(inst))
    }
}

/// Where the engine's async resolve finds an instance for each step.
pub trait Instances: Send + Sync {
    /// Runs f on an instance of the lease's generation, used by no one else meanwhile.
    fn with<R>(&self, lease: &Lease, f: impl FnOnce(&mut Instance) -> R) -> Result<R>;
}

/// A fixed set of slots behind their own locks. A call takes the first free slot, starting from
/// one picked by the calling thread, and waits on that one if all are busy. Module calls are
/// short, and never held across an await.
pub struct SlotPool {
    slots: Box<[Mutex<InstanceSlot>]>,
}

impl SlotPool {
    /// A pool of n slots (at least one); n is the most module calls that run at once.
    pub fn new(n: usize) -> Self {
        Self {
            slots: (0..n.max(1))
                .map(|_| Mutex::new(InstanceSlot::new()))
                .collect(),
        }
    }

    fn start(&self) -> usize {
        use std::hash::{BuildHasher, RandomState};
        thread_local!(static START: usize = RandomState::new().hash_one(std::thread::current().id()) as usize);
        START.with(|s| *s % self.slots.len())
    }
}

impl Instances for SlotPool {
    fn with<R>(&self, lease: &Lease, f: impl FnOnce(&mut Instance) -> R) -> Result<R> {
        let start = self.start();
        let n = self.slots.len();
        for i in 0..n {
            if let Ok(mut slot) = self.slots[(start + i) % n].try_lock() {
                return slot.with(lease, f);
            }
        }
        let mut slot = self.slots[start].lock().unwrap_or_else(|e| e.into_inner());
        slot.with(lease, f)
    }
}
