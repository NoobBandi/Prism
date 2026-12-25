//! What the notes say about each other: links, tags, search.

mod fold;
mod parse;

pub use parse::{parse, Heading, Link, LinkKind, Note};
