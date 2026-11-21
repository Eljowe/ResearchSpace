//! PDF ingest: content hashing and bytes-level diagnostics.
//!
//! The pipeline is described in `docs/ARCHITECTURE.md` section 5; hashing is
//! the first step and must stream so a 200 MB PDF never sits in memory. Text
//! extraction itself runs in the renderer; `diagnostics` owns the shared
//! low-text threshold and the encryption marker check that needs no parsing.

pub mod diagnostics;
pub mod hash;
