"""Validate native HLS media before it is added to a resumable partial file."""
from urllib.parse import urlsplit

from yt_dlp.downloader import HlsFD, PROTOCOL_MAP
from yt_dlp.utils import DownloadError


def mp4_fragment(data, first):
    offset = 0
    init = movie = media = pending = False
    while offset < len(data):
        left = len(data) - offset
        if left < 8:
            return False
        size = int.from_bytes(data[offset:offset + 4], 'big')
        kind = data[offset + 4:offset + 8]
        header = 8
        if size == 1:
            header = 16
            size = int.from_bytes(data[offset + 8:offset + 16], 'big')
        elif not size:
            size = left
        if not header <= size <= left:
            return False
        if kind == b'moov' and size > header:
            init = True
        if kind == b'moof':
            if pending or size == header:
                return False
            movie = pending = True
        if kind == b'mdat' and size > header:
            media = True
            pending = False
        offset += size
    # EXT-X-MAP can be a separate initialization section with no samples.
    return not pending and ((movie and media) or (init and (first or media)))


def valid_fragment(data, url, first):
    path = urlsplit(url).path.lower()
    if data[4:8] in (b'ftyp', b'styp', b'moof', b'moov', b'sidx', b'prft', b'emsg', b'free'):
        return mp4_fragment(data, first)
    start = 0
    if data.startswith(b'ID3') and len(data) >= 10:
        for value in data[6:10]:
            if value >= 128:
                return False
            start = start * 128 + value
        start += 10
    if data[start:start + 1] == b'G' or path.endswith(('.ts', '.m2ts')):
        length = len(data) - start
        for stride in (188, 192, 204):
            sync = start + (4 if stride == 192 else 0)
            if length >= stride and length % stride == 0 and not data[sync::stride].strip(b'G'):
                return True
        return False
    if path.endswith(('.m4s', '.cmfv', '.cmfa')):
        return mp4_fragment(data, first)
    # Leave other formats, including packed audio, to the normal media tools.
    return len(data) > start + 8 and not data[start:start + 64].lstrip().lower().startswith(
        (b'<!doctype html', b'<html', b'<?xml', b'{"'))


class CheckedHlsFD(HlsFD):
    def download_and_append_fragments(self, ctx, fragments, info_dict, **kwargs):
        if 'pack_func' not in kwargs and info_dict.get('ext') not in ('vtt', 'webvtt'):
            # The native parser already skips finished media on resume but can
            # include EXT-X-MAP again. Do not insert a second moov midstream.
            completed = ctx.get('fragment_index', 0)
            fragments = [part for part in fragments if part['frag_index'] > completed]
            addresses = {f['frag_index']: f['url'] for f in fragments}

            def check(content, index):
                if valid_fragment(content, addresses[index], index == 1):
                    return content
                # The saved fragment index still points to the previous good part.
                # Remove this failed response so a retry fetches it again.
                ctx['dest_stream'].close()
                if ctx.get('fragment_filename_sanitized'):
                    self.try_remove(ctx['fragment_filename_sanitized'])
                raise DownloadError(f'Invalid HLS fragment {index}')

            kwargs['pack_func'] = check
        return super().download_and_append_fragments(ctx, fragments, info_dict, **kwargs)


def register():
    # The pinned yt-dlp dispatch table is local to this single-request process.
    PROTOCOL_MAP['m3u8_native'] = CheckedHlsFD
