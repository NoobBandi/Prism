//! `prism` — command-line front-end for the Prism engine (REPL + `exec`).

// `Input::Event` carries the same Event the engine emits; boxing it would
// only add an allocation per event on the REPL hot path.
#![allow(clippy::large_enum_variant)]

mod render;

use std::io::{BufRead, IsTerminal, Write};
use std::path::PathBuf;
use std::time::{Duration, Instant};

use anyhow::{bail, Context, Result};
use clap::{Parser, Subcommand, ValueEnum};
use prism_engine::config::{self as pconfig, Config};
use prism_engine::{Engine, ThreadHandle, ThreadOptions};
use prism_protocol::{
    AgentMode, ApprovalDecision, ApprovalPolicy, Effort, Event, Op, TurnEndReason,
};
use render::*;
use tokio::sync::mpsc;

#[derive(Parser, Debug)]
#[command(
    name = "prism",
    version,
    about = "Prism agent engine — terminal front-end"
)]
struct Cli {
    #[command(subcommand)]
    command: Option<Command>,
    /// Provider id from config.
    #[arg(long, global = true)]
    provider: Option<String>,
    /// Model id.
    #[arg(long, global = true)]
    model: Option<String>,
    /// Working directory (workspace root). Defaults to the current directory.
    #[arg(long, global = true)]
    cwd: Option<PathBuf>,
    #[arg(long, global = true, value_enum)]
    effort: Option<EffortArg>,
    #[arg(long, global = true, value_enum)]
    mode: Option<ModeArg>,
    #[arg(long, global = true, value_enum)]
    approval: Option<ApprovalArg>,
    /// Answer every approval request with "approve" (for scripted tests).
    #[arg(long, global = true)]
    auto_approve: bool,
    /// Resume a saved thread.
    #[arg(long, global = true)]
    resume: Option<String>,
    /// Hide reasoning output.
    #[arg(long, global = true)]
    no_reasoning: bool,
}

#[derive(Subcommand, Debug)]
enum Command {
    /// Run one prompt non-interactively and exit.
    Exec {
        prompt: String,
        /// Print events as JSON lines instead of rendered text.
        #[arg(long)]
        json: bool,
    },
    /// List models of a provider.
    Models { provider: String },
    /// List saved threads.
    Threads,
    /// Print the repo map of the working directory (what the `repo_map` tool returns).
    Map {
        /// Paths or symbol names to rank toward (repeatable).
        #[arg(long)]
        focus: Vec<String>,
        /// Only map this folder.
        #[arg(long)]
        path: Option<String>,
        /// Token budget.
        #[arg(long)]
        tokens: Option<usize>,
        /// Build it twice and print the cold and warm times to stderr.
        #[arg(long)]
        timing: bool,
    },
    /// Configuration helpers.
    Config {
        #[command(subcommand)]
        cmd: ConfigCmd,
    },
}

#[derive(Subcommand, Debug)]
enum ConfigCmd {
    /// Store an API key for a provider in the OS keyring (key read from stdin).
    SetKey { provider: String },
    /// Print the config file path.
    Path,
}

#[derive(Clone, Copy, Debug, ValueEnum)]
enum EffortArg {
    Off,
    Low,
    Medium,
    High,
}
impl From<EffortArg> for Effort {
    fn from(e: EffortArg) -> Self {
        match e {
            EffortArg::Off => Effort::Off,
            EffortArg::Low => Effort::Low,
            EffortArg::Medium => Effort::Medium,
            EffortArg::High => Effort::High,
        }
    }
}

#[derive(Clone, Copy, Debug, ValueEnum)]
enum ModeArg {
    Build,
    Plan,
}
impl From<ModeArg> for AgentMode {
    fn from(m: ModeArg) -> Self {
        match m {
            ModeArg::Build => AgentMode::Build,
            ModeArg::Plan => AgentMode::Plan,
        }
    }
}

#[derive(Clone, Copy, Debug, ValueEnum)]
enum ApprovalArg {
    AlwaysAsk,
    DangerousOnly,
    FullAuto,
}
impl From<ApprovalArg> for ApprovalPolicy {
    fn from(a: ApprovalArg) -> Self {
        match a {
            ApprovalArg::AlwaysAsk => ApprovalPolicy::AlwaysAsk,
            ApprovalArg::DangerousOnly => ApprovalPolicy::DangerousOnly,
            ApprovalArg::FullAuto => ApprovalPolicy::FullAuto,
        }
    }
}

