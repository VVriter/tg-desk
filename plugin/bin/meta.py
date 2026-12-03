#!/usr/bin/env python3
"""File facts for the tg-draft pane: name, size, kind and, for photos and videos,
a PNG thumbnail (via ffmpeg) with its size. Prints a JSON list, one entry per path."""
import hashlib, json, os, re, shutil, struct, subprocess, sys, tempfile

PHOTO = {'jpg', 'jpeg', 'png', 'webp', 'gif', 'bmp', 'heic'}
VIDEO = {'mp4', 'mov', 'webm', 'mkv', 'avi', 'm4v'}
AUDIO = {'mp3', 'ogg', 'oga', 'opus', 'm4a', 'wav', 'flac'}
THUMBS = os.path.join(tempfile.gettempdir(), 'tg-draft-thumbs')
# Telegram crops a very tall photo to about 4:5 and a very wide one to about 5:2, from the top
VF = "scale='min(640,iw)':-2,crop=w='min(iw,ih*2.5)':h='min(ih,iw*1.25)':x=0:y=0"


def ffmpeg():
    for p in (os.environ.get('FFMPEG'), shutil.which('ffmpeg')):
        if p and os.path.isfile(p) and os.access(p, os.X_OK):
            return p


def png_size(path):
    with open(path, 'rb') as f:
        head = f.read(24)
    return struct.unpack('>II', head[16:24]) if head[:8] == b'\x89PNG\r\n\x1a\n' else (0, 0)


def human(n):
    for unit in ('B', 'KB', 'MB', 'GB'):
        if n < 1024 or unit == 'GB':
            return f'{n:.0f} {unit}' if unit == 'B' else f'{n:.1f} {unit}'.replace('.0 ', ' ')
        n /= 1024


def info(path):
    path = os.path.abspath(os.path.expanduser(path))
    name = os.path.basename(path)
    ext = name.rsplit('.', 1)[-1].lower() if '.' in name else ''
    kind = 'photo' if ext in PHOTO else 'video' if ext in VIDEO else 'audio' if ext in AUDIO else 'doc'
    out = {'path': path, 'name': name, 'ext': ext, 'kind': kind}
    if not os.path.isfile(path):
        out['missing'] = True
        return out
    st = os.stat(path)
    out['size'] = human(st.st_size)
    ff = ffmpeg()
    if kind in ('photo', 'video', 'audio') and ff:
        probe = subprocess.run([ff, '-hide_banner', '-i', path], capture_output=True, text=True, timeout=20).stderr
        m = re.search(r'Duration: (\d+):(\d+):(\d+)', probe)
        if m and kind != 'photo':
            h, mi, s = map(int, m.groups())
            out['duration'] = (f'{h}:{mi:02d}:{s:02d}' if h else f'{mi}:{s:02d}')
    if kind in ('photo', 'video') and ff:
        os.makedirs(THUMBS, exist_ok=True)
        key = hashlib.sha1(f'v2:{path}:{st.st_mtime_ns}:{st.st_size}'.encode()).hexdigest()[:16]
        thumb = os.path.join(THUMBS, key + '.png')
        if not os.path.isfile(thumb):
            seek = ['-ss', '0.5'] if kind == 'video' else []
            subprocess.run([ff, '-hide_banner', '-loglevel', 'error', '-y', *seek, '-i', path,
                            '-frames:v', '1', '-vf', VF, thumb],
                           capture_output=True, timeout=30)
            if kind == 'video' and not os.path.isfile(thumb):
                subprocess.run([ff, '-hide_banner', '-loglevel', 'error', '-y', '-i', path,
                                '-frames:v', '1', '-vf', VF, thumb], capture_output=True, timeout=30)
        if os.path.isfile(thumb):
            w, h = png_size(thumb)
            if w and h:
                out.update(thumb=thumb, w=w, h=h)
    return out


print(json.dumps([info(p) for p in sys.argv[1:]], ensure_ascii=False))
