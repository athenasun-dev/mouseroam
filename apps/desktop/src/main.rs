// SPDX-License-Identifier: MPL-2.0
mod session;

use session::{drag_return, DragHandoff, Focus, InputPause, ScreenLock, Side};
use std::io::{self, BufRead, BufReader, Read, Write};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, SyncSender};
use std::thread;
use std::time::{Duration, Instant};

const MAX_MESSAGE: u64 = 4096;

enum Message {
    Line(Side, String),
    Closed(Side),
    Invalid(Side),
}

fn read_messages(side: Side, mut reader: impl BufRead, output: SyncSender<(u64, Message)>, generation: u64) {
    let mut bytes = Vec::new();
    loop {
        bytes.clear();
        match reader
            .by_ref()
            .take(MAX_MESSAGE + 1)
            .read_until(b'\n', &mut bytes)
        {
            Ok(0) => break,
            Ok(_) if bytes.last() == Some(&b'\n') && bytes.len() <= MAX_MESSAGE as usize => {
                bytes.pop();
                if bytes.last() == Some(&b'\r') {
                    bytes.pop();
                }
                if let Ok(line) = std::str::from_utf8(&bytes) {
                    if output.send((generation, Message::Line(side, line.to_owned()))).is_err() {
                        return;
                    }
                    continue;
                }
            }
            _ => {}
        }
        let _ = output.send((generation, Message::Invalid(side)));
        return;
    }
    let _ = output.send((generation, Message::Closed(side)));
}

fn write_line(output: &mut impl Write, line: &str) -> io::Result<()> {
    writeln!(output, "{line}")?;
    output.flush()
}

fn emit_focus(focus: Focus, locked: bool, pause: &InputPause) {
    let record = format!(
        "[desktop-session] {{\"event\":\"focus\",\"state\":\"{}\",\"locked\":{locked},\"paused\":{},\"peerPaused\":{}}}\n",
        focus.label(),
        pause.local,
        pause.peer,
    );
    let _ = io::stderr().lock().write_all(record.as_bytes());
}

fn return_to_local(
    focus: &mut Focus,
    drag: &mut DragHandoff,
    lock: &mut ScreenLock,
    adapter: &mut impl Write,
    transport: &mut impl Write,
) -> io::Result<()> {
    write_line(adapter, "reset-control")?;
    if let Some(cancel) = focus.return_to_local() {
        write_line(transport, cancel)?;
    }
    drag.abandon();
    *lock = ScreenLock::default();
    Ok(())
}

// Keep the relay, peer authentication and file streams alive when replacing
// only the native hooks. Generation zero is reserved for the relay.
struct Adapter {
    child: Child,
    stdin: Option<ChildStdin>,
    output: SyncSender<(u64, Message)>,
    generation: u64,
}

impl Write for Adapter {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> { self.stdin.as_mut().unwrap().write(buf) }
    fn flush(&mut self) -> io::Result<()> { self.stdin.as_mut().unwrap().flush() }
}

impl Adapter {
    fn launch(output: SyncSender<(u64, Message)>, generation: u64) -> io::Result<Self> {
        let mut args = std::env::args_os().skip(1);
        let executable = args.next().ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput,
            "usage: crossscreen-session <native-adapter> [arguments]"))?;
        let mut child = Command::new(executable).args(args)
            .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::inherit())
            .spawn().map_err(|error| {
                let code = match error.kind() {
                    io::ErrorKind::NotFound => "missing",
                    io::ErrorKind::PermissionDenied => "permission",
                    _ => "failed",
                };
                eprintln!("[native-diagnostic] adapter {code}");
                error
            })?;
        let stdin = child.stdin.take().expect("configured child stdin");
        let reader = child.stdout.take().expect("configured child stdout");
        let sender = output.clone();
        thread::spawn(move || read_messages(Side::Device, BufReader::new(reader), sender, generation));
        Ok(Self { child, stdin: Some(stdin), output, generation })
    }

    fn stop(&mut self) -> io::Result<()> {
        if self.stdin.is_none() { return Ok(()); }
        let _ = write_line(self, "offline");
        drop(self.stdin.take());
        for _ in 0..25 {
            if self.child.try_wait()?.is_some() { return Ok(()); }
            thread::sleep(Duration::from_millis(20));
        }
        if self.child.try_wait()?.is_none() {
            let _ = self.child.kill();
            self.child.wait()?;
        }
        Ok(())
    }
}