fn parse_effort(s: &str) -> Option<Effort> {
    EffortArg::from_str(s, true).ok().map(Into::into)
}
fn parse_mode(s: &str) -> Option<AgentMode> {
    ModeArg::from_str(s, true).ok().map(Into::into)
}
fn parse_approval(s: &str) -> Option<ApprovalPolicy> {
    ApprovalArg::from_str(s, true).ok().map(Into::into)
}

#[tokio::main]
async fn main() {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_env("PRISM_LOG")
                .unwrap_or_else(|_| "warn".into()),
        )
        .with_writer(std::io::stderr)
        .init();
    let cli = Cli::parse();
    render::init_color();
    match run(cli).await {
        Ok(code) => std::process::exit(code),
        Err(e) => {
            eprintln!("{}", paint(&format!("{RED}error: {e:#}{RESET}")));
            std::process::exit(1);
        }
    }
}

async fn run(cli: Cli) -> Result<i32> {
    match &cli.command {
        Some(Command::Config {
            cmd: ConfigCmd::Path,
        }) => {
            println!("{}", pconfig::config_path().display());
            return Ok(0);
        }
        Some(Command::Config {
            cmd: ConfigCmd::SetKey { provider },
        }) => return set_key(provider),
        Some(Command::Map { focus, path, tokens, timing }) => {
            return repo_map(&cli, focus, path.as_deref(), *tokens, *timing).await
        }
        _ => {}
    }
    let config =
        Config::load().with_context(|| format!("loading {}", pconfig::config_path().display()))?;
    let engine = Engine::new(config);
    let code = match &cli.command {
        Some(Command::Models { provider }) => list_models(&engine, provider).await,
        Some(Command::Threads) => list_threads(&engine),
        Some(Command::Exec { prompt, json }) => {
            let handle = open_thread(&engine, &cli).await?;
            let mut s = Session::new(handle, &cli, false);
            s.json = *json;
            s.exec(prompt.clone()).await
        }
        None => {
            let handle = open_thread(&engine, &cli).await?;
            let mut s = Session::new(handle, &cli, true);
            s.repl(&engine).await
        }
        Some(Command::Config { .. }) | Some(Command::Map { .. }) => unreachable!(),
    };
    // A server the agent started must not outlive the terminal it was started from.
    engine.background().stop_all(std::time::Duration::from_secs(3)).await;
    code
}

async fn repo_map(cli: &Cli, focus: &[String], path: Option<&str>, tokens: Option<usize>, timing: bool) -> Result<i32> {
    use prism_engine::tools::{ToolContext, ToolRegistry};
    let cwd = match &cli.cwd {
        Some(p) => p.clone(),
        None => std::env::current_dir()?,
    };
    let (events, _rx) = mpsc::unbounded_channel();
    let ctx = ToolContext {
        cwd,
        shell_rules: Default::default(),
        cancel: Default::default(),
        events,
        background: None,
        sandbox: None,
    };
    let mut args = serde_json::json!({ "focus": focus });
    if let Some(p) = path {
        args["path"] = p.into();
    }
    if let Some(t) = tokens {
        args["max_tokens"] = t.into();
    }
    let tool = ToolRegistry::builtin().get("repo_map").context("repo_map tool")?;
    let mut out = None;
    for run in 0..if timing { 2 } else { 1 } {
        let started = Instant::now();
        out = Some(tool.run(args.clone(), &ctx).await?);
        if timing {
            eprintln!("{}: {} ms", if run == 0 { "cold" } else { "warm" }, started.elapsed().as_millis());
        }
    }
    let out = out.context("no output")?;
    print!("{}", out.content);
    Ok(if out.is_error { 1 } else { 0 })
}

fn set_key(provider: &str) -> Result<i32> {
    let config = Config::load()?;
    config.provider(provider)?;
    let tty = std::io::stdin().is_terminal();
    if tty {
        eprint!("API key for '{provider}': ");
        let _ = std::io::stderr().flush();
        let _ = std::process::Command::new("stty").arg("-echo").status();
    }
    let mut key = String::new();
    let res = std::io::stdin().lock().read_line(&mut key);
    if tty {
        let _ = std::process::Command::new("stty").arg("echo").status();
        eprintln!();
    }
    res?;
    let key = key.trim();
    if key.is_empty() {
        bail!("empty key");
    }
    pconfig::set_keyring_key(provider, key)?;
    eprintln!(
        "stored key {} for '{provider}' in the OS keyring",
        pconfig::mask_secret(key)
    );
    Ok(0)
}

