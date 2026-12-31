//! Pure config edits shared by the engine and the mock bridge
//! (`upsert_provider` without the key handling).

use prism_protocol::{ErrorCode, ProviderErrorInfo};
use serde_json::Value;

use crate::{endpoint, presets, Config, ConfigWarning, Location, ProviderConfig};

fn err(code: ErrorCode, message: impl Into<String>) -> ProviderErrorInfo {
    ProviderErrorInfo::new(code).with_message(message)
}

/// Overlay JSON object `over` onto `base` (null removes a key).
fn overlay(base: &mut Value, over: &Value) {
    if let (Some(b), Some(o)) = (base.as_object_mut(), over.as_object()) {
        for (k, v) in o {
            if v.is_null() {
                b.remove(k);
            } else {
                b.insert(k.clone(), v.clone());
            }
        }
    }
}

/// A new provider config from a preset (variant / location applied).
pub fn provider_from_preset(
    preset: &presets::Preset,
    variant: Option<&str>,
    location: Option<Location>,
) -> ProviderConfig {
    let mut pc = ProviderConfig {
        preset: Some(preset.id.clone()),
        kind: preset.kind,
        base_url: preset.base_url.clone(),
        auth: Some(preset.auth),
        server: preset.server.clone(),
        ..Default::default()
    };
    if preset.custom {
        pc.preset = None;
        pc.base_url.clear();
    }
    if let Some(v) = variant
        .and_then(|v| preset.variants.iter().find(|x| x.id == v))
        .or_else(|| preset.variants.iter().find(|x| x.default))
    {
        pc.variant = Some(v.id.clone());
        pc.base_url = v.base_url.clone();
        if let Some(k) = v.kind {
            pc.kind = k;
        }
    }
    if preset.server.is_some() {
        let loc = location
            .or_else(|| preset.locations.first().copied())
            .unwrap_or(Location::Local);
        pc.location = Some(loc);
        if loc == Location::Cloud {
            if let Some(c) = &preset.cloud {
                pc.base_url = c.base_url.clone();
                pc.auth = Some(c.auth);
            }
        }
    }
    pc
}

/// Default display name: preset name, plus the host for self-hosted servers
/// (`Ollama · 192.168.1.20`) or the cloud flavour name.
pub fn default_provider_name(
    preset: Option<&presets::Preset>,
    pc: &ProviderConfig,
) -> Option<String> {
    let Some(p) = preset.filter(|p| !p.custom) else {
        // Custom endpoint: the host.
        return (!pc.base_url.is_empty()).then(|| endpoint::host_label(&pc.base_url));
    };
    if pc.server.is_some() {
        if pc.location == Some(Location::Cloud) {
            return Some(
                p.cloud
                    .as_ref()
                    .and_then(|c| c.name.clone())
                    .unwrap_or_else(|| format!("{} Cloud", p.name)),
            );
        }
        // Host, plus the port when it is not the server's usual one.
        let mut label = endpoint::host_label(&pc.base_url);
        let default_port = pc
            .server
            .as_deref()
            .and_then(crate::servers::spec)
            .map(|s| s.default_port);
        if let Ok(u) = endpoint::parse_loose(&pc.base_url) {
            if let Some(port) = u.port.filter(|p| Some(*p) != default_port) {
                label = format!("{label}:{port}");
            }
        }
        return Some(format!("{} · {}", p.name, label));
    }
    match pc
        .variant
        .as_deref()
        .and_then(|v| p.variants.iter().find(|x| x.id == v))
    {
        Some(v) if !v.default => Some(format!("{} · {}", p.name, v.label)),
        _ => Some(p.name.clone()),
    }
}

/// Result of [`upsert`].
#[derive(Debug, Clone)]
pub struct Upserted {
    pub id: String,
    pub created: bool,
    /// Normalisation warnings for this provider.
    pub warnings: Vec<ConfigWarning>,
}

