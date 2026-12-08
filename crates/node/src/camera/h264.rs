const NAL_IDR: u8 = 5;
const NAL_SPS: u8 = 7;
const NAL_PPS: u8 = 8;
const STAP_A: u8 = 24;
const FU_A: u8 = 28;
const START_CODE: [u8; 4] = [0, 0, 0, 1];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AccessUnit {
    pub timestamp: u32,
    pub keyframe: bool,
    pub data: Vec<u8>,
}

pub fn encode_observatory_camera_frame(unit: &AccessUnit) -> Vec<u8> {
    let mut out = Vec::with_capacity(5 + unit.data.len());
    out.push(if unit.keyframe { 1 } else { 0 });
    out.extend_from_slice(&unit.timestamp.to_be_bytes());
    out.extend_from_slice(&unit.data);
    out
}

pub fn codec_string(sps: &[u8]) -> Option<String> {
    if sps.len() < 4 || (sps[0] & 0x1f) != NAL_SPS {
        return None;
    }
    Some(format!("avc1.{:02X}{:02X}{:02X}", sps[1], sps[2], sps[3]))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RtpPacket<'a> {
    pub payload_type: u8,
    pub marker: bool,
    pub sequence: u16,
    pub timestamp: u32,
    pub payload: &'a [u8],
}

pub fn parse_rtp(packet: &[u8]) -> Option<RtpPacket<'_>> {
    if packet.len() < 12 || (packet[0] >> 6) != 2 {
        return None;
    }
    let mut offset = 12 + usize::from(packet[0] & 0x0f) * 4;
    if (packet[0] & 0x10) != 0 {
        if packet.len() < offset + 4 {
            return None;
        }
        let ext_words = (usize::from(packet[offset + 2]) << 8) | usize::from(packet[offset + 3]);
        offset += 4 + ext_words * 4;
    }
    let end = if (packet[0] & 0x20) != 0 {
        let pad = usize::from(*packet.last()?);
        packet.len().checked_sub(pad)?
    } else {
        packet.len()
    };
    if end <= offset {
        return None;
    }
    Some(RtpPacket {
        payload_type: packet[1] & 0x7f,
        marker: (packet[1] & 0x80) != 0,
        sequence: u16::from_be_bytes([packet[2], packet[3]]),
        timestamp: u32::from_be_bytes([packet[4], packet[5], packet[6], packet[7]]),
        payload: &packet[offset..end],
    })
}

fn annex_b(nals: &[&[u8]]) -> Vec<u8> {
    let total: usize = nals.iter().map(|n| 4 + n.len()).sum();
    let mut out = Vec::with_capacity(total);
    for nal in nals {
        out.extend_from_slice(&START_CODE);
        out.extend_from_slice(nal);
    }
    out
}

pub struct H264Depacketizer {
    payload_type: u8,
    parameter_sets: Vec<Vec<u8>>,
    nals: Vec<Vec<u8>>,
    timestamp: Option<u32>,
    last_sequence: Option<u16>,
    fragment: Option<Vec<u8>>,
    broken: bool,
    waiting_for_keyframe: bool,
}

impl H264Depacketizer {
    pub fn new(payload_type: u8, parameter_sets: Vec<Vec<u8>>) -> Self {
        Self {
            payload_type,
            parameter_sets,
            nals: Vec::new(),
            timestamp: None,
            last_sequence: None,
            fragment: None,
            broken: false,
            waiting_for_keyframe: true,
        }
    }

    pub fn parameter_sets(&self) -> &[Vec<u8>] {
        &self.parameter_sets
    }

    fn flush(&mut self) -> Option<AccessUnit> {
        let unit = std::mem::take(&mut self.nals);
        let unit_timestamp = self.timestamp.take();
        let unit_broken = self.broken || self.fragment.is_some();
        self.fragment = None;
        self.broken = false;

        if unit.is_empty() {
            return None;
        }
        let unit_timestamp = unit_timestamp?;
        if unit_broken {
            self.waiting_for_keyframe = true;
            return None;
        }
        let keyframe = unit.iter().any(|nal| !nal.is_empty() && (nal[0] & 0x1f) == NAL_IDR);
        if self.waiting_for_keyframe && !keyframe {
            return None;
        }
        self.waiting_for_keyframe = false;

        let has_sps = unit.iter().any(|nal| !nal.is_empty() && (nal[0] & 0x1f) == NAL_SPS);
        if has_sps {
            self.parameter_sets = unit
                .iter()
                .filter(|nal| !nal.is_empty() && matches!(nal[0] & 0x1f, NAL_SPS | NAL_PPS))
                .cloned()
                .collect();
        }

        let mut refs: Vec<&[u8]> = Vec::new();
        if keyframe && !has_sps {
            for ps in &self.parameter_sets {
                refs.push(ps.as_slice());
            }
        }
        for nal in &unit {
            refs.push(nal.as_slice());
        }

        Some(AccessUnit {
            timestamp: unit_timestamp,
            keyframe,
            data: annex_b(&refs),
        })
    }