async fn list_models(engine: &Engine, provider: &str) -> Result<i32> {
    let models = engine.list_models(provider).await?;
    for m in models {
        let mut extra = vec![];
        if let Some(w) = m.context_window {
            extra.push(format!("ctx {}", fmt_tokens(w)));
        }
        if let (Some(i), Some(o)) = (m.input_price_per_mtok, m.output_price_per_mtok) {
            extra.push(format!("${i}/${o} per Mtok"));
        }
        if m.supports_reasoning == Some(true) {
            extra.push("reasoning".into());
        }
        let name = m
            .name
            .filter(|n| n != &m.id)
            .map(|n| format!(" ({n})"))
            .unwrap_or_default();
        println!(
            "{}",
            paint(&format!(
                "{}{name}  {DIM}{}{RESET}",
                m.id,
                extra.join(" · ")
            ))
        );
    }
    Ok(0)
}

fn list_threads(engine: &Engine) -> Result<i32> {
    let threads = engine.list_threads()?;
    if threads.is_empty() {
        println!("no saved threads");
    }
    for t in threads {
        let when = t
            .updated_at
            .get(..16)
            .unwrap_or(&t.updated_at)
            .replace('T', " ");
        println!(
            "{}",
            paint(&format!(
                "{BOLD}{}{RESET}  {DIM}{when} · {}/{} · {} msgs · {}{RESET}\n    {}",
                t.id, t.provider, t.model, t.message_count, t.cwd, t.title
            ))
        );
    }
    Ok(0)
}

async fn open_thread(engine: &Engine, cli: &Cli) -> Result<ThreadHandle> {
    if let Some(id) = &cli.resume {
        let h = engine.resume_thread(id).await?;
        // Apply explicit overrides on top of the resumed settings.
        if cli.provider.is_some() || cli.model.is_some() {
            let rec = engine.get_thread(id)?;
            let provider = cli.provider.clone().unwrap_or(rec.provider);
            let model = match &cli.model {
                Some(m) => m.clone(),
                None => engine.resolve_model(Some(&provider), None)?.1,
            };
            h.submit(Op::SetModel { provider, model });
        }
        if let Some(e) = cli.effort {
            h.submit(Op::SetEffort { effort: e.into() });
        }
        if let Some(m) = cli.mode {
            h.submit(Op::SetMode { mode: m.into() });
        }
        if let Some(a) = cli.approval {
            h.submit(Op::SetApprovalPolicy { policy: a.into() });
        }
        return Ok(h);
    }
    let cwd = match &cli.cwd {
        Some(c) => c.clone(),
        None => std::env::current_dir()?,
    };
    engine
        .spawn_thread(ThreadOptions {
            cwd,
            provider: cli.provider.clone(),
            model: cli.model.clone(),
            effort: cli.effort.map(Into::into),
            mode: cli.mode.map(Into::into),
            approval_policy: cli.approval.map(Into::into),
            // The CLI has no dialog for ssh's login prompts: no hosts here.
            ssh_hosts: Vec::new(),
            extra_prompt: None,
        })
        .await
}

/// Lines from stdin, read on a dedicated OS thread. `None` = EOF.
fn stdin_lines() -> mpsc::UnboundedReceiver<String> {
    let (tx, rx) = mpsc::unbounded_channel();
    std::thread::spawn(move || {
        let stdin = std::io::stdin();
        let mut lock = stdin.lock();
        loop {
            let mut line = String::new();
            match lock.read_line(&mut line) {
                Ok(0) | Err(_) => break,
                Ok(_) => {
                    if tx
                        .send(line.trim_end_matches(['\n', '\r']).to_string())
                        .is_err()
                    {
                        break;
                    }
                }
            }
        }
    });
    rx
}

fn ctrl_c_stream() -> mpsc::UnboundedReceiver<()> {
    let (tx, rx) = mpsc::unbounded_channel();
    tokio::spawn(async move {
        loop {
            if tokio::signal::ctrl_c().await.is_err() {
                break;
            }
            if tx.send(()).is_err() {
                break;
            }
        }
    });
    rx
}

