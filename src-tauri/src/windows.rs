//! Application windows and ownership of live tabs. A transfer changes only
//! ownership after the destination UI acknowledges; it never respawns a child.
use std::collections::{BTreeMap, HashMap};
use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use serde::Serialize;
use serde_json::Value;
use tauri::{AppHandle, Manager, WebviewWindow, WebviewWindowBuilder};
use tokio::sync::oneshot;

use crate::open_tabs::{self, Bounds, Layout, OpenTab, OpenTabsStore, Restore, Workspace};

#[derive(Default)]
struct View {
    booted: bool,
    closing: bool,
    armed: bool,
    enabled: bool,
    spectrum: bool,
}
struct OwnedTab {
    window: String,
    tab: OpenTab,
    repo_root: Option<String>,
}
struct Transfer {
    source: String,
    target: String,
    session_id: String,
    tab: Value,
    snapshot: Option<String>,
    answer: oneshot::Sender<Result<String, String>>,
}
struct Inner {
    views: BTreeMap<String, View>,
    tabs: HashMap<String, OwnedTab>,
    transfers: HashMap<String, Transfer>,
    workspace: Workspace,
    focused: String,
    next: u64,
    restoring: bool,
    quitting: bool,
}

pub struct Windows {
    inner: Mutex<Inner>,
    store: OpenTabsStore,
}