fn is_cursor_locator(line: &str) -> bool {
    matches!(line, "cursor-locator 0" | "cursor-locator 1")
        || matches!(
            line.strip_prefix("cursor-locator 1 "),
            Some("black" | "orangeWhite" | "shorthair" | "siamese" | "oddWhite" | "tuxedo"
                | "ragdoll" | "bengal" | "lihua" | "ring")
        )
}

#[test]
fn locator_replay_accepts_only_local_styles() {
    let mut replay = Replay::default();
    for value in ["0", "1", "1 black", "1 orangeWhite", "1 shorthair", "1 siamese", "1 oddWhite",
                  "1 tuxedo", "1 ragdoll", "1 bengal", "1 lihua", "1 ring"] {
        let command = format!("cursor-locator {value}");
        replay.remember(&command);
        assert_eq!(replay.settings["cursor-locator"], command);
    }
    for value in ["", "0 ring", "1 ", "1 Ring", "1 black extra", "1 ../black", "2"] {
        replay.remember(&format!("cursor-locator {value}"));
    }
    assert_eq!(replay.settings.len(), 1);
    assert_eq!(replay.settings["cursor-locator"], "cursor-locator 1 ring");
}

fn is_lock_preference(line: &str) -> bool {
    matches!(line, "mac-lock-control 0" | "mac-lock-control 1")
}

#[test]
fn lock_preference_is_strict_and_a_restart_never_replays_input() {
    let mut replay = Replay::default();
    for line in ["mac-lock-control 1", "mac-lock-control 0", "mac-lock-control 1 extra",
                 "mac-lock-control -1", "offer left 3000", "key 4 1", "accepted"] {
        replay.remember(line);
    }
    assert_eq!(replay.settings.len(), 1);
    assert_eq!(replay.settings["mac-lock-control"], "mac-lock-control 0");
}

#[derive(Default)]
struct Replay {
    edge: Option<String>,
    spans: Option<String>,
    settings: std::collections::BTreeMap<String, String>,
}
impl Replay {
    fn remember(&mut self, line: &str) {
        if let Some((setting, _)) = line.split_once(' ') {
            if matches!(setting, "history-key" | "jump-keys" | "edge-policy" | "group-mode" | "group-sides")
                || is_cursor_locator(line) || is_lock_preference(line)
            {
                self.settings.insert(setting.to_owned(), line.to_owned());
            }
        }
    }
    fn restart(&self, adapter: &mut Adapter, focus: Focus, pause: &InputPause, command: &str) -> io::Result<()> {
        adapter.stop()?;
        *adapter = Adapter::launch(adapter.output.clone(), adapter.generation + 1)?;
        for line in self.settings.values() { write_line(adapter, line)?; }
        if pause.local { write_line(adapter, "local-paused 1")?; }
        if pause.peer { write_line(adapter, "peer-paused 1")?; }
        if let Some(edge) = &self.edge {
            write_line(adapter, edge)?;
        } else if std::env::var("CROSSSCREEN_MANAGED_LAYOUT").as_deref() == Ok("1") {
            write_line(adapter, "layout-block")?;
        }
        if let Some(line) = &self.spans { write_line(adapter, line)?; }
        if focus != Focus::Offline { write_line(adapter, "online")?; }
        write_line(adapter, command)
    }
}

struct Recovery {
    ticket: String,
    command: String,
    restart: bool,
    until: Instant,
}

