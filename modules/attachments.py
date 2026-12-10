"""云端消息附件：限制请求体，保存到本轮独立的工作区目录。"""
import base64
import binascii
import json
import mimetypes
import re
import shutil
import tempfile
from pathlib import Path

from fastapi import HTTPException, Request

LIMIT = 8 * 1024 * 1024
WIRE_LIMIT = 12 * 1024 * 1024


async def read_attachment_request(request: Request) -> dict:
    raw = bytearray()
    async for chunk in request.stream():
        if len(raw) + len(chunk) > WIRE_LIMIT:
            raise HTTPException(413, '附件请求过大')
        raw.extend(chunk)
    try:
        data = json.loads(raw)
    except (ValueError, RecursionError):
        raise HTTPException(400, '附件请求格式错误')
    if not isinstance(data, dict):
        raise HTTPException(400, '附件请求格式错误')
    return data


def upload_root(workspace: Path) -> Path:
    root = workspace.resolve() / '.tailai_uploads'
    if root.is_symlink():
        raise HTTPException(403, '附件目录无效')
    return root


def upload_path(workspace: Path, rel_path: str) -> Path:
    root = upload_root(workspace)
    target = (root / rel_path).resolve()
    if not target.is_relative_to(root) or not target.is_file():
        raise HTTPException(404, '附件不存在')
    return target


def image_paths(workspace, attachments):
    for item in attachments or []:
        if item.get('is_image'):
            path = upload_path(Path(workspace), item['rel_path'])
            if path.stat().st_size <= LIMIT:
                yield path, item['mime']


def save_attachments(workspace: Path, items: list) -> tuple[Path, list[dict]]:
    if not isinstance(items, list) or not 1 <= len(items) <= 8:
        raise HTTPException(400, '每条消息支持 1 至 8 个附件')
    files = []
    total = 0
    for i, item in enumerate(items, 1):
        if not isinstance(item, dict) or not isinstance(item.get('data'), str):
            raise HTTPException(400, '附件格式错误')
        name = re.sub(r'[^\w. -]', '_', str(item.get('name') or '附件').replace('\\', '/').split('/')[-1]).strip(' .') or '附件'
        try:
            content = base64.b64decode(item['data'], validate=True)
        except (ValueError, binascii.Error):
            raise HTTPException(400, '附件编码无效')
        total += len(content)
        if total > LIMIT:
            raise HTTPException(413, '每条消息的附件合计不能超过 8 MiB')
        files.append((f'{i}-{name[-60:]}', content))
    workspace.mkdir(parents=True, exist_ok=True)
    root = upload_root(workspace)
    root.mkdir(exist_ok=True)
    folder = Path(tempfile.mkdtemp(prefix='tailai-files-', dir=root))
    metadata = []
    try:
        for name, content in files:
            (folder / name).write_bytes(content)
            mime = mimetypes.guess_type(name)[0] or 'application/octet-stream'
            metadata.append(dict(name=name.split('-', 1)[1], rel_path=f'{folder.name}/{name}', mime=mime,
                                 size=len(content), is_image=mime in ('image/png','image/jpeg','image/webp','image/gif')))
    except BaseException:
        shutil.rmtree(folder)
        raise
    return folder, metadata
