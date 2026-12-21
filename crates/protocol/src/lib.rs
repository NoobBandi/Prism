//! Prism protocol: the shared, serializable vocabulary between the engine and
//! any front-end (CLI, Tauri app, future stdio/WebSocket clients).
//!
//! Groups of types:
//! - **Model-neutral conversation format** (`Message`, `Part`, `ModelRequest`,
//!   `StreamEvent`, `Usage`, `ModelInfo`) used by the provider adapter layer.
//! - **Ops** (front-end -> engine) wrapped in `Submission`.
//! - **Events** (engine -> front-end).
//! - **Thread records** (persisted conversations).
//!
//! Enums use `#[serde(tag = "type", rename_all = "snake_case")]` so the JSON form
//! is stable and easy to consume from JavaScript.

pub mod errors;
pub mod events;
pub mod group;
pub mod mcp;
pub mod message;
pub mod ops;
pub mod persistent;
pub mod search;
pub mod ssh;
pub mod thread;

pub use errors::*;
pub use events::*;
pub use group::*;
pub use mcp::*;
pub use message::*;
pub use ops::*;
pub use persistent::*;
pub use ssh::*;
pub use thread::*;
