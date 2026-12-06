use std::fs;
use std::path::{Path, PathBuf};

use workbarn_common::{
    UserDirNameError, WorkspacePathValidationError, generate_id, user_dir_name, validate_workspace_path_availability,
};

/// A directory under the build's scratch area that is removed on drop.
struct ScratchDir(PathBuf);

impl ScratchDir {
    fn new() -> Self {
        let dir = Path::new(env!("CARGO_TARGET_TMPDIR")).join(format!("workbarn-common-{}", generate_id()));
        fs::create_dir_all(&dir).unwrap();
        Self(dir)
    }

    fn child(&self, name: &str) -> String {
        self.0.join(name).to_str().unwrap().to_owned()
    }
}

impl Drop for ScratchDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[test]
fn existing_directory_is_returned_unchanged() {
    let scratch = ScratchDir::new();
    let workspace = scratch.child("my project");
    fs::create_dir(&workspace).unwrap();

    assert_eq!(validate_workspace_path_availability(&workspace), Ok(workspace.clone()));
}

#[test]
fn blank_workspace_is_empty() {
    for input in ["", "   ", "\t\n"] {
        assert_eq!(
            validate_workspace_path_availability(input),
            Err(WorkspacePathValidationError::Empty)
        );
    }
}

#[test]
fn missing_path_and_plain_file_are_told_apart() {
    let scratch = ScratchDir::new();

    let missing = scratch.child("not-here");
    assert_eq!(
        validate_workspace_path_availability(&missing),
        Err(WorkspacePathValidationError::DoesNotExist(missing.clone()))
    );
    assert!(!Path::new(&missing).exists(), "the check must not create anything");

    let file = scratch.child("notes.txt");
    fs::write(&file, b"not a directory").unwrap();
    assert_eq!(
        validate_workspace_path_availability(&file),
        Err(WorkspacePathValidationError::NotDirectory(file.clone()))
    );
}

#[test]
fn validation_errors_can_be_matched_exhaustively() {
    let error = WorkspacePathValidationError::NotAccessible {
        path: "/locked".to_owned(),
        reason: "permission denied".to_owned(),
    };
    let summary = match error.clone() {
        WorkspacePathValidationError::Empty => "empty".to_owned(),
        WorkspacePathValidationError::DoesNotExist(path) | WorkspacePathValidationError::NotDirectory(path) => path,
        WorkspacePathValidationError::NotAccessible { path, reason } => format!("{path}: {reason}"),
    };
    assert_eq!(summary, "/locked: permission denied");
    assert_eq!(error, error.clone());
}

#[test]
fn user_dir_name_drops_the_user_prefix_once() {
    assert_eq!(
        user_dir_name("user_019f8de8-3537-7c73-8d92-3bfde17eb1ee").unwrap(),
        "019f8de8-3537-7c73-8d92-3bfde17eb1ee"
    );
    assert_eq!(user_dir_name("system_default_user").unwrap(), "system_default_user");
    assert_eq!(user_dir_name("  user_abc  ").unwrap(), "abc");
    assert_eq!(user_dir_name("user_user_x").unwrap(), "user_x");
    assert_eq!(user_dir_name("A-b_9").unwrap(), "A-b_9");
}

#[test]
fn user_dir_name_matches_generated_user_ids() {
    let id = workbarn_common::generate_prefixed_id("user");
    assert_eq!(user_dir_name(&id).unwrap(), id["user_".len()..]);
}

#[test]
fn user_dir_name_rejects_blank_ids() {
    for input in ["", "  "] {
        assert_eq!(user_dir_name(input), Err(UserDirNameError::Empty));
    }
}

#[test]
fn user_dir_name_rejects_anything_not_filename_safe() {
    for input in [
        "user_",
        "user_a/b",
        "user_..",
        "../etc",
        "user_a.b",
        "user_a b",
        "用户",
        "user_a\\b",
        " user_a:b ",
    ] {
        assert_eq!(
            user_dir_name(input),
            Err(UserDirNameError::Unsafe(input.to_owned())),
            "{input:?}"
        );
    }
}

#[test]
fn user_dir_name_error_text() {
    assert_eq!(UserDirNameError::Empty.to_string(), "empty user id");
    assert_eq!(
        UserDirNameError::Unsafe("user_a/b".to_owned()).to_string(),
        "user id is not filename-safe: user_a/b"
    );
    let boxed: Box<dyn std::error::Error> = Box::new(UserDirNameError::Empty);
    assert_eq!(boxed.to_string(), "empty user id");
}
