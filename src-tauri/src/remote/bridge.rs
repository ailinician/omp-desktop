//! The edges towards the rest of the app: webview events, the tracker
//! fan-out and the webview-readiness reset on page loads.

use std::collections::HashMap;
use std::sync::{Arc, Condvar, Mutex, MutexGuard, PoisonError};
use std::thread::JoinHandle;

use tauri::{AppHandle, Emitter, Manager, Webview};

use super::emit::{Action, RemoteEmit, Status};
use super::hub::Hub;
use super::manager::RemoteManager;
use super::tracker::{tracker, AttentionSnapshot, TrackerSink, Transition};


/// Emits what the hub and the manager have to say to the desktop webview.
pub struct TauriRemoteEmit(pub AppHandle);

impl TauriRemoteEmit {
    fn send<S: serde::Serialize + Clone>(&self, event: &str, payload: S) {
        if let Err(error) = self.0.emit(event, payload) {
            eprintln!("[omp-desktop] could not emit {event}: {error}");
        }
    }
}

impl RemoteEmit for TauriRemoteEmit {
    fn watch(&self, tab_ids: &[String]) {
        let mut groups = HashMap::<String, Vec<String>>::new();
        for id in tab_ids { if let Some(window) = crate::windows::session_owner(&self.0, id) { groups.entry(window).or_default().push(id.clone()); } }
        for (window, ids) in groups {
            if let Err(error) = self.0.emit_to(window, "remote://watch", ids) { eprintln!("[omp-desktop] forwarding phone watch: {error}"); }
        }
    }

    /// The manager turns connection changes into a `status` call.
    fn connections(&self, _device_ids: &[String]) {}

    fn action(&self, action: &Action) {
        let Some(manager) = self.0.try_state::<Arc<RemoteManager>>() else { return; };
        if let Some(window) = crate::windows::session_owner(&self.0, &action.tab_id) {
            if manager.hub().is_window_ready(&window) {
                manager.hub().select_tab(&action.tab_id, |id| crate::windows::session_owner(&self.0, id), Some(&window));
                if self.0.emit_to(window, "remote://action", action).is_ok() { return; }
            }
        }
        manager.hub().action_result(&action.req_id, false, Some("The conversation's window is loading or closed"));
    }

    fn status(&self, status: &Status) {
        self.send("remote://status", status);
    }

    /// Per-session busy / ask / background state for the desktop's tab dots,
    /// including tabs whose stdout nobody is listening to.
    fn tracker(&self, snapshot: &AttentionSnapshot) {
        self.send("agent://attention", snapshot);
    }
}

/// What the tracker reported since the worker last ran: whether the tab list
/// needs a refresh, and the newest push-worthy transition per session.
#[derive(Default)]
struct Queue {
    refresh: bool,
    transitions: HashMap<String, Transition>,
    stop: bool,
}

struct FanOutInner {
    hub: Arc<Hub>,
    emit: Arc<dyn RemoteEmit>,
    push: Mutex<Option<Arc<dyn TrackerSink>>>,
    queue: Mutex<Queue>,
    wake: Condvar,
}

impl FanOutInner {
    fn queue(&self) -> MutexGuard<'_, Queue> {
        self.queue.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Block until there is work (or a stop); `None` once stopped.
    fn next(&self) -> Option<(bool, HashMap<String, Transition>)> {
        let mut queue = self.queue();
        while !queue.stop && !queue.refresh && queue.transitions.is_empty() {
            queue = self
                .wake
                .wait(queue)
                .unwrap_or_else(PoisonError::into_inner);
        }
        if queue.stop {
            return None;
        }
        let refresh = std::mem::take(&mut queue.refresh);
        let transitions = std::mem::take(&mut queue.transitions);
        drop(queue);
        Some((refresh, transitions))
    }

    fn work(&self) {
        while let Some((refresh, transitions)) = self.next() {
            if refresh {
                self.hub.refresh();
            }
            // Coalesced with the refresh: one event per batch of changes, so
            // the webview's tab dots follow every session, not just the one
            // with a live listener.
            self.emit.tracker(&tracker().snapshot());
            let target = self
                .push
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .as_ref()
                .map(Arc::clone);
            if let Some(target) = target {
                for (sid, transition) in transitions {
                    target.changed(&sid, Some(transition));
                }
            }
        }
    }
}

