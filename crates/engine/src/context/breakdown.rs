//! What the context window is filled with, for the UI's context panel.

use prism_protocol::{ContextItem, ContextPart, ToolSpec};

use super::{estimate_text_tokens, estimate_tool_tokens};

/// The estimated size of everything in a request besides its messages.
#[derive(Debug, Clone, Default)]
pub struct Fixed {
    system: u64,
    memory: Vec<(String, u64)>,
    skills: u64,
    tools: u64,
    mcp: Vec<(String, u64)>,
}

impl Fixed {
    /// `system` is the whole system prompt; `memory` (source, text) and
    /// `skills` are the sections of it counted apart. `server_of` names the
    /// MCP server a tool comes from.
    pub fn measure(system: &str, memory: &[(String, String)], skills: &str, tools: &[ToolSpec], server_of: impl Fn(&str) -> Option<String>) -> Self {
        let memory: Vec<(String, u64)> = memory.iter().map(|(n, t)| (n.clone(), estimate_text_tokens(t))).collect();
        let skills = estimate_text_tokens(skills);
        let apart = skills + memory.iter().map(|m| m.1).sum::<u64>();
        let mut fixed = Self { system: estimate_text_tokens(system).saturating_sub(apart), memory, skills, ..Default::default() };
        for t in tools {
            let n = estimate_tool_tokens(t);
            match server_of(&t.name) {
                Some(server) => {
                    match fixed.mcp.iter_mut().find(|(s, _)| *s == server) {
                        Some((_, total)) => *total += n,
                        None => fixed.mcp.push((server, n)),
                    }
                }
                None => fixed.tools += n,
            }
        }
        fixed
    }

    /// All of it together.
    pub fn total(&self) -> u64 {
        self.system + self.skills + self.tools + self.memory.iter().chain(&self.mcp).map(|p| p.1).sum::<u64>()
    }

