//! System prompt construction.

use std::path::Path;

use prism_protocol::AgentMode;

const BASE: &str = "You are Prism, an autonomous coding agent working in the user's project on their computer. \
You help with software engineering tasks: reading and understanding code, fixing bugs, implementing features, running commands and tests.

Guidelines:
- Use the provided tools to inspect the project before changing it. Never guess file contents; read them.
- Make focused, minimal changes that solve the task. Preserve the existing code style.
- After modifying code, verify your work (e.g. run the relevant tests or build) when possible.
- Paths are relative to the working directory unless absolute. Stay inside the working directory.
- Some tool calls require user approval. If a call is denied, do not retry it unchanged; adapt or ask the user.
- If a tool returns an error, read it carefully and fix the cause instead of repeating the same call.
- When the task is complete, reply with a short summary of what you did. Be concise; do not repeat file contents unnecessarily.
- Reply in the same language the user writes in.";

const BUILD_MODE: &str = "Mode: BUILD. You may read and modify files and run commands (subject to user approval).";

const PLAN_MODE: &str = "Mode: PLAN (read-only). You can only use read-only tools; you must not modify files or run commands that change anything. \
Investigate the code as needed, then propose a clear, step-by-step implementation plan (files to change and how). \
Use the update_plan tool if available to record the steps. Do not claim to have made changes.";

/// Build the full system prompt for a request.
/// Instructions the user attached to the project (folder) of this conversation.
pub fn push_project_instructions(s: &mut String, name: &str, instructions: &str) {
    s.push_str(&format!(
        "\n\n# Project instructions (project \"{name}\")\nThe user set these instructions for every conversation in this project; follow them unless they conflict with the current request.\n\n"
    ));
    s.push_str(instructions);
}

pub fn system_prompt(cwd: &Path, mode: AgentMode, agents_md: Option<&str>) -> String {
    let mut s = String::with_capacity(4096);
    s.push_str(BASE);
    s.push_str("\n\n# Environment\n");
    s.push_str(&format!("- Working directory: {}\n", cwd.display()));
    s.push_str(&format!("- OS: {} ({})\n", std::env::consts::OS, std::env::consts::ARCH));
    let shell = std::env::var("SHELL").ok().filter(|s| !s.is_empty());
    if let Some(sh) = shell {
        s.push_str(&format!("- Shell: {sh}\n"));
    }
    s.push_str(&format!("- Date: {}\n", chrono::Local::now().format("%Y-%m-%d")));
    if cwd.join(".git").exists() {
        s.push_str("- The working directory is a git repository.\n");
    }
    s.push_str("\n# Mode\n");
    s.push_str(match mode {
        AgentMode::Build => BUILD_MODE,
        AgentMode::Plan => PLAN_MODE,
    });
    if let Some(md) = agents_md {
        s.push_str("\n\n# Project instructions (AGENTS.md)\nThe project provides these instructions; follow them unless they conflict with the user's request.\n\n");
        s.push_str(md);
    }
    s
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn contains_sections() {
        let p = system_prompt(Path::new("/tmp/x"), AgentMode::Plan, Some("Use tabs."));
        assert!(p.contains("/tmp/x"));
        assert!(p.contains("PLAN"));
        assert!(p.contains("Use tabs."));
        let p = system_prompt(Path::new("/tmp/x"), AgentMode::Build, None);
        assert!(p.contains("BUILD"));
        assert!(!p.contains("AGENTS.md"));
    }
}
