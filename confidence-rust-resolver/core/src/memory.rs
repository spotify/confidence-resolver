//! Copies between host buffers and the module's shared memory. Slices cross the ABI packed into an
//! i64 as `ptr | len << 32`.

use wasmtime::SharedMemory;

use crate::{Error, Result};

pub(crate) fn pack(ptr: u32, len: usize) -> i64 {
    (ptr as u64 | (len as u64) << 32) as i64
}

pub(crate) fn unpack(slice: i64) -> (usize, usize) {
    let s = slice as u64;
    ((s as u32) as usize, (s >> 32) as usize)
}

/// Copies the slice out of shared memory. Other threads may write elsewhere in the memory
/// concurrently; the module never writes a slice it has handed to the host until it is freed.
pub(crate) fn read(mem: &SharedMemory, slice: i64) -> Result<Vec<u8>> {
    let (ptr, len) = unpack(slice);
    let data = mem.data();
    if ptr.checked_add(len).is_none_or(|end| end > data.len()) {
        return Err(Error::OutOfBounds);
    }
    let mut out = vec![0u8; len];
    // SAFETY: bounds checked above; UnsafeCell<u8> has the layout of u8; the range is owned by the
    // host for the duration of the copy (see above).
    unsafe {
        std::ptr::copy_nonoverlapping(data.as_ptr().add(ptr) as *const u8, out.as_mut_ptr(), len);
    }
    Ok(out)
}

/// Copies b into shared memory at ptr, which the host has just allocated.
pub(crate) fn write(mem: &SharedMemory, ptr: u32, b: &[u8]) -> Result<()> {
    let ptr = ptr as usize;
    let data = mem.data();
    if ptr.checked_add(b.len()).is_none_or(|end| end > data.len()) {
        return Err(Error::OutOfBounds);
    }
    // SAFETY: as in read; the allocation is the host's until it passes it to the module.
    unsafe {
        std::ptr::copy_nonoverlapping(b.as_ptr(), data.as_ptr().add(ptr) as *mut u8, b.len());
    }
    Ok(())
}