/// Create or update provider `id_arg` in `cfg` from partial provider JSON.
///
/// - New providers start from the preset (variant / location applied);
///   existing ones from their stored settings. Given fields replace stored
///   ones, `null` clears. `api_key` / `id` in the JSON are ignored.
/// - `host` (self-hosted): what the user typed; turned into the base URL by
///   the server's rules. Cloud location uses the server's cloud URL.
/// - Missing id: allocated from the preset / server (`ollama`, `ollama-2`).
/// - Missing name: preset name, plus the host for self-hosted
///   (`Ollama · 192.168.1.20`), or `Ollama Cloud`.
/// - The whole config is validated; plaintext `api_key` is kept as is.
pub fn upsert(
    cfg: &mut Config,
    id_arg: Option<&str>,
    provider: &Value,
) -> Result<Upserted, ProviderErrorInfo> {
    let incoming = if provider.is_null() {
        Value::Object(Default::default())
    } else {
        provider.clone()
    };
    if !incoming.is_object() {
        return Err(
            err(ErrorCode::InvalidConfig, "'provider' must be an object.").with_field("provider"),
        );
    }
    let get_str = |k: &str| incoming.get(k).and_then(Value::as_str).map(str::to_string);
    let existing_id = id_arg
        .map(str::to_string)
        .filter(|id| cfg.providers.contains_key(id));
    let created = existing_id.is_none();
    let preset_id = get_str("preset").or_else(|| {
        existing_id
            .as_ref()
            .and_then(|id| cfg.providers[id].preset.clone())
    });
    let preset = preset_id.as_deref().and_then(presets::find);
    if preset_id.is_some() && preset.is_none() {
        return Err(err(
            ErrorCode::InvalidConfig,
            format!("Unknown preset '{}'.", preset_id.unwrap_or_default()),
        )
        .with_field("preset"));
    }
    let location: Option<Location> = incoming
        .get("location")
        .and_then(|v| serde_json::from_value(v.clone()).ok());
    let mut base = match &existing_id {
        Some(id) => cfg.providers[id].clone(),
        None => match &preset {
            Some(p) => provider_from_preset(p, get_str("variant").as_deref(), location),
            None => ProviderConfig::default(),
        },
    };
    // Switching variant / location of an existing preset provider moves its URL too.
    if let (Some(p), false) = (&preset, created) {
        let variant_changed = get_str("variant").is_some_and(|v| Some(&v) != base.variant.as_ref());
        let location_changed = location.is_some() && location != base.location;
        if (variant_changed || location_changed) && incoming.get("base_url").is_none() {
            let fresh = provider_from_preset(
                p,
                get_str("variant").as_deref().or(base.variant.as_deref()),
                location.or(base.location),
            );
            base.base_url = fresh.base_url;
            base.variant = fresh.variant;
            if location_changed {
                base.auth = fresh.auth;
            }
        }
    }
    let mut merged =
        serde_json::to_value(&base).map_err(|e| err(ErrorCode::Other, e.to_string()))?;
    let mut over = incoming.clone();
    let host = over
        .as_object_mut()
        .and_then(|o| o.remove("host"))
        .and_then(|h| h.as_str().map(str::to_string));
    if let Some(o) = over.as_object_mut() {
        o.remove("api_key"); // keys only via `api_key`
        o.remove("id");
    }
    overlay(&mut merged, &over);
    let mut pc: ProviderConfig = serde_json::from_value(merged).map_err(|e| {
        err(
            ErrorCode::InvalidConfig,
            format!("Invalid provider settings: {e}"),
        )
        .with_field("provider")
    })?;
    if pc.preset.is_some() && preset.as_ref().is_some_and(|p| p.custom) {
        pc.preset = None;
    }
    // New template values (Azure `{resource}`): refill from the preset's template.
    if incoming.get("vars").is_some() && incoming.get("base_url").is_none() {
        let template = preset.as_ref().map(|p| {
            pc.variant
                .as_deref()
                .and_then(|v| p.variants.iter().find(|x| x.id == v))
                .map(|v| v.base_url.clone())
                .unwrap_or_else(|| p.base_url.clone())
        });
        if let Some(t) = template.filter(|t| t.contains('{')) {
            pc.base_url = t;
        }
    }
    if let Some(server) = pc.server.clone() {
        let loc = pc.location.unwrap_or(Location::Local);
        pc.location = Some(loc);
        if host.is_some() || loc == Location::Cloud || pc.base_url.is_empty() {
            pc.base_url = endpoint::self_hosted_base(&server, loc, host.as_deref().unwrap_or(""))
                .map_err(|mut e| {
                e.server = Some(server.clone());
                e
            })?;
        }
        if loc == Location::Cloud && pc.auth.is_none_or(|a| a == crate::AuthType::None) {
            pc.auth = preset
                .as_ref()
                .and_then(|p| p.cloud.as_ref())
                .map(|c| c.auth)
                .or(Some(crate::AuthType::Bearer));
        }
    } else if let Some(h) = host {
        pc.base_url = h;
    }
    if pc.name.as_deref().is_none_or(|n| n.trim().is_empty()) {
        // Name from the normalised host (the stored URL is normalised by
        // `validate`, which also reports what it changed).
        let mut clean = pc.clone();
        if let Ok((u, _)) =
            endpoint::normalize(&pc.base_url, endpoint::EndpointSpec::for_provider(&pc))
        {
            clean.base_url = u;
        }
        pc.name = default_provider_name(preset.as_ref(), &clean);
    }
    let id = match (&existing_id, &id_arg) {
        (Some(id), _) => id.clone(),
        (None, Some(id)) => {
            if !crate::valid_provider_id(id) {
                return Err(err(
                    ErrorCode::InvalidConfig,
                    format!("Invalid provider id '{id}'."),
                )
                .with_field("id"));
            }
            id.to_string()
        }
        (None, None) => {
            let base_id = preset
                .as_ref()
                .map(|p| {
                    if p.custom {
                        endpoint::host_label(&pc.base_url)
                            .split('.')
                            .find(|l| !matches!(*l, "api" | "www"))
                            .unwrap_or("custom")
                            .to_string()
                    } else {
                        p.id.clone()
                    }
                })
                .or_else(|| pc.server.clone())
                .or_else(|| pc.name.clone())
                .unwrap_or_else(|| "provider".into());
            cfg.allocate_id(&base_id)
        }
    };
    let had_plain = cfg.providers.get(&id).and_then(|p| p.api_key.clone());
    pc.api_key = had_plain;
    // Validate a copy: `cfg` only changes when everything is valid.
    let mut next = cfg.clone();
    next.providers.insert(id.clone(), pc);
    let mut warnings = next.validate().map_err(|e| e.info())?;
    warnings.retain(|w| w.provider.as_deref() == Some(id.as_str()));
    *cfg = next;
    Ok(Upserted {
        id,
        created,
        warnings,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn null_takes_a_setting_away() {
        let mut v = json!({"a": 1, "b": {"x": 1}, "c": 3});
        overlay(&mut v, &json!({"a": null, "b": {"y": 2}, "d": 4, "gone": null}));
        assert_eq!(v, json!({"b": {"y": 2}, "c": 3, "d": 4}));
        overlay(&mut v, &json!("no object"));
        assert_eq!(v["d"], 4);
    }

    /// A key only ever comes through `api_key`, never with the settings.
    #[test]
    fn a_key_among_the_settings_is_not_taken() {
        let mut c = Config::default();
        let made = upsert(&mut c, Some("mine"), &json!({"base_url": "https://api.x.dev/v1", "api_key": "not-a-key", "id": "other"})).unwrap();
        assert_eq!((made.id.as_str(), made.created), ("mine", true));
        assert!(c.providers["mine"].api_key.is_none());
        c.providers.get_mut("mine").unwrap().api_key = Some("kept".into());
        let again = upsert(&mut c, Some("mine"), &json!({"name": "Mine", "api_key": null})).unwrap();
        assert!(!again.created);
        assert_eq!(c.providers["mine"].api_key.as_deref(), Some("kept"));
    }

    #[test]
    fn what_cannot_be_used_changes_nothing() {
        let mut c = Config::default();
        upsert(&mut c, Some("mine"), &json!({"base_url": "https://api.x.dev/v1"})).unwrap();
        let before = serde_json::to_value(&c).unwrap();
        for (id, bad, field) in [
            (Some("mine"), json!([1]), "provider"),
            (None, json!({"preset": "no-such-preset"}), "preset"),
            (Some("not an id!"), json!({"base_url": "https://a.dev/v1"}), "id"),
            (Some("mine"), json!({"kind": 7}), "provider"),
        ] {
            let e = upsert(&mut c, id, &bad).unwrap_err();
            assert_eq!((e.code, e.field.as_deref()), (ErrorCode::InvalidConfig, Some(field)), "{bad}");
        }
        assert_eq!(serde_json::to_value(&c).unwrap(), before);
    }

    #[test]
    fn a_name_says_what_is_not_usual() {
        let name = |v: Value| {
            let mut c = Config::default();
            let id = upsert(&mut c, None, &v).unwrap().id;
            c.providers[&id].name.clone().unwrap()
        };
        assert_eq!(name(json!({"preset": "ollama", "location": "lan", "host": "box:11434"})), "Ollama · box");
        assert_eq!(name(json!({"preset": "ollama", "location": "lan", "host": "box:9"})), "Ollama · box:9");
        assert_eq!(name(json!({"preset": "ollama", "name": " "})).split(" · ").next(), Some("Ollama"));
    }
}
