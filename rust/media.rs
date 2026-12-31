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

pub fn check_part(
    path: &Path,
    mp4: bool,
    first: bool,
    audio: bool,
    host: &mut dyn Host,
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
    for stride in [188, 192, 204] {
        if !bytes.is_multiple_of(stride) {
            continue;
        }
        let start = offset + if stride == 192 { 4 } else { 0 };
        f.seek(SeekFrom::Start(start))?;
        f.read_exact(&mut h)?;
        if h[0] != 0x47 {
            continue;
        }
        f.seek(SeekFrom::Start(start + bytes - stride))?;
        f.read_exact(&mut h)?;
        if h[0] == 0x47 {
            return Ok(());
        }
    }
    Err(Problem::incomplete())
}