struct Session {
    handle: ThreadHandle,
    r: Renderer,
    auto_approve: bool,
    interactive: bool,
    json: bool,
    input: Option<mpsc::UnboundedReceiver<String>>,
    input_closed: bool,
    ctrl_c: mpsc::UnboundedReceiver<()>,
    /// Pending approval request id waiting for a typed answer.
    awaiting: Option<String>,
    busy: bool,
    interrupt_sent_at: Option<Instant>,
    last_reason: Option<TurnEndReason>,
    thread_id: String,
    /// Whether stdin is an interactive terminal (enables mid-turn interjections).
    tty_input: bool,
    /// Lines read during a turn that run afterwards.
    pending_lines: std::collections::VecDeque<String>,
}

enum Input {
    Line(Option<String>),
    Event(Option<Event>),
    CtrlC,
}

impl Session {
    fn new(handle: ThreadHandle, cli: &Cli, interactive: bool) -> Self {
        let mut r = Renderer::default();
        r.show_reasoning = !cli.no_reasoning;
        let thread_id = handle.id.clone();
        Self {
            handle,
            r,
            auto_approve: cli.auto_approve,
            interactive,
            json: false,
            input: None,
            input_closed: false,
            ctrl_c: ctrl_c_stream(),
            awaiting: None,
            busy: false,
            interrupt_sent_at: None,
            last_reason: None,
            thread_id,
            tty_input: std::io::stdin().is_terminal(),
            pending_lines: Default::default(),
        }
    }

    fn input(&mut self) -> &mut mpsc::UnboundedReceiver<String> {
        self.input.get_or_insert_with(stdin_lines)
    }

    async fn next_input(&mut self, want_lines: bool) -> Input {
        let want_lines = want_lines && !self.input_closed;
        if want_lines {
            self.input();
        }
        let Session {
            handle,
            ctrl_c,
            input,
            ..
        } = self;
        tokio::select! {
            ev = handle.events.recv() => Input::Event(ev),
            _ = ctrl_c.recv() => Input::CtrlC,
            line = async { input.as_mut().unwrap().recv().await }, if want_lines => Input::Line(line),
        }
    }

    fn submit(&self, op: Op) {
        self.handle.submit(op);
    }

    /// Handle an event; returns true when the turn completed.
    fn on_event(&mut self, ev: Event) -> bool {
        if self.json {
            println!("{}", serde_json::to_string(&ev).unwrap_or_default());
        } else {
            self.r.event(&ev);
        }
        match ev {
            Event::ApprovalRequest {
                request_id,
                tool,
                approval,
                subagent,
                ..
            } => {
                if !self.json {
                    self.r.approval(&tool, &approval);
                    if let Some(s) = &subagent {
                        self.r.line(&format!("  {DIM}asked by subagent: {}{RESET}", show_hidden(&s.label)));
                    }
                }
                if self.auto_approve {
                    if !self.json {
                        self.r.line(&format!("{DIM}(auto-approved){RESET}"));
                    }
                    self.submit(Op::Approval {
                        request_id,
                        decision: ApprovalDecision::Approve,
                    });
                } else if self.input_closed {
                    self.r
                        .line(&format!("{YELLOW}(no input available: denied){RESET}"));
                    self.submit(Op::Approval {
                        request_id,
                        decision: ApprovalDecision::Deny,
                    });
                } else {
                    self.r.approval_prompt();
                    self.awaiting = Some(request_id);
                }
                false
            }
            Event::TurnComplete { reason, .. } => {
                self.busy = false;
                self.awaiting = None;
                self.interrupt_sent_at = None;
                self.last_reason = Some(reason);
                true
            }
            _ => false,
        }
    }

    /// Answer to a pending approval; returns false if the line wasn't a valid answer.
    fn answer_approval(&mut self, line: &str) -> bool {
        let Some(id) = self.awaiting.clone() else {
            return false;
        };
        let decision = match line.trim().to_lowercase().as_str() {
            "y" | "yes" => ApprovalDecision::Approve,
            "a" | "always" => ApprovalDecision::ApproveForSession,
            "n" | "no" => ApprovalDecision::Deny,
            _ => {
                self.r.approval_prompt();
                return true;
            }
        };
        self.awaiting = None;
        self.submit(Op::Approval {
            request_id: id,
            decision,
        });
        true
    }