fn run_session(
    messages: Receiver<(u64, Message)>,
    adapter: &mut Adapter,
    transport: &mut impl Write,
) -> io::Result<()> {
    let mut replay = Replay::default();
    let mut recovery: Option<Recovery> = None;
    let mut focus = Focus::Offline;
    let mut drag = DragHandoff::default();
    let mut lock = ScreenLock::default();
    let mut pause = InputPause::default();
    let managed_layout = std::env::var("CROSSSCREEN_MANAGED_LAYOUT").ok().as_deref() == Some("1");
    let mut layout_blocked = managed_layout;
    let managed_control = std::env::var("CROSSSCREEN_MANAGED_CONTROL").ok().as_deref() == Some("1");
    let mut controller = None;
    let mut free = false;
    emit_focus(focus, false, &pause);
    loop {
        if let Some(cancel) = focus.expire(Instant::now()) {
            write_line(adapter, "offline")?;
            write_line(adapter, "online")?;
            drag.abandon();
            drag = DragHandoff::default();
            lock = ScreenLock::default();
            write_line(transport, cancel)?;
            emit_focus(focus, false, &pause);
        }
        if recovery.as_ref().is_some_and(|r| Instant::now() >= r.until) {
            let mut request = recovery.take().unwrap();
            // An unresponsive hook may be replaced only on explicit local restart.
            if request.restart {
                replay.restart(adapter, focus, &pause, &request.command)?;
                request.restart = false;
                request.until = Instant::now() + Duration::from_secs(2);
                recovery = Some(request);
            }
        }
        let deadline = recovery.as_ref().map(|r| r.until).or_else(|| focus.deadline());
        let (generation, message) = match deadline {
            Some(deadline) => {
                match messages.recv_timeout(deadline.saturating_duration_since(Instant::now())) {
                    Ok(message) => message,
                    Err(RecvTimeoutError::Timeout) => continue,
                    Err(RecvTimeoutError::Disconnected) => return Ok(()),
                }
            }
            None => match messages.recv() {
                Ok(message) => message,
                Err(_) => return Ok(()),
            },
        };
        if generation != 0 && generation != adapter.generation { continue; }
        match message {
            Message::Line(Side::Peer, line) if line.starts_with("input-control recover ")
                || line.starts_with("input-control restart ") => {
                let ticket = line.split_whitespace().last().unwrap_or("");
                if ticket.len()!=32 || !ticket.bytes().all(|b| b.is_ascii_hexdigit()) { continue; }
                let keep_lock = lock.active(Focus::Local);
                if let Some(cancel) = focus.return_to_local() { write_line(transport, cancel)?; }
                drag.abandon();
                drag = DragHandoff::default();
                lock = ScreenLock::default();
                lock.update(Side::Device, Focus::Local, keep_lock);
                let command = format!("recover-control {} {ticket}", u8::from(keep_lock));
                write_line(adapter, &command)?;
                if let Some(spans) = &replay.spans { write_line(adapter, spans)?; }
                recovery = Some(Recovery { ticket: ticket.to_owned(), command,
                    restart: line.starts_with("input-control restart "),
                    until: Instant::now() + Duration::from_millis(1100) });
                emit_focus(focus, keep_lock, &pause);
            }
            Message::Line(Side::Device, line) if line.starts_with("input-result ") => {
                let Some((ticket, state)) = line["input-result ".len()..].split_once(' ') else { continue; };
                if !matches!(state,"clear" | "held" | "unavailable")
                    || !recovery.as_ref().is_some_and(|r| r.ticket == ticket) { continue; }
                let mut request = recovery.take().unwrap();
                if request.restart && state == "clear" {
                    replay.restart(adapter, focus, &pause, &request.command)?;
                    request.restart = false;
                    request.until = Instant::now() + Duration::from_secs(2);
                    recovery = Some(request);
                } else {
                    write_line(transport, &line)?;
                }
            }
            Message::Line(Side::Device, line) if line == "activity typing" => {
                if matches!(focus, Focus::Local | Focus::Receiving | Focus::Offering(_)) {
                    eprintln!("[desktop-session] {{\"event\":\"activity\",\"state\":\"typing\"}}");
                }
            }
            // Local adapter-to-desktop hints only. The relay consumes them before
            // its network path. Remote lines can never assert physical activity.
            Message::Line(Side::Device, line) if line == "pet-local" || line == "pet-takeover" => {
                if (line == "pet-local" && focus == Focus::Local)
                    || (line == "pet-takeover" && focus == Focus::Receiving)
                {
                    write_line(transport, &line)?;
                }
            }
            Message::Line(Side::Device, line) if line.starts_with("pet-input ") => {
                if matches!(focus, Focus::Local | Focus::Receiving) {
                    write_line(transport, &line)?;
                }
            }
            Message::Line(from, line) => {
                // Private adapter hint. Validate as a normal acceptance, but tell
                // the local relay to withhold the optional motion capability.
                let restricted = from == Side::Device && line == "accepted-locked";
                let line = if restricted { "accepted".to_owned() } else { line };
                if recovery.is_some() && line.starts_with("offer ") {
                    if from == Side::Peer { write_line(transport, "return")?; }
                    else { write_line(adapter, "return")?; }
                    continue;
                }
                if from == Side::Peer { replay.remember(&line); }
                if from == Side::Device && (line.starts_with("group-jump ") || line.starts_with("group-point ")
                    || (focus == Focus::Receiving && line.starts_with("group-next "))) {
                    write_line(transport, &line)?;
                    continue;
                }
                if from == Side::Peer && (line.starts_with("group-mode ") || line.starts_with("group-sides ") || line.starts_with("edge-policy ")
                    || ((line == "group-jump" || line == "jump-local") && focus == Focus::Local && !layout_blocked && controller == Some(Side::Device))) {
                    write_line(adapter, &line)?;
                    continue;
                }
                if from == Side::Peer
                    && (line.starts_with("history-key ") || line.starts_with("jump-keys ") || line.starts_with("history-paste ")
                        || is_cursor_locator(&line) || is_lock_preference(&line))
                {
                    write_line(adapter, &line)?;
                    continue;
                }
                if line == "history-open" && from == Side::Device {
                    write_line(
                        transport,
                        if focus == Focus::Remote {
                            "history-request"
                        } else {
                            "history-open"
                        },
                    )?;
                    continue;
                }
                if line == "history-request" && from == Side::Peer {
                    if focus == Focus::Receiving {
                        write_line(transport, "history-open")?;
                    }
                    continue;
                }
                if from == Side::Peer && managed_layout {
                    if line == "layout-block" || line == "online" || line == "offline" {
                        replay.edge = None;
                        replay.spans = None;
                        layout_blocked = true;
                        write_line(adapter, "layout-block")?;
                        if line == "layout-block" {
                            return_to_local(&mut focus, &mut drag, &mut lock, adapter, transport)?;
                            drag = DragHandoff::default();
                            emit_focus(focus, false, &pause);
                            continue;
                        }
                    }
                    if line.starts_with("layout-spans ") {
                        replay.spans = Some(line.clone());
                        return_to_local(&mut focus, &mut drag, &mut lock, adapter, transport)?;
                        write_line(adapter, &line)?;
                        emit_focus(focus, false, &pause);
                        continue;
                    }
                    if let Some(setting) = line.strip_prefix("layout-edge ") {
                        if let Some((edge, ticket)) = setting.split_once(' ') {
                            if matches!(edge, "left" | "right" | "up" | "down")
                                && ticket.len() == 32
                                && ticket
                                    .bytes()
                                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
                                && focus == Focus::Local
                            {
                                replay.edge = Some(format!("layout-edge {edge}"));
                                replay.spans = None;
                                write_line(adapter, &format!("layout-edge {edge}"))?;
                                layout_blocked = false;
                                write_line(transport, &format!("layout-applied {edge} {ticket}"))?;
                            }
                        }
                        continue;
                    }
                }
                if managed_control && from == Side::Peer {
                    if line == "offline" || line == "online" {
                        controller = None;
                        free = false;
                    }
                    if let Some(value) = line.strip_prefix("primary-control ") {
                        let next = match value {
                            "local" | "free" => Some(Side::Device),
                            "peer" => Some(Side::Peer),
                            "none" => None,
                            _ => continue,
                        };
                        if next != controller || free != (value == "free") {
                            free = value == "free";
                            return_to_local(&mut focus, &mut drag, &mut lock, adapter, transport)?;
                            controller = next;
                            emit_focus(focus, false, &pause);
                        }
                        continue;
                    }
                }
                if managed_control && !free && line.starts_with("offer ") && controller != Some(from) {
                    if from == Side::Device {
                        write_line(adapter, "reset-control")?;
                    }
                    continue;
                }
                let returning_drag = drag_return(&line).is_some();
                if managed_control
                    && !free
                    && returning_drag
                    && (controller.is_none() || controller == Some(from))
                {
                    continue;
                }
                if layout_blocked
                    && (line.starts_with("offer ")
                        || line.starts_with("drag-arm ")
                        || returning_drag)
                {
                    continue;
                }
                let local_command = match (from, line.as_str()) {
                    (Side::Device, "control-toggle-pause") => {
                        Some(if pause.local { "resume" } else { "pause" })
                    }
                    (Side::Peer, "input-control pause") => Some("pause"),
                    (Side::Peer, "input-control resume") => Some("resume"),
                    (Side::Peer, "input-control return") => Some("return"),
                    _ => None,
                };
                if let Some(command) = local_command {
                    if command == "return" {
                        return_to_local(&mut focus, &mut drag, &mut lock, adapter, transport)?;
                    } else if pause.local != (command == "pause") {
                        pause.local = command == "pause";
                        write_line(
                            adapter,
                            if pause.local {
                                "local-paused 1"
                            } else {
                                "local-paused 0"
                            },
                        )?;
                        if pause.local {
                            return_to_local(&mut focus, &mut drag, &mut lock, adapter, transport)?;
                        }
                        if focus != Focus::Offline {
                            write_line(
                                transport,
                                if pause.local {
                                    "input-pause 1"
                                } else {
                                    "input-pause 0"
                                },
                            )?;
                        }
                    }
                    emit_focus(focus, lock.active(focus), &pause);
                    continue;
                }
                if from == Side::Peer
                    && focus != Focus::Offline
                    && matches!(line.as_str(), "input-pause 0" | "input-pause 1")
                {
                    let paused = line == "input-pause 1";
                    if pause.peer != paused {
                        pause.peer = paused;
                        write_line(
                            adapter,
                            if paused {
                                "peer-paused 1"
                            } else {
                                "peer-paused 0"
                            },
                        )?;
                        if paused && focus != Focus::Local {
                            return_to_local(&mut focus, &mut drag, &mut lock, adapter, transport)?;
                        }
                        emit_focus(focus, lock.active(focus), &pause);
                    }
                    continue;
                }
                if matches!(line.as_str(), "screen-lock 0" | "screen-lock 1") {
                    if pause.local || pause.peer {
                        continue;
                    }
                    let before = lock.active(focus);
                    if let Some(forward) = lock.update(from, focus, line == "screen-lock 1") {
                        if forward {
                            match from {
                                Side::Device => write_line(transport, &line)?,
                                Side::Peer => write_line(adapter, &line)?,
                            }
                        }
                        if lock.active(focus) != before {
                            emit_focus(focus, lock.active(focus), &pause);
                        }
                    }
                    continue;
                }
                if line.starts_with("drag-arm ") || line.starts_with("drag-disarm ") {
                    if from == Side::Peer && focus != Focus::Offline && drag.local_control(&line) {
                        write_line(adapter, &line)?;
                    }
                    continue;
                }
                let before = focus;
                if pause.allows(&line)
                    && lock.allows_handoff(&line)
                    && drag.allows(from, &line)
                    && focus.handle(from, &line, Instant::now())
                {
                    drag.observe(from, &line, focus);
                    match from {
                        Side::Device if restricted => write_line(transport, "accepted-locked")?,
                        Side::Device => write_line(transport, &line)?,
                        Side::Peer => write_line(adapter, &line)?,
                    }
                    if focus != before {
                        if focus == Focus::Offline {
                            pause.peer = false;
                        }
                        if line == "online" && pause.local {
                            write_line(transport, "input-pause 1")?;
                        }
                        lock.focus_changed(before, focus);
                        emit_focus(focus, lock.active(focus), &pause);
                    }
                }
            }
            Message::Closed(Side::Peer) => return Ok(()),
            Message::Closed(Side::Device) => {
                return Err(io::Error::new(
                    io::ErrorKind::UnexpectedEof,
                    "native adapter closed",
                ))
            }
            Message::Invalid(side) => {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    format!("invalid frame from {side:?}"),
                ))
            }
        }
    }
}

fn run() -> io::Result<()> {
    let (send, receive) = mpsc::sync_channel(128);
    let mut adapter = Adapter::launch(send.clone(), 1)?;
    thread::spawn(move || read_messages(Side::Peer, io::stdin().lock(), send, 0));
    let result = run_session(receive, &mut adapter, &mut io::stdout().lock());
    emit_focus(Focus::Offline, false, &InputPause::default());
    adapter.stop()?;
    result
}

fn main() -> std::process::ExitCode {
    if std::env::args().nth(1).as_deref() == Some("--version") {
        println!("{}", env!("CARGO_PKG_VERSION"));
        return std::process::ExitCode::SUCCESS;
    }
    match run() {
        Ok(()) => std::process::ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("[desktop-session] {error}");
            std::process::ExitCode::FAILURE
        }
    }
}
