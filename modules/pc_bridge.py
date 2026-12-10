from __future__ import annotations

import asyncio
import hashlib
import hmac
import json
import logging
import re
import secrets
import time
import uuid
from typing import Any

from fastapi import WebSocket

from .cli_runners import ThreadRunManager, WireEvent, enqueue_ws_event
from .config import DEFAULT_WORKSPACES
from .db import HubDatabase
from .thread_titles import first_turn_title

ONLINE_WINDOW_SEC = 40.0
PC_STREAM_FLUSH_INTERVAL_SEC = 0.85
SAFE_ID_RE = re.compile(r"[^a-zA-Z0-9._:-]+")


def _clean_id_part(val: str, max_len: int = 140) -> str:
    cleaned = SAFE_ID_RE.sub("_", (val or "").strip())
    return cleaned[:max_len]


class PCBridgeManager:
    """
    Manages Local PC Session Read-Only Incremental Sync (Mode A)
    and On-Demand Time-Limited Reverse WebSocket Remote Execution (Mode B).
    """

    def __init__(self, db: HubDatabase, runner: ThreadRunManager) -> None:
        self.db = db
        self.runner = runner
        # 统一推送底座由 app.py 注入，缺省时保持既有本机桥接收尾行为。
        self.push_hub: Any = None
        self._init_tables()
        self._ws_by_host: dict[str, WebSocket] = {}
        self._pending_rpcs: dict[str, asyncio.Future[dict[str, Any]]] = {}
        self._session_subs: dict[str, set[asyncio.Queue[dict[str, Any]]]] = {}
        self._queues = {}
        self._dispatch = {}
        self._paused = set()
        self._active_runs: dict[str, dict[str, Any]] = {}
        self._active_buffers: dict[str, dict[str, Any]] = {}
        self.state_revision = 0
        self._session_revs: dict[str, int] = {}

    def _bump_session(self, session_id: str = "") -> None:
        self.state_revision += 1
        if session_id:
            self._session_revs[session_id] = self._session_revs.get(session_id, 0) + 1

    def session_revision(self, session_id: str) -> int:
        return self._session_revs.get(session_id, 0)

    def _db_before_write(self) -> None:
        fn = getattr(self.db, "_before_write", None)
        if callable(fn):
            fn()

    def _db_after_write(self) -> None:
        fn = getattr(self.db, "_after_write", None)
        if callable(fn):
            fn()

    def _init_tables(self) -> None:
        with self.db._lock, self.db._connect() as conn:
            conn.executescript(
                """
                CREATE TABLE IF NOT EXISTS pc_device_tokens (
                    host_id TEXT PRIMARY KEY,
                    token_hash TEXT NOT NULL,
                    label TEXT NOT NULL DEFAULT '',
                    created_at REAL NOT NULL,
                    revoked_at REAL
                );

                CREATE TABLE IF NOT EXISTS pc_hosts (
                    host_id TEXT PRIMARY KEY,
                    host_label TEXT NOT NULL,
                    tailscale_ip TEXT NOT NULL DEFAULT '',
                    mode TEXT NOT NULL DEFAULT 'A',
                    mode_b_expires_at REAL NOT NULL DEFAULT 0.0,
                    capabilities_json TEXT NOT NULL DEFAULT '{}',
                    session_count INTEGER NOT NULL DEFAULT 0,
                    last_sync_at REAL NOT NULL DEFAULT 0.0,
                    last_seen_at REAL NOT NULL DEFAULT 0.0
                );

                CREATE TABLE IF NOT EXISTS pc_sessions (
                    id TEXT PRIMARY KEY,
                    host_id TEXT NOT NULL,
                    host_label TEXT NOT NULL,
                    engine TEXT NOT NULL,
                    native_session_id TEXT NOT NULL,
                    title TEXT NOT NULL,
                    workspace_dir TEXT NOT NULL DEFAULT '',
                    model TEXT NOT NULL DEFAULT '',
                    message_count INTEGER NOT NULL DEFAULT 0,
                    last_preview TEXT NOT NULL DEFAULT '',
                    messages_json TEXT NOT NULL DEFAULT '[]',
                    imported_thread_id TEXT NOT NULL DEFAULT '',
                    source_updated_at REAL NOT NULL,
                    synced_at REAL NOT NULL
                );

                CREATE INDEX IF NOT EXISTS idx_pc_sessions_updated
                ON pc_sessions(source_updated_at DESC);
                CREATE INDEX IF NOT EXISTS idx_pc_sessions_host_eng
                ON pc_sessions(host_id, engine, source_updated_at DESC);
                """
            )

    def get_or_create_sync_token(self) -> str:
        tok = str(self.db.get_setting("pc_sync_token") or "").strip()
        if not tok or len(tok) < 24:
            tok = secrets.token_urlsafe(32)
            self.db.set_setting("pc_sync_token", tok)
        return tok

    @staticmethod
    def _hash_sync_token(token: str) -> str:
        return hashlib.sha256(token.encode('utf-8')).hexdigest()

    def issue_device_token(self, host_id: str, label: str = '') -> str:
        hid = _clean_id_part(host_id, 64)
        if not hid:
            raise ValueError('host_id required')
        token = secrets.token_urlsafe(32)
        now = time.time()
        with self.db._lock:
            self._db_before_write()
            with self.db._connect() as conn:
                conn.execute(
                    '''INSERT INTO pc_device_tokens(host_id, token_hash, label, created_at, revoked_at)
                       VALUES (?, ?, ?, ?, NULL)
                       ON CONFLICT(host_id) DO UPDATE SET token_hash=excluded.token_hash,
                           label=excluded.label, created_at=excluded.created_at, revoked_at=NULL''',
                    (hid, self._hash_sync_token(token), str(label or '').strip()[:96], now),
                )
            self._db_after_write()
        return token

    def revoke_device_token(self, host_id: str) -> bool:
        hid = _clean_id_part(host_id, 64)
        with self.db._lock:
            self._db_before_write()
            with self.db._connect() as conn:
                cur = conn.execute(
                    'UPDATE pc_device_tokens SET revoked_at=? WHERE host_id=? AND revoked_at IS NULL',
                    (time.time(), hid),
                )
            self._db_after_write()
        return cur.rowcount > 0

    def _bind_legacy_host_id(self, host_id: str) -> str:
        """原子锁定旧共享令牌的首个设备；并发首绑只有一个设备成功。"""
        hid = _clean_id_part(host_id, 64)
        with self.db._lock:
            bound = str(self.db.get_setting('pc_legacy_bound_host_id', '') or '').strip()
            if bound:
                return bound
            if hid:
                self.db.set_setting('pc_legacy_bound_host_id', hid)
                return hid
        return ''

    def authenticate_sync_token(self, given: str, claimed_host_id: str = '') -> dict:
        result = {'ok': False, 'host_id': '', 'is_legacy': False}
        given = str(given or '').strip()
        if not given:
            return result
        claimed = _clean_id_part(claimed_host_id, 64)
        token_hash = self._hash_sync_token(given)
        with self.db._lock, self.db._connect() as conn:
            rows = conn.execute(
                'SELECT host_id, token_hash FROM pc_device_tokens WHERE revoked_at IS NULL'
            ).fetchall()
        for row in rows:
            if hmac.compare_digest(row['token_hash'], token_hash):
                owner = str(row['host_id'] or '')
                if claimed and claimed != owner:
                    return {'ok': False, 'host_id': owner, 'is_legacy': False}
                return {'ok': True, 'host_id': owner, 'is_legacy': False}

        expected = self.get_or_create_sync_token()
        if not hmac.compare_digest(given, expected):
            return result
        bound = str(self.db.get_setting('pc_legacy_bound_host_id', '') or '').strip()
        if not bound and claimed:
            bound = self._bind_legacy_host_id(claimed)
        if claimed and bound and claimed != bound:
            return {'ok': False, 'host_id': bound, 'is_legacy': True}
        return {'ok': True, 'host_id': bound, 'is_legacy': True}

    def verify_sync_token(self, given: str) -> bool:
        return bool(self.authenticate_sync_token(given)['ok'])

    def _effective_host_dict(self, row_dict: dict[str, Any]) -> dict[str, Any]:
        now = time.time()
        hid = str(row_dict.get("host_id") or "")
        last_seen = float(row_dict.get("last_seen_at") or 0.0)
        ws_live = hid in self._ws_by_host
        online = ws_live or ((now - last_seen) <= ONLINE_WINDOW_SEC)
        raw_mode = str(row_dict.get("mode") or "A").upper()
        exp = float(row_dict.get("mode_b_expires_at") or 0.0)
        if ws_live and raw_mode == "B" and (exp <= 0.0 or exp > now):
            eff_mode = "B"
            rem_sec = max(0, int(exp - now)) if exp > 0 else 3600
        else:
            eff_mode = "A"
            rem_sec = 0
        try:
            caps = json.loads(row_dict.get("capabilities_json") or "{}")
        except Exception:
            caps = {}
        return {
            "host_id": hid,
            "host_label": row_dict.get("host_label") or hid,
            "tailscale_ip": row_dict.get("tailscale_ip") or "",
            "online": online,
            "ws_connected": ws_live,
            "mode": eff_mode,
            "mode_b_expires_at": exp if eff_mode == "B" else 0.0,
            "mode_b_remaining_sec": rem_sec,
            "capabilities": caps,
            "session_count": int(row_dict.get("session_count") or 0),
            "last_sync_at": float(row_dict.get("last_sync_at") or 0.0),
            "last_seen_at": last_seen,
        }

    def list_hosts(self) -> list[dict[str, Any]]:
        with self.db._lock, self.db._connect() as conn:
            rows = conn.execute("SELECT * FROM pc_hosts ORDER BY last_seen_at DESC").fetchall()
        return [self._effective_host_dict(dict(r)) for r in rows]

    def get_host(self, host_id: str) -> dict[str, Any] | None:
        with self.db._lock, self.db._connect() as conn:
            row = conn.execute("SELECT * FROM pc_hosts WHERE host_id = ?", (host_id,)).fetchone()
        return self._effective_host_dict(dict(row)) if row else None

    def record_heartbeat(
        self,
        host_id: str,
        host_label: str = "",
        tailscale_ip: str = "",
        mode: str = "A",
        mode_b_expires_at: float = 0.0,
        capabilities: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        now = time.time()
        hid = _clean_id_part(host_id, 64)
        if not hid:
            raise ValueError("host_id required")
        hlabel = (host_label or hid).strip()[:96]
        eff_mode = "B" if str(mode).upper() == "B" else "A"
        exp = float(mode_b_expires_at or 0.0) if eff_mode == "B" else 0.0
        with self.db._lock:
            self._db_before_write()
            with self.db._connect() as conn:
                prev = conn.execute("SELECT * FROM pc_hosts WHERE host_id = ?", (hid,)).fetchone()
                if not hlabel or hlabel == hid:
                    if prev and prev["host_label"]:
                        hlabel = prev["host_label"]
                cnt = conn.execute("SELECT COUNT(*) AS c FROM pc_sessions WHERE host_id = ? AND message_count > 0", (hid,)).fetchone()["c"]
                caps_json = (
                    json.dumps(capabilities, ensure_ascii=False)
                    if capabilities is not None
                    else (prev["capabilities_json"] if prev else "{}")
                )
                last_sync = float(prev["last_sync_at"]) if prev else 0.0
                conn.execute(
                    """
                    INSERT INTO pc_hosts (
                        host_id, host_label, tailscale_ip, mode, mode_b_expires_at,
                        capabilities_json, session_count, last_sync_at, last_seen_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                    ON CONFLICT(host_id) DO UPDATE SET
                        host_label = excluded.host_label,
                        tailscale_ip = CASE WHEN excluded.tailscale_ip != '' THEN excluded.tailscale_ip ELSE pc_hosts.tailscale_ip END,
                        mode = excluded.mode,
                        mode_b_expires_at = excluded.mode_b_expires_at,
                        capabilities_json = excluded.capabilities_json,
                        session_count = excluded.session_count,
                        last_seen_at = excluded.last_seen_at
                    """,
                    (hid, hlabel, tailscale_ip, eff_mode, exp, caps_json, int(cnt), last_sync, now),
                )
            self._db_after_write()
        return self.get_host(hid) or {}

    def upsert_synced_sessions(
        self,
        host_id: str,
        host_label: str,
        tailscale_ip: str,
        sessions: list[dict[str, Any]],
        mode: str = "A",
        mode_b_expires_at: float = 0.0,
        capabilities: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        now = time.time()
        hid = _clean_id_part(host_id, 64)
        if not hid:
            raise ValueError("host_id required")
        hlabel = (host_label or hid).strip()[:96]
        upserted = 0
        synced_sids: list[str] = []

        with self.db._lock:
            self._db_before_write()
            with self.db._connect() as conn:
                for raw in sessions[:80]:
                    if not isinstance(raw, dict):
                        continue
                    eng = _clean_id_part(str(raw.get("engine") or "agy").lower(), 32)
                    raw_native = str(raw.get("native_session_id") or "").strip()[:160]
                    safe_native = _clean_id_part(raw_native, 140)
                    if not safe_native:
                        continue
                    sid = f"pc:{hid}:{eng}:{safe_native}"
                    if sid in self._active_runs:
                        continue

                    msgs = raw.get("messages")
                    if not isinstance(msgs, list):
                        msgs = []
                    norm_msgs: list[dict[str, Any]] = []
                    for idx, m in enumerate(msgs[-160:]):
                        if not isinstance(m, dict):
                            continue
                        role = "user" if m.get("role") == "user" else "assistant"
                        content = str(m.get("content") or "")
                        thinking = str(m.get("thinking") or "")
                        tools = m.get("tool_events") if isinstance(m.get("tool_events"), list) else []
                        if not content.strip() and not thinking.strip() and not tools:
                            continue
                        norm_msgs.append(
                            {
                                "id": idx + 1,
                                "role": role,
                                "engine": str(m.get("engine") or eng),
                                "model": str(m.get("model") or raw.get("model") or ""),
                                "content": content[:48000],
                                "thinking": thinking[:24000],
                                "tool_events": tools[:40],
                                "status": "done",
                                "input_tokens": int(m.get("input_tokens") or 0),
                                "cached_tokens": int(m.get("cached_tokens") or 0),
                                "output_tokens": int(m.get("output_tokens") or 0),
                                "duration_ms": int(m.get("duration_ms") or 0),
                                "exit_ip": f"PC ({hid})",
                                "created_at": float(m.get("created_at") or raw.get("source_updated_at") or now),
                            }
                        )

                    title = str(raw.get("title") or "").strip()
                    if not title and norm_msgs:
                        first_u = next((x["content"] for x in norm_msgs if x["role"] == "user" and x["content"].strip()), "")
                        title = first_turn_title(first_u) if first_u.strip() else raw_native[:16]
                    title = (title or "本机对话")[:120]

                    ws_dir = str(raw.get("workspace_dir") or "").strip()[:300]
                    model = str(raw.get("model") or "").strip()[:80]
                    src_ts = float(raw.get("source_updated_at") or now)
                    last_prev = ""
                    if norm_msgs:
                        last_prev = norm_msgs[-1]["content"].strip().replace("\n", " ")[:90]

                    prev_row = conn.execute(
                        "SELECT imported_thread_id, messages_json, message_count FROM pc_sessions WHERE id = ?",
                        (sid,),
                    ).fetchone()
                    imported_tid = prev_row["imported_thread_id"] if prev_row else ""
                    if not norm_msgs and prev_row and int(prev_row["message_count"] or 0) > 0 and not raw.get("force_empty"):
                        msgs_json = prev_row["messages_json"]
                        msg_count = int(prev_row["message_count"])
                    else:
                        msgs_json = json.dumps(norm_msgs, ensure_ascii=False)
                        msg_count = len(norm_msgs)

                    conn.execute(
                        """
                        INSERT INTO pc_sessions (
                            id, host_id, host_label, engine, native_session_id, title,
                            workspace_dir, model, message_count, last_preview,
                            messages_json, imported_thread_id, source_updated_at, synced_at
                        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                        ON CONFLICT(id) DO UPDATE SET
                            host_label = excluded.host_label,
                            title = excluded.title,
                            workspace_dir = CASE WHEN excluded.workspace_dir != '' THEN excluded.workspace_dir ELSE pc_sessions.workspace_dir END,
                            model = CASE WHEN excluded.model != '' THEN excluded.model ELSE pc_sessions.model END,
                            message_count = excluded.message_count,
                            last_preview = CASE WHEN excluded.last_preview != '' THEN excluded.last_preview ELSE pc_sessions.last_preview END,
                            messages_json = excluded.messages_json,
                            source_updated_at = excluded.source_updated_at,
                            synced_at = excluded.synced_at
                        """,
                        (
                            sid,
                            hid,
                            hlabel,
                            eng,
                            raw_native,
                            title,
                            ws_dir,
                            model,
                            msg_count,
                            last_prev,
                            msgs_json,
                            imported_tid,
                            src_ts,
                            now,
                        ),
                    )
                    synced_sids.append(sid)
                    upserted += 1

                total_cnt = conn.execute(
                    "SELECT COUNT(*) AS c FROM pc_sessions WHERE host_id = ? AND message_count > 0",
                    (hid,),
                ).fetchone()["c"]
                eff_mode = "B" if str(mode).upper() == "B" else "A"
                exp = float(mode_b_expires_at or 0.0) if eff_mode == "B" else 0.0
                caps_json = json.dumps(capabilities or {}, ensure_ascii=False)
                conn.execute(
                    """
                    INSERT INTO pc_hosts (
                        host_id, host_label, tailscale_ip, mode, mode_b_expires_at,
                        capabilities_json, session_count, last_sync_at, last_seen_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                    ON CONFLICT(host_id) DO UPDATE SET
                        host_label = excluded.host_label,
                        tailscale_ip = CASE WHEN excluded.tailscale_ip != '' THEN excluded.tailscale_ip ELSE pc_hosts.tailscale_ip END,
                        mode = excluded.mode,
                        mode_b_expires_at = excluded.mode_b_expires_at,
                        capabilities_json = CASE WHEN excluded.capabilities_json != '{}' THEN excluded.capabilities_json ELSE pc_hosts.capabilities_json END,
                        session_count = excluded.session_count,
                        last_sync_at = excluded.last_sync_at,
                        last_seen_at = excluded.last_seen_at
                    """,
                    (hid, hlabel, tailscale_ip, eff_mode, exp, caps_json, int(total_cnt), now, now),
                )
            self._db_after_write()
        for sid in synced_sids:
            self._bump_session(sid)

        return {"ok": True, "upserted": upserted, "host": self.get_host(hid)}

    def list_sessions(
        self,
        limit: int = 120,
        engine: str = "",
        host_id: str = "",
        query: str = "",
    ) -> list[dict[str, Any]]:
        lim = max(1, min(int(limit), 300))
        conds: list[str] = ["message_count > 0"]
        vals: list[Any] = []
        if engine.strip():
            conds.append("engine = ?")
            vals.append(engine.strip().lower())
        if host_id.strip():
            conds.append("host_id = ?")
            vals.append(host_id.strip())
        if query.strip():
            q = f"%{query.strip()}%"
            conds.append("(title LIKE ? OR workspace_dir LIKE ? OR last_preview LIKE ?)")
            vals.extend([q, q, q])
        where_sql = f"WHERE {' AND '.join(conds)}" if conds else ""
        vals.append(lim)

        with self.db._lock, self.db._connect() as conn:
            rows = conn.execute(
                f"""
                SELECT id, host_id, host_label, engine, native_session_id, title,
                       workspace_dir, model, message_count, last_preview,
                       imported_thread_id, source_updated_at, synced_at
                FROM pc_sessions
                {where_sql}
                ORDER BY source_updated_at DESC
                LIMIT ?
                """,
                vals,
            ).fetchall()
        out = []
        for r in rows:
            d = dict(r)
            d["running"] = d["id"] in self._active_runs
            out.append(d)
        return out

    def get_session_detail(self, session_id: str) -> dict[str, Any] | None:
        buf = self._active_buffers.get(session_id)
        with self.db._lock, self.db._connect() as conn:
            if buf is not None:
                row = conn.execute(
                    """
                    SELECT id, host_id, host_label, engine, native_session_id, title, workspace_dir,
                           model, message_count, last_preview, imported_thread_id, source_updated_at, synced_at
                    FROM pc_sessions WHERE id = ?
                    """,
                    (session_id,),
                ).fetchone()
            else:
                row = conn.execute("SELECT * FROM pc_sessions WHERE id = ?", (session_id,)).fetchone()
        if not row:
            return None
        d = dict(row)
        if buf is not None:
            msgs = [dict(m) for m in buf["messages"]]
            d["message_count"] = len(msgs)
            if msgs:
                d["last_preview"] = str(msgs[-1].get("content") or "").strip().replace("\n", " ")[:90]
        else:
            try:
                msgs = json.loads(d.pop("messages_json") or "[]")
            except Exception:
                msgs = []
        d.update(self.queue_state(session_id))
        d["running"] = session_id in self._active_runs
        host = self.get_host(d["host_id"])
        return {"session": d, "messages": msgs, "host": host}

    def session_page(self, session_id: str, before: int | None = None) -> dict | None:
        buf = self._active_buffers.get(session_id)
        if buf is not None:
            with self.db._lock, self.db._connect() as conn:
                row = conn.execute(
                    """
                    SELECT id, host_id, host_label, engine, native_session_id, title, workspace_dir,
                           model, message_count, last_preview, imported_thread_id, source_updated_at, synced_at
                    FROM pc_sessions WHERE id = ?
                    """,
                    (session_id,),
                ).fetchone()
            if not row:
                return None
            session = dict(row)
            all_msgs = buf["messages"]
            session["message_count"] = len(all_msgs)
            if all_msgs:
                session["last_preview"] = str(all_msgs[-1].get("content") or "").strip().replace("\n", " ")[:90]
            end = min(before, len(all_msgs)) if before is not None else len(all_msgs)
            start = max(0, end - 16)
            messages = [dict(m) for m in all_msgs[start:end]]
            session.update(self.queue_state(session_id))
            session["running"] = session_id in self._active_runs
            return dict(session=session, messages=messages, host=self.get_host(session["host_id"]),
                        before=start or None)
        with self.db._lock, self.db._connect() as conn:
            # 同一条查询取元数据和切片，确保同步期间游标与正文属于同一个快照。
            row = conn.execute("""
                SELECT id, host_id, host_label, engine, native_session_id, title, workspace_dir,
                       model, message_count, last_preview, imported_thread_id, source_updated_at, synced_at,
                       (SELECT json_group_array(json(value)) FROM json_each(s.messages_json)
                         WHERE key >= max(0,min(s.message_count,coalesce(?,s.message_count))-16)
                           AND key < coalesce(?,s.message_count)) AS chunk
                  FROM pc_sessions s WHERE id = ?
            """, (before, before, session_id)).fetchone()
        if not row:
            return None
        session = dict(row)
        messages = json.loads(session.pop('chunk'))
        session.update(self.queue_state(session_id))
        session['running'] = session_id in self._active_runs
        end = min(before, session['message_count']) if before is not None else session['message_count']
        return dict(session=session, messages=messages, host=self.get_host(session['host_id']),
                    before=max(0, end-16) or None)

    def delete_session(self, session_id: str) -> bool:
        self._active_buffers.pop(session_id, None)
        with self.db._lock:
            self._db_before_write()
            with self.db._connect() as conn:
                cur = conn.execute("DELETE FROM pc_sessions WHERE id = ?", (session_id,))
                deleted = cur.rowcount > 0
            self._db_after_write()
        if deleted:
            self._bump_session(session_id)
        return deleted

    def message_trace(self, session_id: str, message_id: int) -> dict | None:
        with self.db._lock, self.db._connect() as conn:
            row = conn.execute('''SELECT msg.value FROM pc_sessions AS session,
                    json_each(session.messages_json) AS msg
                    WHERE session.id=? AND json_extract(msg.value, '$.id')=? LIMIT 1''',
                               (session_id, message_id)).fetchone()
        if row is None:
            return None
        msg = json.loads(row[0])
        return dict(id=msg['id'], thinking=msg.get('thinking') or '', tool_events=msg.get('tool_events') or [],
                    stage_metrics=msg.get('stage_metrics') or {})

    def count_sessions(self) -> int:
        with self.db._lock, self.db._connect() as conn:
            return conn.execute('SELECT COUNT(*) FROM pc_sessions WHERE message_count > 0').fetchone()[0]

    def get_public_summary(self, include_sessions: bool = False) -> dict[str, Any]:
        return dict(hosts=self.list_hosts(), session_count=self.count_sessions(),
                    sessions=self.list_sessions(limit=80) if include_sessions else [], sessions_deferred=not include_sessions)

    async def takeover_running_session(self, session_id: str, timeout: float = 3.0) -> dict[str, Any]:
        """接管正在运行的本机模式 B 会话：暂停本地队列、尽力停止本机进程并落盘最新进度（不得持 db._lock 调用）。"""
        active = self._active_runs.get(session_id)
        if not active:
            return {"was_running": False, "pc_stopped": False, "stop_warning": "", "assistant_msg_id": None}

        run_id = active["run_id"]
        hid = active["host_id"]
        asst_id = active["assistant_msg_id"]
        started_at = active["started_at"]
        active["stopping"] = True

        # 先暂停本机待发队列，避免停止后自动派发下一条本地任务
        if self._queues.get(session_id):
            self._paused.add(session_id)
            disp = self._dispatch.pop(session_id, None)
            if disp and not disp.done():
                disp.cancel()
            self._queue_changed(session_id)

        pc_stopped = False
        stop_warning = ""
        try:
            reply = await self.send_agent_rpc(
                hid,
                {"type": "rpc_stop_turn", "session_id": session_id, "run_id": run_id},
                timeout=timeout,
            )
            if reply.get("ok"):
                pc_stopped = True
            else:
                stop_warning = "本机未确认停止，已直接转至云端继续"
        except Exception:
            stop_warning = "本机未确认停止，已直接转至云端继续"

        # 无论本机是否返回停止确认，均立即摘除运行态并落盘当前最新缓冲，确保迟到事件不再反写
        current = self._active_runs.get(session_id)
        if current and current.get("run_id") == run_id:
            self._active_runs.pop(session_id, None)
            buf = self._active_buffers.pop(session_id, None)
            msgs = buf["messages"] if buf is not None else None
            if msgs is None:
                detail = self.get_session_detail(session_id)
                msgs = detail["messages"] if detail else None
            if msgs is not None:
                dur_ms = int((time.time() - started_at) * 1000)
                for m in reversed(msgs):
                    if m.get("id") == asst_id:
                        if m.get("status") == "streaming":
                            m["status"] = "cancelled"
                        m["duration_ms"] = int(m.get("duration_ms") or dur_ms)
                        break
                self._save_session_messages(session_id, msgs, time.time())
            self._broadcast_session(
                session_id,
                {
                    "type": "turn_done",
                    "session_id": session_id,
                    "ok": False,
                    "status": "cancelled",
                    "error_text": "",
                },
            )

        return {
            "was_running": True,
            "pc_stopped": pc_stopped,
            "stop_warning": stop_warning,
            "assistant_msg_id": asst_id,
        }

    async def handoff_to_cloud_thread(
        self,
        session_id: str,
        user_text: str = "",
        engine: str = "",
        model: str = "",
        effort: str = "",
        exit_id: str = "auto",
        permission_mode: str = "auto",
        workspace_dir: str | None = None,
        *,
        resume_pending: bool = False,
        takeover_info: dict[str, Any] | None = None,
        start_turn: bool = True,
    ) -> dict[str, Any]:
        detail = self.get_session_detail(session_id)
        if not detail:
            raise ValueError("本机会话不存在")
        sess = detail["session"]
        msgs = detail["messages"]

        takeover = takeover_info or {}
        was_running = bool(takeover.get("was_running"))
        clean_text = (user_text or "").strip()
        want_auto_resume = (not clean_text) and (resume_pending or was_running)

        target_engine = (engine or sess.get("engine") or "agy").strip()
        target_ws = (workspace_dir or DEFAULT_WORKSPACES[0]["path"]).strip()
        if target_ws.startswith(("C:", "c:", "D:", "d:", "E:", "e:", "\\\\")) or not target_ws.startswith("/"):
            target_ws = DEFAULT_WORKSPACES[0]["path"]

        t_title = f"[PC接力] {sess['title']}"[:80]
        thread = self.db.create_thread(
            title=t_title,
            workspace_dir=target_ws,
            preferred_engine=target_engine,
            preferred_model=model,
            preferred_effort=effort,
            preferred_exit=exit_id,
            permission_mode=permission_mode,
        )
        tid = thread["id"]

        # 剥离末尾纯空占位助手消息（无正文、无工具轨迹、无报错），避免在云端留下空白卡片
        raw_slice = [dict(m) for m in msgs[-40:]]
        stripped_empty_assistant = False
        while raw_slice:
            tail = raw_slice[-1]
            tail_role = "user" if tail.get("role") == "user" else "assistant"
            if tail_role != "assistant":
                break
            has_body = bool((tail.get("content") or "").strip())
            has_tools = bool(tail.get("tool_events"))
            has_err = bool((tail.get("error_text") or "").strip())
            tail_status = str(tail.get("status") or "done")
            if (not has_body and not has_tools and not has_err) and (
                was_running or want_auto_resume or tail_status in ("streaming", "cancelled", "interrupted")
            ):
                raw_slice.pop()
                stripped_empty_assistant = True
                continue
            break

        written_msgs: list[dict[str, Any]] = []
        for m in raw_slice:
            role = "user" if m.get("role") == "user" else "assistant"
            raw_status = str(m.get("status") or "done")
            if role == "user":
                msg_status = "done"
            elif raw_status == "streaming":
                msg_status = "cancelled" if was_running else "interrupted"
            elif raw_status in ("cancelled", "interrupted", "error"):
                msg_status = raw_status
            else:
                msg_status = "done"
            added = self.db.add_message(
                thread_id=tid,
                role=role,
                content=str(m.get("content") or ""),
                engine=str(m.get("engine") or sess["engine"]) if role == "assistant" else "",
                model=str(m.get("model") or ""),
                exit_id="pc_imported",
                exit_ip=f"PC ({sess['host_id']})",
                status=msg_status,
            )
            upd: dict[str, Any] = {}
            if role == "assistant":
                if m.get("thinking"):
                    upd["thinking"] = str(m.get("thinking") or "")
                if isinstance(m.get("tool_events"), list) and m.get("tool_events"):
                    upd["tool_events"] = m["tool_events"]
                if m.get("error_text"):
                    upd["error_text"] = str(m.get("error_text") or "")
            if upd:
                self.db.update_message(added["id"], **upd)
                added.update(upd)
            written_msgs.append(added)

        with self.db._lock:
            self._db_before_write()
            with self.db._connect() as conn:
                conn.execute(
                    "UPDATE pc_sessions SET imported_thread_id = ? WHERE id = ?",
                    (tid, session_id),
                )
            self._db_after_write()
        self._bump_session(session_id)

        resume_plan: dict[str, Any] | None = None
        handoff_action = "imported"
        if clean_text:
            handoff_action = "took_over_running" if was_running else "sent"
        elif want_auto_resume and written_msgs:
            last_msg = written_msgs[-1]
            has_any_user = any(item["role"] == "user" and (item.get("content") or "").strip() for item in written_msgs)
            if last_msg["role"] == "user" and (last_msg.get("content") or "").strip():
                resume_plan = {
                    "mode": "reuse_user",
                    "user_msg": last_msg,
                    "text": str(last_msg.get("content") or "").strip(),
                }
                handoff_action = "took_over_running" if was_running else "resumed_pending"
            elif last_msg["role"] == "assistant" and has_any_user and (
                was_running
                or stripped_empty_assistant
                or last_msg.get("status") in ("cancelled", "interrupted")
                or (not (last_msg.get("content") or "").strip() and bool(last_msg.get("tool_events")))
            ):
                resume_plan = {
                    "mode": "continue_prompt",
                    "text": "已从本机转至云端接力，请结合以上前序对话与已完成进展，直接继续完成用户的上一条未完任务。",
                }
                handoff_action = "took_over_running" if was_running else "resumed_pending"

        started = None
        if start_turn and self.runner is not None:
            if clean_text:
                started = await self.runner.start_turn(
                    thread_id=tid,
                    user_text=clean_text,
                    engine=target_engine,
                    model=model,
                    effort=effort,
                    exit_choice=exit_id,
                    permission_mode=permission_mode,
                    workspace_dir=target_ws,
                )
            elif resume_plan:
                started = await self.runner.start_turn(
                    thread_id=tid,
                    user_text=resume_plan["text"],
                    engine=target_engine,
                    model=model,
                    effort=effort,
                    exit_choice=exit_id,
                    permission_mode=permission_mode,
                    workspace_dir=target_ws,
                    reuse_user=resume_plan.get("user_msg") if resume_plan["mode"] == "reuse_user" else None,
                )

        return {
            "ok": True,
            "thread": self.db.get_thread(tid),
            "messages": self.db.list_messages(tid),
            "started": started,
            "handoff_action": handoff_action,
            "handoff_handled_takeover": True,
            "was_running": was_running,
            "pc_stopped": bool(takeover.get("pc_stopped")),
            "stop_warning": str(takeover.get("stop_warning") or ""),
            "_resume_plan": resume_plan,
        }

    def subscribe_session(self, session_id: str) -> asyncio.Queue[dict[str, Any]]:
        q: asyncio.Queue[dict[str, Any]] = asyncio.Queue(maxsize=256)
        self._session_subs.setdefault(session_id, set()).add(q)
        return q

    def unsubscribe_session(self, session_id: str, q: asyncio.Queue[dict[str, Any]]) -> None:
        subs = self._session_subs.get(session_id)
        if subs:
            subs.discard(q)
            if not subs:
                self._session_subs.pop(session_id, None)

    def _broadcast_session(self, session_id: str, event: dict[str, Any]) -> None:
        etype = event.get("type")
        if etype != "turn_update":
            self._bump_session(session_id)
        subs = self._session_subs.get(session_id)
        if not subs:
            return
        wire = WireEvent(event)
        droppable = etype == "turn_update"
        for q in list(subs):
            enqueue_ws_event(q, wire, droppable=droppable)

    async def send_agent_rpc(
        self,
        host_id: str,
        payload: dict[str, Any],
        timeout: float = 7.0,
    ) -> dict[str, Any]:
        ws = self._ws_by_host.get(host_id)
        if not ws:
            raise RuntimeError("本机守护当前未连接（电脑可能休眠或离线），请使用「云端接力 (A)」模式继续对话。")
        req_id = f"rpc_{uuid.uuid4().hex[:12]}"
        loop = asyncio.get_running_loop()
        fut: asyncio.Future[dict[str, Any]] = loop.create_future()
        self._pending_rpcs[req_id] = fut
        try:
            await ws.send_json({**payload, "req_id": req_id})
            return await asyncio.wait_for(fut, timeout=timeout)
        except asyncio.TimeoutError as te:
            raise RuntimeError("等待本机守护响应超时") from te
        finally:
            self._pending_rpcs.pop(req_id, None)

    async def unlock_mode_b(self, host_id: str, pin: str, ttl_minutes: int = 60) -> dict[str, Any]:
        ttl = max(5, min(int(ttl_minutes or 60), 480))
        reply = await self.send_agent_rpc(
            host_id,
            {"type": "rpc_unlock_b", "pin": str(pin or ""), "ttl_minutes": ttl},
            timeout=7.0,
        )
        if not reply.get("ok"):
            raise PermissionError(str(reply.get("error") or "本机 PIN 校验未通过"))
        host = self.record_heartbeat(
            host_id=host_id,
            mode=str(reply.get("mode") or "B"),
            mode_b_expires_at=float(reply.get("mode_b_expires_at") or 0.0),
            capabilities=reply.get("capabilities") if isinstance(reply.get("capabilities"), dict) else None,
        )
        return {"ok": True, "host": host}

    async def trigger_sync_now(self, host_id: str = "") -> dict[str, Any]:
        hid = (host_id or "").strip()
        if not hid:
            hosts = self.list_hosts()
            if hosts:
                hid = hosts[0]["host_id"]
        if not hid or hid not in self._ws_by_host:
            return {
                "ok": True,
                "online": False,
                "synced": 0,
                "detail": "本机当前离线或休眠，已加载最近归档缓存",
                "hosts": self.list_hosts(),
                "sessions": self.list_sessions(limit=150),
            }
        try:
            reply = await self.send_agent_rpc(hid, {"type": "rpc_sync_now"}, timeout=18.0)
            synced = int(reply.get("synced") or 0)
            return {
                "ok": True,
                "online": True,
                "synced": synced,
                "detail": f"已拉取更新 {synced} 条本机会话" if synced > 0 else "本机会话已是最新",
                "hosts": self.list_hosts(),
                "sessions": self.list_sessions(limit=150),
            }
        except Exception as exc:
            return {
                "ok": False,
                "online": hid in self._ws_by_host,
                "synced": 0,
                "detail": str(exc),
                "hosts": self.list_hosts(),
                "sessions": self.list_sessions(limit=150),
            }

    async def lock_mode_a(self, host_id: str) -> dict[str, Any]:
        ws = self._ws_by_host.get(host_id)
        if ws:
            try:
                await self.send_agent_rpc(host_id, {"type": "rpc_lock_a"}, timeout=5.0)
            except Exception:
                pass
        host = self.record_heartbeat(host_id=host_id, mode="A", mode_b_expires_at=0.0)
        return {"ok": True, "host": host}

    def active_session_ids(self):
        return set(self._active_runs) | {sid for sid, items in self._queues.items() if items}

    async def close_idle_agent_sockets(self) -> int:
        """蓝绿排空且无运行/排队本机会话时，主动断开旧槽 /ws/pc-agent 促使其重连新主槽。"""
        if self.active_session_ids() or not self._ws_by_host:
            return 0
        now = time.time()
        closed = 0
        for hid, ws in list(self._ws_by_host.items()):
            if self._ws_by_host.get(hid) is ws:
                self._ws_by_host.pop(hid, None)
            try:
                with self.db._lock:
                    self._db_before_write()
                    with self.db._connect() as conn:
                        conn.execute("UPDATE pc_hosts SET last_seen_at = ? WHERE host_id = ?", (now, hid))
            except Exception:
                pass
            try:
                await ws.close(code=1012, reason="Slot draining")
                closed += 1
            except Exception:
                pass
        return closed

    def queue_state(self, sid):
        return dict(queued_turns=list(self._queues.get(sid, [])), queue_paused=sid in self._paused,
                    supports_steer=False, supports_interrupt=False, running_input_mode=None,
                    active_turn_id=(self._active_runs.get(sid) or {}).get('run_id'))

    def _queue_changed(self, sid):
        self._broadcast_session(sid, dict(type='queue_updated', **self.queue_state(sid)))

    async def send_pc_turn(self, session_id, mode, **options):
        if mode not in ('start', 'queue'):
            raise RuntimeError('当前引擎不支持同轮追加，将排队发送；请选择排队')
        if mode == 'start' or (session_id not in self._active_runs and not self._queues.get(session_id)):
            return await self.start_pc_exec_turn(session_id, **options)
        items = self._queues.setdefault(session_id, [])
        if len(items) >= 10:
            raise RuntimeError('待发队列已满（最多 10 条）')
        items.append(dict(id=uuid.uuid4().hex, text=options.pop('user_text'), **options))
        self._queue_changed(session_id)
        return dict(queued=True, **self.queue_state(session_id))

    def remove_pc_item(self, sid, key=None):
        items = self._queues.get(sid, [])
        if key is not None and not any(i['id'] == key for i in items):
            raise ValueError('待发消息不存在或已开始')
        items[:] = [i for i in items if key is not None and i['id'] != key]
        if not items:
            self._queues.pop(sid, None)
            self._paused.discard(sid)
        self._queue_changed(sid)
        return self.queue_state(sid)

    async def start_pc_item(self, sid, key):
        if sid in self._active_runs:
            raise RuntimeError('当前轮尚未结束')
        item = next((i for i in self._queues.get(sid, []) if i['id'] == key), None)
        if not item:
            raise ValueError('待发消息不存在')
        self.remove_pc_item(sid, key)
        self._paused.discard(sid)
        try:
            return await self.start_pc_exec_turn(sid, item['text'], **{k:v for k,v in item.items() if k not in ('text','id')})
        except Exception:
            self._queues.setdefault(sid, []).insert(0, item)
            self._paused.add(sid)
            self._queue_changed(sid)
            raise

    async def _next_pc_item(self, sid):
        try:
            if self._queues.get(sid) and sid not in self._paused and sid not in self._active_runs:
                await self.start_pc_item(sid, self._queues[sid][0]['id'])
        except Exception as exc:
            self._broadcast_session(sid, dict(type='error', message=f'队列启动失败：{exc}'))
        finally:
            if self._dispatch.get(sid) is asyncio.current_task():
                self._dispatch.pop(sid, None)

    async def start_pc_exec_turn(
        self,
        session_id: str,
        user_text: str,
        engine: str = "",
        model: str = "",
        effort: str = "",
        permission_mode: str = "auto",
        workspace_dir: str = "",
    ) -> dict[str, Any]:
        if session_id in self._active_runs:
            raise RuntimeError("该本机会话正在执行中，请等待完成或先点击停止。")
        detail = self.get_session_detail(session_id)
        if not detail:
            raise ValueError("本机会话不存在")
        sess = detail["session"]
        msgs = detail["messages"]
        host = detail["host"]
        if not host or not host.get("ws_connected"):
            raise RuntimeError("本机当前离线或未建立桥接通道，请改用「云端接力 (A)」。")
        if host.get("mode") != "B":
            raise PermissionError("本机当前处于「只读同步 (模式 A)」，请先点击解锁模式 B 后再执行真机操作。")

        eff_engine = (engine or sess.get("engine") or "codex").strip().lower()
        eff_ws = (workspace_dir or sess.get("workspace_dir") or "").strip()
        now = time.time()

        user_msg = {
            "id": len(msgs) + 1,
            "role": "user",
            "engine": "",
            "model": "",
            "content": user_text,
            "thinking": "",
            "tool_events": [],
            "status": "done",
            "exit_ip": f"PC ({sess['host_id']})",
            "created_at": now,
        }
        asst_msg = {
            "id": len(msgs) + 2,
            "role": "assistant",
            "engine": eff_engine,
            "model": model,
            "content": "",
            "thinking": "",
            "tool_events": [],
            "status": "streaming",
            "exit_ip": f"PC ({sess['host_id']})",
            "created_at": now,
        }
        prior_for_handoff = list(msgs[-24:])
        msgs.extend([user_msg, asst_msg])
        self._save_session_messages(session_id, msgs, now)

        run_id = f"pcrun_{uuid.uuid4().hex[:10]}"
        self._paused.discard(session_id)
        self._active_runs[session_id] = {
            "run_id": run_id,
            "host_id": sess["host_id"],
            "assistant_msg_id": asst_msg["id"],
            "started_at": now,
        }
        self._active_buffers[session_id] = {
            "messages": msgs,
            "last_flush": time.monotonic(),
            "dirty": False,
        }
        self._bump_session(session_id)

        try:
            reply = await self.send_agent_rpc(
                sess["host_id"],
                {
                    "type": "rpc_exec_turn",
                    "run_id": run_id,
                    "session_id": session_id,
                    "native_session_id": sess["native_session_id"],
                    "orig_engine": sess["engine"],
                    "engine": eff_engine,
                    "model": model,
                    "effort": effort,
                    "permission_mode": permission_mode,
                    "workspace_dir": eff_ws,
                    "text": user_text,
                    "prior_messages": prior_for_handoff,
                },
                timeout=8.0,
            )
            if not reply.get("ok"):
                raise RuntimeError(str(reply.get("error") or "本机拒绝执行"))
        except Exception as exc:
            self._active_runs.pop(session_id, None)
            self._active_buffers.pop(session_id, None)
            asst_msg["status"] = "error"
            asst_msg["error_text"] = str(exc)
            asst_msg["content"] = f"[本机执行未启动：{exc}]"
            self._save_session_messages(session_id, msgs, time.time())
            self._bump_session(session_id)
            if self._queues.get(session_id):
                self._paused.add(session_id)
                self._queue_changed(session_id)
            raise

        self._broadcast_session(
            session_id,
            {
                "type": "turn_started",
                "session_id": session_id,
                "message_id": asst_msg["id"], "user_message": user_msg, "assistant_message": asst_msg,
                **self.queue_state(session_id),
                "exit_ip": f"PC ({sess['host_id']})",
            },
        )
        updated_detail = self.get_session_detail(session_id) or detail
        return {
            "ok": True,
            "session": updated_detail["session"],
            "user_message": user_msg,
            "assistant_message": asst_msg,
        }

    async def stop_pc_exec_turn(self, session_id: str) -> dict[str, Any]:
        active = self._active_runs.get(session_id)
        if not active:
            return {"ok": True, "stopped": False}
        active["stopping"] = True
        hid = active["host_id"]
        try:
            reply = await self.send_agent_rpc(
                hid,
                {"type": "rpc_stop_turn", "session_id": session_id, "run_id": active["run_id"]},
                timeout=5.0,
            )
            if not reply.get('ok'):
                raise RuntimeError('本机未确认停止')
        except Exception as exc:
            raise RuntimeError('未收到本机停止确认；队列不会自动续发') from exc
        return {"ok": True, "stopped": True}

    def _save_session_messages(self, session_id: str, msgs: list[dict[str, Any]], ts: float) -> None:
        last_prev = ""
        if msgs:
            last_prev = str(msgs[-1].get("content") or "").strip().replace("\n", " ")[:90]
        with self.db._lock:
            self._db_before_write()
            with self.db._connect() as conn:
                conn.execute(
                    """
                    UPDATE pc_sessions
                    SET messages_json = ?, message_count = ?, last_preview = ?, source_updated_at = ?, synced_at = ?
                    WHERE id = ?
                    """,
                    (json.dumps(msgs, ensure_ascii=False), len(msgs), last_prev, ts, ts, session_id),
                )
            self._db_after_write()
        self._bump_session(session_id)

    def _get_or_init_buffer(self, sid: str) -> dict[str, Any] | None:
        buf = self._active_buffers.get(sid)
        if buf is not None:
            return buf
        detail = self.get_session_detail(sid)
        if not detail:
            return None
        buf = {"messages": detail["messages"], "last_flush": time.monotonic(), "dirty": False}
        self._active_buffers[sid] = buf
        return buf

    def _notify_pc_turn_event(
        self,
        sid: str,
        *,
        run_id: str,
        status: str,
        error_text: str = "",
        content: str = "",
        dedup_suffix: str = "",
    ) -> None:
        """安全推送本机会话结果，任何异常都不得阻断桥接与队列续跑。"""
        if self.push_hub is None:
            return
        try:
            detail = self.get_session_detail(sid) or {}
            session = detail.get("session") or {}
            title = str(session.get("title") or "本机 PC 会话")
            body = " ".join(str(error_text or content or "").split())[:160]
            event_type = "error" if error_text or status == "error" else "pc_done"
            dedup_id = f"{run_id}:{dedup_suffix}" if dedup_suffix else run_id
            self.push_hub.notify_task_event(
                event_type=event_type,
                scope="pc",
                target_id=sid,
                title=title,
                body=body,
                status=status,
                dedup_token=f"pc:{sid}:{dedup_id}",
            )
        except Exception:
            logging.exception("本机会话推送异常 (session_id=%s, run_id=%s)", sid, run_id)

    async def handle_agent_ws(self, websocket: WebSocket, tailscale_ip: str, auth_host_id: str = '') -> None:
        await websocket.accept()
        bound_host_id = _clean_id_part(auth_host_id, 64)
        try:
            while True:
                raw = await websocket.receive_text()
                try:
                    msg = json.loads(raw)
                except Exception:
                    continue
                mtype = str(msg.get("type") or "")

                if mtype in ("hello", "heartbeat", "mode_changed"):
                    raw_hid = str(msg.get("host_id") or bound_host_id)
                    hid = _clean_id_part(raw_hid, 64)
                    if not hid:
                        continue
                    # 鉴权已绑定设备时，客户端连声称的设备 ID 也不能改变。
                    if ((auth_host_id and raw_hid != auth_host_id)
                            or (bound_host_id and hid != bound_host_id)):
                        await websocket.close(code=4403, reason='PC device identity mismatch')
                        return
                    if not auth_host_id:
                        bound_legacy = self._bind_legacy_host_id(hid)
                        if bound_legacy and bound_legacy != hid:
                            await websocket.close(code=4403, reason='Legacy PC token is bound to another device')
                            return
                    existing = self._ws_by_host.get(hid)
                    if existing is not None and existing is not websocket and not (
                            auth_host_id and auth_host_id == hid):
                        # 未携带固定设备身份的兼容调用也不得抢占已在线设备。
                        await websocket.close(code=4403, reason='PC device already connected')
                        return
                    bound_host_id = hid
                    self._ws_by_host[hid] = websocket
                    self.record_heartbeat(
                        host_id=hid,
                        host_label=str(msg.get("host_label") or hid),
                        tailscale_ip=(str(msg.get("tailscale_ip") or "") if tailscale_ip in ("127.0.0.1", "::1") else tailscale_ip),
                        mode=str(msg.get("mode") or "A"),
                        mode_b_expires_at=float(msg.get("mode_b_expires_at") or 0.0),
                        capabilities=msg.get("capabilities") if isinstance(msg.get("capabilities"), dict) else None,
                    )
                    if mtype == "hello":
                        await websocket.send_json({"type": "hello_ack", "ts": time.time()})

                elif mtype == "rpc_reply":
                    req_id = str(msg.get("req_id") or "")
                    fut = self._pending_rpcs.get(req_id)
                    if fut and not fut.done():
                        fut.set_result(msg)

                elif mtype == "pc_turn_update":
                    sid = str(msg.get("session_id") or "")
                    active = self._active_runs.get(sid)
                    if not active or active['host_id'] != bound_host_id or msg.get('run_id', active['run_id']) != active['run_id']:
                        continue
                    buf = self._get_or_init_buffer(sid)
                    if buf is not None:
                        msgs = buf["messages"]
                        target_id = active["assistant_msg_id"]
                        for m in reversed(msgs):
                            if m.get("id") == target_id:
                                m["content"] = str(msg.get("content") or m.get("content") or "")
                                m["thinking"] = str(msg.get("thinking") or m.get("thinking") or "")
                                if isinstance(msg.get("tool_events"), list):
                                    m["tool_events"] = msg["tool_events"]
                                m["status"] = "streaming"
                                break
                        buf["dirty"] = True
                        now_m = time.monotonic()
                        if now_m - buf["last_flush"] >= PC_STREAM_FLUSH_INTERVAL_SEC:
                            self._save_session_messages(sid, msgs, time.time())
                            buf["last_flush"] = now_m
                            buf["dirty"] = False
                    self._broadcast_session(
                        sid,
                        {
                            "type": "turn_update",
                            "session_id": sid,
                            "message_id": active["assistant_msg_id"],
                            "content": str(msg.get("content") or ""),
                            "thinking": str(msg.get("thinking") or ""),
                            "tool_events": msg.get("tool_events") or [],
                            "exit_ip": f"PC ({bound_host_id})",
                        },
                    )

                elif mtype == "pc_turn_done":
                    sid = str(msg.get("session_id") or "")
                    active = self._active_runs.get(sid)
                    if not active or active['host_id'] != bound_host_id or msg.get('run_id', active['run_id']) != active['run_id']:
                        continue
                    self._active_runs.pop(sid)
                    buf = self._active_buffers.pop(sid, None)
                    msgs = buf["messages"] if buf is not None else None
                    if msgs is None:
                        detail = self.get_session_detail(sid)
                        msgs = detail["messages"] if detail else None
                    if msgs is not None and active:
                        target_id = active["assistant_msg_id"]
                        err_txt = str(msg.get("error_text") or "")
                        final_status = "error" if err_txt else "done"
                        notify_content = ""
                        dur_ms = int((time.time() - active["started_at"]) * 1000)
                        for m in reversed(msgs):
                            if m.get("id") == target_id:
                                if msg.get("content") is not None:
                                    m["content"] = str(msg.get("content") or "")
                                notify_content = str(m.get("content") or "")
                                if msg.get("thinking") is not None:
                                    m["thinking"] = str(msg.get("thinking") or "")
                                if isinstance(msg.get("tool_events"), list):
                                    m["tool_events"] = msg["tool_events"]
                                err_txt = str(msg.get("error_text") or "")
                                m["status"] = "cancelled" if active.get("stopping") else "error" if err_txt else "done"
                                final_status = m["status"]
                                m["error_text"] = err_txt
                                m["duration_ms"] = int(msg.get("duration_ms") or dur_ms)
                                m["input_tokens"] = int(msg.get("input_tokens") or m.get("input_tokens") or 0)
                                m["output_tokens"] = int(msg.get("output_tokens") or m.get("output_tokens") or 0)
                                break
                        new_native_id = str(msg.get("native_session_id") or "").strip()
                        self._save_session_messages(sid, msgs, time.time())
                        if new_native_id:
                            with self.db._lock:
                                self._db_before_write()
                                with self.db._connect() as conn:
                                    conn.execute(
                                        "UPDATE pc_sessions SET native_session_id = ? WHERE id = ?",
                                        (new_native_id, sid),
                                    )
                                self._db_after_write()
                        if not active.get("stopping"):
                            self._notify_pc_turn_event(
                                sid,
                                run_id=str(active.get("run_id") or ""),
                                status=final_status,
                                error_text=err_txt,
                                content=notify_content,
                            )
                    self._broadcast_session(
                        sid,
                        {
                            "type": "turn_done",
                            "session_id": sid,
                            "ok": not bool(msg.get("error_text")),
                            "error_text": str(msg.get("error_text") or ""),
                        },
                    )
                    if self._queues.get(sid):
                        if active.get('stopping') or msg.get('error_text') or msg.get('ok') is False:
                            self._paused.add(sid)
                            self._queue_changed(sid)
                        else:
                            self._dispatch[sid] = asyncio.create_task(self._next_pc_item(sid))
        except Exception:
            pass
        finally:
            if bound_host_id and self._ws_by_host.get(bound_host_id) is websocket:
                self._ws_by_host.pop(bound_host_id, None)
                try:
                    self.record_heartbeat(host_id=bound_host_id, mode="A", mode_b_expires_at=0.0)
                except Exception:
                    pass
                for sid, rinfo in list(self._active_runs.items()):
                    if rinfo.get("host_id") == bound_host_id:
                        self._active_runs.pop(sid, None)
                        buf = self._active_buffers.pop(sid, None)
                        if self._queues.get(sid):
                            self._paused.add(sid)
                            self._queue_changed(sid)
                        msgs = buf["messages"] if buf is not None else None
                        if msgs is None:
                            detail = self.get_session_detail(sid)
                            msgs = detail["messages"] if detail else None
                        if msgs is not None:
                            notify_content = ""
                            for m in reversed(msgs):
                                if m.get("id") == rinfo.get("assistant_msg_id") and m.get("status") == "streaming":
                                    notify_content = str(m.get("content") or "")
                                    m["status"] = "error"
                                    m["error_text"] = "本机桥接连接已断开"
                            self._save_session_messages(sid, msgs, time.time())
                        if not rinfo.get("stopping"):
                            # 连接中断与正常完成使用不同去重标识，手动停止不推送。
                            self._notify_pc_turn_event(
                                sid,
                                run_id=str(rinfo.get("run_id") or ""),
                                status="error",
                                error_text="本机桥接连接已断开",
                                content=notify_content,
                                dedup_suffix="disconnect",
                            )
                        self._broadcast_session(sid, {"type": "turn_done", "session_id": sid, "ok": False})