    /// Ctrl-C handling. Returns true if the program should exit.
    fn on_ctrl_c(&mut self) -> bool {
        if self.busy {
            if self.interrupt_sent_at.is_some() {
                return true;
            }
            self.r.line(&format!(
                "{YELLOW}^C interrupting… (Ctrl-C again to exit){RESET}"
            ));
            self.interrupt_sent_at = Some(Instant::now());
            self.awaiting = None;
            self.submit(Op::Interrupt);
            false
        } else {
            match self.interrupt_sent_at {
                Some(t) if t.elapsed() < Duration::from_secs(3) => true,
                _ => {
                    self.r.line(&format!(
                        "{DIM}(press Ctrl-C again to exit, or type /quit){RESET}"
                    ));
                    self.interrupt_sent_at = Some(Instant::now());
                    false
                }
            }
        }
    }

    /// Wait for the current turn to finish. Returns Err(()) if the user asked to exit.
    async fn drive_turn(&mut self) -> std::result::Result<(), ()> {
        self.busy = true;
        while self.busy {
            // Read stdin only when it is needed (approval answers / REPL interjections).
            let want_lines = self.awaiting.is_some() || self.interactive;
            match self.next_input(want_lines).await {
                Input::Event(Some(ev)) => {
                    self.on_event(ev);
                }
                Input::Event(None) => {
                    self.r.line(&format!("{RED}engine thread ended{RESET}"));
                    return Err(());
                }
                Input::CtrlC => {
                    if self.on_ctrl_c() {
                        return Err(());
                    }
                }
                Input::Line(None) => {
                    self.input_closed = true;
                    if let Some(id) = self.awaiting.take() {
                        self.submit(Op::Approval {
                            request_id: id,
                            decision: ApprovalDecision::Deny,
                        });
                    }
                }
                Input::Line(Some(line)) => {
                    if self.awaiting.is_some() {
                        self.answer_approval(&line);
                    } else if !line.trim().is_empty() {
                        if self.tty_input && !line.trim_start().starts_with('/') {
                            // Typed mid-turn: interjection, appended before the next model request.
                            self.r
                                .line(&format!("{DIM}(sent to the running turn: {line}){RESET}"));
                            self.submit(Op::UserMessage {
                                text: line,
                                images: vec![],
                            });
                        } else {
                            // Piped input / slash commands run after the turn.
                            self.pending_lines.push_back(line);
                        }
                    }
                }
            }
        }
        Ok(())
    }

    async fn shutdown(&mut self) {
        self.submit(Op::Shutdown);
        let deadline = tokio::time::sleep(Duration::from_secs(5));
        tokio::pin!(deadline);
        loop {
            tokio::select! {
                ev = self.handle.events.recv() => match ev {
                    None | Some(Event::ShutdownComplete) => break,
                    Some(_) => {}
                },
                _ = &mut deadline => break,
            }
        }
    }

    async fn exec(&mut self, prompt: String) -> Result<i32> {
        // Without --auto-approve, approval answers are read from stdin (EOF = deny).
        self.submit(Op::UserMessage {
            text: prompt,
            images: vec![],
        });
        if self.drive_turn().await.is_err() {
            return Ok(130);
        }
        self.shutdown().await;
        if !self.json {
            eprintln!(
                "{}",
                paint(&format!("{DIM}thread {}{RESET}", self.thread_id))
            );
        }
        Ok(match self.last_reason {
            Some(TurnEndReason::Completed) => 0,
            Some(TurnEndReason::Interrupted) => 130,
            Some(TurnEndReason::MaxSteps) => 2,
            _ => 1,
        })
    }

    fn prompt(&mut self) {
        print!("{}", paint(&format!("{BOLD}{CYAN}› {RESET}")));
        let _ = std::io::stdout().flush();
    }

