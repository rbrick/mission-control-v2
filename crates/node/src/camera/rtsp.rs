use std::collections::HashMap;
use std::time::Duration;

use base64::Engine;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::sync::mpsc;

use crate::camera::h264::{codec_string, AccessUnit, H264Depacketizer};

const MAX_HEADER_BYTES: usize = 64 * 1024;
const RESPONSE_TIMEOUT: Duration = Duration::from_secs(5);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
const PROBE_TIMEOUT: Duration = Duration::from_secs(10);
const KEEPALIVE_INTERVAL: Duration = Duration::from_secs(25);
const RTP_CHANNEL: u8 = 0;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PierCameraErrorReason {
    Unreachable,
    AuthRequired,
    Unsupported,
    Protocol,
    Timeout,
}

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("{detail}")]
pub struct PierCameraError {
    pub reason: PierCameraErrorReason,
    pub detail: String,
}

impl PierCameraError {
    pub fn new(reason: PierCameraErrorReason, detail: impl Into<String>) -> Self {
        Self {
            reason,
            detail: detail.into(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RtspResponse {
    pub status: u16,
    pub reason: String,
    pub headers: HashMap<String, String>,
    pub body: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RtspMessage {
    Response(RtspResponse),
    Interleaved { channel: u8, payload: Vec<u8> },
}

pub struct RtspDemuxer {
    buffer: Vec<u8>,
}

impl RtspDemuxer {
    pub fn new() -> Self {
        Self { buffer: Vec::new() }
    }

    fn take(&mut self) -> Result<Option<RtspMessage>, PierCameraError> {
        if self.buffer.is_empty() {
            return Ok(None);
        }
        if self.buffer[0] == b'$' {
            if self.buffer.len() < 4 {
                return Ok(None);
            }
            let channel = self.buffer[1];
            let length = u16::from_be_bytes([self.buffer[2], self.buffer[3]]) as usize;
            if self.buffer.len() < 4 + length {
                return Ok(None);
            }
            let payload = self.buffer[4..4 + length].to_vec();
            self.buffer.drain(..4 + length);
            return Ok(Some(RtspMessage::Interleaved { channel, payload }));
        }

        let Some(end) = self.buffer.windows(4).position(|w| w == b"\r\n\r\n") else {
            if self.buffer.len() > MAX_HEADER_BYTES {
                return Err(PierCameraError::new(
                    PierCameraErrorReason::Protocol,
                    "RTSP header too large.",
                ));
            }
            return Ok(None);
        };

        let header_text = String::from_utf8_lossy(&self.buffer[..end]).to_string();
        let mut lines = header_text.split("\r\n");
        let status_line = lines.next().unwrap_or("");
        let (status, reason) = parse_status_line(status_line).ok_or_else(|| {
            let preview: String = status_line.chars().take(40).collect();
            PierCameraError::new(
                PierCameraErrorReason::Protocol,
                format!("Expected an RTSP response, got \"{preview}\"."),
            )
        })?;

        let mut headers = HashMap::new();
        for line in lines {
            if let Some((k, v)) = line.split_once(':') {
                headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
            }
        }
        let content_length: usize = match headers.get("content-length") {
            Some(raw) => raw.parse().map_err(|_| {
                PierCameraError::new(
                    PierCameraErrorReason::Protocol,
                    "Invalid RTSP Content-Length.",
                )
            })?,
            None => 0,
        };
        let body_start = end + 4;
        if self.buffer.len() < body_start + content_length {
            return Ok(None);
        }
        let body =
            String::from_utf8_lossy(&self.buffer[body_start..body_start + content_length]).to_string();
        self.buffer.drain(..body_start + content_length);
        Ok(Some(RtspMessage::Response(RtspResponse {
            status,
            reason,
            headers,
            body,
        })))
    }

    pub fn push(&mut self, chunk: &[u8]) -> Result<Vec<RtspMessage>, PierCameraError> {
        self.buffer.extend_from_slice(chunk);
        let mut messages = Vec::new();
        while let Some(msg) = self.take()? {
            messages.push(msg);
        }
        Ok(messages)
    }
}

fn parse_status_line(line: &str) -> Option<(u16, String)> {
    let rest = line.strip_prefix("RTSP/1.")?;
    let mut parts = rest.splitn(2, ' ');
    let minor = parts.next()?;
    if minor.len() != 1 || !minor.chars().all(|c| c.is_ascii_digit()) {
        return None;
    }
    let after_ver = parts.next()?;
    let (code_str, reason) = match after_ver.split_once(' ') {
        Some((c, r)) => (c, r.to_string()),
        None => (after_ver, String::new()),
    };
    if code_str.len() != 3 || !code_str.chars().all(|c| c.is_ascii_digit()) {
        return None;
    }
    let code: u16 = code_str.parse().ok()?;
    Some((code, reason))
}

pub fn encode_request(method: &str, url: &str, cseq: u32, headers: &[(&str, &str)]) -> String {
    let mut lines = vec![
        format!("{method} {url} RTSP/1.0"),
        format!("CSeq: {cseq}"),
        "User-Agent: MissionControl".to_string(),
    ];
    for (k, v) in headers {
        lines.push(format!("{k}: {v}"));
    }
    lines.push(String::new());
    lines.push(String::new());
    lines.join("\r\n")
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VideoTrack {
    pub encoding: String,
    pub payload_type: u8,
    pub control_url: String,
    pub parameter_sets: Vec<Vec<u8>>,
}

fn resolve_control(base: &str, control: Option<&str>) -> String {
    match control {
        None | Some("*") => base.to_string(),
        Some(c)
            if c.len() >= 7
                && (c[..7].eq_ignore_ascii_case("rtsp://")
                    || (c.len() >= 8 && c[..8].eq_ignore_ascii_case("rtsps://"))) =>
        {
            c.to_string()
        }
        Some(c) => {
            if base.ends_with('/') {
                format!("{base}{c}")
            } else {
                format!("{base}/{c}")
            }
        }
    }
}

pub fn parse_video_track(sdp: &str, base: &str) -> Option<VideoTrack> {
    let lines: Vec<&str> = sdp.lines().collect();
    let start = lines.iter().position(|l| l.starts_with("m=video "))?;
    let next_media = lines[start + 1..]
        .iter()
        .position(|l| l.starts_with("m="))
        .map(|i| start + 1 + i)
        .unwrap_or(lines.len());
    let section = &lines[start..next_media];

    let payload_type: u8 = section[0].split(' ').nth(3)?.trim().parse().ok()?;
    let attr = |name: &str| -> Option<&str> {
        let prefix = format!("a={name}:{payload_type} ");
        section
            .iter()
            .find_map(|line| line.strip_prefix(&prefix))
    };
    let encoding = attr("rtpmap")
        .and_then(|v| v.split('/').next())
        .unwrap_or("")
        .to_ascii_uppercase();
    let sprop = attr("fmtp").and_then(|v| {
        v.split(';')
            .map(str::trim)
            .find_map(|part| part.strip_prefix("sprop-parameter-sets="))
    });
    let parameter_sets = sprop
        .map(|raw| {
            raw.split(',')
                .filter(|s| !s.is_empty())
                .filter_map(|s| base64::engine::general_purpose::STANDARD.decode(s).ok())
                .collect()
        })
        .unwrap_or_default();
    let control = section.iter().find_map(|l| l.strip_prefix("a=control:"));

    Some(VideoTrack {
        encoding,
        payload_type,
        control_url: resolve_control(base, control),
        parameter_sets,
    })
}

pub fn validate_and_sanitize_rtsp_url(raw_url: &str) -> Result<(String, u16, String), PierCameraError> {
    let mut parsed = reqwest::Url::parse(raw_url).map_err(|_| {
        PierCameraError::new(
            PierCameraErrorReason::Unsupported,
            "Pier camera address is not an rtsp:// URL.",
        )
    })?;
    if parsed.scheme().eq_ignore_ascii_case("rtsps") {
        return Err(PierCameraError::new(
            PierCameraErrorReason::Unsupported,
            "Encrypted RTSP (rtsps://) is not supported yet.",
        ));
    }
    if !parsed.scheme().eq_ignore_ascii_case("rtsp") {
        return Err(PierCameraError::new(
            PierCameraErrorReason::Unsupported,
            "Pier camera address is not an rtsp:// URL.",
        ));
    }
    let host = parsed
        .host_str()
        .unwrap_or("")
        .trim_start_matches('[')
        .trim_end_matches(']')
        .to_string();
    if host.is_empty() {
        return Err(PierCameraError::new(
            PierCameraErrorReason::Unsupported,
            "Pier camera address is not an rtsp:// URL.",
        ));
    }
    let port = parsed.port().unwrap_or(554);
    let _ = parsed.set_username("");
    let _ = parsed.set_password(None);
    Ok((host, port, parsed.to_string()))
}

fn describe_from(parameter_sets: &[Vec<u8>]) -> Option<String> {
    parameter_sets
        .iter()
        .find(|nal| !nal.is_empty() && (nal[0] & 0x1f) == 7)
        .and_then(|sps| codec_string(sps))
}

struct RtspConn {
    stream: TcpStream,
    demuxer: RtspDemuxer,
    pending: Vec<RtspMessage>,
    cseq: u32,
}

impl RtspConn {
    async fn connect(host: &str, port: u16) -> Result<Self, PierCameraError> {
        let stream = tokio::time::timeout(CONNECT_TIMEOUT, TcpStream::connect((host, port)))
            .await
            .map_err(|_| {
                PierCameraError::new(PierCameraErrorReason::Unreachable, "Pier camera is unreachable.")
            })?
            .map_err(|_| {
                PierCameraError::new(PierCameraErrorReason::Unreachable, "Pier camera is unreachable.")
            })?;
        Ok(Self {
            stream,
            demuxer: RtspDemuxer::new(),
            pending: Vec::new(),
            cseq: 0,
        })
    }

    async fn pull(&mut self) -> Result<(), PierCameraError> {
        let mut buf = [0u8; 16 * 1024];
        let n = self.stream.read(&mut buf).await.map_err(|_| {
            PierCameraError::new(PierCameraErrorReason::Unreachable, "Pier camera disconnected.")
        })?;
        if n == 0 {
            return Err(PierCameraError::new(
                PierCameraErrorReason::Unreachable,
                "Pier camera disconnected.",
            ));
        }
        let msgs = self.demuxer.push(&buf[..n])?;
        self.pending.extend(msgs);
        Ok(())
    }

    async fn request(
        &mut self,
        method: &str,
        url: &str,
        headers: &[(&str, &str)],
    ) -> Result<RtspResponse, PierCameraError> {
        self.cseq += 1;
        let seq = self.cseq;
        let encoded = encode_request(method, url, seq, headers);
        self.stream.write_all(encoded.as_bytes()).await.map_err(|_| {
            PierCameraError::new(PierCameraErrorReason::Unreachable, "Pier camera disconnected.")
        })?;

        let response = tokio::time::timeout(RESPONSE_TIMEOUT, async {
            loop {
                if let Some(pos) = self.pending.iter().position(|m| match m {
                    RtspMessage::Response(r) => r.headers.get("cseq").is_some_and(|v| v == &seq.to_string()),
                    RtspMessage::Interleaved { .. } => false,
                }) {
                    let msg = self.pending.remove(pos);
                    if let RtspMessage::Response(r) = msg {
                        return Ok(r);
                    }
                }
                self.pull().await?;
            }
        })
        .await
        .map_err(|_| {
            PierCameraError::new(
                PierCameraErrorReason::Timeout,
                format!("Pier camera did not answer {method}."),
            )
        })??;

        if response.status == 401 {
            return Err(PierCameraError::new(
                PierCameraErrorReason::AuthRequired,
                "Pier camera requires a login, which Mission Control does not support yet.",
            ));
        }
        if !(200..=299).contains(&response.status) {
            return Err(PierCameraError::new(
                PierCameraErrorReason::Protocol,
                format!("Pier camera refused {method}: {} {}", response.status, response.reason)
                    .trim()
                    .to_string(),
            ));
        }
        Ok(response)
    }

    async fn describe_track(&mut self, url: &str) -> Result<VideoTrack, PierCameraError> {
        let resp = self
            .request("DESCRIBE", url, &[("Accept", "application/sdp")])
            .await?;
        let base = resp
            .headers
            .get("content-base")
            .or_else(|| resp.headers.get("content-location"))
            .map(String::as_str)
            .unwrap_or(url);
        let track = parse_video_track(&resp.body, base).ok_or_else(|| {
            PierCameraError::new(
                PierCameraErrorReason::Unsupported,
                "Pier camera offers no video track.",
            )
        })?;
        if track.encoding != "H264" {
            let enc = if track.encoding.is_empty() {
                "an unknown codec"
            } else {
                track.encoding.as_str()
            };
            return Err(PierCameraError::new(
                PierCameraErrorReason::Unsupported,
                format!("Pier camera streams {enc}; Mission Control plays H.264 only."),
            ));
        }
        Ok(track)
    }
}

pub async fn probe(url: &str) -> Result<Option<String>, PierCameraError> {
    let (host, port, sanitized) = validate_and_sanitize_rtsp_url(url)?;
    tokio::time::timeout(PROBE_TIMEOUT, async move {
        let mut conn = RtspConn::connect(&host, port).await?;
        let track = conn.describe_track(&sanitized).await?;
        Ok(describe_from(&track.parameter_sets))
    })
    .await
    .map_err(|_| PierCameraError::new(PierCameraErrorReason::Timeout, "Pier camera did not answer."))?
}

pub struct PlayingRtspSession {
    pub initial_codec: Option<String>,
    pub rx: mpsc::Receiver<Result<(Vec<AccessUnit>, Option<String>), PierCameraError>>,
}

pub async fn play(url: &str) -> Result<PlayingRtspSession, PierCameraError> {
    let (host, port, sanitized) = validate_and_sanitize_rtsp_url(url)?;
    let mut conn = RtspConn::connect(&host, port).await?;
    let track = conn.describe_track(&sanitized).await?;
    let transport = format!(
        "RTP/AVP/TCP;unicast;interleaved={}-{}",
        RTP_CHANNEL,
        RTP_CHANNEL + 1
    );
    let setup = conn
        .request("SETUP", &track.control_url, &[("Transport", &transport)])
        .await?;
    let session = setup
        .headers
        .get("session")
        .and_then(|s| s.split(';').next())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            PierCameraError::new(
                PierCameraErrorReason::Protocol,
                "Pier camera sent no RTSP session.",
            )
        })?
        .to_string();

    conn.request("PLAY", &sanitized, &[("Session", &session), ("Range", "npt=0.000-")])
        .await?;

    let initial_codec = describe_from(&track.parameter_sets);
    let mut depacketizer = H264Depacketizer::new(track.payload_type, track.parameter_sets);
    let (tx, rx) = mpsc::channel(128);

    tokio::spawn(async move {
        let mut keepalive = tokio::time::interval(KEEPALIVE_INTERVAL);
        keepalive.tick().await;
        loop {
            let mut units = Vec::new();
            for msg in conn.pending.drain(..) {
                if let RtspMessage::Interleaved { channel, payload } = msg {
                    if channel == RTP_CHANNEL {
                        units.extend(depacketizer.push(&payload));
                    }
                }
            }
            if !units.is_empty() {
                let codec = describe_from(depacketizer.parameter_sets());
                if tx.send(Ok((units, codec))).await.is_err() {
                    break;
                }
                continue;
            }
            tokio::select! {
                _ = tx.closed() => break,
                _ = keepalive.tick() => {
                    conn.cseq += 1;
                    let req = encode_request("OPTIONS", &sanitized, conn.cseq, &[("Session", &session)]);
                    if conn.stream.write_all(req.as_bytes()).await.is_err() {
                        let _ = tx.send(Err(PierCameraError::new(
                            PierCameraErrorReason::Unreachable,
                            "Pier camera disconnected.",
                        ))).await;
                        break;
                    }
                }
                res = conn.pull() => {
                    if let Err(err) = res {
                        let _ = tx.send(Err(err)).await;
                        break;
                    }
                }
            }
        }
    });

    Ok(PlayingRtspSession { initial_codec, rx })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn demuxes_interleaved_and_parses_sdp() {
        let sdp = concat!(
            "v=0\r\n",
            "m=video 0 RTP/AVP 96\r\n",
            "a=rtpmap:96 H264/90000\r\n",
            "a=fmtp:96 packetization-mode=1;sprop-parameter-sets=Z0LAH4kAUAW6,aM48gA==\r\n",
            "a=control:trackID=0\r\n"
        );
        let track = parse_video_track(sdp, "rtsp://127.0.0.1:8554/piercam").expect("track");
        assert_eq!(track.encoding, "H264");
        assert_eq!(track.payload_type, 96);
        assert_eq!(track.control_url, "rtsp://127.0.0.1:8554/piercam/trackID=0");
        assert_eq!(track.parameter_sets.len(), 2);

        let mut demux = RtspDemuxer::new();
        let resp_bytes = b"RTSP/1.0 200 OK\r\nCSeq: 1\r\nContent-Length: 2\r\n\r\nhi$\x00\x00\x03abc";
        let msgs = demux.push(resp_bytes).expect("demux");
        assert_eq!(msgs.len(), 2);
        assert!(matches!(msgs[0], RtspMessage::Response(_)));
        assert!(matches!(msgs[1], RtspMessage::Interleaved { channel: 0, .. }));
    }
}
