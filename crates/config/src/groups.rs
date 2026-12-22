//! Group definitions in `$PRISM_HOME/groups.json` (UI state, not part of
//! `config.toml`). The types are in `prism_protocol::group`.

use std::path::{Path, PathBuf};

pub use prism_protocol::{Group, GroupBudgets, GroupMember, MemberKind, MemberPermission};

use crate::prism_home;

/// Member avatar colours the UI knows.
const COLORS: [&str; 8] = ["blue", "teal", "green", "amber", "orange", "rose", "violet", "slate"];

/// Most members in one group.
pub const MAX_MEMBERS: usize = 12;

pub fn groups_path() -> PathBuf {
    prism_home().join("groups.json")
}

pub fn load_groups_from(path: &Path) -> Vec<Group> {
    std::fs::read_to_string(path).ok().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default()
}

pub fn save_groups_to(path: &Path, groups: &[Group]) -> std::io::Result<()> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let json = serde_json::to_string_pretty(groups).map_err(std::io::Error::other)?;
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, json)?;
    std::fs::rename(tmp, path)
}

pub fn load_groups() -> Vec<Group> {
    load_groups_from(&groups_path())
}

pub fn save_groups(groups: &[Group]) -> std::io::Result<()> {
    save_groups_to(&groups_path(), groups)
}

/// A group by id from `$PRISM_HOME/groups.json` under `home`.
pub fn find_group_in(home: &Path, id: &str) -> Option<Group> {
    load_groups_from(&home.join("groups.json")).into_iter().find(|g| g.id == id)
}

/// `Designer 2` → `designer-2`; never empty.
pub fn slug(name: &str) -> String {
    let mut out = String::new();
    for c in name.trim().chars() {
        if c.is_alphanumeric() {
            out.extend(c.to_lowercase());
        } else if !out.ends_with('-') && !out.is_empty() {
            out.push('-');
        }
    }
    let out = out.trim_end_matches('-').to_string();
    if out.is_empty() { "member".into() } else { out }
}

/// Trim fields, give members without an id one from their name (unique), and
/// pick the first chat member as lead when the lead is missing.
pub fn normalize(g: &mut Group) {
    g.name = g.name.trim().to_string();
    if let Some(f) = g.folder.as_mut() {
        *f = f.trim().to_string();
    }
    let mut seen: Vec<String> = Vec::new();
    for m in g.members.iter_mut() {
        m.name = m.name.trim().to_string();
        m.provider = m.provider.trim().to_string();
        m.model = m.model.trim().to_string();
        m.persona = m.persona.trim().to_string();
        m.title = m.title.trim().chars().take(60).collect();
        if !COLORS.contains(&m.color.as_str()) {
            m.color.clear();
        }
        let base = if m.id.trim().is_empty() { slug(&m.name) } else { slug(&m.id) };
        let mut id = base.clone();
        let mut n = 2;
        while seen.contains(&id) || id == "user" {
            id = format!("{base}-{n}");
            n += 1;
        }
        seen.push(id.clone());
        m.id = id;
        if m.kind == MemberKind::Image {
            m.can_assign = false;
        }
    }
    if g.member(&g.lead).map_or(true, |m| m.kind != MemberKind::Chat) {
        if let Some(m) = g.members.iter().find(|m| m.kind == MemberKind::Chat) {
            g.lead = m.id.clone();
        }
    } else if let Some(m) = g.member(&g.lead) {
        g.lead = m.id.clone();
    }
    // Only the cost is the person's to set; the rest are the automatic caps.
    let b = &mut g.budgets;
    b.max_assignments = GroupBudgets::AUTO_ASSIGNMENTS;
    b.max_steps = GroupBudgets::AUTO_STEPS;
    b.max_minutes = GroupBudgets::AUTO_MINUTES;
    if !(b.max_cost_usd.is_finite() && b.max_cost_usd > 0.0) {
        b.max_cost_usd = GroupBudgets::default().max_cost_usd;
    }
}

/// Whether the group can be saved (after [`normalize`]).
pub fn validate(g: &Group) -> Result<(), String> {
    if g.name.is_empty() {
        return Err("the group needs a name".into());
    }
    if g.members.is_empty() {
        return Err("add at least one member".into());
    }
    if g.members.len() > MAX_MEMBERS {
        return Err(format!("a group has at most {MAX_MEMBERS} members"));
    }
    for m in &g.members {
        if m.name.is_empty() {
            return Err("every member needs a name".into());
        }
        if m.provider.is_empty() || m.model.is_empty() {
            return Err(format!("pick a model for {}", m.name));
        }
    }
    let names: Vec<String> = g.members.iter().map(|m| m.name.to_lowercase()).collect();
    if (1..names.len()).any(|i| names[..i].contains(&names[i])) {
        return Err("two members have the same name".into());
    }
    match g.member(&g.lead) {
        Some(m) if m.kind == MemberKind::Chat => Ok(()),
        _ => Err("the lead must be a chat member".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn member(name: &str, kind: MemberKind) -> GroupMember {
        GroupMember {
            id: String::new(),
            name: name.into(), title: String::new(), color: String::new(),
            persona: String::new(),
            provider: "p".into(),
            model: "m".into(),
            kind,
            permission: MemberPermission::Writer,
            can_assign: true,
            output_dir: None,
            image_size: None,
        }
    }

    fn group(members: Vec<GroupMember>) -> Group {
        Group {
            id: "g1".into(),
            name: " Team ".into(),
            description: String::new(),
            members,
            lead: String::new(),
            approval_policy: Default::default(),
            budgets: GroupBudgets { max_cost_usd: f64::NAN, ..Default::default() },
            reply: Default::default(),
            folder: None,
            persistent: None,
            parallel: false,
            created_at: String::new(),
            updated_at: String::new(),
        }
    }

    #[test]
    fn normalize_gives_ids_and_a_chat_lead() {
        let mut g = group(vec![member("Painter", MemberKind::Image), member("Lead Dev", MemberKind::Chat), member("lead dev!", MemberKind::Chat)]);
        normalize(&mut g);
        let ids: Vec<&str> = g.members.iter().map(|m| m.id.as_str()).collect();
        assert_eq!(ids, ["painter", "lead-dev", "lead-dev-2"]);
        assert_eq!(g.lead, "lead-dev", "an image member can't lead");
        assert_eq!(g.name, "Team");
        assert!(!g.members[0].can_assign);
        assert_eq!(g.budgets.max_cost_usd, 5.0);
        assert!(validate(&g).is_ok());
    }

    #[test]
    fn validation_and_roundtrip() {
        let mut g = group(vec![member("A", MemberKind::Chat), member("B", MemberKind::Image)]);
        normalize(&mut g);
        assert!(validate(&g).is_ok());
        let mut bad = g.clone();
        bad.members[1].name = "a".into();
        assert!(validate(&bad).unwrap_err().contains("same name"));
        let mut bad = g.clone();
        bad.lead = "b".into();
        assert!(validate(&bad).unwrap_err().contains("lead"));
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("groups.json");
        assert!(load_groups_from(&path).is_empty());
        save_groups_to(&path, std::slice::from_ref(&g)).unwrap();
        assert_eq!(load_groups_from(&path), vec![g.clone()]);
        assert_eq!(find_group_in(dir.path(), "g1"), Some(g));
        assert_eq!(slug("  "), "member");
    }
}