    async fn repl(&mut self, engine: &Engine) -> Result<i32> {
        // Show session info first.
        if let Input::Event(Some(ev)) = self.next_input(false).await {
            self.on_event(ev);
        }
        self.r.line(&format!(
            "{DIM}thread {} · /help for commands · Ctrl-C interrupts{RESET}",
            self.thread_id
        ));
        self.prompt();
        loop {
            let next = match self.pending_lines.pop_front() {
                Some(line) => Input::Line(Some(line)),
                None if self.input_closed => break,
                None => self.next_input(true).await,
            };
            match next {
                Input::Event(Some(ev)) => {
                    self.on_event(ev);
                }
                Input::Event(None) => break,
                Input::CtrlC => {
                    if self.on_ctrl_c() {
                        break;
                    }
                    self.prompt();
                }
                Input::Line(None) => break,
                Input::Line(Some(line)) => {
                    let line = line.trim().to_string();
                    if line.is_empty() {
                        self.prompt();
                        continue;
                    }
                    if line.starts_with('/') {
                        match self.slash(&line, engine).await {
                            Slash::Quit => break,
                            Slash::Wait => {
                                self.wait_for_ack().await;
                            }
                            Slash::Done => {}
                        }
                        self.prompt();
                        continue;
                    }
                    self.submit(Op::UserMessage {
                        text: line,
                        images: vec![],
                    });
                    if self.drive_turn().await.is_err() {
                        break;
                    }
                    self.prompt();
                }
            }
        }
        println!();
        self.shutdown().await;
        eprintln!(
            "{}",
            paint(&format!(
                "{DIM}thread {} saved — resume with: prism --resume {}{RESET}",
                self.thread_id, self.thread_id
            ))
        );
        Ok(0)
    }

    /// After a settings/compact command: render events until the engine acknowledges.
    async fn wait_for_ack(&mut self) {
        let deadline = tokio::time::sleep(Duration::from_secs(300));
        tokio::pin!(deadline);
        loop {
            let ev = tokio::select! {
                ev = self.handle.events.recv() => ev,
                _ = self.ctrl_c.recv() => { self.submit(Op::Interrupt); continue; }
                _ = &mut deadline => return,
            };
            let Some(ev) = ev else { return };
            let done = matches!(
                ev,
                Event::SessionConfigured { .. }
                    | Event::Compacted { .. }
                    | Event::Error { .. }
                    | Event::Warning { .. }
            );
            self.on_event(ev);
            if done {
                return;
            }
        }
    }

    async fn slash(&mut self, line: &str, engine: &Engine) -> Slash {
        let mut it = line.splitn(2, char::is_whitespace);
        let cmd = it.next().unwrap_or("");
        let arg = it.next().unwrap_or("").trim();
        match cmd {
            "/quit" | "/exit" | "/q" => Slash::Quit,
            "/help" | "/?" => {
                for l in [
                    "/model <provider>/<model>   switch model (or /model <model> for the current provider)",
                    "/effort off|low|medium|high",
                    "/mode build|plan",
                    "/approval always-ask|dangerous-only|full-auto",
                    "/compact                    summarize older history now",
                    "/usage                      show token usage",
                    "/quit",
                ] {
                    self.r.line(l);
                }
                Slash::Done
            }
            "/model" => {
                if arg.is_empty() {
                    self.r.line("usage: /model <provider>/<model>");
                    return Slash::Done;
                }
                let (provider, model) = match arg.split_once('/') {
                    Some((p, m)) if engine.config().providers.contains_key(p) => {
                        (p.to_string(), m.to_string())
                    }
                    _ => match engine.get_thread(&self.thread_id) {
                        Ok(rec) => (rec.provider, arg.to_string()),
                        Err(_) => match engine.resolve_model(None, None) {
                            Ok((p, _)) => (p, arg.to_string()),
                            Err(e) => {
                                self.r.line(&format!("{RED}{e}{RESET}"));
                                return Slash::Done;
                            }
                        },
                    },
                };
                self.submit(Op::SetModel { provider, model });
                Slash::Wait
            }
            "/effort" => match parse_effort(arg) {
                Some(effort) => {
                    self.submit(Op::SetEffort { effort });
                    Slash::Wait
                }
                None => {
                    self.r.line("usage: /effort off|low|medium|high");
                    Slash::Done
                }
            },
            "/mode" => match parse_mode(arg) {
                Some(mode) => {
                    self.submit(Op::SetMode { mode });
                    Slash::Wait
                }
                None => {
                    self.r.line("usage: /mode build|plan");
                    Slash::Done
                }
            },
            "/approval" => match parse_approval(arg) {
                Some(policy) => {
                    self.submit(Op::SetApprovalPolicy { policy });
                    Slash::Wait
                }
                None => {
                    self.r
                        .line("usage: /approval always-ask|dangerous-only|full-auto");
                    Slash::Done
                }
            },
            "/compact" => {
                self.submit(Op::Compact);
                Slash::Wait
            }
            "/usage" => {
                self.r.usage_line();
                Slash::Done
            }
            _ => {
                self.r.line(&format!("unknown command {cmd} (try /help)"));
                Slash::Done
            }
        }
    }
}

enum Slash {
    Quit,
    Wait,
    Done,
}
