"""连接器凭据隔离库（Muse authd 风格）。

设计要点：
- 凭据集中落盘于 data/connector_vault.json（可注入 path 便于离线单测）；
- 写入一律走「临时文件 + fsync + os.replace」原子替换，权限强制 0600；
- 对外展示接口 list_masked() 绝不回显明文密码/token/secret，只给脱敏提示。
"""
from __future__ import annotations

import copy
import json
import logging
import os
import stat
import tempfile
import threading
import time
from pathlib import Path
from typing import Any

from . import config

# 凭据文件默认位置：data/connector_vault.json。
DEFAULT_VAULT_FILENAME = 'connector_vault.json'

# 视为敏感值的字段名（用于生成脱敏提示，展示层永不回显完整内容）。
SENSITIVE_FIELDS = ('password', 'token', 'secret', 'api_key', 'webhook_secret',
                    'bearer_token', 'refresh_token', 'access_token')


def mask_secret_hint(value: Any) -> str:
    """把敏感值压缩成「位数 + 末 4 位」的脱敏提示，绝不返回完整明文。"""
    text = str(value or '')
    if not text:
        return ''
    tail = text[-4:] if len(text) >= 4 else text
    return f'…{tail}（{len(text)} 位）'


class ConnectorVault:
    """线程安全的凭据隔离库：明文只在 get_secret 内部流转，不进日志/接口响应。"""

    def __init__(self, path: Any = None) -> None:
        if path is None:
            base = Path(getattr(config, 'DATA_DIR', Path('data')))
            path = base / DEFAULT_VAULT_FILENAME
        self.path = Path(path)
        self._lock = threading.RLock()
        self._cache: dict[str, dict[str, Any]] | None = None

    # ---------------- 内部读写 ----------------

    def _load(self) -> dict[str, dict[str, Any]]:
        """读取凭据文件并解析；文件缺失或损坏时按空库处理（不抛异常拖垮主流程）。"""
        if self._cache is not None:
            return self._cache
        try:
            raw = self.path.read_text(encoding='utf-8')
            data = json.loads(raw)
            secrets = data.get('secrets') if isinstance(data, dict) else None
            self._cache = {str(k): v for k, v in (secrets or {}).items() if isinstance(v, dict)}
        except FileNotFoundError:
            self._cache = {}
        except (OSError, ValueError):
            logging.exception('凭据库读取失败，按空库处理 (path=%s)', self.path)
            self._cache = {}
        return self._cache

    def _flush(self, secrets: dict[str, dict[str, Any]]) -> None:
        """原子写入：临时文件（0600）+ fsync + os.replace，失败不破坏旧文件。"""
        self.path.parent.mkdir(parents=True, exist_ok=True)
        payload = {'version': 1, 'secrets': secrets}
        fd, temporary = tempfile.mkstemp(prefix='.connector_vault.', dir=str(self.path.parent))
        try:
            os.fchmod(fd, 0o600)
            with os.fdopen(fd, 'w', encoding='utf-8') as out:
                json.dump(payload, out, ensure_ascii=False, indent=2)
                out.flush()
                os.fsync(out.fileno())
            os.replace(temporary, self.path)
        except BaseException:
            Path(temporary).unlink(missing_ok=True)
            raise
        # 落盘后强制收紧权限（覆盖历史文件可能过宽的场景）。
        try:
            os.chmod(self.path, 0o600)
        except OSError:
            logging.exception('凭据库权限收紧失败 (path=%s)', self.path)
        self._cache = secrets

    def _ensure_mode(self) -> None:
        """读取路径也校验权限：发现过宽立即收紧，防止长期暴露。"""
        try:
            mode = stat.S_IMODE(self.path.stat().st_mode)
        except OSError:
            return
        if mode != 0o600:
            try:
                os.chmod(self.path, 0o600)
            except OSError:
                logging.exception('凭据库权限修复失败 (path=%s)', self.path)

    # ---------------- 对外 API ----------------

    def set_secret(self, key: str, payload: dict[str, Any]) -> dict[str, Any]:
        """写入/覆盖一条凭据；payload 必须是 JSON 对象（含 kind 等自述字段）。"""
        clean_key = str(key or '').strip()
        if not clean_key:
            raise ValueError('凭据 key 不能为空')
        if not isinstance(payload, dict):
            raise ValueError('凭据内容必须是 JSON 对象')
        # 深拷贝落盘，避免外部对象后续变动污染库存值。
        stored = dict(copy.deepcopy(payload))
        stored.setdefault('kind', 'generic')
        with self._lock:
            secrets = dict(self._load())
            stored['updated_at'] = time.time()
            secrets[clean_key] = stored
            self._flush(secrets)
        return {'key': clean_key, 'updated_at': stored['updated_at']}

    def get_secret(self, key: str) -> dict[str, Any] | None:
        """按 key 读取凭据明文副本（仅供受控执行器内部使用，绝不入日志）。"""
        clean_key = str(key or '').strip()
        with self._lock:
            item = self._load().get(clean_key)
            if not isinstance(item, dict):
                return None
            self._ensure_mode()
            data = item.get('data') if isinstance(item.get('data'), dict) else item
            return copy.deepcopy(data)

    def delete_secret(self, key: str) -> bool:
        """删除凭据；返回是否存在过。"""
        clean_key = str(key or '').strip()
        with self._lock:
            secrets = dict(self._load())
            if clean_key not in secrets:
                return False
            secrets.pop(clean_key, None)
            self._flush(secrets)
        return True

    def list_masked(self) -> list[dict[str, Any]]:
        """脱敏清单：仅 key/kind/masked_hint/updated_at/configured，无任何明文。"""
        with self._lock:
            secrets = self._load()
            self._ensure_mode()
            out: list[dict[str, Any]] = []
            for key in sorted(secrets):
                item = secrets[key]
                if not isinstance(item, dict):
                    continue
                data = item.get('data') if isinstance(item.get('data'), dict) else item
                hint = ''
                for field in SENSITIVE_FIELDS:
                    if data.get(field):
                        hint = mask_secret_hint(data.get(field))
                        break
                if not hint:
                    # 无标准敏感字段时兜底：不展示任何值，只标注已配置。
                    hint = '已配置'
                out.append({
                    'key': key,
                    'kind': str(data.get('kind') or item.get('kind') or 'generic'),
                    'masked_hint': hint,
                    'updated_at': item.get('updated_at'),
                    'configured': True,
                })
            return out
