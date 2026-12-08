use std::env;
use std::fs;
use std::path::{Path, PathBuf};

fn collect_files(root: &Path, current: &Path, out: &mut Vec<(String, PathBuf)>) {
    let entries = match fs::read_dir(current) {
        Ok(entries) => entries,
        Err(err) => panic!("Failed to read {}: {err}", current.display()),
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            collect_files(root, &path, out);
        } else if path.is_file() {
            let rel = path
                .strip_prefix(root)
                .expect("strip_prefix")
                .to_string_lossy()
                .replace('\\', "/");
            out.push((rel, path));
        }
    }
}

fn main() {
    println!("cargo:rerun-if-env-changed=MISSION_CONTROL_EMBED_WEB");
    println!("cargo:rerun-if-env-changed=MISSION_CONTROL_WEB_DIST");

    let out_dir = PathBuf::from(env::var("OUT_DIR").expect("OUT_DIR"));
    let out_file = out_dir.join("embedded_web.rs");

    let embed = env::var("MISSION_CONTROL_EMBED_WEB").unwrap_or_default() == "1";
    if !embed {
        fs::write(&out_file, "pub const EMBEDDED_WEB_ASSETS: &[(&str, &[u8])] = &[];\n")
            .expect("write embedded_web.rs");
        return;
    }

    let manifest_dir = PathBuf::from(env::var("CARGO_MANIFEST_DIR").expect("CARGO_MANIFEST_DIR"));
    let dist_dir = env::var("MISSION_CONTROL_WEB_DIST")
        .map(PathBuf::from)
        .unwrap_or_else(|_| manifest_dir.join("..").join("..").join("apps").join("app").join("dist"));
    let dist_dir = fs::canonicalize(&dist_dir).unwrap_or(dist_dir);

    assert!(
        dist_dir.join("index.html").is_file(),
        "MISSION_CONTROL_EMBED_WEB=1 requires built web UI at {}",
        dist_dir.display()
    );
    println!("cargo:rerun-if-changed={}", dist_dir.display());

    let mut files = Vec::new();
    collect_files(&dist_dir, &dist_dir, &mut files);
    files.sort_by(|a, b| a.0.cmp(&b.0));

    let mut code = String::from("pub const EMBEDDED_WEB_ASSETS: &[(&str, &[u8])] = &[\n");
    for (rel, full) in &files {
        println!("cargo:rerun-if-changed={}", full.display());
        let escaped_rel = rel.escape_default().to_string();
        let escaped_path = full.to_string_lossy().escape_default().to_string();
        code.push_str(&format!(
            "    (\"{escaped_rel}\", include_bytes!(\"{escaped_path}\")),\n"
        ));
    }
    code.push_str("];\n");

    fs::write(&out_file, code).expect("write embedded_web.rs");
}
