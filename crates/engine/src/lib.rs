//! Prism engine: model-neutral agent runtime, independent of any UI.
//!
//! Modules (ownership in parentheses is for the parallel build-out):
//! - `provider` — adapters: OpenAI-compatible, Anthropic, Gemini, OpenAI Responses; Models.dev catalog.
//! - `agent`    — `Thread` task: agent loop, cancellation, interjection, step limit, modes.
//! - `tools`    — `Tool` trait, registry/dispatch, built-in tools.
//! - `policy`   — approvals (3 levels), workspace limits, shell allow/deny rules.
//! - `context`  — token accounting, auto-compaction, AGENTS.md loading.
//! - `store`    — thread persistence, checkpoints (hidden git).
//!
//! Front-ends use only [`Engine`] and [`ThreadHandle`] plus `prism_protocol` types.

pub mod agent;
pub mod context;
pub mod engine;
pub mod images;
pub mod policy;
pub mod provider;
pub mod store;
pub mod tools;

pub use engine::{Engine, ProviderTestResult, ThreadHandle, ThreadOptions};
pub use prism_config as config;
pub use prism_protocol as protocol;
