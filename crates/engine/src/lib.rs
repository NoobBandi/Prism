//! Prism engine: model-neutral agent runtime, independent of any UI.
//!
//! Modules (ownership in parentheses is for the parallel build-out):
//! - `provider` — adapters: OpenAI-compatible, Anthropic, Gemini, OpenAI Responses; Models.dev catalog.
//! - `agent`    — `Thread` task: agent loop, cancellation, interjection, step limit, modes.
//! - `tools`    — `Tool` trait, registry/dispatch, built-in tools.
//! - `policy`   — approvals (3 levels), workspace limits, shell allow/deny rules.
//! - `sandbox`  — OS sandbox for agent commands (macOS Seatbelt for now).
//! - `context`  — token accounting, auto-compaction, AGENTS.md loading.
//! - `store`    — thread persistence, checkpoints (hidden git).
//! - `repomap`  — ranked outline of a project's files and definitions.
//!
//! Front-ends use only [`Engine`] and [`ThreadHandle`] plus `prism_protocol` types.

// Same as prism-config: provider failures carry UI help fields, so the
// Err variant is wide on purpose.
#![allow(clippy::result_large_err)]

pub mod agent;
pub mod chatgpt;
pub mod context;
pub mod engine;
pub mod group;
pub mod images;
mod loopback;
pub mod mcp;
pub mod note_ai;
pub mod persistent;
pub mod policy;
pub mod provider;
pub mod repo;
pub mod sandbox;
pub mod repomap;
pub mod skills;
pub mod ssh;
pub mod store;
pub mod titles;
pub mod tools;

pub use engine::{
    DeleteResult, Engine, ProviderTestResult, SyncPreview, ThreadHandle, ThreadOptions,
    UpsertRequest, UpsertResult, VerifyLevel, VerifyResult, VerifyStep,
};
pub use prism_config as config;
pub use prism_protocol as protocol;
pub use provider::local::{CheckRequest, CheckResult};