    pub fn push(&mut self, raw: &[u8]) -> Vec<AccessUnit> {
        let Some(packet) = parse_rtp(raw) else {
            return Vec::new();
        };
        if packet.payload_type != self.payload_type {
            return Vec::new();
        }

        let mut units = Vec::new();
        let gap = self
            .last_sequence
            .is_some_and(|prev| packet.sequence != prev.wrapping_add(1));
        if gap {
            self.broken = true;
        }
        if let Some(ts) = self.timestamp {
            if packet.timestamp != ts {
                if let Some(unit) = self.flush() {
                    units.push(unit);
                }
            }
        }
        if gap {
            self.broken = true;
        }
        self.last_sequence = Some(packet.sequence);
        self.timestamp = Some(packet.timestamp);

        let payload = packet.payload;
        let nal_type = payload[0] & 0x1f;
        if (1..=23).contains(&nal_type) {
            self.nals.push(payload.to_vec());
        } else if nal_type == STAP_A {
            let mut offset = 1usize;
            while offset + 2 <= payload.len() {
                let size = u16::from_be_bytes([payload[offset], payload[offset + 1]]) as usize;
                offset += 2;
                if size == 0 || offset + size > payload.len() {
                    self.broken = true;
                    break;
                }
                self.nals.push(payload[offset..offset + size].to_vec());
                offset += size;
            }
        } else if nal_type == FU_A && payload.len() > 2 {
            let header = payload[1];
            if (header & 0x80) != 0 {
                if self.fragment.is_some() {
                    self.broken = true;
                }
                let reconstructed_header = (payload[0] & 0xe0) | (header & 0x1f);
                self.fragment = Some(vec![reconstructed_header]);
            }
            if let Some(ref mut frag) = self.fragment {
                frag.extend_from_slice(&payload[2..]);
                if (header & 0x40) != 0 {
                    let nal = self.fragment.take().unwrap();
                    self.nals.push(nal);
                }
            } else {
                self.broken = true;
            }
        } else {
            self.broken = true;
        }

        if packet.marker {
            if let Some(unit) = self.flush() {
                units.push(unit);
            }
        }
        units
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rtp_pkt(seq: u16, ts: u32, marker: bool, payload: &[u8]) -> Vec<u8> {
        let mut pkt = Vec::with_capacity(12 + payload.len());
        pkt.push(0x80);
        pkt.push(96 | if marker { 0x80 } else { 0 });
        pkt.extend_from_slice(&seq.to_be_bytes());
        pkt.extend_from_slice(&ts.to_be_bytes());
        pkt.extend_from_slice(&[0, 0, 0, 1]);
        pkt.extend_from_slice(payload);
        pkt
    }

    #[test]
    fn depacketizes_stap_a_fua_and_recovers_after_loss() {
        let sps = vec![0x67, 0x42, 0xc0, 0x1f];
        let pps = vec![0x68, 0xce, 0x3c, 0x80];
        assert_eq!(codec_string(&sps).as_deref(), Some("avc1.42C01F"));

        let mut dep = H264Depacketizer::new(96, vec![sps.clone(), pps.clone()]);
        // Non-keyframe dropped until first keyframe
        assert!(dep.push(&rtp_pkt(1, 9000, true, &[0x41, 0x01])).is_empty());

        // STAP-A IDR keyframe
        let mut stap = vec![24u8];
        stap.extend_from_slice(&(sps.len() as u16).to_be_bytes());
        stap.extend_from_slice(&sps);
        stap.extend_from_slice(&(pps.len() as u16).to_be_bytes());
        stap.extend_from_slice(&pps);
        stap.extend_from_slice(&[0, 2, 0x65, 0x88]);
        let units = dep.push(&rtp_pkt(2, 18000, true, &stap));
        assert_eq!(units.len(), 1);
        assert!(units[0].keyframe);

        let encoded = encode_observatory_camera_frame(&units[0]);
        assert_eq!(encoded[0], 1);
        assert_eq!(u32::from_be_bytes([encoded[1], encoded[2], encoded[3], encoded[4]]), 18000);

        // Sequence gap -> drops following non-IDR delta until next keyframe
        assert!(dep.push(&rtp_pkt(4, 27000, true, &[0x41, 0x02])).is_empty());
        assert!(dep.push(&rtp_pkt(5, 36000, true, &[0x41, 0x03])).is_empty());

        // FU-A IDR fragment reassembly with SPS/PPS injected
        let f1 = dep.push(&rtp_pkt(6, 45000, false, &[28 | 0x60, 0x80 | 5, 0xaa]));
        assert!(f1.is_empty());
        let f2 = dep.push(&rtp_pkt(7, 45000, true, &[28 | 0x60, 0x40 | 5, 0xbb]));
        assert_eq!(f2.len(), 1);
        assert!(f2[0].keyframe);
    }
}
