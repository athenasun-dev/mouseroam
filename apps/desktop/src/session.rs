// SPDX-License-Identifier: MPL-2.0
use std::time::{Duration, Instant};
use std::io::{self, Write};

// The native adapters also impose their own 550 ms safety deadline.
pub const HANDOFF_TIMEOUT: Duration = Duration::from_millis(500);

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Side {
    Device,
    Peer,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Focus {
    Offline,
    Local,
    Offering(Instant),
    Accepting(Instant),
    Remote,
    Receiving,
}

impl Focus {
    pub fn label(self) -> &'static str {
        match self {
            Self::Offline => "offline",
            Self::Local => "local",
            Self::Offering(_) => "offering",
            Self::Accepting(_) => "accepting",
            Self::Remote => "remote",
            Self::Receiving => "receiving",
        }
    }

    pub fn deadline(self) -> Option<Instant> {
        match self {
            Self::Offering(deadline) | Self::Accepting(deadline) => Some(deadline),
            _ => None,
        }
    }

    pub fn handle(&mut self, from: Side, line: &str, now: Instant) -> bool {
        use Focus::*;
        use Side::*;
        let next = match (from, line, *self) {
            (Device, "ready", Offline) => Offline,
            (Peer, "online", Offline) => Local,
            (Peer, "offline", _) => Offline,
            (Device, msg, Local) if offer(msg) => Offering(now + HANDOFF_TIMEOUT),
            (Peer, msg, Local) if offer(msg) => Accepting(now + HANDOFF_TIMEOUT),
            (Peer, "accepted", Offering(deadline)) if now < deadline => Remote,
            (Device, "accepted", Accepting(deadline)) if now < deadline => Receiving,
            // A display refusal belongs only to a live, unconfirmed offer.
            (Peer, "return locked" | "return dark", Offering(deadline))
            | (Device, "return locked" | "return dark", Accepting(deadline)) if now < deadline => Local,
            (Device, "leave", Offering(_) | Remote) | (Peer, "leave", Accepting(_) | Receiving) => {
                Local
            }
            (Peer, "return", Offering(_) | Remote)
            | (Device, "return", Accepting(_) | Receiving) => Local,
            (Peer, msg, Remote) | (Device, msg, Receiving) if drag_return(msg).is_some() => Local,
            (Device, msg, Remote) | (Peer, msg, Receiving) if input(msg) => *self,
            _ => return false,
        };
        *self = next;
        true
    }

    pub fn expire(&mut self, now: Instant) -> Option<&'static str> {
        if self.deadline().is_some_and(|deadline| now >= deadline) {
            self.return_to_local()
        } else {
            None
        }
    }

    pub fn return_to_local(&mut self) -> Option<&'static str> {
        let message = match *self {
            Self::Offering(_) | Self::Remote => "leave",
            Self::Accepting(_) | Self::Receiving => "return",
            Self::Local | Self::Offline => return None,
        };
        *self = Self::Local;
        Some(message)
    }
}

fn offer(line: &str) -> bool {
    let mut words = line.split(' ');
    matches!(words.next(), Some("offer"))
        && matches!(words.next(), Some("left" | "right" | "up" | "down"))
        && words.next().is_some_and(|value| unsigned(value, 10000))
        && words.next().is_none_or(drag_id)
        && words.next().is_none()
}

#[derive(Default)]
pub struct InputPause {
    pub local: bool,
    pub peer: bool,
}

impl InputPause {
    pub fn allows(&self, line: &str) -> bool {
        !(self.local || self.peer)
            || !(offer(line) || drag_return(line).is_some() || line == "accepted" || input(line))
    }
}

#[derive(Default)]
pub struct ScreenLock {
    local: bool,
    peer: bool,
}

impl ScreenLock {
    pub fn active(&self, focus: Focus) -> bool {
        match focus {
            Focus::Local | Focus::Remote => self.local,
            Focus::Receiving => self.peer,
            _ => false,
        }
    }

    pub fn allows_handoff(&self, line: &str) -> bool {
        (!self.local || !offer(line)) && (!(self.local || self.peer) || drag_return(line).is_none())
    }

