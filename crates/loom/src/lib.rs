//! The `loom` daemon's composition: the typed environment and the boot sequence.

#![cfg_attr(test, allow(clippy::disallowed_methods, reason = "unit tests make and read their own temp files"))]

pub mod boot;
pub mod discover;
pub mod env;
pub mod gitignore;
mod knobs;
pub mod wiring;

pub use knobs::Knobs;
