use std::collections::HashMap;
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use async_trait::async_trait;
use regex::Regex;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::tcp::OwnedWriteHalf;
use tokio::net::TcpStream;
use tokio::sync::{Mutex, Notify, RwLock};
use tokio::task::JoinHandle;

use crate::drivers::{
    DriverCameraStatus, DriverError, DriverMountStatus, DriverStatus, MountAction,
    ObservatoryDriver, SequenceRunAction, SideOfPier,
};
use crate::session::SessionOutline;
use crate::types::{
    CameraManualCommand, DeviceConnectionAction, DeviceKind, DeviceState, DomeManualAction,
    FilterWheelManualCommand, FlatCoverState, FlatPanelManualCommand, FlatPanelStatus,
    FocuserManualCommand, FocuserStatus, IndiDeviceMap, MountManualAction, MoveDirection,
    ObservatoryCapabilities, ObservatoryEquipmentCommand, ObservatoryGuiding, ObservatorySequence, RigSessionConfig,
    Optics, Site, INDI_DEFAULT_PORT,
};

pub fn indi_capabilities() -> ObservatoryCapabilities {
    ObservatoryCapabilities {
        manual_control: true,
        sequencing: false,
        guiding: false,
        imaging: false,
        profiles: false,
        launch: false,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum IndiPropertyState {
    Idle,
    Ok,
    Busy,
    Alert,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IndiSwitchItem {
    pub name: String,
    pub value: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub struct IndiNumberItem {
    pub name: String,
    pub value: f64,
    pub min: Option<f64>,
    pub max: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IndiTextItem {
    pub name: String,
    pub value: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IndiLightItem {
    pub name: String,
    pub value: IndiPropertyState,
}

#[derive(Debug, Clone, PartialEq)]
pub enum IndiVectorKind {
    Switch(Vec<IndiSwitchItem>),
    Number(Vec<IndiNumberItem>),
    Text(Vec<IndiTextItem>),
    Light(Vec<IndiLightItem>),
}

#[derive(Debug, Clone, PartialEq)]
pub struct IndiVector {
    pub device: String,
    pub name: String,
    pub state: IndiPropertyState,
    pub items: IndiVectorKind,
}

#[derive(Debug, Clone, PartialEq)]
pub enum IndiEvent {
    Vector { is_def: bool, vector: IndiVector },
    DeleteProperty { device: String, name: Option<String> },
}

#[derive(Debug)]
struct OpenElement {
    tag: String,
    attrs: HashMap<String, String>,
    text: String,
    children: Vec<ParsedNode>,
}

#[derive(Debug)]
struct ParsedNode {
    tag: String,
    attrs: HashMap<String, String>,
    text: String,
    children: Vec<ParsedNode>,
}

fn decode_xml_entities(raw: &str) -> String {
    static ENT_RE: OnceLock<Regex> = OnceLock::new();
    let re = ENT_RE.get_or_init(|| {
        Regex::new(r"&(amp|lt|gt|quot|apos|#\d+|#x[\da-fA-F]+);").unwrap()
    });
    re.replace_all(raw, |caps: &regex::Captures<'_>| {
        let ent = &caps[1];
        match ent {
            "amp" => "&".to_string(),
            "lt" => "<".to_string(),
            "gt" => ">".to_string(),
            "quot" => "\"".to_string(),
            "apos" => "'".to_string(),
            _ if ent.starts_with("#x") => u32::from_str_radix(&ent[2..], 16)
                .ok()
                .and_then(char::from_u32)
                .map(|c| c.to_string())
                .unwrap_or_else(|| format!("&{ent};")),
            _ if ent.starts_with('#') => ent[1..]
                .parse::<u32>()
                .ok()
                .and_then(char::from_u32)
                .map(|c| c.to_string())
                .unwrap_or_else(|| format!("&{ent};")),
            _ => format!("&{ent};"),
        }
    })
    .to_string()
}

fn escape_xml_attr(value: &str) -> String {
    value
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;")
}

fn parse_attributes(raw: &str) -> HashMap<String, String> {
    static ATTR_RE: OnceLock<Regex> = OnceLock::new();
    let re = ATTR_RE
        .get_or_init(|| Regex::new(r#"([A-Za-z_][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')"#).unwrap());
    let mut attrs = HashMap::new();
    for caps in re.captures_iter(raw) {
        if let Some(key) = caps.get(1) {
            let val = caps
                .get(2)
                .or_else(|| caps.get(3))
                .map(|m| m.as_str())
                .unwrap_or("");
            attrs.insert(key.as_str().to_string(), decode_xml_entities(val));
        }
    }
    attrs
}

fn normalize_state(raw: Option<&str>) -> IndiPropertyState {
    match raw {
        Some("Ok") => IndiPropertyState::Ok,
        Some("Busy") => IndiPropertyState::Busy,
        Some("Alert") => IndiPropertyState::Alert,
        _ => IndiPropertyState::Idle,
    }
}

fn optional_float(raw: Option<&str>) -> Option<f64> {
    raw.map(str::trim)
        .filter(|s| !s.is_empty())
        .and_then(|s| s.parse::<f64>().ok())
        .filter(|n| n.is_finite())
}

fn to_indi_event(node: ParsedNode) -> Option<IndiEvent> {
    if node.tag == "delProperty" {
        let device = node.attrs.get("device")?.clone();
        if device.is_empty() {
            return None;
        }
        return Some(IndiEvent::DeleteProperty {
            device,
            name: node.attrs.get("name").filter(|s| !s.is_empty()).cloned(),
        });
    }

    let (is_def, kind) = match node.tag.as_str() {
        "defSwitchVector" => (true, "Switch"),
        "setSwitchVector" => (false, "Switch"),
        "defNumberVector" => (true, "Number"),
        "setNumberVector" => (false, "Number"),
        "defTextVector" => (true, "Text"),
        "setTextVector" => (false, "Text"),
        "defLightVector" => (true, "Light"),
        "setLightVector" => (false, "Light"),
        _ => return None,
    };

    let device = node.attrs.get("device").filter(|s| !s.is_empty())?.clone();
    let name = node.attrs.get("name").filter(|s| !s.is_empty())?.clone();
    let state = normalize_state(node.attrs.get("state").map(String::as_str));

    let items = match kind {
        "Switch" => {
            let mut list = Vec::new();
            for child in node.children {
                if child.tag != "defSwitch" && child.tag != "oneSwitch" {
                    continue;
                }
                let Some(item_name) = child.attrs.get("name").filter(|s| !s.is_empty()).cloned() else {
                    continue;
                };
                let val = decode_xml_entities(&child.text);
                list.push(IndiSwitchItem {
                    name: item_name,
                    value: val.trim() == "On",
                });
            }
            IndiVectorKind::Switch(list)
        }
        "Number" => {
            let mut list = Vec::new();
            for child in node.children {
                if child.tag != "defNumber" && child.tag != "oneNumber" {
                    continue;
                }
                let Some(item_name) = child.attrs.get("name").filter(|s| !s.is_empty()).cloned() else {
                    continue;
                };
                let Some(val) = decode_xml_entities(&child.text)
                    .trim()
                    .parse::<f64>()
                    .ok()
                    .filter(|n| n.is_finite())
                else {
                    continue;
                };
                list.push(IndiNumberItem {
                    name: item_name,
                    value: val,
                    min: optional_float(child.attrs.get("min").map(String::as_str)),
                    max: optional_float(child.attrs.get("max").map(String::as_str)),
                });
            }
            IndiVectorKind::Number(list)
        }
        "Text" => {
            let mut list = Vec::new();
            for child in node.children {
                if child.tag != "defText" && child.tag != "oneText" {
                    continue;
                }
                let Some(item_name) = child.attrs.get("name").filter(|s| !s.is_empty()).cloned() else {
                    continue;
                };
                list.push(IndiTextItem {
                    name: item_name,
                    value: decode_xml_entities(&child.text).trim().to_string(),
                });
            }
            IndiVectorKind::Text(list)
        }
        _ => {
            let mut list = Vec::new();
            for child in node.children {
                if child.tag != "defLight" && child.tag != "oneLight" {
                    continue;
                }
                let Some(item_name) = child.attrs.get("name").filter(|s| !s.is_empty()).cloned() else {
                    continue;
                };
                list.push(IndiLightItem {
                    name: item_name,
                    value: normalize_state(Some(decode_xml_entities(&child.text).trim())),
                });
            }
            IndiVectorKind::Light(list)
        }
    };

    Some(IndiEvent::Vector {
        is_def,
        vector: IndiVector {
            device,
            name,
            state,
            items,
        },
    })
}

fn find_tag_close(buffer: &str, start: usize) -> Option<usize> {
    let bytes = buffer.as_bytes();
    let mut quote: Option<u8> = None;
    let mut i = start;
    while i < bytes.len() {
        let b = bytes[i];
        if let Some(q) = quote {
            if b == q {
                quote = None;
            }
        } else if b == b'"' || b == b'\'' {
            quote = Some(b);
        } else if b == b'>' {
            return Some(i);
        }
        i += 1;
    }
    None
}

pub struct IndiParser {
    buffer: String,
    stack: Vec<OpenElement>,
}

impl IndiParser {
    pub fn new() -> Self {
        Self {
            buffer: String::new(),
            stack: Vec::new(),
        }
    }

    pub fn push(&mut self, chunk: &str) -> Vec<IndiEvent> {
        self.buffer.push_str(chunk);
        let mut events = Vec::new();
        let mut pos = 0usize;

        while pos < self.buffer.len() {
            let Some(rel_lt) = self.buffer[pos..].find('<') else {
                if let Some(top) = self.stack.last_mut() {
                    top.text.push_str(&self.buffer[pos..]);
                }
                pos = self.buffer.len();
                break;
            };
            let lt = pos + rel_lt;
            if lt > pos {
                if let Some(top) = self.stack.last_mut() {
                    top.text.push_str(&self.buffer[pos..lt]);
                }
            }
            if self.buffer[lt..].starts_with("<!--") {
                let Some(rel_end) = self.buffer[lt + 4..].find("-->") else {
                    pos = lt;
                    break;
                };
                pos = lt + 4 + rel_end + 3;
                continue;
            }
            if self.buffer[lt..].starts_with("<?") {
                let Some(rel_end) = self.buffer[lt + 2..].find("?>") else {
                    pos = lt;
                    break;
                };
                pos = lt + 2 + rel_end + 2;
                continue;
            }
            let Some(gt) = find_tag_close(&self.buffer, lt + 1) else {
                pos = lt;
                break;
            };
            let inner = self.buffer[lt + 1..gt].trim().to_string();
            pos = gt + 1;
            if inner.is_empty() {
                continue;
            }
            if let Some(rest) = inner.strip_prefix('/') {
                let closing_tag = rest.trim();
                while let Some(popped) = self.stack.pop() {
                    let matched = popped.tag == closing_tag;
                    let node = ParsedNode {
                        tag: popped.tag,
                        attrs: popped.attrs,
                        text: popped.text,
                        children: popped.children,
                    };
                    if let Some(parent) = self.stack.last_mut() {
                        parent.children.push(node);
                    } else if let Some(ev) = to_indi_event(node) {
                        events.push(ev);
                    }
                    if matched {
                        break;
                    }
                }
                continue;
            }

            let self_closing = inner.ends_with('/');
            let body = if self_closing {
                inner[..inner.len() - 1].trim()
            } else {
                inner.as_str()
            };
            let (tag, attr_raw) = match body.find(char::is_whitespace) {
                Some(idx) => (body[..idx].to_string(), &body[idx + 1..]),
                None => (body.to_string(), ""),
            };
            let attrs = parse_attributes(attr_raw);

            if self_closing {
                let node = ParsedNode {
                    tag,
                    attrs,
                    text: String::new(),
                    children: Vec::new(),
                };
                if let Some(parent) = self.stack.last_mut() {
                    parent.children.push(node);
                } else if let Some(ev) = to_indi_event(node) {
                    events.push(ev);
                }
            } else {
                self.stack.push(OpenElement {
                    tag,
                    attrs,
                    text: String::new(),
                    children: Vec::new(),
                });
            }
        }

        self.buffer = self.buffer[pos..].to_string();
        events
    }
}

pub fn encode_get_properties(device: Option<&str>) -> String {
    match device {
        Some(d) => format!("<getProperties version=\"1.7\" device=\"{}\"/>\n", escape_xml_attr(d)),
        None => "<getProperties version=\"1.7\"/>\n".to_string(),
    }
}

pub fn encode_enable_blob_never() -> &'static str {
    "<enableBLOB>Never</enableBLOB>\n"
}

pub fn encode_new_switch_vector(device: &str, name: &str, switches: &[(&str, bool)]) -> String {
    let items: Vec<String> = switches
        .iter()
        .map(|(k, on)| {
            format!(
                "  <oneSwitch name=\"{}\">{}</oneSwitch>",
                escape_xml_attr(k),
                if *on { "On" } else { "Off" }
            )
        })
        .collect();
    format!(
        "<newSwitchVector device=\"{}\" name=\"{}\">\n{}\n</newSwitchVector>\n",
        escape_xml_attr(device),
        escape_xml_attr(name),
        items.join("\n")
    )
}

pub fn encode_new_number_vector(device: &str, name: &str, numbers: &[(&str, f64)]) -> String {
    let items: Vec<String> = numbers
        .iter()
        .map(|(k, v)| format!("  <oneNumber name=\"{}\">{v}</oneNumber>", escape_xml_attr(k)))
        .collect();
    format!(
        "<newNumberVector device=\"{}\" name=\"{}\">\n{}\n</newNumberVector>\n",
        escape_xml_attr(device),
        escape_xml_attr(name),
        items.join("\n")
    )
}

type Registry = HashMap<String, HashMap<String, IndiVector>>;

fn apply_event(registry: &mut Registry, event: IndiEvent) {
    match event {
        IndiEvent::DeleteProperty { device, name } => match name {
            None => {
                registry.remove(&device);
            }
            Some(prop) => {
                if let Some(dev_map) = registry.get_mut(&device) {
                    dev_map.remove(&prop);
                }
            }
        },
        IndiEvent::Vector { is_def, vector } => {
            let props = registry.entry(vector.device.clone()).or_default();
            if is_def || !props.contains_key(&vector.name) {
                props.insert(vector.name.clone(), vector);
                return;
            }
            if let Some(existing) = props.get_mut(&vector.name) {
                match (&mut existing.items, &vector.items) {
                    (IndiVectorKind::Switch(e), IndiVectorKind::Switch(u)) => {
                        existing.state = vector.state;
                        for item in e.iter_mut() {
                            if let Some(next) = u.iter().find(|n| n.name == item.name) {
                                item.value = next.value;
                            }
                        }
                    }
                    (IndiVectorKind::Number(e), IndiVectorKind::Number(u)) => {
                        existing.state = vector.state;
                        for item in e.iter_mut() {
                            if let Some(next) = u.iter().find(|n| n.name == item.name) {
                                item.value = next.value;
                            }
                        }
                    }
                    (IndiVectorKind::Text(e), IndiVectorKind::Text(u)) => {
                        existing.state = vector.state;
                        for item in e.iter_mut() {
                            if let Some(next) = u.iter().find(|n| n.name == item.name) {
                                item.value = next.value.clone();
                            }
                        }
                    }
                    (IndiVectorKind::Light(e), IndiVectorKind::Light(u)) => {
                        existing.state = vector.state;
                        for item in e.iter_mut() {
                            if let Some(next) = u.iter().find(|n| n.name == item.name) {
                                item.value = next.value;
                            }
                        }
                    }
                    _ => {
                        *existing = vector;
                    }
                }
            }
        }
    }
}

fn matches_device_kind(kind: DeviceKind, props: &HashMap<String, IndiVector>) -> bool {
    match kind {
        DeviceKind::Mount => {
            props.contains_key("EQUATORIAL_EOD_COORD")
                || props.contains_key("EQUATORIAL_COORD")
                || props.contains_key("TELESCOPE_PARK")
        }
        DeviceKind::Camera => props.contains_key("CCD_EXPOSURE") || props.contains_key("CCD_TEMPERATURE"),
        DeviceKind::FilterWheel => props.contains_key("FILTER_SLOT"),
        DeviceKind::Focuser => props.contains_key("ABS_FOCUS_POSITION"),
        DeviceKind::Rotator => props.contains_key("ABS_ROTATOR_ANGLE"),
        DeviceKind::Dome => props.contains_key("DOME_SHUTTER") || props.contains_key("DOME_PARK"),
        DeviceKind::FlatPanel => props.contains_key("CAP_PARK") || props.contains_key("FLAT_LIGHT_CONTROL"),
        DeviceKind::Weather => props.contains_key("WEATHER_STATUS"),
        DeviceKind::SafetyMonitor => props.contains_key("SAFETY") || props.contains_key("WEATHER_STATUS"),
        _ => false,
    }
}

fn device_override(map: &IndiDeviceMap, kind: DeviceKind) -> Option<&str> {
    match kind {
        DeviceKind::Mount => map.mount.as_deref(),
        DeviceKind::Camera => map.camera.as_deref(),
        DeviceKind::FilterWheel => map.filter_wheel.as_deref(),
        DeviceKind::Focuser => map.focuser.as_deref(),
        DeviceKind::Rotator => map.rotator.as_deref(),
        DeviceKind::Dome => map.dome.as_deref(),
        DeviceKind::FlatPanel => map.flat_panel.as_deref(),
        DeviceKind::Weather => map.weather.as_deref(),
        DeviceKind::SafetyMonitor => map.safety_monitor.as_deref(),
        _ => None,
    }
}

struct ActiveIndiConn {
    writer: Arc<Mutex<OwnedWriteHalf>>,
    reader_task: JoinHandle<()>,
}

pub struct IndiDriver {
    ekos: Option<super::ekos::Ekos>,
    host: String,
    port: u16,
    devices_override: IndiDeviceMap,
    connect_timeout_ms: u64,
    settle_ms: u64,
    registry: Arc<RwLock<Registry>>,
    conn: Mutex<Option<ActiveIndiConn>>,
    connect_lock: Mutex<()>,
}

impl IndiDriver {
    pub fn new(
        host: impl Into<String>,
        port: Option<u16>,
        devices: Option<IndiDeviceMap>,
    ) -> Self {
        Self::with_timeouts(host, port, devices, 5_000, 120)
    }

    pub fn with_ekos(mut self, ekos: Option<super::ekos::Ekos>) -> Self {
        self.ekos = ekos;
        self
    }

    pub fn with_timeouts(
        host: impl Into<String>,
        port: Option<u16>,
        devices: Option<IndiDeviceMap>,
        connect_timeout_ms: u64,
        settle_ms: u64,
    ) -> Self {
        let raw_host = host.into();
        let trimmed = raw_host.trim();
        Self {
            ekos: None,
            host: if trimmed.is_empty() {
                "127.0.0.1".to_string()
            } else {
                trimmed.to_string()
            },
            port: port.unwrap_or(INDI_DEFAULT_PORT),
            devices_override: devices.unwrap_or_default(),
            connect_timeout_ms,
            settle_ms,
            registry: Arc::new(RwLock::new(Registry::new())),
            conn: Mutex::new(None),
            connect_lock: Mutex::new(()),
        }
    }

    async fn reset_connection(&self) {
        let active = self.conn.lock().await.take();
        if let Some(c) = active {
            c.reader_task.abort();
        }
    }

    async fn ensure_connected(&self, operation: &str) -> Result<Arc<Mutex<OwnedWriteHalf>>, DriverError> {
        {
            let guard = self.conn.lock().await;
            if let Some(ref c) = *guard {
                if !c.reader_task.is_finished() {
                    return Ok(Arc::clone(&c.writer));
                }
            }
        }

        let _lock = self.connect_lock.lock().await;
        {
            let guard = self.conn.lock().await;
            if let Some(ref c) = *guard {
                if !c.reader_task.is_finished() {
                    return Ok(Arc::clone(&c.writer));
                }
            }
        }

        let stream = tokio::time::timeout(
            Duration::from_millis(self.connect_timeout_ms),
            TcpStream::connect((self.host.as_str(), self.port)),
        )
        .await
        .map_err(|_| {
            DriverError::unreachable(
                operation,
                format!("INDI server at {}:{} timed out.", self.host, self.port),
            )
        })?
        .map_err(|err| {
            DriverError::unreachable(
                operation,
                format!("INDI server at {}:{} is unreachable ({err}).", self.host, self.port),
            )
        })?;

        let (mut reader, mut writer) = stream.into_split();
        if let Err(err) = writer
            .write_all(format!("{}{}", encode_get_properties(None), encode_enable_blob_never()).as_bytes())
            .await
        {
            return Err(DriverError::unreachable(
                operation,
                format!("INDI write failed ({err})."),
            ));
        }
        let writer = Arc::new(Mutex::new(writer));
        let registry = Arc::clone(&self.registry);
        let data_notify = Arc::new(Notify::new());
        let data_notify_task = Arc::clone(&data_notify);

        let reader_task = tokio::spawn(async move {
            let mut parser = IndiParser::new();
            let mut buf = [0u8; 8192];
            loop {
                match reader.read(&mut buf).await {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        let text = String::from_utf8_lossy(&buf[..n]);
                        let events = parser.push(&text);
                        if !events.is_empty() {
                            let mut reg = registry.write().await;
                            for ev in events {
                                apply_event(&mut reg, ev);
                            }
                        }
                        data_notify_task.notify_waiters();
                    }
                }
            }
            data_notify_task.notify_waiters();
        });

        let max_deadline =
            tokio::time::Instant::now() + Duration::from_millis((self.settle_ms * 6).max(1200));
        loop {
            if reader_task.is_finished() {
                break;
            }
            let now = tokio::time::Instant::now();
            if now >= max_deadline {
                break;
            }
            let wait_for = Duration::from_millis(self.settle_ms).min(max_deadline - now);
            match tokio::time::timeout(wait_for, data_notify.notified()).await {
                Ok(()) => continue,
                Err(_) => break,
            }
        }

        if reader_task.is_finished() {
            return Err(DriverError::unreachable(
                operation,
                format!(
                    "INDI server at {}:{} closed the connection.",
                    self.host, self.port
                ),
            ));
        }

        *self.conn.lock().await = Some(ActiveIndiConn {
            writer: Arc::clone(&writer),
            reader_task,
        });
        Ok(writer)
    }

    async fn send_xml(&self, operation: &str, xml: String) -> Result<(), DriverError> {
        let writer = self.ensure_connected(operation).await?;
        let mut guard = writer.lock().await;
        if let Err(err) = guard.write_all(xml.as_bytes()).await {
            drop(guard);
            self.reset_connection().await;
            return Err(DriverError::unreachable(
                operation,
                format!("Failed sending command to INDI ({err})"),
            ));
        }
        let _ = guard.flush().await;
        Ok(())
    }

    fn resolve_devices_in(
        registry: &Registry,
        overrides: &IndiDeviceMap,
    ) -> HashMap<DeviceKind, String> {
        let mut mapped = HashMap::new();
        for kind in DeviceKind::ALL {
            if let Some(ov) = device_override(overrides, kind).map(str::trim).filter(|s| !s.is_empty()) {
                mapped.insert(kind, ov.to_string());
                continue;
            }
            for (device_name, props) in registry {
                if matches_device_kind(kind, props) {
                    mapped.insert(kind, device_name.clone());
                    break;
                }
            }
        }
        mapped
    }

    fn get_switch(reg: &Registry, device: Option<&str>, prop: &str, item: &str) -> bool {
        let Some(dev) = device else { return false };
        let Some(vec) = reg.get(dev).and_then(|m| m.get(prop)) else { return false };
        match &vec.items {
            IndiVectorKind::Switch(items) => items.iter().any(|i| i.name == item && i.value),
            _ => false,
        }
    }

    fn get_number<'a>(
        reg: &'a Registry,
        device: Option<&str>,
        prop: &str,
        item: &str,
    ) -> Option<&'a IndiNumberItem> {
        let dev = device?;
        let vec = reg.get(dev)?.get(prop)?;
        match &vec.items {
            IndiVectorKind::Number(items) => items.iter().find(|i| i.name == item),
            _ => None,
        }
    }

    async fn require_mapped_device(&self, kind: DeviceKind, operation: &str) -> Result<String, DriverError> {
        let reg = self.registry.read().await;
        let mapped = Self::resolve_devices_in(&reg, &self.devices_override);
        let Some(dev) = mapped.get(&kind) else {
            return Err(DriverError::not_configured(
                operation,
                format!("No INDI {} device is present.", kind.as_str()),
            ));
        };
        if !reg.contains_key(dev) {
            return Err(DriverError::not_configured(
                operation,
                format!("No INDI {} device is present.", kind.as_str()),
            ));
        }
        Ok(dev.clone())
    }

    async fn require_vector(&self, device: &str, prop: &str, operation: &str) -> Result<(), DriverError> {
        let reg = self.registry.read().await;
        if reg.get(device).and_then(|m| m.get(prop)).is_some() {
            Ok(())
        } else {
            Err(DriverError::refused(
                operation,
                format!("INDI device \"{device}\" does not expose {prop}."),
            ))
        }
    }

    async fn has_vector(&self, device: &str, prop: &str) -> bool {
        let reg = self.registry.read().await;
        reg.get(device).and_then(|m| m.get(prop)).is_some()
    }
}

#[async_trait]
impl ObservatoryDriver for IndiDriver {
    fn name(&self) -> &'static str {
        if self.ekos.is_some() {
            "Ekos"
        } else {
            "INDI"
        }
    }

    fn capabilities(&self) -> ObservatoryCapabilities {
        ObservatoryCapabilities {
            sequencing: self.ekos.is_some(),
            ..indi_capabilities()
        }
    }

    async fn ping(&self) -> Result<(), DriverError> {
        self.ensure_connected("ping INDI").await.map(|_| ())
    }

    async fn status(&self) -> Result<DriverStatus, DriverError> {
        self.ensure_connected("status").await?;
        let reg = self.registry.read().await;
        let mapped = Self::resolve_devices_in(&reg, &self.devices_override);

        let device_states: Vec<DeviceState> = DeviceKind::ALL
            .into_iter()
            .map(|kind| match mapped.get(&kind) {
                Some(name) if reg.contains_key(name) => DeviceState {
                    kind,
                    connected: Self::get_switch(&reg, Some(name.as_str()), "CONNECTION", "CONNECT"),
                    name: name.clone(),
                    configured: None,
                },
                _ => DeviceState {
                    kind,
                    connected: false,
                    name: String::new(),
                    configured: None,
                },
            })
            .collect();

        let is_connected = |kind: DeviceKind| device_states.iter().any(|d| d.kind == kind && d.connected);

        let mount_dev = mapped.get(&DeviceKind::Mount).map(String::as_str);
        let mount_conn = is_connected(DeviceKind::Mount);
        let eq_vec = mount_dev.and_then(|d| {
            reg.get(d)
                .and_then(|m| m.get("EQUATORIAL_EOD_COORD").or_else(|| m.get("EQUATORIAL_COORD")))
        });
        let ra_hours = Self::get_number(&reg, mount_dev, "EQUATORIAL_EOD_COORD", "RA")
            .or_else(|| Self::get_number(&reg, mount_dev, "EQUATORIAL_COORD", "RA"))
            .map(|n| n.value)
            .unwrap_or(0.0);
        let dec_deg = Self::get_number(&reg, mount_dev, "EQUATORIAL_EOD_COORD", "DEC")
            .or_else(|| Self::get_number(&reg, mount_dev, "EQUATORIAL_COORD", "DEC"))
            .map(|n| n.value)
            .unwrap_or(0.0);
        let alt_deg = Self::get_number(&reg, mount_dev, "HORIZONTAL_COORD", "ALT")
            .map(|n| n.value)
            .unwrap_or(0.0);
        let az_deg = Self::get_number(&reg, mount_dev, "HORIZONTAL_COORD", "AZ")
            .map(|n| n.value)
            .unwrap_or(0.0);
        let side_of_pier = if Self::get_switch(&reg, mount_dev, "TELESCOPE_PIER_SIDE", "PIER_EAST") {
            SideOfPier::East
        } else if Self::get_switch(&reg, mount_dev, "TELESCOPE_PIER_SIDE", "PIER_WEST") {
            SideOfPier::West
        } else {
            SideOfPier::Unknown
        };

        let lat = Self::get_number(&reg, mount_dev, "GEOGRAPHIC_COORD", "LAT").map(|n| n.value);
        let lon = Self::get_number(&reg, mount_dev, "GEOGRAPHIC_COORD", "LONG").map(|n| n.value);
        let elev = Self::get_number(&reg, mount_dev, "GEOGRAPHIC_COORD", "ELEV")
            .map(|n| n.value)
            .unwrap_or(0.0);
        let site = match (mount_conn, lat, lon) {
            (true, Some(la), Some(lo)) if la != 0.0 || lo != 0.0 => Some(Site {
                latitude_deg: la,
                longitude_deg: lo,
                elevation_m: elev,
            }),
            _ => None,
        };

        let cam_dev = mapped.get(&DeviceKind::Camera).map(String::as_str);
        let cam_conn = is_connected(DeviceKind::Camera);
        let exp_vec = cam_dev.and_then(|d| reg.get(d).and_then(|m| m.get("CCD_EXPOSURE")));
        let temp_val = Self::get_number(&reg, cam_dev, "CCD_TEMPERATURE", "CCD_TEMPERATURE_VALUE")
            .map(|n| n.value);
        let cooler_vec = cam_dev.and_then(|d| reg.get(d).and_then(|m| m.get("CCD_COOLER")));
        let cooler_on = cooler_vec.and_then(|v| match v.items {
            IndiVectorKind::Switch(_) => Some(Self::get_switch(&reg, cam_dev, "CCD_COOLER", "COOLER_ON")),
            _ => None,
        });
        let ccd_w = Self::get_number(&reg, cam_dev, "CCD_INFO", "CCD_MAX_X").map(|n| n.value);
        let ccd_h = Self::get_number(&reg, cam_dev, "CCD_INFO", "CCD_MAX_Y").map(|n| n.value);
        let ccd_px = Self::get_number(&reg, cam_dev, "CCD_INFO", "CCD_PIXEL_SIZE")
            .or_else(|| Self::get_number(&reg, cam_dev, "CCD_INFO", "CCD_PIXEL_SIZE_X"))
            .map(|n| n.value);
        let focal_mm = Self::get_number(&reg, mount_dev, "TELESCOPE_INFO", "TELESCOPE_FOCAL_LENGTH")
            .map(|n| n.value);

        let fw_dev = mapped.get(&DeviceKind::FilterWheel).map(String::as_str);
        let fw_conn = is_connected(DeviceKind::FilterWheel);
        let filters: Vec<String> = if fw_conn {
            fw_dev
                .and_then(|d| reg.get(d).and_then(|m| m.get("FILTER_NAME")))
                .and_then(|v| match &v.items {
                    IndiVectorKind::Text(items) => {
                        Some(items.iter().map(|i| i.value.clone()).collect())
                    }
                    _ => None,
                })
                .unwrap_or_default()
        } else {
            Vec::new()
        };
        let filter_slot =
            Self::get_number(&reg, fw_dev, "FILTER_SLOT", "FILTER_SLOT_VALUE").map(|n| n.value);
        let current_filter = match (fw_conn, filter_slot) {
            (true, Some(slot)) if slot >= 1.0 && (slot.round() as usize) <= filters.len() => {
                Some(filters[slot.round() as usize - 1].clone())
            }
            _ => None,
        };

        let foc_dev = mapped.get(&DeviceKind::Focuser).map(String::as_str);
        let foc_conn = is_connected(DeviceKind::Focuser);
        let foc_pos = Self::get_number(&reg, foc_dev, "ABS_FOCUS_POSITION", "FOCUS_ABSOLUTE_POSITION");
        let foc_vec = foc_dev.and_then(|d| reg.get(d).and_then(|m| m.get("ABS_FOCUS_POSITION")));

        let flat_dev = mapped.get(&DeviceKind::FlatPanel).map(String::as_str);
        let flat_conn = is_connected(DeviceKind::FlatPanel);
        let cap_vec = flat_dev.and_then(|d| reg.get(d).and_then(|m| m.get("CAP_PARK")));
        let flat_light_vec = flat_dev.and_then(|d| reg.get(d).and_then(|m| m.get("FLAT_LIGHT_CONTROL")));
        let flat_int = Self::get_number(&reg, flat_dev, "FLAT_LIGHT_INTENSITY", "FLAT_LIGHT_INTENSITY_VALUE");

        let safe_dev = mapped.get(&DeviceKind::SafetyMonitor).map(String::as_str);
        let safe_conn = is_connected(DeviceKind::SafetyMonitor);
        let safe_vec = safe_dev.and_then(|d| reg.get(d).and_then(|m| m.get("SAFETY")));
        let weather_vec = safe_dev.and_then(|d| reg.get(d).and_then(|m| m.get("WEATHER_STATUS")));
        let safe = if !safe_conn {
            None
        } else if let Some(sv) = safe_vec {
            match sv.items {
                IndiVectorKind::Switch(_) => Some(Self::get_switch(&reg, safe_dev, "SAFETY", "SAFE")),
                _ => Some(sv.state == IndiPropertyState::Ok),
            }
        } else {
            weather_vec.map(|wv| wv.state != IndiPropertyState::Alert)
        };

        let optics = match (cam_conn, ccd_w, ccd_h, ccd_px, focal_mm) {
            (true, Some(w), Some(h), Some(px), Some(fl))
                if w > 0.0 && h > 0.0 && px > 0.0 && fl > 0.0 =>
            {
                Some(Optics {
                    width_px: w,
                    height_px: h,
                    pixel_size_um: px,
                    focal_length_mm: fl,
                })
            }
            _ => None,
        };

        let mut status = DriverStatus {
            driver: self.name().to_string(),
            capabilities: self.capabilities(),
            devices: device_states,
            site,
            mount: DriverMountStatus {
                connected: mount_conn,
                ra_deg: ra_hours * 15.0,
                dec_deg,
                altitude_deg: alt_deg,
                azimuth_deg: az_deg,
                side_of_pier,
                parked: Self::get_switch(&reg, mount_dev, "TELESCOPE_PARK", "PARK"),
                tracking: Self::get_switch(&reg, mount_dev, "TELESCOPE_TRACK_STATE", "TRACK_ON"),
                slewing: eq_vec.is_some_and(|v| v.state == IndiPropertyState::Busy),
                at_home: None,
            },
            camera: DriverCameraStatus {
                connected: cam_conn,
                name: cam_dev.unwrap_or("").to_string(),
                temperature_c: temp_val,
                target_temperature_c: None,
                cooler_on,
                can_set_temperature: Some(
                    cam_dev.is_some_and(|d| reg.get(d).and_then(|m| m.get("CCD_TEMPERATURE")).is_some()),
                ),
                cooler_power_pct: None,
                sensor: None,
                exposing: exp_vec.is_some_and(|v| v.state == IndiPropertyState::Busy),
            },
            filters,
            current_filter,
            flat_panel: if flat_conn && (cap_vec.is_some() || flat_light_vec.is_some()) {
                Some(FlatPanelStatus {
                    cover_state: if cap_vec.is_some_and(|v| v.state == IndiPropertyState::Busy) {
                        FlatCoverState::Moving
                    } else if cap_vec.is_some_and(|v| v.state == IndiPropertyState::Alert) {
                        FlatCoverState::Error
                    } else if Self::get_switch(&reg, flat_dev, "CAP_PARK", "UNPARK") {
                        FlatCoverState::Open
                    } else if Self::get_switch(&reg, flat_dev, "CAP_PARK", "PARK") {
                        FlatCoverState::Closed
                    } else {
                        FlatCoverState::Unknown
                    },
                    light_on: Self::get_switch(&reg, flat_dev, "FLAT_LIGHT_CONTROL", "FLAT_LIGHT_ON"),
                    brightness: flat_int.map(|n| n.value).unwrap_or(0.0),
                    min_brightness: flat_int.and_then(|n| n.min).unwrap_or(0.0),
                    max_brightness: flat_int.and_then(|n| n.max).unwrap_or(255.0),
                    supports_open_close: cap_vec.is_some(),
                    supports_on_off: flat_light_vec.is_some(),
                })
            } else {
                None
            },
            focuser: if foc_conn {
                foc_pos.map(|fp| FocuserStatus {
                    position: fp.value.round() as i64,
                    moving: foc_vec.is_some_and(|v| v.state == IndiPropertyState::Busy),
                    step_sizes: None,
                })
            } else {
                None
            },
            filter_moving: None,
            rotator: None,
            safe,
            sequence: None,
            recent_images: Vec::new(),
            optics,
        };
        drop(reg);
        if let Some(ekos) = &self.ekos {
            status.sequence = ekos.activity().await.ok();
        }
        Ok(status)
    }

    async fn mount(&self, action: MountAction) -> Result<String, DriverError> {
        self.ensure_connected("mount").await?;
        let device = self.require_mapped_device(DeviceKind::Mount, "mount").await?;
        match action {
            MountAction::Home => {
                self.require_vector(&device, "TELESCOPE_HOME", "home mount").await?;
                self.send_xml(
                    "home mount",
                    encode_new_switch_vector(&device, "TELESCOPE_HOME", &[("FIND", true)]),
                )
                .await?;
                Ok("Mount homing.".to_string())
            }
            MountAction::Park => {
                self.require_vector(&device, "TELESCOPE_PARK", "park mount").await?;
                self.send_xml(
                    "park mount",
                    encode_new_switch_vector(
                        &device,
                        "TELESCOPE_PARK",
                        &[("PARK", true), ("UNPARK", false)],
                    ),
                )
                .await?;
                Ok("Mount parked.".to_string())
            }
            MountAction::Unpark => {
                self.require_vector(&device, "TELESCOPE_PARK", "unpark mount").await?;
                self.send_xml(
                    "unpark mount",
                    encode_new_switch_vector(
                        &device,
                        "TELESCOPE_PARK",
                        &[("PARK", false), ("UNPARK", true)],
                    ),
                )
                .await?;
                Ok("Mount unparked.".to_string())
            }
            MountAction::Stop => {
                self.require_vector(&device, "TELESCOPE_ABORT_MOTION", "stop mount").await?;
                self.send_xml(
                    "stop mount",
                    encode_new_switch_vector(&device, "TELESCOPE_ABORT_MOTION", &[("ABORT", true)]),
                )
                .await?;
                Ok("Mount stopped.".to_string())
            }
            MountAction::Slew { target, .. } => {
                let coord_prop = if self.has_vector(&device, "EQUATORIAL_EOD_COORD").await {
                    "EQUATORIAL_EOD_COORD"
                } else {
                    "EQUATORIAL_COORD"
                };
                self.require_vector(&device, coord_prop, "slew mount").await?;
                if self.has_vector(&device, "ON_COORD_SET").await {
                    self.send_xml(
                        "set slew mode",
                        encode_new_switch_vector(&device, "ON_COORD_SET", &[("TRACK", true)]),
                    )
                    .await?;
                }
                self.send_xml(
                    "slew mount",
                    encode_new_number_vector(
                        &device,
                        coord_prop,
                        &[("RA", (target.ra_deg % 360.0) / 15.0), ("DEC", target.dec_deg)],
                    ),
                )
                .await?;
                Ok(format!("Slewing to {}.", target.name))
            }
        }
    }

    async fn move_axis(&self, direction: MoveDirection, moving: bool) -> Result<(), DriverError> {
        self.ensure_connected("move mount").await?;
        let device =self.require_mapped_device(DeviceKind::Mount, "move mount").await?;
        // INDI moves at whatever slew rate the mount is set to; we leave that alone.
        let (prop, elements) = if direction.is_ra() {
            ("TELESCOPE_MOTION_WE", ["MOTION_WEST", "MOTION_EAST"])
        } else {
            ("TELESCOPE_MOTION_NS", ["MOTION_NORTH", "MOTION_SOUTH"])
        };
        self.require_vector(&device, prop, "move mount").await?;
        let wanted = match direction {
            MoveDirection::West => "MOTION_WEST",
            MoveDirection::East => "MOTION_EAST",
            MoveDirection::North => "MOTION_NORTH",
            MoveDirection::South => "MOTION_SOUTH",
        };
        let values: Vec<(&str, bool)> = elements
            .iter()
            .map(|el| (*el, moving && *el == wanted))
            .collect();
        self.send_xml(
            if moving { "move mount" } else { "stop mount move" },
            encode_new_switch_vector(&device, prop, &values),
        )
        .await
    }

    async fn equipment(&self, command: ObservatoryEquipmentCommand) -> Result<String, DriverError> {
        self.ensure_connected("equipment").await?;
        match command {
            ObservatoryEquipmentCommand::Device { kind, action } => {
                let act = match action {
                    DeviceConnectionAction::Connect => "connect",
                    DeviceConnectionAction::Disconnect => "disconnect",
                };
                let device = self
                    .require_mapped_device(kind, &format!("{act} {}", kind.as_str()))
                    .await?;
                let on = matches!(action, DeviceConnectionAction::Connect);
                self.send_xml(
                    &format!("{act} {}", kind.as_str()),
                    encode_new_switch_vector(
                        &device,
                        "CONNECTION",
                        &[("CONNECT", on), ("DISCONNECT", !on)],
                    ),
                )
                .await?;
                Ok(if on { "Connected." } else { "Disconnected." }.to_string())
            }
            ObservatoryEquipmentCommand::MountMove { .. } => {
                return Err(DriverError::refused(
                    "move mount",
                    "Hand moves go through the node's move relay, not the driver.",
                ))
            }
            ObservatoryEquipmentCommand::Mount { action } => {
                let device = self.require_mapped_device(DeviceKind::Mount, "mount").await?;
                match action {
                    MountManualAction::TrackingOn | MountManualAction::TrackingOff => {
                        self.require_vector(&device, "TELESCOPE_TRACK_STATE", "set tracking")
                            .await?;
                        let on = matches!(action, MountManualAction::TrackingOn);
                        self.send_xml(
                            "set tracking",
                            encode_new_switch_vector(
                                &device,
                                "TELESCOPE_TRACK_STATE",
                                &[("TRACK_ON", on), ("TRACK_OFF", !on)],
                            ),
                        )
                        .await?;
                        Ok(if on {
                            "Tracking enabled."
                        } else {
                            "Tracking stopped."
                        }
                        .to_string())
                    }
                    MountManualAction::Home => self.mount(MountAction::Home).await,
                    MountManualAction::Park => self.mount(MountAction::Park).await,
                    MountManualAction::Unpark => self.mount(MountAction::Unpark).await,
                    MountManualAction::Stop => self.mount(MountAction::Stop).await,
                }
            }
            ObservatoryEquipmentCommand::Camera { command } => {
                let device = self.require_mapped_device(DeviceKind::Camera, "camera").await?;
                match command {
                    CameraManualCommand::Capture { duration_sec, gain, .. } => {
                        if let Some(g) = gain {
                            if self.has_vector(&device, "CCD_GAIN").await {
                                self.send_xml(
                                    "set camera gain",
                                    encode_new_number_vector(&device, "CCD_GAIN", &[("GAIN", g as f64)]),
                                )
                                .await?;
                            }
                        }
                        self.require_vector(&device, "CCD_EXPOSURE", "start exposure").await?;
                        self.send_xml(
                            "start exposure",
                            encode_new_number_vector(
                                &device,
                                "CCD_EXPOSURE",
                                &[("CCD_EXPOSURE_VALUE", duration_sec)],
                            ),
                        )
                        .await?;
                        Ok(format!("Started {duration_sec}s exposure."))
                    }
                    CameraManualCommand::Abort => {
                        self.require_vector(&device, "CCD_ABORT_EXPOSURE", "abort exposure")
                            .await?;
                        self.send_xml(
                            "abort exposure",
                            encode_new_switch_vector(&device, "CCD_ABORT_EXPOSURE", &[("ABORT", true)]),
                        )
                        .await?;
                        Ok("Exposure aborted.".to_string())
                    }
                    CameraManualCommand::Cool { temperature_c } => {
                        if self.has_vector(&device, "CCD_COOLER").await {
                            self.send_xml(
                                "enable cooler",
                                encode_new_switch_vector(
                                    &device,
                                    "CCD_COOLER",
                                    &[("COOLER_ON", true), ("COOLER_OFF", false)],
                                ),
                            )
                            .await?;
                        }
                        self.require_vector(&device, "CCD_TEMPERATURE", "cool camera").await?;
                        self.send_xml(
                            "cool camera",
                            encode_new_number_vector(
                                &device,
                                "CCD_TEMPERATURE",
                                &[("CCD_TEMPERATURE_VALUE", temperature_c)],
                            ),
                        )
                        .await?;
                        Ok(format!("Cooling camera to {temperature_c}°C."))
                    }
                    CameraManualCommand::Warm | CameraManualCommand::CoolerOff => {
                        self.require_vector(&device, "CCD_COOLER", "warm camera").await?;
                        self.send_xml(
                            "warm camera",
                            encode_new_switch_vector(
                                &device,
                                "CCD_COOLER",
                                &[("COOLER_ON", false), ("COOLER_OFF", true)],
                            ),
                        )
                        .await?;
                        Ok("Camera cooler disabled.".to_string())
                    }
                }
            }
            ObservatoryEquipmentCommand::FilterWheel {
                command: FilterWheelManualCommand::Select { filter },
            } => {
                let device = self
                    .require_mapped_device(DeviceKind::FilterWheel, "select filter")
                    .await?;
                self.require_vector(&device, "FILTER_SLOT", "select filter").await?;
                let names: Vec<String> = {
                    let reg = self.registry.read().await;
                    reg.get(&device)
                        .and_then(|m| m.get("FILTER_NAME"))
                        .and_then(|v| match &v.items {
                            IndiVectorKind::Text(items) => {
                                Some(items.iter().map(|i| i.value.clone()).collect())
                            }
                            _ => None,
                        })
                        .unwrap_or_default()
                };
                let Some(idx) = names.iter().position(|n| n == &filter) else {
                    let list = names.join(", ");
                    return Err(DriverError::refused(
                        "change filter",
                        format!(
                            "INDI filter wheel has no \"{filter}\". Available: {}.",
                            if list.is_empty() { "none" } else { &list }
                        ),
                    ));
                };
                self.send_xml(
                    "change filter",
                    encode_new_number_vector(
                        &device,
                        "FILTER_SLOT",
                        &[("FILTER_SLOT_VALUE", (idx + 1) as f64)],
                    ),
                )
                .await?;
                Ok(format!("Selected filter {filter}."))
            }
            ObservatoryEquipmentCommand::FlatPanel { command } => {
                let device = self
                    .require_mapped_device(DeviceKind::FlatPanel, "flat panel")
                    .await?;
                match command {
                    FlatPanelManualCommand::OpenCover => {
                        self.require_vector(&device, "CAP_PARK", "open cover").await?;
                        self.send_xml(
                            "open cover",
                            encode_new_switch_vector(
                                &device,
                                "CAP_PARK",
                                &[("UNPARK", true), ("PARK", false)],
                            ),
                        )
                        .await?;
                        Ok("Opening flat cover.".to_string())
                    }
                    FlatPanelManualCommand::CloseCover => {
                        self.require_vector(&device, "CAP_PARK", "close cover").await?;
                        self.send_xml(
                            "close cover",
                            encode_new_switch_vector(
                                &device,
                                "CAP_PARK",
                                &[("UNPARK", false), ("PARK", true)],
                            ),
                        )
                        .await?;
                        Ok("Closing flat cover.".to_string())
                    }
                    FlatPanelManualCommand::LightOn => {
                        self.require_vector(&device, "FLAT_LIGHT_CONTROL", "flat light on").await?;
                        self.send_xml(
                            "flat light on",
                            encode_new_switch_vector(
                                &device,
                                "FLAT_LIGHT_CONTROL",
                                &[("FLAT_LIGHT_ON", true), ("FLAT_LIGHT_OFF", false)],
                            ),
                        )
                        .await?;
                        Ok("Flat light on.".to_string())
                    }
                    FlatPanelManualCommand::LightOff => {
                        self.require_vector(&device, "FLAT_LIGHT_CONTROL", "flat light off").await?;
                        self.send_xml(
                            "flat light off",
                            encode_new_switch_vector(
                                &device,
                                "FLAT_LIGHT_CONTROL",
                                &[("FLAT_LIGHT_ON", false), ("FLAT_LIGHT_OFF", true)],
                            ),
                        )
                        .await?;
                        Ok("Flat light off.".to_string())
                    }
                    FlatPanelManualCommand::SetBrightness { brightness } => {
                        self.require_vector(&device, "FLAT_LIGHT_INTENSITY", "set brightness").await?;
                        self.send_xml(
                            "set brightness",
                            encode_new_number_vector(
                                &device,
                                "FLAT_LIGHT_INTENSITY",
                                &[("FLAT_LIGHT_INTENSITY_VALUE", brightness as f64)],
                            ),
                        )
                        .await?;
                        Ok(format!("Flat brightness set to {brightness}."))
                    }
                }
            }
            ObservatoryEquipmentCommand::Focuser { command } => {
                let device = self.require_mapped_device(DeviceKind::Focuser, "focuser").await?;
                match command {
                    FocuserManualCommand::Move { position } => {
                        self.require_vector(&device, "ABS_FOCUS_POSITION", "move focuser").await?;
                        self.send_xml(
                            "move focuser",
                            encode_new_number_vector(
                                &device,
                                "ABS_FOCUS_POSITION",
                                &[("FOCUS_ABSOLUTE_POSITION", position as f64)],
                            ),
                        )
                        .await?;
                        Ok(format!("Moving focuser to {position}."))
                    }
                    FocuserManualCommand::Stop => {
                        self.require_vector(&device, "FOCUS_ABORT_MOTION", "stop focuser").await?;
                        self.send_xml(
                            "stop focuser",
                            encode_new_switch_vector(&device, "FOCUS_ABORT_MOTION", &[("ABORT", true)]),
                        )
                        .await?;
                        Ok("Focuser stopped.".to_string())
                    }
                    FocuserManualCommand::Autofocus | FocuserManualCommand::CancelAutofocus => {
                        Err(DriverError::refused(
                            "autofocus",
                            "INDI focusers expose manual moves only; autofocus requires a sequencer.",
                        ))
                    }
                }
            }
            ObservatoryEquipmentCommand::Rotator { .. } => Err(DriverError::refused(
                "rotate",
                "Rotator control is only available through NINA for now.",
            )),
            ObservatoryEquipmentCommand::Dome { action } => {
                let device = self.require_mapped_device(DeviceKind::Dome, "dome").await?;
                match action {
                    DomeManualAction::Open => {
                        self.require_vector(&device, "DOME_SHUTTER", "open dome").await?;
                        self.send_xml(
                            "open dome",
                            encode_new_switch_vector(
                                &device,
                                "DOME_SHUTTER",
                                &[("SHUTTER_OPEN", true), ("SHUTTER_CLOSE", false)],
                            ),
                        )
                        .await?;
                        Ok("Opening dome.".to_string())
                    }
                    DomeManualAction::Close => {
                        self.require_vector(&device, "DOME_SHUTTER", "close dome").await?;
                        self.send_xml(
                            "close dome",
                            encode_new_switch_vector(
                                &device,
                                "DOME_SHUTTER",
                                &[("SHUTTER_OPEN", false), ("SHUTTER_CLOSE", true)],
                            ),
                        )
                        .await?;
                        Ok("Closing dome.".to_string())
                    }
                    DomeManualAction::Park => {
                        self.require_vector(&device, "DOME_PARK", "park dome").await?;
                        self.send_xml(
                            "park dome",
                            encode_new_switch_vector(
                                &device,
                                "DOME_PARK",
                                &[("PARK", true), ("UNPARK", false)],
                            ),
                        )
                        .await?;
                        Ok("Parking dome.".to_string())
                    }
                    DomeManualAction::Stop => {
                        self.require_vector(&device, "DOME_ABORT_MOTION", "stop dome").await?;
                        self.send_xml(
                            "stop dome",
                            encode_new_switch_vector(&device, "DOME_ABORT_MOTION", &[("ABORT", true)]),
                        )
                        .await?;
                        Ok("Dome stopped.".to_string())
                    }
                    DomeManualAction::Home => Err(DriverError::refused(
                        "home dome",
                        "INDI dome drivers do not expose a standard home switch.",
                    )),
                }
            }
            ObservatoryEquipmentCommand::Guider { .. } => Err(DriverError::refused(
                "guider",
                "INDI does not control an external guider directly.",
            )),
        }
    }

    async fn read_sequence(&self) -> Result<serde_json::Value, DriverError> {
        if let Some(ekos) = &self.ekos {
            return ekos.read().await;
        }
        Err(DriverError::refused(
            "reading sequences",
            "INDI does not support reading sequences.",
        ))
    }

    async fn load_sequence(
        &self,
        sequence: &ObservatorySequence,
        session: &RigSessionConfig,
    ) -> Result<SessionOutline, DriverError> {
        if let Some(ekos) = &self.ekos {
            return ekos.load(sequence, session).await;
        }
        Err(DriverError::refused(
            "loading sequences",
            "INDI does not support loading sequences.",
        ))
    }

    async fn run_sequence(&self, action: SequenceRunAction) -> Result<(), DriverError> {
        if let Some(ekos) = &self.ekos {
            return ekos.run(action).await;
        }
        let op = match action {
            SequenceRunAction::Start => "starting sequences",
            SequenceRunAction::Stop => "stopping sequences",
        };
        Err(DriverError::refused(
            op,
            format!("INDI does not support {op}."),
        ))
    }

    async fn guiding(&self) -> Result<Option<ObservatoryGuiding>, DriverError> {
        Ok(None)
    }

    async fn image(&self, _: usize) -> Result<Vec<u8>, DriverError> {
        Err(DriverError::refused(
            "reading image previews",
            "INDI does not support reading image previews.",
        ))
    }

    async fn dispose(&self) {
        self.reset_connection().await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::net::TcpListener;

    #[test]
    fn parses_fragmented_indi_xml_chunks() {
        let mut parser = IndiParser::new();
        let part1 = "<defSwitchVector device=\"Telescope &amp; Sim\" name=\"CONNECTION\"";
        let part2 = " state=\"Ok\"><defSwitch name=\"CONNECT\">On</defSwitch></defSwitchVector>\n";
        assert!(parser.push(part1).is_empty());
        let events = parser.push(part2);
        assert_eq!(events.len(), 1);
        match &events[0] {
            IndiEvent::Vector { is_def, vector } => {
                assert!(*is_def);
                assert_eq!(vector.device, "Telescope & Sim");
                assert_eq!(vector.state, IndiPropertyState::Ok);
            }
            other => panic!("unexpected {other:?}"),
        }
    }

    #[tokio::test]
    async fn indi_driver_connects_reads_status_and_sends_park() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let received = Arc::new(Mutex::new(String::new()));
        let rec_clone = Arc::clone(&received);

        tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut buf = [0u8; 4096];
            loop {
                match sock.read(&mut buf).await {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        let s = String::from_utf8_lossy(&buf[..n]).to_string();
                        rec_clone.lock().await.push_str(&s);
                        if s.contains("<getProperties") {
                            let xml = concat!(
                                "<defSwitchVector device=\"Sim Mount\" name=\"CONNECTION\" state=\"Ok\"><defSwitch name=\"CONNECT\">On</defSwitch></defSwitchVector>\n",
                                "<defNumberVector device=\"Sim Mount\" name=\"EQUATORIAL_EOD_COORD\" state=\"Ok\"><defNumber name=\"RA\">4.0</defNumber><defNumber name=\"DEC\">12.0</defNumber></defNumberVector>\n",
                                "<defSwitchVector device=\"Sim Mount\" name=\"TELESCOPE_PARK\" state=\"Ok\"><defSwitch name=\"PARK\">Off</defSwitch><defSwitch name=\"UNPARK\">On</defSwitch></defSwitchVector>\n",
                            );
                            let _ = sock.write_all(xml.as_bytes()).await;
                        }
                    }
                }
            }
        });

        let driver = IndiDriver::new("127.0.0.1", Some(port), None);
        let st = driver.status().await.expect("indi status");
        assert_eq!(st.driver, "INDI");
        assert!((st.mount.ra_deg - 60.0).abs() < 1e-6);
        driver.mount(MountAction::Park).await.expect("indi park");
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(received.lock().await.contains("name=\"TELESCOPE_PARK\""));
        driver.dispose().await;
    }
}