    // Returns whether a valid update also needs to be forwarded.
    pub fn update(&mut self, side: Side, focus: Focus, locked: bool) -> Option<bool> {
        match (side, focus) {
            (Side::Device, Focus::Local | Focus::Remote) => {
                self.local = locked;
                Some(focus == Focus::Remote)
            }
            (Side::Peer, Focus::Receiving) => {
                self.peer = locked;
                Some(true)
            }
            _ => None,
        }
    }

    pub fn focus_changed(&mut self, before: Focus, after: Focus) {
        if after == Focus::Offline
            || (after == Focus::Local && matches!(before, Focus::Remote | Focus::Receiving))
        {
            *self = Self::default();
        }
    }
}

fn drag_id(value: &str) -> bool {
    value.len() == 32
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

#[derive(Default)]
pub struct DragHandoff {
    arm: Option<(Side, String)>,
    outgoing: Option<String>,
}

impl DragHandoff {
    pub fn local_control(&mut self, line: &str) -> bool {
        let mut words = line.split(' ');
        match (
            words.next(),
            words.next(),
            words.next(),
            words.next(),
            words.next(),
        ) {
            (
                Some("drag-arm"),
                Some(direction @ ("incoming" | "outgoing")),
                Some(id),
                None,
                None,
            )
            | (Some("drag-arm"), Some(direction @ "outgoing"), Some(id), Some("return"), None)
                if drag_id(id) =>
            {
                let side = if direction == "incoming" {
                    Side::Peer
                } else {
                    Side::Device
                };
                self.arm = Some((side, id.to_owned()));
            }
            (Some("drag-disarm"), Some(id), None, None, None) if drag_id(id) => {
                if self.arm.as_ref().is_some_and(|(_, armed)| armed == id) {
                    self.arm = None;
                }
            }
            _ => return false,
        }
        true
    }

    pub fn allows(&self, from: Side, line: &str) -> bool {
        let Some(id) = drag_offer(line).or_else(|| drag_return(line)) else {
            return true;
        };
        self.arm
            .as_ref()
            .is_some_and(|(side, armed)| *side == from && armed == id)
    }

    pub fn observe(&mut self, from: Side, line: &str, focus: Focus) {
        if from == Side::Device {
            if let Some(id) = drag_return(line) {
                let _ = io::stderr().lock().write_all(format!("[desktop-session] drag-captured {id}\n").as_bytes());
            }
            if let Some(id) = drag_offer(line) {
                self.outgoing = Some(id.to_owned());
            }
            if line == "button 0 0" {
                self.outgoing = None;
            }
        }
        if line == "accepted" && focus == Focus::Remote {
            if let Some(id) = &self.outgoing {
                let _ = io::stderr().lock().write_all(format!("[desktop-session] drag-captured {id}\n").as_bytes());
            }
        }
        if matches!(focus, Focus::Local | Focus::Offline) {
            self.abandon();
        }
        if focus == Focus::Offline {
            self.arm = None;
        }
    }

    pub fn abandon(&mut self) {
        if let Some(id) = self.outgoing.take() {
            let _ = io::stderr().lock().write_all(format!("[desktop-session] drag-abandoned {id}\n").as_bytes());
        }
    }
}

pub fn drag_return(line: &str) -> Option<&str> {
    let mut words = line.split(' ');
    match (words.next(), words.next(), words.next(), words.next()) {
        (Some("return-drag"), Some(fraction), Some(id), None)
            if unsigned(fraction, 10000) && drag_id(id) =>
        {
            Some(id)
        }
        _ => None,
    }
}

fn drag_offer(line: &str) -> Option<&str> {
    if line.starts_with("offer ") {
        line.split(' ').nth(3)
    } else {
        None
    }
}

fn unsigned(value: &str, limit: u16) -> bool {
    !value.is_empty()
        && value.bytes().all(|b| b.is_ascii_digit())
        && value.parse::<u16>().is_ok_and(|number| number <= limit)
}

fn offset(value: &str) -> bool {
    let digits = value.strip_prefix('-').unwrap_or(value);
    digits.len() <= 4 && unsigned(digits, 9999)
}

fn input(line: &str) -> bool {
    let mut words = line.split(' ');
    match (words.next(), words.next(), words.next(), words.next()) {
        (Some("move" | "wheel"), Some(x), Some(y), None) => offset(x) && offset(y),
        (Some("button"), Some("0" | "1" | "2"), Some("0" | "1"), None) => true,
        (Some("key"), Some(key), Some("0" | "1"), None) => unsigned(key, 231),
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn display_rejection_only_ends_a_live_offer() {
        let now = Instant::now();
        for line in ["return locked", "return dark"] {
            let mut target = Focus::Local;
            let mut source = Focus::Local;
            assert!(!source.handle(Side::Peer, line, now));
            assert!(target.handle(Side::Peer, "offer left 100", now));
            assert!(source.handle(Side::Device, "offer left 100", now));
            assert!(!target.handle(Side::Peer, line, now));
            assert!(!source.handle(Side::Peer, line, now + HANDOFF_TIMEOUT));
            assert!(!source.handle(Side::Peer, "return locked extra", now));
            assert!(target.handle(Side::Device, line, now));
            assert!(source.handle(Side::Peer, line, now));
            assert!(source.handle(Side::Device, "offer left 200", now));
            assert!(source.handle(Side::Peer, "accepted", now));
            assert!(!source.handle(Side::Peer, line, now));
        }
    }

    #[test]
    fn declined_offer_allows_immediate_retry() {
        let now = Instant::now();
        let mut source = Focus::Local;
        let mut target = Focus::Local;
        for response in ["return", "accepted"] {
            assert!(source.handle(Side::Device, "offer left 5000", now));
            assert!(target.handle(Side::Peer, "offer left 5000", now));
            assert!(target.handle(Side::Device, response, now));
            assert!(source.handle(Side::Peer, response, now));
            if response == "return" {
                assert_eq!(source, Focus::Local);
                assert_eq!(target, Focus::Local);
                assert!(!source.handle(Side::Peer, "accepted", now));
            }
        }
        assert!(source.handle(Side::Device, "move -5 0", now));
        assert!(target.handle(Side::Peer, "move -5 0", now));
    }

    #[test]
    fn forwards_only_from_controller_and_returns_locally() {
        let now = Instant::now();
        let mut focus = Focus::Offline;
        assert!(!focus.handle(Side::Peer, "move 4 5", now));
        assert!(focus.handle(Side::Peer, "online", now));
        assert!(focus.handle(Side::Device, "offer right 5000", now));
        assert!(!focus.handle(Side::Peer, "offer left 5000", now));
        assert!(!focus.handle(Side::Device, "key 4 1", now));
        assert!(focus.handle(Side::Peer, "accepted", now));
        for line in [
            "move 4 -5",
            "button 0 1",
            "key 4 1",
            "key 4 0",
            "button 0 0",
        ] {
            assert!(focus.handle(Side::Device, line, now));
        }
        assert!(!focus.handle(Side::Peer, "key 4 1", now));
        assert!(focus.handle(Side::Device, "leave", now));
        assert_eq!(focus, Focus::Local);
        assert!(focus.handle(Side::Peer, "offer left 4000", now));
        assert!(focus.handle(Side::Device, "accepted", now));
        assert!(focus.handle(Side::Peer, "wheel 0 -1", now));
        assert!(focus.handle(Side::Device, "return", now));
        assert_eq!(focus, Focus::Local);
    }

    #[test]
    fn expiry_ignores_late_confirmation_and_disconnect_invalidates_focus() {
        let now = Instant::now();
        let mut focus = Focus::Local;
        assert!(focus.handle(Side::Device, "offer left 0", now));
        let later = now + HANDOFF_TIMEOUT;
        assert!(!focus.handle(Side::Peer, "accepted", later));
        assert_eq!(focus.expire(later), Some("leave"));
        assert!(!focus.handle(Side::Peer, "accepted", later));
        assert!(focus.handle(Side::Peer, "offer right 10000", later));
        assert!(focus.handle(Side::Device, "accepted", later));
        assert!(focus.handle(Side::Peer, "button 0 1", later));
        assert!(focus.handle(Side::Peer, "offline", later));
        assert_eq!(focus, Focus::Offline);
        assert!(focus.handle(Side::Peer, "online", later));
        assert_eq!(focus, Focus::Local);
        assert!(!focus.handle(Side::Peer, "button 0 0", later));
    }

    #[test]
    fn enforces_native_protocol_bounds() {
        assert!(offer("offer left 0"));
        assert!(offer("offer up 10000"));
        assert!(offer("offer down 5000"));
        assert!(!offer("offer left 10001"));
        assert!(!offer("offer right +1"));
        assert!(!input("move 10000 0"));
        assert!(!input("button 3 1"));
        assert!(!input("key 232 0"));
        assert!(!input("key 4 1 extra"));
    }

    #[test]
    fn drag_offer_requires_matching_local_authorization_and_direction() {
        let id = "0123456789abcdef0123456789abcdef";
        let offer = format!("offer left 5000 {id}");
        let mut drag = DragHandoff::default();
        assert!(super::offer(&offer));
        assert!(!drag.allows(Side::Peer, &offer));
        assert!(drag.local_control(&format!("drag-arm incoming {id}")));
        assert!(drag.allows(Side::Peer, &offer));
        assert!(!drag.allows(Side::Device, &offer));
        assert!(drag.allows(Side::Device, "offer right 6000"));
        assert!(!drag.allows(Side::Peer, &offer.replace(id, &"f".repeat(32))));
        assert!(drag.local_control(&format!("drag-disarm {id}")));
        assert!(!drag.allows(Side::Peer, &offer));
    }

    #[test]
    fn drag_return_requires_existing_remote_focus_and_an_armed_preview() {
        let id = "0123456789abcdef0123456789abcdef";
        let line = format!("return-drag 5420 {id}");
        let now = Instant::now();
        let mut arm = DragHandoff::default();
        let mut receiver = Focus::Receiving;
        let mut controller = Focus::Remote;

        assert!(!arm.allows(Side::Device, &line));
        assert!(arm.local_control(&format!("drag-arm outgoing {id} return")));
        assert!(arm.allows(Side::Device, &line));
        assert!(!arm.allows(Side::Peer, &line));
        assert!(!receiver.handle(Side::Peer, &line, now));
        assert!(!controller.handle(Side::Device, &line, now));
        assert!(receiver.handle(Side::Device, &line, now));
        assert!(arm.local_control(&format!("drag-arm incoming {id}")));
        assert!(!arm.allows(Side::Peer, &line.replace(id, &"f".repeat(32))));
        assert!(arm.allows(Side::Peer, &line));
        assert!(controller.handle(Side::Peer, &line, now));
        assert_eq!(receiver, Focus::Local);
        assert_eq!(controller, Focus::Local);
        assert!(!controller.handle(Side::Peer, &line, now));
        assert!(drag_return(&format!("return-drag 10001 {id}")).is_none());
        assert!(drag_return(&format!("return-drag 5420 {id} extra")).is_none());
        assert!(!InputPause {
            local: false,
            peer: true
        }
        .allows(&line));
        assert!(!ScreenLock {
            local: false,
            peer: true
        }
        .allows_handoff(&line));
    }

    #[test]
    fn screen_lock_is_scoped_to_the_current_controller_and_clears_on_return() {
        let mut lock = ScreenLock::default();
        assert_eq!(lock.update(Side::Peer, Focus::Local, true), None);
        assert_eq!(lock.update(Side::Device, Focus::Local, true), Some(false));
        assert!(lock.active(Focus::Local));
        assert!(!lock.allows_handoff("offer left 5000"));
        assert!(lock.allows_handoff("return"));
        assert_eq!(lock.update(Side::Device, Focus::Local, false), Some(false));
        assert!(lock.allows_handoff("offer right 5000"));
        assert_eq!(lock.update(Side::Device, Focus::Remote, true), Some(true));
        assert!(lock.active(Focus::Remote));
        assert_eq!(lock.update(Side::Peer, Focus::Remote, false), None);
        lock.focus_changed(Focus::Remote, Focus::Local);
        assert!(!lock.active(Focus::Local));
        assert_eq!(lock.update(Side::Peer, Focus::Receiving, true), Some(true));
        assert!(lock.active(Focus::Receiving));
        lock.focus_changed(Focus::Receiving, Focus::Offline);
        assert!(!lock.active(Focus::Receiving));
    }

    #[test]
    fn either_pause_blocks_handoff_and_input_but_allows_cleanup() {
        for pause in [
            InputPause {
                local: true,
                peer: false,
            },
            InputPause {
                local: false,
                peer: true,
            },
        ] {
            for line in [
                "offer left 5000",
                "accepted",
                "button 0 1",
                "key 4 1",
                "move 2 1",
                "wheel 0 1",
            ] {
                assert!(!pause.allows(line));
            }
            for line in ["return", "leave", "offline", "online"] {
                assert!(pause.allows(line));
            }
        }
    }
}
