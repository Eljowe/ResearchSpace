//! Streamed SHA-256 over a file.
//!
//! The hash feeds duplicate detection (`sources.content_hash`) and the stored
//! file record (`source_files.sha256`). Files are read in fixed chunks so even
//! the 200 MB import limit never becomes a 200 MB allocation.

use std::fs::File;
use std::io::{self, Read, Write};
use std::path::Path;

use sha2::{Digest, Sha256};

/// Bytes read per `read` call. One MiB keeps rehash time and memory balanced.
pub const CHUNK_BYTES: usize = 1024 * 1024;

/// The digest of a file and the number of bytes hashed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FileHash {
    /// Lowercase hexadecimal SHA-256.
    pub sha256: String,
    /// File size observed while streaming.
    pub bytes: u64,
}

/// Streams `path` through SHA-256 without loading it into memory.
pub fn hash_file(path: &Path) -> io::Result<FileHash> {
    let mut file = File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buffer = vec![0u8; CHUNK_BYTES];
    let mut bytes = 0u64;

    loop {
        let read = file.read(&mut buffer)?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
        bytes += read as u64;
    }

    Ok(FileHash {
        sha256: to_hex(&hasher.finalize()),
        bytes,
    })
}

/// Copies `source` to `target` while hashing the bytes as they are written.
///
/// Hashing and copying in one pass means the digest and byte count describe
/// exactly the bytes that reached `target`; a file edited between a separate
/// hash and copy could otherwise be recorded under the wrong hash.
pub fn copy_and_hash(source: &Path, target: &Path) -> io::Result<FileHash> {
    let mut input = File::open(source)?;
    let mut output = File::create(target)?;
    let mut hasher = Sha256::new();
    let mut buffer = vec![0u8; CHUNK_BYTES];
    let mut bytes = 0u64;

    loop {
        let read = input.read(&mut buffer)?;
        if read == 0 {
            break;
        }
        let chunk = &buffer[..read];
        output.write_all(chunk)?;
        hasher.update(chunk);
        bytes += read as u64;
    }

    output.flush()?;
    output.sync_all()?;

    Ok(FileHash {
        sha256: to_hex(&hasher.finalize()),
        bytes,
    })
}

/// Hashes an in-memory buffer. Used for small values and by tests.
pub fn hash_bytes(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    to_hex(&hasher.finalize())
}

fn to_hex(digest: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";

    let mut out = String::with_capacity(digest.len() * 2);
    for &byte in digest {
        out.push(HEX[usize::from(byte >> 4)] as char);
        out.push(HEX[usize::from(byte & 0x0f)] as char);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testing::TempDir;
    use std::fs;

    /// NIST test vector: SHA-256("abc").
    const ABC_SHA256: &str = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";

    #[test]
    fn hashes_the_known_abc_vector() {
        assert_eq!(hash_bytes(b"abc"), ABC_SHA256);
        assert_eq!(
            hash_bytes(b""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
    }

    #[test]
    fn copies_and_hashes_the_written_bytes() {
        let temp = TempDir::new("hash-copy");
        let source = temp.join("source.bin");
        let target = temp.join("target.bin");
        let bytes: Vec<u8> = (0..(CHUNK_BYTES + 17))
            .map(|index| (index % 251) as u8)
            .collect();
        fs::write(&source, &bytes).expect("the source should be writable");

        let hash = copy_and_hash(&source, &target).expect("the copy should hash");

        assert_eq!(
            fs::read(&target).expect("the copy should exist"),
            bytes,
            "the copy holds the source bytes"
        );
        assert_eq!(hash.bytes, bytes.len() as u64);
        assert_eq!(
            hash.sha256,
            hash_bytes(&fs::read(&target).expect("the copy should be readable")),
            "the digest describes the bytes on disk"
        );
    }

    #[test]
    fn hashes_a_file_that_spans_several_chunks() {
        let temp = TempDir::new("hash-stream");
        let path = temp.join("large.bin");
        // 2.5 chunks, so the loop must run more than twice.
        let bytes: Vec<u8> = (0..(CHUNK_BYTES * 5 / 2))
            .map(|index| (index % 251) as u8)
            .collect();
        fs::write(&path, &bytes).expect("the test file should be writable");

        let hash = hash_file(&path).expect("the file should hash");

        assert_eq!(hash.sha256, hash_bytes(&bytes));
        assert_eq!(hash.bytes, bytes.len() as u64);
    }
}
