//! Tool registry and dispatch. (owned by tools/policy implementer)

use std::collections::BTreeMap;
use std::sync::Arc;

use prism_protocol::{AgentMode, ToolSpec};

use super::DynTool;

#[derive(Clone, Default)]
pub struct ToolRegistry {
    tools: BTreeMap<String, DynTool>,
}

impl ToolRegistry {
    pub fn new() -> Self {
        Self::default()
    }
    /// Registry with all built-in tools (read_file, list_dir, grep, write_file,
    /// apply_patch, shell, update_plan, web_fetch).
    pub fn builtin() -> Self {
        let mut r = Self::new();
        r.register(Arc::new(super::ReadFile));
        r.register(Arc::new(super::ListDir));
        r.register(Arc::new(super::Grep));
        r.register(Arc::new(super::WriteFile));
        r.register(Arc::new(super::ApplyPatch));
        r.register(Arc::new(super::Shell));
        r.register(Arc::new(super::UpdatePlan));
        r.register(Arc::new(super::WebFetch));
        r
    }
    pub fn register(&mut self, tool: DynTool) {
        self.tools.insert(tool.name().to_string(), tool);
    }
    pub fn get(&self, name: &str) -> Option<DynTool> {
        self.tools.get(name).cloned()
    }
    /// Whether `name` is a registered read-only tool (unknown tools: false).
    pub fn is_read_only(&self, name: &str) -> bool {
        self.tools.get(name).map(|t| t.is_read_only()).unwrap_or(false)
    }
    /// Registered tool names (sorted).
    pub fn names(&self) -> Vec<String> {
        self.tools.keys().cloned().collect()
    }
    /// Specs to advertise to the model. `Plan` mode: read-only tools only
    /// (update_plan counts as read-only).
    pub fn specs(&self, mode: AgentMode) -> Vec<ToolSpec> {
        self.tools
            .values()
            .filter(|t| mode == AgentMode::Build || t.is_read_only())
            .map(|t| t.spec())
            .collect()
    }
}