enum BoundsUpdate {
    Maximized,
    Normal(Bounds),
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Incoming {
    token: String,
    tab: Value,
    snapshot: String,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Bootstrap {
    window_id: String,
    restore: Restore,
    transfer: Option<Incoming>,
    errors: Vec<String>,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CloseTab {
    id: String,
    name: String,
    run_state: &'static str,
    path: String,
    repo_root: Option<String>,
}
#[derive(Serialize)]
pub struct CloseSummary {
    sessions: Vec<CloseTab>,
}

impl Windows {
    pub fn new(path: Option<PathBuf>) -> Self {
        let store = OpenTabsStore::new(path);
        let mut workspace = store.load();
        // The first Tauri window is always main, even if main was closed
        // before the previous application's last remaining window.
        if !workspace.windows.contains_key("main") {
            if let Some((label, saved)) = workspace.windows.pop_first() {
                let _ = label;
                workspace.windows.insert("main".to_owned(), saved);
            }
        }
        let next = workspace.windows.keys().filter_map(|label| label.strip_prefix("omp-window-")?.parse::<u64>().ok())
            .max().unwrap_or(0).saturating_add(1);
        Self {
            store,
            inner: Mutex::new(Inner {
                views: [("main".to_owned(), View::default())].into(), tabs: HashMap::new(), transfers: HashMap::new(),
                workspace, focused: "main".to_owned(), next, restoring: false, quitting: false,
            }),
        }
    }

    fn lock(&self) -> Result<MutexGuard<'_, Inner>, String> {
        self.inner.lock().map_err(|_| "Window registry lock poisoned".to_owned())
    }

    pub fn claim(&self, window: &str, id: &str, path: &str, profile: Option<&str>, resume: Option<&str>) -> Result<(), String> {
        let mut state = self.lock()?;
        if !state.views.contains_key(window) { return Err("Window is closed".to_owned()); }
        if state.transfers.values().any(|t| t.session_id == id) { return Err("Conversation is moving to another window".to_owned()); }
        if let Some(tab) = state.tabs.get(id) {
            if tab.window != window { return Err("Conversation belongs to another window".to_owned()); }
        }
        if let Some(file) = resume {
            if state.tabs.iter().any(|(other, tab)| other != id && tab.tab.profile.as_deref().unwrap_or("default") == profile.unwrap_or("default")
                && tab.tab.session_file.as_deref().is_some_and(|saved| saved == file)) {
                return Err("Conversation is already open in another window".to_owned());
            }
        }
        state.tabs.insert(id.to_owned(), OwnedTab { window: window.to_owned(), tab: OpenTab {
            id: Some(id.to_owned()), path: path.to_owned(), profile: profile.map(str::to_owned), session_file: resume.map(str::to_owned), name: None,
        }, repo_root: None });
        Ok(())
    }

    pub fn owner(&self, id: &str) -> Option<String> {
        self.lock().ok()?.tabs.get(id).map(|tab| tab.window.clone())
    }

    pub fn authorize(&self, window: &str, id: &str, attachment: bool) -> Result<(), String> {
        let state = self.lock()?;
        if state.tabs.get(id).is_some_and(|tab| tab.window == window) { return Ok(()); }
        if attachment && state.transfers.values().any(|t| t.target == window && t.session_id == id) { return Ok(()); }
        Err("Conversation belongs to another window or has closed".to_owned())
    }

    pub fn authorize_rpc(&self, window: &str, id: &str, json: &str) -> Result<(), String> {
        if self.authorize(window, id, false).is_ok() { return Ok(()); }
        self.authorize(window, id, true)?;
        #[derive(serde::Deserialize)]
        struct Header { #[serde(rename = "type")] kind: String }
        let header: Header = serde_json::from_str(json).map_err(|e| e.to_string())?;
        if header.kind.starts_with("get_") || matches!(header.kind.as_str(), "negotiate_protocol" | "set_ask_dialog" | "set_subagent_subscription") {
            Ok(())
        } else { Err("Conversation is still attaching to this window".to_owned()) }
    }

    pub fn forget(&self, id: &str) {
        if let Ok(mut state) = self.lock() { state.tabs.remove(id); }
    }

    pub fn path(&self, id: &str) -> Option<String> { self.lock().ok()?.tabs.get(id).map(|tab| tab.tab.path.clone()) }

    pub fn set_repo_root(&self, id: &str, root: Option<String>) {
        if let Ok(mut state) = self.lock() { if let Some(tab) = state.tabs.get_mut(id) { tab.repo_root = root; } }
    }

    pub fn repo_busy(&self, id: &str) -> bool {
        self.lock().is_ok_and(|state| state.tabs.get(id).and_then(|tab| tab.repo_root.as_ref()).is_some_and(|root| {
            state.tabs.iter().any(|(id, tab)| tab.repo_root.as_ref() == Some(root) && crate::remote::tracker::tracker().session_at_work(id))
        }))
    }

    pub fn find_file(&self, file: &str, profile: Option<&str>) -> Option<(String, String)> {
        self.lock().ok()?.tabs.iter().find(|(_, tab)| tab.tab.session_file.as_deref() == Some(file)
            && tab.tab.profile.as_deref().unwrap_or("default") == profile.unwrap_or("default"))
            .map(|(id, tab)| (id.clone(), tab.window.clone()))
    }

    pub fn profile_in_use(&self, profile: &str) -> bool {
        self.lock().is_ok_and(|state| state.tabs.values().any(|tab| tab.tab.profile.as_deref().unwrap_or("default") == profile))
    }

    pub fn focused(&self) -> Option<String> {
        let state = self.lock().ok()?;
        state.views.get(&state.focused).is_some_and(|view| !view.closing).then(|| state.focused.clone())
            .or_else(|| state.views.iter().find(|(_, view)| !view.closing).map(|(label, _)| label.clone()))
    }

    pub fn focus(&self, label: &str) {
        if let Ok(mut state) = self.lock() { if state.views.contains_key(label) { label.clone_into(&mut state.focused); } }
    }

    pub fn set_guard(&self, label: &str, armed: bool, enabled: bool) {
        if let Ok(mut state) = self.lock() {
            if let Some(view) = state.views.get_mut(label) { view.armed = armed; view.enabled = enabled; }
        }
    }

    pub fn holds(&self, label: &str) -> bool {
        self.lock().is_ok_and(|state| state.views.get(label).is_some_and(|view| {
            view.armed || (view.enabled && state.tabs.iter().any(|(id, tab)| tab.window == label && crate::remote::tracker::tracker().session_at_work(id)))
        }))
    }

    pub fn holds_quit(&self) -> bool {
        self.lock().is_ok_and(|state| state.views.iter().any(|(label, view)| {
            !view.closing && (view.armed || (view.enabled && state.tabs.iter().any(|(id, tab)| tab.window == *label && crate::remote::tracker::tracker().session_at_work(id))))
        }))
    }

    pub fn close_summary(&self, label: &str, all: bool) -> Result<CloseSummary, String> {
        let state = self.lock()?;
        let snapshot = crate::remote::tracker::tracker().snapshot();
        let sessions = state.tabs.iter().filter(|(_, tab)| all || tab.window == label).map(|(id, tab)| {
            let entry = snapshot.sessions.get(id);
            let run_state = if entry.is_some_and(|s| s.asks > 0) { "waiting-user" }
                else if entry.is_some_and(|s| s.busy) { "running" }
                else if entry.is_some_and(|s| s.background) { "background" } else { "idle" };
            CloseTab { id: id.clone(), name: tab.tab.name.clone().unwrap_or_else(|| id.clone()), run_state,
                path: tab.tab.path.clone(), repo_root: tab.repo_root.clone() }
        }).collect();
        Ok(CloseSummary { sessions })
    }

    pub fn spectrum(&self, label: &str, active: bool) -> bool {
        let Ok(mut state) = self.lock() else { return false; };
        if let Some(view) = state.views.get_mut(label) { view.spectrum = active; }
        state.views.values().any(|view| view.spectrum)
    }

    pub fn owned_ids(&self, label: &str) -> Vec<String> {
        self.lock().map(|state| state.tabs.iter().filter(|(_, tab)| tab.window == label).map(|(id, _)| id.clone()).collect()).unwrap_or_default()
    }

    pub fn is_closing(&self, label: &str) -> bool {
        self.lock().is_ok_and(|state| state.views.get(label).is_some_and(|view| view.closing))
    }

    pub fn begin_close(&self, label: &str) {
        if let Ok(mut state) = self.lock() { if let Some(view) = state.views.get_mut(label) { view.closing = true; } }
    }

    pub fn persist(&self) -> Result<(), String> { self.store.save(&self.lock()?.workspace) }

    pub fn record_bounds(&self, window: &WebviewWindow) {
        self.record_bounds_with(window.label(), || {
            if window.is_maximized().unwrap_or(false) { return Some(BoundsUpdate::Maximized); }
            let (Ok(size), Ok(position), Ok(scale)) = (window.inner_size(), window.outer_position(), window.scale_factor()) else { return None; };
            Some(BoundsUpdate::Normal(Bounds { width: f64::from(size.width) / scale, height: f64::from(size.height) / scale,
                x: Some(position.x), y: Some(position.y), maximized: false }))
        });
    }

    fn record_bounds_with(&self, label: &str, read: impl FnOnce() -> Option<BoundsUpdate>) {
        // Wry's getters wait for the UI thread. That thread also uses this
        // registry in window events, so no registry lock may span the query.
        let Some(update) = read() else { return; };
        let Ok(mut state) = self.lock() else { return; };
        let saved = state.workspace.windows.entry(label.to_owned()).or_default();
        match update {
            BoundsUpdate::Maximized => saved.bounds.maximized = true,
            BoundsUpdate::Normal(bounds) => saved.bounds = bounds,
        }
    }

    pub fn save_layout(&self, label: &str, mut layout: Layout) -> Result<(), String> {
        let mut state = self.lock()?;
        if !state.views.contains_key(label) { return Err("Window is closed".to_owned()); }
        let Inner { views, workspace, .. } = &mut *state;
        workspace.windows.retain(|window, _| views.contains_key(window));
        let active_id = layout.active.and_then(|i| layout.tabs.get(i)).and_then(|tab| tab.id.clone());
        layout.tabs.retain(|tab| tab.id.as_deref().is_some_and(|id| {
            state.tabs.get(id).is_some_and(|owned| owned.window == label)
                || state.transfers.values().any(|t| t.target == label && t.session_id == id)
        }));
        layout.active = active_id.and_then(|id| layout.tabs.iter().position(|tab| tab.id.as_deref() == Some(&id)));
        for tab in &layout.tabs {
            if let Some(owned) = tab.id.as_deref().and_then(|id| state.tabs.get_mut(id)) { owned.tab = tab.clone(); }
        }
        state.workspace.windows.entry(label.to_owned()).or_default().layout = layout;
        self.store.save(&state.workspace)
    }

    pub fn remove_window(&self, label: &str) -> Vec<String> {
        let Ok(mut state) = self.lock() else { return Vec::new(); };
        state.views.remove(label);
        let tokens: Vec<_> = state.transfers.iter().filter(|(_, t)| t.target == label || t.source == label).map(|(token, _)| token.clone()).collect();
        for token in tokens {
            if let Some(transfer) = state.transfers.remove(&token) { let _ = transfer.answer.send(Err("A transfer window closed before the conversation attached".to_owned())); }
        }
        let ids: Vec<_> = state.tabs.iter().filter(|(_, tab)| tab.window == label).map(|(id, _)| id.clone()).collect();
        for id in &ids { state.tabs.remove(id); }
        if !state.quitting && !state.views.is_empty() {
            state.workspace.windows.remove(label);
            if let Err(error) = self.store.save(&state.workspace) { eprintln!("[omp-desktop] saving closed window: {error}"); }
        }
        ids
    }

    fn reserve(&self) -> Result<String, String> {
        let mut state = self.lock()?;
        let label = format!("omp-window-{}", state.next);
        state.next = state.next.checked_add(1).ok_or("Window ID space exhausted")?;
        state.views.insert(label.clone(), View::default());
        state.workspace.windows.entry(label.clone()).or_default();
        Ok(label)
    }

    pub async fn new_window(&self, app: &AppHandle) -> Result<String, String> {
        let label = self.reserve()?;
        if let Err(error) = self.build(app, &label) { self.remove_window(&label); return Err(error); }
        Ok(label)
    }

    fn build(&self, app: &AppHandle, label: &str) -> Result<(), String> {
        let bounds = self.lock()?.workspace.windows.get(label).map(|saved| saved.bounds.clone()).unwrap_or_default();
        let mut config = app.config().app.windows.iter().find(|config| config.label == "main").cloned().ok_or("Main window configuration missing")?;
        config.label = label.to_owned();
        config.width = bounds.width;
        config.height = bounds.height;
        config.center = bounds.x.is_none();
        let window = WebviewWindowBuilder::from_config(app, &config).map_err(|e| e.to_string())?.build().map_err(|e| e.to_string())?;
        apply_bounds(&window, &bounds);
        Ok(())
    }

    pub async fn bootstrap(&self, app: &AppHandle, window: &WebviewWindow, restore_tabs: bool) -> Result<Bootstrap, String> {
        let label = window.label();
        let reload = {
            let mut state = self.lock()?;
            let view = state.views.get_mut(label).ok_or("Unknown application window")?;
            let reload = view.booted;
            if reload {
                view.booted = false;
                view.spectrum = false;
                let tokens: Vec<_> = state.transfers.iter().filter(|(_, t)| t.target == label).map(|(token, _)| token.clone()).collect();
                for token in tokens {
                    if let Some(transfer) = state.transfers.remove(&token) { let _ = transfer.answer.send(Err("Destination reloaded before attaching".to_owned())); }
                }
            }
            reload
        };
        if reload {
            let ids = self.owned_ids(label);
            let app = app.clone();
            crate::off_ipc(move || crate::end_tabs(&app, &ids)).await?;
        }
        let (transfer, layout, restore_labels, bounds) = {
            let mut state = self.lock()?;
            let view = state.views.get_mut(label).ok_or("Unknown application window")?;
            view.booted = true;
            let transfer = state.transfers.iter_mut().find(|(_, t)| t.target == label).map(|(token, t)| Incoming {
                token: token.clone(), tab: t.tab.clone(), snapshot: t.snapshot.take().expect("transfer taken only once"),
            });
            let mut restore_labels = Vec::new();
            if label == "main" && !state.restoring {
                state.restoring = true;
                if restore_tabs {
                    restore_labels = state.workspace.windows.keys().filter(|saved| saved.as_str() != "main").cloned().collect();
                    for saved in &restore_labels { state.views.insert(saved.clone(), View::default()); }
                }
            }
            let saved = state.workspace.windows.entry(label.to_owned()).or_default();
            let layout = if restore_tabs && transfer.is_none() { saved.layout.clone() } else { Layout::default() };
            (transfer, layout, restore_labels, saved.bounds.clone())
        };
        apply_bounds(window, &bounds);
        let mut errors = Vec::new();
        for saved in restore_labels {
            if let Err(error) = self.build(app, &saved) {
                self.lock()?.views.remove(&saved);
                errors.push(format!("Could not restore window {saved}: {error}"));
            }
        }
        Ok(Bootstrap { window_id: label.to_owned(), restore: open_tabs::restorable(layout), transfer, errors })
    }

    pub async fn move_session(&self, app: &AppHandle, source: &str, id: String, tab: Value, snapshot: String) -> Result<String, String> {
        self.authorize(source, &id, false)?;
        let target = self.reserve()?;
        let token = format!("move-{target}");
        let (answer, receiver) = oneshot::channel();
        {
            let mut state = self.lock()?;
            if state.transfers.values().any(|t| t.session_id == id) { state.views.remove(&target); state.workspace.windows.remove(&target); return Err("Conversation is already moving".to_owned()); }
            state.transfers.insert(token.clone(), Transfer { source: source.to_owned(), target: target.clone(), session_id: id, tab, snapshot: Some(snapshot), answer });
        }
        if let Err(error) = self.build(app, &target) { self.cancel(&token, &error); self.remove_window(&target); return Err(error); }
        match tokio::time::timeout(Duration::from_secs(30), receiver).await {
            Ok(Ok(result)) => result,
            Ok(Err(_)) => Err("Window transfer was canceled".to_owned()),
            Err(_) => {
                self.cancel(&token, "The destination did not finish attaching in time");
                if let Some(window) = app.get_webview_window(&target) { let _ = window.close(); }
                Err("The destination did not finish attaching in time; the conversation remains in its original window".to_owned())
            }
        }
    }

    fn cancel(&self, token: &str, error: &str) {
        if let Ok(mut state) = self.lock() {
            if let Some(transfer) = state.transfers.remove(token) { let _ = transfer.answer.send(Err(error.to_owned())); }
        }
    }

    pub fn ready(&self, label: &str, token: &str) -> Result<String, String> {
        let mut state = self.lock()?;
        let transfer = state.transfers.remove(token).ok_or("Window transfer expired")?;
        if transfer.target != label { state.transfers.insert(token.to_owned(), transfer); return Err("Transfer belongs to another window".to_owned()); }
        if !state.tabs.get(&transfer.session_id).is_some_and(|tab| tab.window == transfer.source) {
            let _ = transfer.answer.send(Err("Original conversation closed".to_owned()));
            return Err("Original conversation closed".to_owned());
        }
        let source_saved = state.workspace.windows.get(&transfer.source).cloned().unwrap_or_default();
        let target_saved = state.workspace.windows.get(label).cloned().unwrap_or_default();
        let tab = state.tabs[&transfer.session_id].tab.clone();
        let source_layout = &mut state.workspace.windows.entry(transfer.source.clone()).or_default().layout;
        let active_id = source_layout.active.and_then(|i| source_layout.tabs.get(i)).and_then(|t| t.id.clone());
        source_layout.tabs.retain(|tab| tab.id.as_deref() != Some(&transfer.session_id));
        source_layout.active = active_id.and_then(|id| source_layout.tabs.iter().position(|tab| tab.id.as_deref() == Some(&id)))
            .or_else(|| (!source_layout.tabs.is_empty()).then(|| source_layout.tabs.len() - 1));
        let target_layout = &mut state.workspace.windows.entry(label.to_owned()).or_default().layout;
        if !target_layout.tabs.iter().any(|t| t.id.as_deref() == Some(&transfer.session_id)) { target_layout.tabs.push(tab); }
        target_layout.active = target_layout.tabs.iter().position(|tab| tab.id.as_deref() == Some(&transfer.session_id));
        if let Err(error) = self.store.save(&state.workspace) {
            state.workspace.windows.insert(transfer.source, source_saved);
            state.workspace.windows.insert(label.to_owned(), target_saved);
            let _ = transfer.answer.send(Err(error.clone()));
            return Err(error);
        }
        label.clone_into(&mut state.tabs.get_mut(&transfer.session_id).expect("owner checked above").window);
        let _ = transfer.answer.send(Ok(label.to_owned()));
        Ok(transfer.session_id)
    }

    pub fn prepare_quit(&self, app: &AppHandle) -> Result<(), String> {
        for window in app.webview_windows().values() { if open_tabs::is_window_label(window.label()) { self.record_bounds(window); } }
        let mut state = self.lock()?;
        self.store.save(&state.workspace)?;
        state.quitting = true;
        Ok(())
    }
}

fn apply_bounds(window: &WebviewWindow, bounds: &Bounds) {
    let _ = window.set_size(tauri::LogicalSize::new(bounds.width, bounds.height));
    if let (Some(x), Some(y)) = (bounds.x, bounds.y) {
        let visible = window.available_monitors().is_ok_and(|monitors| monitors.iter().any(|monitor| {
            let p = monitor.position(); let size = monitor.size();
            i64::from(x) < i64::from(p.x) + i64::from(size.width) && i64::from(y) < i64::from(p.y) + i64::from(size.height)
                && i64::from(x) + 480 > i64::from(p.x) && i64::from(y) + 320 > i64::from(p.y)
        }));
        if visible { let _ = window.set_position(tauri::PhysicalPosition::new(x, y)); } else { let _ = window.center(); }
    }
    if bounds.maximized { let _ = window.maximize(); }
}

pub fn manager(app: &AppHandle) -> tauri::State<'_, Arc<Windows>> { app.state::<Arc<Windows>>() }
pub fn session_owner(app: &AppHandle, sid: &str) -> Option<String> { manager(app).owner(sid) }
pub fn focused_window(app: &AppHandle) -> Option<WebviewWindow> {
    let label = app.try_state::<Arc<Windows>>().and_then(|state| state.focused()).unwrap_or_else(|| "main".to_owned());
    app.get_webview_window(&label)
}
pub fn authorize(window: &WebviewWindow, id: &str, attachment: bool) -> Result<(), String> {
    manager(window.app_handle()).authorize(window.label(), id, attachment)
}

#[tauri::command]
pub async fn window_bootstrap(window: WebviewWindow, app: AppHandle, restore_tabs: bool) -> Result<Bootstrap, String> {
    manager(&app).bootstrap(&app, &window, restore_tabs).await
}
#[tauri::command]
pub async fn window_new(app: AppHandle) -> Result<String, String> { manager(&app).new_window(&app).await }
#[tauri::command]
pub async fn window_move_session(window: WebviewWindow, app: AppHandle, session_id: String, tab: Value, snapshot: String) -> Result<String, String> {
    manager(&app).move_session(&app, window.label(), session_id, tab, snapshot).await
}
#[tauri::command]
pub async fn window_transfer_ready(window: WebviewWindow, app: AppHandle, token: String) -> Result<(), String> {
    let registry = Arc::clone(manager(&app).inner());
    let label = window.label().to_owned();
    let session = crate::off_ipc(move || registry.ready(&label, &token)).await??;
    app.state::<Arc<crate::widgets::WidgetHost>>().session_moved(&session, window.label());
    crate::remote::bridge::ownership_changed(&app);
    Ok(())
}
#[tauri::command]
pub fn window_close_summary(window: WebviewWindow, app: AppHandle, all: bool) -> Result<CloseSummary, String> { manager(&app).close_summary(window.label(), all) }
#[tauri::command]
pub async fn window_quit_all(app: AppHandle) -> Result<(), String> {
    let registry = Arc::clone(manager(&app).inner());
    let prepare = app.clone();
    crate::off_ipc(move || registry.prepare_quit(&prepare)).await??;
    app.exit(0);
    Ok(())
}

#[tauri::command]
pub fn window_focus_session(app: AppHandle, session_file: String, profile: Option<String>) -> Result<Option<String>, String> {
    let profile_store = app.state::<Arc<crate::profiles::ProfileStore>>();
    let profile = profile_store.resolve(profile.as_deref())?;
    let Some((session, label)) = manager(&app).find_file(&session_file, profile) else { return Ok(None); };
    let window = app.get_webview_window(&label).ok_or("Conversation's window is closing")?;
    use tauri::Emitter;
    app.emit_to(&label, "window://activate-session", serde_json::json!({ "sessionId": session, "sessionFile": session_file, "profile": profile }))
        .map_err(|e| e.to_string())?;
    let _ = window.unminimize();
    window.set_focus().map_err(|e| e.to_string())?;
    Ok(Some(session))
}

#[cfg(test)]
mod tests {
    use super::*;
    fn windows() -> Windows { Windows::new(None) }
    #[test]
    fn closing_a_window_returns_only_its_own_tabs_and_main_is_not_special() {
        let windows = windows();
        let other = windows.reserve().expect("reserve");
        windows.claim("main", "a", "", None, None).expect("claim a");
        windows.claim(&other, "b", "", None, None).expect("claim b");
        assert_eq!(windows.remove_window("main"), vec!["a"]);
        assert_eq!(windows.owner("b").as_deref(), Some(other.as_str()));
        assert_eq!(windows.focused().as_deref(), Some(other.as_str()));
        assert!(windows.authorize("main", "b", false).is_err());
    }
    #[test]
    fn a_transfer_commits_only_after_target_ack_and_fences_stale_source_writes() {
        let windows = windows();
        windows.claim("main", "a", "/work", Some("work"), None).expect("claim");
        let target = windows.reserve().expect("target");
        let (answer, mut receiver) = oneshot::channel();
        windows.lock().expect("lock").transfers.insert("token".to_owned(), Transfer {
            source: "main".to_owned(), target: target.clone(), session_id: "a".to_owned(),
            tab: Value::Null, snapshot: Some("null".to_owned()), answer,
        });
        assert_eq!(windows.owner("a").as_deref(), Some("main"));
        assert!(windows.authorize(&target, "a", true).is_ok());
        assert!(windows.authorize(&target, "a", false).is_err());
        windows.ready(&target, "token").expect("ack");
        assert_eq!(receiver.try_recv().expect("answer").expect("success"), target);
        assert!(windows.authorize("main", "a", false).is_err());
        assert!(windows.remove_window("main").is_empty());
        assert_eq!(windows.owner("a").as_deref(), Some(target.as_str()));
    }
    #[test]
    fn closing_the_destination_before_ack_preserves_the_source_owner() {
        let windows = windows();
        windows.claim("main", "a", "", None, None).expect("claim");
        let target = windows.reserve().expect("target");
        let (answer, mut receiver) = oneshot::channel();
        windows.lock().expect("lock").transfers.insert("token".to_owned(), Transfer {
            source: "main".to_owned(), target: target.clone(), session_id: "a".to_owned(), tab: Value::Null, snapshot: Some("null".to_owned()), answer,
        });
        assert!(windows.remove_window(&target).is_empty());
        assert!(receiver.try_recv().expect("answer").is_err());
        assert_eq!(windows.owner("a").as_deref(), Some("main"));
    }
    #[test]
    fn stale_layout_after_move_cannot_restore_the_tab_to_its_former_window() {
        let windows = windows();
        windows.claim("main", "a", "", None, None).expect("claim");
        let target = windows.reserve().expect("target");
        windows.lock().expect("lock").tabs.get_mut("a").expect("tab").window = target;
        windows.save_layout("main", Layout { tabs: vec![OpenTab { id: Some("a".to_owned()), path: String::new(), profile: None, session_file: None, name: None }], active: Some(0) }).expect("save");
        assert!(windows.store.load().windows["main"].layout.tabs.is_empty());
    }
    #[test]
    fn window_guards_are_independent_and_quit_considers_every_window() {
        let windows = windows();
        let other = windows.reserve().expect("window");
        windows.set_guard("main", true, false);
        assert!(windows.holds("main"));
        assert!(!windows.holds(&other));
        assert!(windows.holds_quit());
        windows.begin_close("main");
        assert!(!windows.holds_quit(), "a closing window cannot hold an app quit forever");
        windows.set_guard(&other, true, false);
        assert!(windows.holds_quit());
    }

    #[test]
    fn resuming_the_same_file_in_another_window_is_refused_but_other_profiles_are_separate() {
        let windows = windows();
        let other = windows.reserve().expect("window");
        windows.claim("main", "a", "/work", Some("work"), Some("/sessions/a.jsonl")).expect("claim");
        assert!(windows.claim(&other, "b", "/work", Some("work"), Some("/sessions/a.jsonl")).is_err());
        assert_eq!(windows.find_file("/sessions/a.jsonl", Some("work")), Some(("a".to_owned(), "main".to_owned())));
        windows.claim(&other, "b", "/work", Some("personal"), Some("/sessions/a.jsonl")).expect("separate profile");
    }

    #[test]
    fn a_background_geometry_query_leaves_the_registry_available_to_ui_events() {
        let windows = Arc::new(windows());
        let background = Arc::clone(&windows);
        let (requested, query) = std::sync::mpsc::channel();
        let (reply, answered) = std::sync::mpsc::channel();
        let worker = std::thread::spawn(move || {
            background.record_bounds_with("main", || {
                requested.send(()).expect("query requested");
                answered.recv_timeout(Duration::from_secs(2)).expect("UI query answered");
                Some(BoundsUpdate::Normal(Bounds { width: 900.0, height: 600.0, x: Some(10), y: Some(20), maximized: false }))
            });
        });
        query.recv_timeout(Duration::from_secs(2)).expect("background query started");
        drop(windows.inner.try_lock().expect("UI event must not wait behind a geometry query"));
        windows.focus("main");
        reply.send(()).expect("UI reply");
        worker.join().expect("geometry query completed");
        let state = windows.lock().expect("registry");
        assert_eq!(state.workspace.windows["main"].bounds.width, 900.0);
        assert_eq!(state.workspace.windows["main"].bounds.height, 600.0);
    }

    #[test]
    fn maximized_and_failed_queries_preserve_the_restore_geometry() {
        let windows = windows();
        windows.record_bounds_with("main", || Some(BoundsUpdate::Normal(Bounds {
            width: 900.0, height: 600.0, x: Some(10), y: Some(20), maximized: false,
        })));
        windows.record_bounds_with("main", || Some(BoundsUpdate::Maximized));
        windows.record_bounds_with("main", || None);
        let state = windows.lock().expect("registry");
        let bounds = &state.workspace.windows["main"].bounds;
        assert!(bounds.maximized);
        assert_eq!((bounds.width, bounds.height, bounds.x, bounds.y), (900.0, 600.0, Some(10), Some(20)));
    }
}
