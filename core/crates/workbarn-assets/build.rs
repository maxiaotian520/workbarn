//! Generates the table of logo files that gets compiled into the crate.
//!
//! Every file under `assets/logos/` becomes one `(relative path, bytes)` entry,
//! so lookups behave the same in debug and release builds and never touch the
//! disk at run time.

use std::env;
use std::fmt::Write as _;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

fn main() -> io::Result<()> {
    let manifest_dir = PathBuf::from(env::var_os("CARGO_MANIFEST_DIR").expect("cargo sets CARGO_MANIFEST_DIR"));
    let out_dir = PathBuf::from(env::var_os("OUT_DIR").expect("cargo sets OUT_DIR"));
    let root = manifest_dir.join("assets").join("logos");

    println!("cargo:rerun-if-changed=build.rs");
    println!("cargo:rerun-if-changed={}", root.display());

    let mut files = Vec::new();
    collect(&root, "", &mut files)?;
    files.sort();

    let mut table = String::from("&[\n");
    for (key, path) in &files {
        let absolute = path.to_str().expect("logo paths are valid UTF-8");
        writeln!(table, "    ({key:?}, include_bytes!({absolute:?}) as &[u8]),").expect("writing to a String");
    }
    table.push_str("]\n");

    fs::write(out_dir.join("logo_table.rs"), table)
}

/// Walks `dir` and records every file with its `/`-separated path relative to
/// the logo root.
fn collect(dir: &Path, prefix: &str, files: &mut Vec<(String, PathBuf)>) -> io::Result<()> {
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        let name = entry.file_name().into_string().expect("logo file names are valid UTF-8");
        let key = if prefix.is_empty() {
            name
        } else {
            format!("{prefix}/{name}")
        };
        let path = entry.path();
        if entry.file_type()?.is_dir() {
            println!("cargo:rerun-if-changed={}", path.display());
            collect(&path, &key, files)?;
        } else {
            files.push((key, path));
        }
    }
    Ok(())
}