/// The tracker's single sink. It runs on the agent's stdout reader thread, so
/// it only records the change; a worker thread refreshes the phones' tab list
/// and hands transitions to the push target (which looks up the title).
/// Reports coalesce: one refresh covers any number of changes, and a session
/// keeps only its newest transition.
pub struct FanOut {
    inner: Arc<FanOutInner>,
    worker: Mutex<Option<JoinHandle<()>>>,
}

impl FanOut {
    pub fn new(hub: Arc<Hub>, emit: Arc<dyn RemoteEmit>) -> Result<Self, String> {
        let inner = Arc::new(FanOutInner {
            hub,
            emit,
            push: Mutex::new(None),
            queue: Mutex::new(Queue::default()),
            wake: Condvar::new(),
        });
        let worker_inner = Arc::clone(&inner);
        let worker = std::thread::Builder::new()
            .name("remote-fan-out".to_owned())
            .spawn(move || worker_inner.work())
            .map_err(|error| format!("start remote fan-out thread: {error}"))?;
        Ok(Self {
            inner,
            worker: Mutex::new(Some(worker)),
        })
    }

    pub fn set_push(&self, target: Option<Arc<dyn TrackerSink>>) {
        *self
            .inner
            .push
            .lock()
            .unwrap_or_else(PoisonError::into_inner) = target;
    }

    /// Stop and join the worker; later reports are ignored.
    pub fn stop(&self) {
        {
            let mut queue = self.inner.queue();
            queue.stop = true;
            queue.refresh = false;
            queue.transitions.clear();
        }
        self.inner.wake.notify_all();
        let worker = self
            .worker
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .take();
        if let Some(worker) = worker {
            let _ = worker.join();
        }
    }
}

impl TrackerSink for FanOut {
    fn changed(&self, sid: &str, transition: Option<Transition>) {
        {
            let mut queue = self.inner.queue();
            if queue.stop {
                return;
            }
            queue.refresh = true;
            if let Some(transition) = transition {
                queue.transitions.insert(sid.to_owned(), transition); // owned by the queue
            }
        }
        self.inner.wake.notify_one();
    }
}

impl Drop for FanOut {
    fn drop(&mut self) {
        self.stop();
    }
}

/// Create the manager, route the tracker through it and start the saved
/// configuration. Without a config dir there is nothing to persist to, so
/// the feature stays unavailable (its commands say so).
pub fn install(app: &tauri::App, config_dir: Option<std::path::PathBuf>) {
    let Some(dir) = config_dir else {
        eprintln!("[omp-desktop] remote access is unavailable without an app config dir");
        return;
    };
    let manager = Arc::new(RemoteManager::new(
        dir,
        Arc::new(TauriRemoteEmit(app.handle().clone())), // the handle is a cheap shared clone
    ));
    if let Some(sink) = manager.tracker_sink() {
        tracker().set_sink(sink as Arc<dyn TrackerSink>);
    }
    app.manage(Arc::clone(&manager));
    // Binding and certificate work must not delay the window.
    let started = std::thread::Builder::new()
        .name("remote-start".to_owned())
        .spawn(move || {
            manager.start_saved();
        });
    if let Err(error) = started {
        eprintln!("[omp-desktop] could not start remote access: {error}");
    }
}

/// The app is exiting: stop the tracker fan-out, close the listener and the
/// phone sockets.
pub fn stop(app: &AppHandle) {
    if let Some(manager) = app.try_state::<Arc<RemoteManager>>() {
        manager.stop();
    }
}

/// A page load or navigation drops the webview's listeners: phones get 4503
/// until the page announces itself again with `remote_ready(true)`.
pub fn on_page_load(webview: &Webview, started: bool) {
    if started && crate::open_tabs::is_window_label(webview.label()) {
        if let Some(manager) = webview.app_handle().try_state::<Arc<RemoteManager>>() {
            manager.hub().window_ready(webview.label(), false);
        }
    }
}

pub fn ownership_changed(app: &AppHandle) {
    if let Some(manager) = app.try_state::<Arc<RemoteManager>>() {
        let preferred = crate::windows::focused_window(app).map(|window| window.label().to_owned());
        manager.hub().republish_windows(|id| crate::windows::session_owner(app, id), preferred.as_deref());
    }
}

pub fn window_closed(app: &AppHandle, window: &str) {
    if let Some(manager) = app.try_state::<Arc<RemoteManager>>() { manager.hub().forget_window(window); }
    ownership_changed(app);
}

#[cfg(test)]
#[path = "bridge_tests.rs"]
mod tests;
