//! Structural checks on seekable files. Sizes supplied by a remote server never drive allocations.
use crate::{Host, Problem, Result};
use std::{
    fs::File,
    io::{BufReader, Read, Seek, SeekFrom},
    path::Path,
};

#[derive(PartialEq, Eq, Copy, Clone)]
pub enum Kind {
    Movie,
    Init,
    Fragment,
}

pub fn boxes(path: &Path, kind: Kind, host: &mut dyn Host) -> Result<()> {
    let f = File::open(path)?;
    let len = f.metadata()?.len();
    let mut input = BufReader::new(f);
    let (mut pos, mut moov, mut moof, mut mdat, mut pending) = (0, false, false, false, false);
    let mut count = 0;
    while pos < len {
        if count % 64 == 0 {
            host.checkpoint()?;
        }
        count += 1;
        let left = len - pos;
        if left < 8 {
            return Err(Problem::incomplete());
        }
        input.seek(SeekFrom::Start(pos))?;
        let mut h = [0u8; 8];
        input.read_exact(&mut h)?;
        let mut size = u32::from_be_bytes(h[..4].try_into().unwrap()) as u64;
        let mut start = 8;
        if size == 1 {
            let mut n = [0u8; 8];
            input.read_exact(&mut n)?;
            size = u64::from_be_bytes(n);
            start = 16;
        } else if size == 0 {
            size = left;
        }
        if size < start || size > left {
            return Err(Problem::incomplete());
        }
        match &h[4..] {
            b"moov" if size > start => moov = true,
            b"moof" => {
                if pending || size == start {
                    return Err(Problem::incomplete());
                }
                moof = true;
                pending = true;
            }
            b"mdat" if size > start => {
                mdat = true;
                pending = false;
            }
            _ => {}
        }
        pos += size;
    }
    if pending
        || match kind {
            Kind::Movie => !moov || !mdat,
            Kind::Init => !moov,
            Kind::Fragment => !moof || !mdat,
        }
    {
        Err(Problem::incomplete())
    } else {
        Ok(())
    }
}

/// Use only the 188-byte MPEG-TS packet, ignoring extra M2TS timestamps and parity.
/// A PID carrying elementary streams must keep its PES start code at every unit
/// boundary. PSI tables and padding have different payloads and are not PES.
fn transport_packet(packet: &[u8], starts: &mut [u8; 8192]) -> bool {
    if packet[0] != 0x47 || packet[1] & 0x80 != 0 || packet[3] & 0xc0 != 0 {
        return false;
    }
    let pid = usize::from(u16::from_be_bytes([packet[1], packet[2]]) & 0x1fff);
    if pid == 0x1fff {
        return true;
    }
    let offset = match (packet[3] >> 4) & 3 {
        1 => 4,
        2 => return packet[4] <= 183,
        3 => 5 + usize::from(packet[4]),
        _ => return false,
    };
    if offset >= packet.len() {
        return false;
    }
    if packet[1] & 0x40 == 0 || offset + 4 > packet.len() || pid < 0x20 {
        return true;
    }
    let payload = &packet[offset..];
    let pes = payload.starts_with(&[0, 0, 1]) && payload[3] >= 0xbc;
    let kind = if pes { 1 } else { 2 };
    if starts[pid] != 0 && starts[pid] != kind {
        return false;
    }
    starts[pid] = kind;
    true
}

pub fn check_part(
    path: &Path,
    mp4: bool,
    first: bool,
    audio: bool,
    host: &mut dyn Host,
    buf: &mut [u8],
) -> Result<()> {
    if mp4 {
        return boxes(path, if first { Kind::Init } else { Kind::Fragment }, host);
    }
    let mut f = File::open(path)?;
    let len = f.metadata()?.len();
    let mut header = [0u8; 10];
    f.read_exact(&mut header)?;
    if matches!(
        &header[4..8],
        b"ftyp" | b"styp" | b"moof" | b"moov" | b"sidx" | b"prft" | b"emsg"
    ) {
        return boxes(
            path,
            if &header[4..8] == b"ftyp" {
                Kind::Movie
            } else {
                Kind::Fragment
            },
            host,
        );
    }
    let mut offset = 0u64;
    if header.starts_with(b"ID3") {
        for b in &header[6..] {
            if b & 128 != 0 {
                return Err(Problem::incomplete());
            }
            offset = (offset << 7) + u64::from(*b);
        }
        offset += 10;
    }
    if offset >= len {
        return Err(Problem::incomplete());
    }
    let bytes = len - offset;
    let mut h = [0u8; 2];
    f.seek(SeekFrom::Start(offset))?;
    f.read_exact(&mut h)?;
    if audio && ((h[0] == 255 && h[1] & 0xe0 == 0xe0) || h == [0x0b, 0x77]) {
        return Ok(());
    }
    // Check every transport packet before committing this fragment. A good first
    // and last packet can still conceal a broken packet in the middle.
    for stride in [188_usize, 192, 204] {
        if !bytes.is_multiple_of(stride as u64) {
            continue;
        }
        let sync = if stride == 192 { 4 } else { 0 };
        let capacity = (buf.len() / stride) * stride;
        if capacity == 0 {
            return Err(Problem::incomplete());
        }
        let mut starts = [0_u8; 8192];
        let mut remaining = bytes;
        f.seek(SeekFrom::Start(offset))?;
        while remaining > 0 {
            host.checkpoint()?;
            let n = remaining.min(capacity as u64) as usize;
            f.read_exact(&mut buf[..n])?;
            if buf[..n]
                .chunks_exact(stride)
                .any(|packet| !transport_packet(&packet[sync..sync + 188], &mut starts))
            {
                break;
            }
            remaining -= n as u64;
        }
        if remaining == 0 {
            return Ok(());
        }
    }
    Err(Problem::incomplete())
}
