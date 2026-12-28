//! What a model is for: a conversation, or making pictures, speech, vectors…
//!
//! Who is believed, in this order: the user's override, the server's own word,
//! the catalog's modalities, the name. A model nobody says anything about has
//! no kind and counts as a chat model: better one too many in the picker than a
//! chat model that can't be found.

use prism_config::ProviderConfig;
use prism_protocol::ModelKind;

/// From the modalities of a catalog entry. `None`: they don't settle it.
pub fn by_modalities(id: &str, input: &[&str], output: &[&str], tools: Option<bool>) -> Option<ModelKind> {
    if output.is_empty() {
        return None;
    }
    let makes = |what: &str| output.iter().any(|o| o.starts_with(what));
    if makes("text") {
        if !input.is_empty() && input.iter().all(|i| *i == "audio") {
            return Some(ModelKind::Transcription);
        }
        if makes("audio") && words(id).iter().any(|w| w == "realtime" || w == "live") {
            return Some(ModelKind::Realtime);
        }
        // (Embedding and rerank models are listed with text output too.)
        return (tools == Some(true)).then_some(ModelKind::Chat);
    }
    if makes("image") {
        Some(ModelKind::Image)
    } else if makes("video") {
        Some(ModelKind::Video)
    } else if makes("audio") {
        Some(if by_name(id) == Some(ModelKind::Music) { ModelKind::Music } else { ModelKind::Speech })
    } else if makes("embedding") {
        Some(ModelKind::Embedding)
    } else {
        None
    }
}

/// From words that are only in the names of such models.
pub fn by_name(id: &str) -> Option<ModelKind> {
    let words = words(id);
    let has = |list: &[&str]| words.iter().any(|w| list.contains(&w.as_str()));
    let starts = |p: &str| words.iter().any(|w| w.starts_with(p));
    let joined = words.join("-");
    let phrase = |p: &str| format!("-{joined}-").contains(&format!("-{p}-"));
    if starts("rerank") {
        Some(ModelKind::Rerank)
    } else if starts("embed") || has(&["bge", "gte", "e5", "minilm", "mpnet"]) {
        Some(ModelKind::Embedding)
    } else if has(&["tts", "xtts", "kokoro", "cosyvoice", "cosyvoice2", "cosyvoice3", "chatterbox", "vibevoice", "speecht5"]) || phrase("text-to-speech") {
        Some(ModelKind::Speech)
    } else if has(&["whisper", "asr", "stt", "transcribe", "transcription", "paraformer", "sensevoice", "sensevoicesmall", "parakeet"]) || phrase("speech-to-text") {
        Some(ModelKind::Transcription)
    } else if has(&["realtime"]) {
        Some(ModelKind::Realtime)
    } else if has(&["music", "musicgen", "lyria"]) || phrase("ace-step") || phrase("stable-audio") {
        Some(ModelKind::Music)
    } else if has(&["sdxl", "flux", "imagen", "dalle"]) || ["stable-diffusion", "dall-e", "gpt-image", "qwen-image", "z-image"].iter().any(|p| phrase(p)) {
        Some(ModelKind::Image)
    } else if has(&["t2v", "i2v", "r2v", "ti2v", "hunyuanvideo", "cogvideox"]) {
        Some(ModelKind::Video)
    } else {
        None
    }
}

/// Whether an enabled model can hold a conversation, as far as the config and its name tell
/// (for when no model list is at hand).
pub fn chats(p: &ProviderConfig, id: &str) -> bool {
    let kind = p.model_override(id).and_then(|o| o.kind).or_else(|| by_name(id));
    matches!(kind, None | Some(ModelKind::Chat))
}

/// The words of a model's own name (without the maker in front): "openai/Whisper_large-v3" → whisper, large, v3.
fn words(id: &str) -> Vec<String> {
    let name = id.rsplit('/').next().unwrap_or(id).to_ascii_lowercase();
    name.split(|c: char| !c.is_ascii_alphanumeric()).filter(|w| !w.is_empty()).map(str::to_string).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use ModelKind::*;

    #[test]
    fn names_say_what_a_model_is_for() {
        for (id, kind) in [
            ("Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice", Speech),
            ("kokoro", Speech),
            ("gpt-4o-mini-tts", Speech),
            ("Qwen3-ASR-1.7B", Transcription),
            ("openai/whisper-large-v3-turbo", Transcription),
            ("gpt-4o-transcribe", Transcription),
            ("qwen3-embedding:8b", Embedding),
            ("nomic-embed-text", Embedding),
            ("BAAI/bge-m3", Embedding),
            ("BAAI/bge-reranker-v2-m3", Rerank),
            ("gpt-realtime-2", Realtime),
            ("lyria-3-pro", Music),
            ("Qwen-Image-2512", Image),
            ("Wan2.2-T2V-A14B", Video),
        ] {
            assert_eq!(by_name(id), Some(kind), "{id}");
        }
    }

    /// A word inside another, a maker's name, or a model that hears or sees is no reason to hide it.
    #[test]
    fn chat_models_are_left_alone() {
        for id in [
            "Qwen3.6-35B-A3B-FP8",
            "qwen38-27b-abliterated-fp8-vllm",
            "nemochonk-nano-95b-a7b",
            "anthropic-sub/claude-opus-5-5",
            "qwen3-omni-30b-a3b",
            "gpt-4o-audio-preview",
            "voxtral-small-24b",
            "granite-speech-3.3-8b",
            "gemini-3-pro-image",
            "embed-labs/some-chat-7b",
            "fluxion-7b",
            "last-stop-7b",
            "deepseek-v4",
        ] {
            assert_eq!(by_name(id), None, "{id}");
        }
    }

    #[test]
    fn your_word_beats_the_name() {
        let mut p = ProviderConfig::default();
        assert!(!chats(&p, "kokoro") && chats(&p, "house-voice"));
        for (id, kind) in [("kokoro", Chat), ("house-voice", Speech)] {
            p.model_overrides.insert(id.into(), prism_config::ModelOverride { kind: Some(kind), ..Default::default() });
        }
        assert!(chats(&p, "kokoro") && !chats(&p, "house-voice"));
    }

    #[test]
    fn modalities_settle_most() {
        let t = ["text"];
        assert_eq!(by_modalities("claude", &["text", "image"], &t, Some(true)), Some(Chat));
        assert_eq!(by_modalities("some-embedder", &t, &t, Some(false)), None, "text output says nothing by itself");
        assert_eq!(by_modalities("scribe", &["audio"], &t, Some(false)), Some(Transcription));
        assert_eq!(by_modalities("s1", &t, &["audio"], Some(false)), Some(Speech));
        assert_eq!(by_modalities("lyria-3", &t, &["audio"], Some(false)), Some(Music));
        assert_eq!(by_modalities("gemini-3.8-live", &["text", "audio"], &["text", "audio"], Some(true)), Some(Realtime));
        assert_eq!(by_modalities("qwen3-omni", &["text", "audio"], &["text", "audio"], Some(true)), Some(Chat));
        assert_eq!(by_modalities("gemini-image", &t, &["text", "image"], Some(false)), None, "it answers in words too");
        assert_eq!(by_modalities("wan", &t, &["image"], Some(false)), Some(Image));
        assert_eq!(by_modalities("x", &[], &[], None), None);
    }
}