    /// The parts of a context of `context_tokens`: the messages are what the
    /// fixed parts leave. Estimates can run high; then the fixed parts are
    /// scaled down to fit. `threshold` is the auto-compact one.
    pub fn parts(&self, context_tokens: u64, window: u64, threshold: f64) -> Vec<ContextPart> {
        // (part, item label, tokens)
        let mut leaves: Vec<(&str, Option<&str>, u64)> = vec![("system", None, self.system)];
        leaves.extend(self.memory.iter().map(|(l, n)| ("memory", Some(l.as_str()), *n)));
        leaves.push(("skills", None, self.skills));
        leaves.push(("tools", None, self.tools));
        leaves.extend(self.mcp.iter().map(|(l, n)| ("mcp", Some(l.as_str()), *n)));
        let total: u64 = leaves.iter().map(|l| l.2).sum();
        if total > context_tokens {
            // Cumulative rounding: the scaled sizes add up exactly.
            let (mut seen, mut given) = (0u128, 0u64);
            for l in &mut leaves {
                seen += u128::from(l.2);
                let upto = (seen * u128::from(context_tokens) / u128::from(total)) as u64;
                l.2 = upto - given;
                given = upto;
            }
        }
        leaves.push(("messages", None, context_tokens.saturating_sub(total)));
        let threshold = threshold.clamp(0.1, 1.0);
        leaves.push(("reserved", None, window.saturating_sub((threshold * window as f64) as u64)));

        let mut out: Vec<ContextPart> = Vec::new();
        for (id, label, tokens) in leaves.into_iter().filter(|l| l.2 > 0) {
            if out.last().is_none_or(|p| p.id != id) {
                out.push(ContextPart { id: id.into(), tokens: 0, items: vec![] });
            }
            let part = out.last_mut().expect("just pushed");
            part.tokens += tokens;
            if let Some(label) = label {
                part.items.push(ContextItem { label: label.into(), tokens });
            }
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tool(name: &str) -> ToolSpec {
        ToolSpec { name: name.into(), description: "x".repeat(400), parameters: serde_json::json!({ "type": "object" }) }
    }

    fn server_of(tool: &str) -> Option<String> {
        ["github", "files", "a__b", "a"].into_iter().find(|s| tool.starts_with(&format!("mcp__{s}__"))).map(str::to_string)
    }

    fn full() -> Fixed {
        let memory = [("AGENTS.md".to_string(), "m".repeat(800)), ("Site".to_string(), "p".repeat(400))];
        let skills = "s".repeat(200);
        let system = format!("{}{}{}{skills}", "b".repeat(4_000), memory[0].1, memory[1].1);
        let tools = [tool("read_file"), tool("mcp__github__issues"), tool("mcp__files__read"), tool("mcp__github__pulls"), tool("shell")];
        Fixed::measure(&system, &memory, &skills, &tools, server_of)
    }

    fn ids(p: &[ContextPart]) -> Vec<&str> {
        p.iter().map(|p| p.id.as_str()).collect()
    }

    fn check(p: &[ContextPart], context_tokens: u64) {
        assert_eq!(p.iter().filter(|p| p.id != "reserved").map(|p| p.tokens).sum::<u64>(), context_tokens);
        for part in p.iter().filter(|p| !p.items.is_empty()) {
            assert_eq!(part.items.iter().map(|i| i.tokens).sum::<u64>(), part.tokens, "{}", part.id);
        }
    }

    #[test]
    fn parts_add_up_in_order_with_items() {
        let p = full().parts(10_000, 100_000, 0.85);
        assert_eq!(ids(&p), ["system", "memory", "skills", "tools", "mcp", "messages", "reserved"]);
        check(&p, 10_000);
        assert_eq!(p[0].tokens, 1_000);
        assert_eq!(p[1].items.iter().map(|i| (i.label.as_str(), i.tokens)).collect::<Vec<_>>(), [("AGENTS.md", 200), ("Site", 100)]);
        assert_eq!(p[2].tokens, 50);
        // One item per server, in the order first seen.
        assert_eq!(p[4].items.iter().map(|i| i.label.as_str()).collect::<Vec<_>>(), ["github", "files"]);
        assert!(p[4].items[0].tokens > p[4].items[1].tokens);
        assert_eq!(p[6].tokens, 15_000);
    }

    #[test]
    fn servers_with_like_names_stay_apart() {
        let f = Fixed::measure("", &[], "", &[tool("mcp__a__x"), tool("mcp__a__b__x"), tool("mcp__a__b__y")], server_of);
        let p = f.parts(5_000, 100_000, 1.0);
        assert_eq!(p[0].items.iter().map(|i| i.label.as_str()).collect::<Vec<_>>(), ["a", "a__b"]);
        assert_eq!(f.total(), p[0].tokens);
    }

    #[test]
    fn absent_parts_are_left_out() {
        let f = Fixed::measure(&"b".repeat(400), &[], "", &[tool("shell")], server_of);
        let p = f.parts(5_000, 100_000, 1.0);
        assert_eq!(ids(&p), ["system", "tools", "messages"]);
        check(&p, 5_000);
    }

    #[test]
    fn fixed_parts_are_scaled_only_when_too_big() {
        let p = full().parts(777, 100_000, 0.85);
        assert_eq!(ids(&p), ["system", "memory", "skills", "tools", "mcp", "reserved"]);
        check(&p, 777);
        // Nothing in context: only the room kept free.
        assert_eq!(ids(&full().parts(0, 100_000, 0.85)), ["reserved"]);
    }

    #[test]
    fn reserved_follows_the_threshold() {
        let reserved = |t| full().parts(10_000, 262_144, t).iter().find(|p| p.id == "reserved").map(|p| p.tokens);
        assert_eq!(reserved(0.8), Some(262_144 - 209_715));
        assert_eq!(reserved(1.0), None);
        assert_eq!(reserved(7.0), None);
        // Below the floor auto-compact uses.
        assert_eq!(reserved(0.0), Some(262_144 - 26_214));
    }
}
