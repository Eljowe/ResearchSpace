//! PDF ingest: content hashing now, extraction and text assembly later.
//!
//! The pipeline is described in `docs/ARCHITECTURE.md` section 5; hashing is
//! the first step and must stream so a 200 MB PDF never sits in memory.

pub mod hash;
