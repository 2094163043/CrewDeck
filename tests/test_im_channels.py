"""Offline unit tests for modules.im_channels and modules.im_routes.

The suite uses a temporary HubDatabase and in-process adapter/runner doubles.
No adapter constructed by these tests can open a network connection.
"""
from __future__ import annotations

import asyncio
import json
import os
import time
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from modules import im_channels
from modules.db import HubDatabase
from modules.im_channels import IMChannelManager
from modules.im_protocols import IMProtocolError, InboundIMMessage
from modules.im_routes import _http_error, register_im_routes


WECHAT_SECRET = "wechat-secret-1234567890"
FEISHU_SECRET = "feishu-secret-1234567890"
TELEGRAM_SECRET = "123456:telegram-secret-1234567890"


def run(coro):
    return asyncio.run(coro)


async def wait_until(predicate, timeout=1.4):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return
        await asyncio.sleep(0.02)
    assert predicate(), "condition did not become true before timeout"


class FakeRunner:
    def __init__(self):
        self.running: set[str] = set()
        self.start_calls = []
        self.enqueue_calls = []
        self.stop_calls = []
        self.start_error = None

    def is_running(self, thread_id):
        return thread_id in self.running

    async def start_turn(self, thread_id, text, **kwargs):
        self.start_calls.append((thread_id, text, kwargs))
        if self.start_error:
            raise self.start_error

    async def enqueue_turn(self, thread_id, text, **kwargs):
        self.enqueue_calls.append((thread_id, text, kwargs))

    async def stop_turn(self, thread_id):
        self.stop_calls.append(thread_id)


class FakeTelegramAdapter:
    def __init__(self):
        self.sent = []
        self.actions = []
        self.me_calls = []
        self.me_result = {"id": 42, "username": "offline_bot", "is_bot": True}
        self.me_error = None
        self.updates = ([], 0)
        self.closed = False

    async def send_message(self, *args, **kwargs):
        self.sent.append((args, kwargs))
        return {"message_id": len(self.sent)}

    async def send_chat_action(self, *args, **kwargs):
        self.actions.append((args, kwargs))

    async def get_me(self, *args, **kwargs):
        self.me_calls.append((args, kwargs))
        if self.me_error:
            raise self.me_error
        return dict(self.me_result)

    async def get_updates(self, *args, **kwargs):
        await asyncio.sleep(0.03)
        return self.updates

    async def close(self):
        self.closed = True


class FakeWeChatAdapter:
    def __init__(self):
        self.sent = []
        self.start_calls = []
        self.poll_calls = []
        self.statuses = []
        self.qr_result = {"qrcode": "offline-qr", "qrcode_svg": "<svg/>",
                          "base_url": "https://ilink.example.test"}
        self.send_error = None
        self.updates = ([], "")
        self.closed = False

    async def send_message(self, *args, **kwargs):
        self.sent.append((args, kwargs))
        if self.send_error:
            raise self.send_error
        return {"ret": 0}

    async def start_qr_login(self, **kwargs):
        self.start_calls.append(kwargs)
        return dict(self.qr_result)

    async def poll_qr_status(self, *args, **kwargs):
        self.poll_calls.append((args, kwargs))
        return dict(self.statuses.pop(0)) if self.statuses else {"status": "wait"}

    async def get_updates(self, *args, **kwargs):
        await asyncio.sleep(0.03)
        return self.updates

    async def close(self):
        self.closed = True


class FakeFeishuAdapter:
    def __init__(self):
        self.sent = []
        self.verify_calls = []
        self.verify_result = {"app_name": "Offline Bot", "bot_name": "Offline Bot"}
        self.verify_error = None
        self.closed = False

    async def send_message(self, *args, **kwargs):
        self.sent.append((args, kwargs))
        return {"code": 0}

    async def verify_app(self, *args, **kwargs):
        self.verify_calls.append((args, kwargs))
        if self.verify_error:
            raise self.verify_error
        return dict(self.verify_result)

    async def close(self):
        self.closed = True


class FakeWSRunner:
    def __init__(self, *args, **kwargs):
        self.started = False
        self.stopped = False

    def start(self):
        self.started = True

    async def stop(self):
        self.stopped = True


@pytest.fixture()
def env(tmp_path):
    database = HubDatabase(tmp_path / "im.db")
    managers = []

    def make(*, runner=None, telegram=None, wechat=None, feishu=None, ws_factory=None):
        runner = runner or FakeRunner()
        adapters = {
            "telegram": telegram or FakeTelegramAdapter(),
            "wechat": wechat or FakeWeChatAdapter(),
            "feishu": feishu or FakeFeishuAdapter(),
        }
        manager = IMChannelManager(
            database, runner,
            telegram_adapter=adapters["telegram"],
            wechat_adapter=adapters["wechat"],
            feishu_adapter=adapters["feishu"],
            ws_runner_factory=ws_factory or FakeWSRunner,
        )
        # Avoid account discovery and keep routing deterministic in every test.
        manager.update_config({"defaults": {"engine": "agy"}})
        managers.append(manager)
        return SimpleNamespace(manager=manager, db=database, runner=runner, **adapters)

    yield SimpleNamespace(make=make, db=database, managers=managers)
    database.close()


def inbound(channel="telegram", text="hello", *, message_id="m1", sender="user-1",
            chat="chat-1", context_token="", chat_type="private"):
    return InboundIMMessage(channel, message_id, sender, chat, text,
                            context_token=context_token, chat_type=chat_type)


def allow(manager, channel="telegram", user="user-1"):
    manager.update_config({channel: {"allow_users": [user]}})


def write_server_managed_config(db, channels):
    """Seed fields which update_config deliberately refuses to accept."""
    saved = db.get_setting(im_channels._CONFIG_KEY, {})
    saved = json.loads(json.dumps(saved)) if isinstance(saved, dict) else {}
    target = saved.setdefault("channels", {})
    for name, values in channels.items():
        target.setdefault(name, {}).update(values)
    db.set_setting(im_channels._CONFIG_KEY, saved)
    return saved


def configured_channels(manager, *, enabled=True):
    saved = write_server_managed_config(manager.db, {
        "wechat": {"enabled": enabled, "token": WECHAT_SECRET, "ilink_bot_id": "bot-1",
                   "ilink_user_id": "wx-user", "push_target": "wx-user"},
        "feishu": {"enabled": enabled, "app_id": "cli-test", "app_secret": FEISHU_SECRET,
                   "push_target": "ou-target"},
        "telegram": {"enabled": enabled, "bot_token": TELEGRAM_SECRET,
                     "push_target": "tg-target"},
    })
    manager._config = manager._merge(saved)
    manager._save_config()


def sent_text(channel, call):
    args = call[0]
    return args[3] if channel == "feishu" else args[2]


# ---------------------------------------------------------------------------
# Configuration CRUD and masking
# ---------------------------------------------------------------------------


def test_default_public_config_is_ok_and_has_no_secret_plaintext(env):
    data = env.make().manager.get_public_config()
    assert data["ok"] is True
    assert data["defaults"]["engine"] == "agy"
    assert set(data["channels"]) == {"wechat", "feishu", "telegram"}
    assert data["pairing"]["active"] is False
    for name in data["channels"]:
        assert data["channels"][name]["configured"] is False
        assert data["channels"][name]["runtime"]["inbound_count"] == 0


def test_config_masks_all_three_secrets_and_persists_updates(env):
    write_server_managed_config(env.db, {
        "wechat": {"token": WECHAT_SECRET, "ilink_bot_id": "bot-7", "ilink_user_id": "wx-7"},
        "feishu": {"bot_name": "Stored Bot"},
        "telegram": {"bot_username": "stored_bot"},
    })
    case = env.make()
    public = case.manager.update_config({
        "defaults": {"model": "model-a", "effort": "high", "permission_mode": "plan"},
        "wechat": {"enabled": True, "push_enabled": False, "chat_enabled": False,
                   "base_url": "https://ilink.example.test", "push_target": "wx-7",
                   "allow_users": [" wx-7 ", "wx-7", "wx-8"]},
        "feishu": {"enabled": True, "domain": "lark", "app_id": "cli-7",
                   "app_secret": FEISHU_SECRET, "push_target": "oc-7",
                   "push_target_type": "chat_id", "allow_users": ["ou-7"]},
        "telegram": {"enabled": True, "bot_token": TELEGRAM_SECRET,
                     "proxy_url": "http://proxy.example.test:8080",
                     "push_target": "tg-7", "allow_users": ["tg-7"]},
    })
    encoded = json.dumps(public, ensure_ascii=False)
    for secret in (WECHAT_SECRET, FEISHU_SECRET, TELEGRAM_SECRET):
        assert secret not in encoded
    assert public["channels"]["wechat"]["token_masked"] == "wech***7890"
    assert public["channels"]["feishu"]["app_secret_masked"] == "feis***7890"
    assert public["channels"]["telegram"]["bot_token_masked"] == "1234***7890"
    assert public["channels"]["wechat"]["allow_users"] == ["wx-7", "wx-8"]
    assert public["channels"]["wechat"]["push_enabled"] is False
    assert public["channels"]["feishu"]["push_target_type"] == "chat_id"

    reloaded = env.make().manager.get_public_config()
    assert reloaded["defaults"]["model"] == "model-a"
    assert reloaded["channels"]["feishu"]["app_id"] == "cli-7"
    assert reloaded["channels"]["telegram"]["bot_username"] == "stored_bot"
    stored = env.db.get_setting(im_channels._CONFIG_KEY)
    assert stored["channels"]["wechat"]["token"] == WECHAT_SECRET


def test_empty_secrets_are_retained_and_explicit_clear_flags_remove_them(env):
    case = env.make()
    manager = case.manager
    configured_channels(manager, enabled=False)
    manager._state.update(wechat_context_token="ctx", wechat_context_token_updated_at=123,
                          wechat_context_token_expired=True)
    manager._save_state()

    manager.update_config({
        "wechat": {"token": "   "},
        "feishu": {"app_secret": ""},
        "telegram": {"bot_token": ""},
    })
    cfg = manager._config["channels"]
    assert cfg["wechat"]["token"] == WECHAT_SECRET
    assert cfg["feishu"]["app_secret"] == FEISHU_SECRET
    assert cfg["telegram"]["bot_token"] == TELEGRAM_SECRET

    manager.update_config({"wechat": {"clear_token": True}, "feishu": {"clear_secret": True},
                           "telegram": {"clear_token": True}})
    cfg = manager._config["channels"]
    assert cfg["wechat"]["token"] == ""
    assert cfg["feishu"]["app_secret"] == ""
    assert cfg["telegram"]["bot_token"] == ""
    assert manager._state["wechat_context_token"] == ""
    assert manager._state["wechat_context_token_updated_at"] == 0
    assert manager._state["wechat_context_token_expired"] is False


@pytest.mark.parametrize("payload", [
    None,
    [],
    {"defaults": []},
    {"defaults": {"engine": "not-an-engine"}},
    {"defaults": {"permission_mode": "unsafe"}},
    {"defaults": {"workspace_dir": "/not/allowed"}},
    {"default_workspace": "/not/allowed"},
    {"wechat": []},
    {"wechat": {"enabled": "yes"}},
    {"wechat": {"base_url": "http://insecure.example.test"}},
    {"wechat": {"push_target": "bad\nvalue"}},
    {"feishu": {"domain": "other"}},
    {"feishu": {"push_target_type": "email"}},
    {"feishu": {"allow_users": "not-a-list"}},
    {"feishu": {"allow_users": [1]}},
    {"telegram": {"proxy_url": "ftp://proxy.example.test"}},
    {"telegram": {"clear_token": 1}},
])
def test_invalid_config_parameters_raise_value_error(env, payload):
    with pytest.raises(ValueError):
        env.make().manager.update_config(payload)


# ---------------------------------------------------------------------------
# Pairing and whitelist isolation
# ---------------------------------------------------------------------------


def test_generate_pair_code_shape_activity_and_validation(env):
    manager = env.make().manager
    pair = manager.generate_pair_code("feishu", 30)
    assert pair["ok"] is True
    assert len(pair["code"]) == 6
    assert set(pair["code"]) <= set("ABCDEFGHJKLMNPQRSTUVWXYZ23456789")
    assert pair["ttl_sec"] == 30
    assert manager.get_public_config()["pairing"]["active"] is True
    with pytest.raises(ValueError):
        manager.generate_pair_code("email")
    for ttl in (True, 29, 3601, "600"):
        with pytest.raises(ValueError):
            manager.generate_pair_code(ttl_sec=ttl)


def test_wrong_expired_and_channel_mismatched_pair_codes_are_rejected(env):
    case = env.make()
    manager = case.manager
    pair = manager.generate_pair_code("telegram")
    run(manager.handle_inbound_message(inbound(text=f"/pair {pair['code']}x")))
    assert "无效" in case.telegram.sent[-1][0][2]
    assert manager._config["channels"]["telegram"]["allow_users"] == []

    manager._state["pairing"]["expires_at"] = time.time() - 1
    manager._save_state()
    run(manager.handle_inbound_message(inbound(text=f"/pair {pair['code']}", message_id="m2")))
    assert "无效" in case.telegram.sent[-1][0][2]

    manager.generate_pair_code("feishu")
    run(manager.handle_inbound_message(inbound(text="/pair " + manager._state["pairing"]["code"],
                                               message_id="m3")))
    assert "无效" in case.telegram.sent[-1][0][2]
    assert case.runner.start_calls == []


@pytest.mark.parametrize("channel,sender,chat,chat_type,expected,id_type", [
    ("feishu", "ou_private", "oc-private", "private", "ou_private", "open_id"),
    ("feishu", "ou_member", "oc-group", "group", "oc-group", "chat_id"),
    ("telegram", "tg-user", "", "private", "tg-user", None),
    ("wechat", "wx-user", "", "private", "wx-user", None),
])
def test_valid_pair_whitelists_sets_target_and_is_one_time(env, channel, sender, chat,
                                                            chat_type, expected, id_type):
    case = env.make()
    manager = case.manager
    pair = manager.generate_pair_code(channel)
    msg = inbound(channel, f"/pair {pair['code']}", sender=sender, chat=chat, chat_type=chat_type,
                  context_token="pair-context" if channel == "wechat" else "")
    run(manager.handle_inbound_message(msg))
    cfg = manager._config["channels"][channel]
    assert expected in cfg["allow_users"]
    assert cfg["push_target"] == expected
    if id_type:
        assert cfg["push_target_type"] == id_type
    assert manager._state["pairing"]["code"] == ""
    sent = case.manager.adapters[channel].sent
    assert sent and "绑定成功" in sent_text(channel, sent[-1])

    # A second use of the consumed code must not alter the whitelist or call AI.
    run(manager.handle_inbound_message(inbound(
        channel, f"/pair {pair['code']}", sender="other", chat=chat, chat_type=chat_type,
        message_id="second", context_token="pair-context" if channel == "wechat" else "")))
    assert "other" not in cfg["allow_users"]
    assert "无效" in sent_text(channel, case.manager.adapters[channel].sent[-1])
    assert case.runner.start_calls == []


def test_non_whitelisted_messages_are_silent_counted_and_never_start_ai(env):
    case = env.make()
    run(case.manager.handle_inbound_message(inbound(text="hello", sender="intruder", chat="room")))
    runtime = case.manager.get_public_config()["channels"]["telegram"]["runtime"]
    assert runtime["inbound_count"] == 1
    assert runtime["rejected_count"] == 1
    assert case.runner.start_calls == []
    assert case.runner.enqueue_calls == []
    assert case.telegram.sent == []


# ---------------------------------------------------------------------------
# Slash commands and AI conversations
# ---------------------------------------------------------------------------


def test_help_new_status_threads_use_engine_and_stop_commands(env):
    case = env.make()
    manager = case.manager
    allow(manager)

    async def scenario():
        await manager.handle_inbound_message(inbound(text="/help", message_id="help"))
        assert "可用命令" in case.telegram.sent[-1][0][2]
        await manager.handle_inbound_message(inbound(text="/new 命令会话", message_id="new"))
        first = next(t for t in case.db.list_threads() if t["title"] == "命令会话")
        assert "已新建并切换会话" in case.telegram.sent[-1][0][2]
        await manager.handle_inbound_message(inbound(text="/status", message_id="status"))
        assert "引擎：agy" in case.telegram.sent[-1][0][2]
        await manager.handle_inbound_message(inbound(text="/threads", message_id="threads"))
        assert first["id"][:12] in case.telegram.sent[-1][0][2]
        await manager.handle_inbound_message(inbound(text="/use 1", message_id="use"))
        assert "已切换会话" in case.telegram.sent[-1][0][2]
        await manager.handle_inbound_message(inbound(text="/use missing", message_id="use-bad"))
        assert "未找到指定会话" in case.telegram.sent[-1][0][2]
        await manager.handle_inbound_message(inbound(text="/engine codex", message_id="engine"))
        assert manager._config["defaults"]["engine"] == "codex"
        assert "默认引擎：codex" in case.telegram.sent[-1][0][2]
        await manager.handle_inbound_message(inbound(text="/engine invalid", message_id="engine-bad"))
        assert "不支持的引擎" in case.telegram.sent[-1][0][2]
        await manager.handle_inbound_message(inbound(text="/stop", message_id="stop"))
        assert case.runner.stop_calls == [first["id"]]
        assert "已请求停止" in case.telegram.sent[-1][0][2]

    run(scenario())
    assert case.runner.start_calls == []


def test_stop_without_active_thread_and_use_by_full_or_short_id(env):
    case = env.make()
    manager = case.manager
    allow(manager)
    thread = case.db.create_thread(title="existing")

    async def scenario():
        await manager.handle_inbound_message(inbound(text="/stop", message_id="stop-none"))
        assert "当前没有绑定会话" in case.telegram.sent[-1][0][2]
        await manager.handle_inbound_message(inbound(text=f"/use {thread['id']}", message_id="full"))
        assert manager._active_thread(inbound()) == thread["id"]
        manager._state["active_threads"].clear()
        await manager.handle_inbound_message(inbound(text=f"/use {thread['id'][:12]}", message_id="short"))
        assert manager._active_thread(inbound()) == thread["id"]

    run(scenario())
    assert case.runner.stop_calls == []


def test_plain_message_creates_and_reuses_thread_and_callback_sends_reply(env):
    case = env.make()
    manager = case.manager
    allow(manager)

    async def scenario():
        msg = inbound(text="first question", message_id="101")
        await manager.handle_inbound_message(msg)
        assert len(case.runner.start_calls) == 1
        tid, text, kwargs = case.runner.start_calls[0]
        assert text == "first question"
        assert kwargs["suppress_push"] is True
        assert kwargs["engine"] == "agy"
        assert callable(kwargs["on_turn_finished"])
        assert case.db.get_thread(tid)["title"] == "first question"
        assert len(case.telegram.actions) == 1

        await manager.handle_inbound_message(inbound(text="follow up", message_id="102"))
        assert len(case.runner.start_calls) == 2
        assert case.runner.start_calls[1][0] == tid
        callback = case.runner.start_calls[0][2]["on_turn_finished"]
        await callback({"content": "short answer"})
        args, send_kwargs = case.telegram.sent[-1]
        assert args[2] == "short answer"
        assert send_kwargs["reply_to_message_id"] == "101"

    run(scenario())


def test_callback_truncates_long_text_adds_link_and_handles_error_or_empty(env):
    case = env.make()
    manager = case.manager
    allow(manager)

    async def scenario():
        await manager.handle_inbound_message(inbound(text="go", message_id="201"))
        tid, _, kwargs = case.runner.start_calls[0]
        callback = kwargs["on_turn_finished"]
        await callback({"content": "x" * 1300})
        text = case.telegram.sent[-1][0][2]
        assert text.startswith("x" * 1200)
        assert f"/#thread={tid}" in text
        await callback({"error_text": "engine failed"})
        assert case.telegram.sent[-1][0][2] == "engine failed"
        count = len(case.telegram.sent)
        await callback({})
        assert len(case.telegram.sent) == count

    run(scenario())


def test_running_thread_uses_enqueue_and_disabled_chat_never_calls_ai(env):
    case = env.make()
    manager = case.manager
    allow(manager)
    case.runner.running.add(case.db.create_thread(title="running")["id"])
    manager._state["active_threads"]["telegram:chat-1"] = next(iter(case.runner.running))
    manager._save_state()

    async def scenario():
        await manager.handle_inbound_message(inbound(text="queued", message_id="301"))
        assert len(case.runner.enqueue_calls) == 1
        assert case.runner.enqueue_calls[0][1] == "queued"
        assert case.runner.start_calls == []
        assert "加入队列" in case.telegram.sent[-1][0][2]
        manager.update_config({"telegram": {"chat_enabled": False}})
        await manager.handle_inbound_message(inbound(text="ignored", message_id="302"))
        assert len(case.runner.enqueue_calls) == 1
        assert case.runner.start_calls == []

    run(scenario())


def test_nonempty_message_ids_deduplicate_but_empty_ids_do_not_collide(env):
    case = env.make()
    manager = case.manager
    allow(manager)

    async def scenario():
        msg = inbound(text="once", message_id="same")
        await manager.handle_inbound_message(msg)
        await manager.handle_inbound_message(msg)
        assert len(case.runner.start_calls) == 1
        assert manager._state["runtime"]["telegram"]["inbound_count"] == 1
        await manager.handle_inbound_message(inbound(text="empty one", message_id=""))
        await manager.handle_inbound_message(inbound(text="empty two", message_id=""))
        assert len(case.runner.start_calls) == 3
        assert manager._state["runtime"]["telegram"]["inbound_count"] == 3

    run(scenario())


def test_start_turn_failure_is_reported_to_sender(env):
    case = env.make()
    allow(case.manager)
    case.runner.start_error = RuntimeError("offline failure")
    run(case.manager.handle_inbound_message(inbound(text="go", message_id="401")))
    assert "任务启动失败：offline failure" in case.telegram.sent[-1][0][2]


def test_invalid_inbound_channel_raises_and_reply_send_failure_is_contained(env):
    case = env.make()
    with pytest.raises(ValueError):
        run(case.manager.handle_inbound_message(inbound(channel="email")))
    allow(case.manager)
    case.telegram.sent.clear()
    case.telegram.send_message = AsyncMock(side_effect=IMProtocolError("network_error", "down"))

    async def scenario():
        # Force command reply failure: _send propagates, while AI callback failures are logged.
        with pytest.raises(IMProtocolError):
            await case.manager.handle_inbound_message(inbound(text="/help", message_id="501"))
        await case.manager.handle_inbound_message(inbound(text="go", message_id="502"))
        callback = case.runner.start_calls[-1][2]["on_turn_finished"]
        await callback({"content": "cannot deliver"})

    run(scenario())


# ---------------------------------------------------------------------------
# WeChat QR login and context tokens
# ---------------------------------------------------------------------------


def test_wechat_qr_wait_scaned_confirmed_and_logout(env):
    case = env.make()
    manager = case.manager
    case.wechat.statuses = [{"status": "wait"}, {"status": "scaned"}, {
        "status": "confirmed", "bot_token": WECHAT_SECRET,
        "base_url": "https://ilink.example.test", "ilink_bot_id": "bot-9",
        "ilink_user_id": "wx-9",
    }]

    async def scenario():
        started = await manager.start_wechat_qr("https://ilink.example.test")
        assert started["ok"] is True and started["status"] == "wait"
        assert case.wechat.start_calls == [{"base_url": "https://ilink.example.test"}]
        assert (await manager.poll_wechat_qr(started["qr_id"]))["status"] == "wait"
        assert (await manager.poll_wechat_qr(started["qr_id"]))["status"] == "scaned"
        confirmed = await manager.poll_wechat_qr(started["qr_id"])
        assert confirmed["status"] == "confirmed"
        cfg = manager._config["channels"]["wechat"]
        assert cfg["token"] == WECHAT_SECRET
        assert cfg["base_url"] == "https://ilink.example.test"
        assert cfg["ilink_bot_id"] == "bot-9"
        assert cfg["ilink_user_id"] == "wx-9"
        assert "wx-9" in cfg["allow_users"] and cfg["push_target"] == "wx-9"
        assert manager.get_public_config()["channels"]["wechat"]["context_token_expired"] is False
        assert (await manager.poll_wechat_qr(started["qr_id"]))["status"] == "expired"
        logged_out = await manager.logout_wechat()
        public = logged_out["channels"]["wechat"]
        assert public["configured"] is False
        assert public["token_masked"] == ""
        assert public["ilink_bot_id"] == "" and public["ilink_user_id"] == ""
        assert public["context_token_ready"] is False
        assert manager._qr_sessions == {}

    run(scenario())


def test_wechat_qr_expiry_cleanup_and_invalid_base_url(env):
    case = env.make()
    manager = case.manager
    manager._qr_sessions["old"] = {"qrcode": "old", "base_url": "https://ilink.example.test",
                                   "created_at": time.time() - 901}
    run(manager.poll_wechat_qr("old"))
    assert "old" not in manager._qr_sessions
    with pytest.raises(ValueError):
        run(manager.start_wechat_qr("http://insecure.example.test"))


def test_inbound_wechat_refreshes_context_even_when_user_is_rejected(env):
    case = env.make()
    manager = case.manager
    manager._state.update(wechat_context_token="old", wechat_context_token_expired=True)
    manager._save_state()
    run(manager.handle_inbound_message(inbound("wechat", "refresh", sender="outsider", chat="",
                                               context_token="fresh-context")))
    assert manager._state["wechat_context_token"] == "fresh-context"
    assert manager._state["wechat_context_token_expired"] is False
    assert manager._state["runtime"]["wechat"]["rejected_count"] == 1
    assert manager.get_public_config()["channels"]["wechat"]["context_token_ready"] is True


def test_context_token_expiry_does_not_block_feishu_or_telegram_push(env):
    case = env.make()
    manager = case.manager
    configured_channels(manager)
    manager._state.update(wechat_context_token="expired-context",
                          wechat_context_token_expired=True)
    manager._save_state()
    case.wechat.send_error = IMProtocolError("context_token_expired", "context token expired")
    results = run(manager.deliver_push_event({"title": "T", "body": "B", "scope": "cloud",
                                              "thread_id": "thread/1"}))
    by_channel = {item["channel"]: item for item in results}
    assert by_channel["wechat"]["ok"] is False
    assert "context token expired" in by_channel["wechat"]["error"]
    assert by_channel["feishu"]["ok"] is True
    assert by_channel["telegram"]["ok"] is True
    assert len(case.feishu.sent) == 1 and len(case.telegram.sent) == 1
    assert manager._state["wechat_context_token_expired"] is True


def test_adapter_context_expiry_marks_state_and_invalid_filter_raises(env):
    case = env.make()
    manager = case.manager
    configured_channels(manager)
    manager._state["wechat_context_token"] = "ctx"
    case.wechat.send_error = IMProtocolError("context_token_expired", "expired")
    results = run(manager.deliver_push_event({"title": "T"}, channel_filter="wechat"))
    assert results == [{"channel": "wechat", "ok": False, "error": "expired"}]
    assert manager._state["wechat_context_token_expired"] is True
    with pytest.raises(ValueError):
        run(manager.deliver_push_event({}, channel_filter="email"))


# ---------------------------------------------------------------------------
# Credential verification and test delivery
# ---------------------------------------------------------------------------


def test_verify_feishu_temporary_secret_does_not_pollute_persisted_bot_name(env):
    write_server_managed_config(env.db, {"feishu": {"bot_name": "Persisted"}})
    case = env.make()
    manager = case.manager
    manager.update_config({"feishu": {"app_id": "stored-app", "app_secret": FEISHU_SECRET}})
    case.feishu.verify_result = {"app_name": "Temporary Bot"}

    async def scenario():
        temporary = await manager.verify_channel({"channel": "feishu", "app_id": "temp-app",
                                                   "app_secret": "temp-secret"})
        assert temporary["ok"] is True and temporary["bot_name"] == "Temporary Bot"
        assert manager._config["channels"]["feishu"]["app_id"] == "stored-app"
        assert manager._config["channels"]["feishu"]["app_secret"] == FEISHU_SECRET
        assert manager._config["channels"]["feishu"]["bot_name"] == "Persisted"
        case.feishu.verify_result = {"app_name": "Official Bot"}
        stored = await manager.verify_channel({"channel": "feishu"})
        assert stored["bot_name"] == "Official Bot"
        assert manager._config["channels"]["feishu"]["bot_name"] == "Official Bot"

    run(scenario())
    assert case.feishu.verify_calls[0] == (("temp-app", "temp-secret"), {"domain": "feishu"})
    assert case.feishu.verify_calls[1] == (("stored-app", FEISHU_SECRET), {"domain": "feishu"})


def test_verify_telegram_temporary_token_does_not_pollute_persisted_username(env):
    write_server_managed_config(env.db, {"telegram": {"bot_username": "persisted"}})
    case = env.make()
    manager = case.manager
    manager.update_config({"telegram": {"bot_token": TELEGRAM_SECRET}})
    case.telegram.me_result = {"username": "temporary_bot"}

    async def scenario():
        temporary = await manager.verify_channel({"channel": "telegram", "bot_token": "temp-token"})
        assert temporary["bot_username"] == "temporary_bot"
        assert manager._config["channels"]["telegram"]["bot_token"] == TELEGRAM_SECRET
        assert manager._config["channels"]["telegram"]["bot_username"] == "persisted"
        case.telegram.me_result = {"username": "official_bot"}
        await manager.verify_channel({"channel": "telegram"})
        assert manager._config["channels"]["telegram"]["bot_username"] == "official_bot"

    run(scenario())
    assert case.telegram.me_calls[0] == (("temp-token",), {"proxy_url": ""})


def test_verify_rejects_unsupported_channel_and_propagates_protocol_errors(env):
    case = env.make()
    with pytest.raises(ValueError):
        run(case.manager.verify_channel({"channel": "wechat"}))
    with pytest.raises(ValueError):
        run(case.manager.verify_channel([]))
    case.feishu.verify_error = IMProtocolError("auth_error", "bad credentials")
    with pytest.raises(IMProtocolError) as exc:
        run(case.manager.verify_channel({"channel": "feishu", "app_id": "a", "app_secret": "s"}))
    assert exc.value.code == "auth_error"


def test_send_test_single_disabled_configured_channel_and_all_enabled_only(env):
    case = env.make()
    manager = case.manager
    configured_channels(manager, enabled=False)
    single = run(manager.send_test("telegram"))
    assert single["ok"] is True
    assert [r["channel"] for r in single["results"]] == ["telegram"]
    assert len(case.telegram.sent) == 1
    assert case.feishu.sent == [] and case.wechat.sent == []

    manager.update_config({"feishu": {"enabled": True}})
    all_result = run(manager.send_test("all"))
    assert [r["channel"] for r in all_result["results"]] == ["feishu"]
    assert len(case.feishu.sent) == 1 and len(case.telegram.sent) == 1


def test_send_test_unconfigured_and_push_disabled_return_failure(env):
    manager = env.make().manager
    result = run(manager.send_test("telegram"))
    assert result["ok"] is False
    assert result["results"][0]["channel"] == "telegram"
    manager.update_config({"telegram": {"bot_token": TELEGRAM_SECRET, "push_target": "target",
                                        "push_enabled": False}})
    # An explicit single-channel test intentionally bypasses enablement, including
    # push_enabled; the all-channel path still requires normal push readiness.
    assert run(manager.send_test("telegram"))["ok"] is True
    assert run(manager.send_test("all"))["ok"] is False


def test_has_enabled_push_channel_requires_every_readiness_condition(env):
    manager = env.make().manager
    assert manager.has_enabled_push_channel() is False
    manager.update_config({"telegram": {"enabled": True, "bot_token": TELEGRAM_SECRET}})
    assert manager.has_enabled_push_channel() is False
    manager.update_config({"telegram": {"push_target": "target"}})
    assert manager.has_enabled_push_channel() is True
    manager.update_config({"telegram": {"push_enabled": False}})
    assert manager.has_enabled_push_channel() is False


# ---------------------------------------------------------------------------
# Blue/green single-leader lease
# ---------------------------------------------------------------------------


def test_live_external_lease_blocks_worker_then_release_allows_takeover(env, monkeypatch):
    monkeypatch.setattr(im_channels, "HUB_INSTANCE_ID", "test-live-lease")
    case = env.make()
    manager = case.manager
    manager.update_config({"telegram": {"enabled": True, "bot_token": TELEGRAM_SECRET}})
    env.db.set_setting(im_channels._LEASE_KEY, {
        "instance_id": "external", "pid": os.getpid(), "slot": "blue",
        "acquired_at": time.time(), "expires_at": time.time() + 60,
    })

    async def scenario():
        manager.start()
        await asyncio.sleep(0.12)
        assert manager._leader is False
        assert manager._workers == {}
        env.db.set_setting(im_channels._LEASE_KEY, {})
        await wait_until(lambda: manager._leader and "telegram" in manager._workers, timeout=1.2)
        lease = env.db.get_setting(im_channels._LEASE_KEY)
        assert lease["instance_id"] == "test-live-lease"
        assert lease["pid"] == os.getpid()
        await manager.stop()
        assert manager._leader is False
        assert manager._supervisor is None
        assert env.db.get_setting(im_channels._LEASE_KEY) == {}

    run(scenario())


def test_dead_pid_lease_is_reclaimed_immediately_and_stop_releases(env, monkeypatch):
    monkeypatch.setattr(im_channels, "HUB_INSTANCE_ID", "test-dead-lease")
    manager = env.make().manager
    env.db.set_setting(im_channels._LEASE_KEY, {
        "instance_id": "dead-external", "pid": 99999999, "slot": "green",
        "acquired_at": time.time(), "expires_at": time.time() + 60,
    })
    manager._acquire_or_renew()
    assert manager._leader is True
    lease = env.db.get_setting(im_channels._LEASE_KEY)
    assert lease["instance_id"] == "test-dead-lease"
    assert lease["expires_at"] > time.time()

    async def scenario():
        await manager.stop()
        assert env.db.get_setting(im_channels._LEASE_KEY) == {}

    run(scenario())


# ---------------------------------------------------------------------------
# REST routes
# ---------------------------------------------------------------------------


def make_app(hub):
    app = FastAPI()
    register_im_routes(app, hub)
    return app


def test_all_eight_rest_routes_return_normal_responses_offline(env):
    case = env.make()
    manager = case.manager
    manager.update_config({"telegram": {"enabled": True, "bot_token": TELEGRAM_SECRET,
                                        "push_target": "tg-target"}})
    app = make_app(manager)
    with TestClient(app) as client:
        response = client.get("/api/im/config")
        assert response.status_code == 200 and response.json()["ok"] is True
        response = client.post("/api/im/config", json={"defaults": {"model": "route-model"}})
        assert response.status_code == 200
        assert response.json()["defaults"]["model"] == "route-model"
        response = client.post("/api/im/pair-code", json={"channel": "telegram", "ttl_sec": 60})
        assert response.status_code == 200 and len(response.json()["code"]) == 6
        response = client.post("/api/im/verify", json={"channel": "telegram"})
        assert response.status_code == 200 and response.json()["ok"] is True
        response = client.post("/api/im/test", json={"channel": "all"})
        assert response.status_code == 200 and response.json()["ok"] is True
        response = client.post("/api/im/wechat/qr/start", json={"base_url": "https://ilink.example.test"})
        assert response.status_code == 200 and response.json()["status"] == "wait"
        qr_id = response.json()["qr_id"]
        response = client.get("/api/im/wechat/qr/status", params={"qr_id": qr_id})
        assert response.status_code == 200 and response.json()["status"] == "wait"
        response = client.post("/api/im/wechat/logout")
        assert response.status_code == 200 and response.json()["ok"] is True


class ErrorRouteHub:
    def get_public_config(self):
        raise ValueError("bad config")

    def update_config(self, body):
        raise ValueError("bad config")

    def generate_pair_code(self, **kwargs):
        raise ValueError("bad pair")

    async def verify_channel(self, body):
        raise IMProtocolError("network_error", "upstream down")

    async def send_test(self, **kwargs):
        raise IMProtocolError("invalid_url", "bad url")

    async def start_wechat_qr(self, **kwargs):
        raise IMProtocolError("http_error", "HTTP 500")

    async def poll_wechat_qr(self, qr_id):
        raise ValueError("bad qr id")

    async def logout_wechat(self):
        raise IMProtocolError("auth_error", "not authenticated")


def test_rest_value_errors_map_to_400_and_protocol_errors_to_502():
    app = make_app(ErrorRouteHub())
    with TestClient(app) as client:
        assert client.get("/api/im/config").status_code == 400
        assert client.post("/api/im/config", json={}).status_code == 400
        assert client.post("/api/im/pair-code", json={}).status_code == 400
        assert client.post("/api/im/verify", json={}).status_code == 502
        assert client.post("/api/im/test", json={}).status_code == 400
        assert client.post("/api/im/wechat/qr/start", json={}).status_code == 502
        assert client.get("/api/im/wechat/qr/status", params={"qr_id": "x"}).status_code == 400
        assert client.post("/api/im/wechat/logout").status_code == 502


def test_rest_http_error_helper_maps_protocol_codes_and_unknown_errors():
    for code in ("network_error", "http_error", "api_error", "auth_error",
                 "invalid_response", "session_expired", "conflict"):
        error = _http_error(IMProtocolError(code, "remote"))
        assert error.status_code == 502 and error.detail == "remote"
    error = _http_error(IMProtocolError("invalid_url", "invalid"))
    assert error.status_code == 400 and error.detail == "invalid"
    assert _http_error(ValueError("value")).status_code == 400
    assert _http_error(RuntimeError("unknown")).status_code == 502


@pytest.mark.parametrize("method,path", [
    ("GET", "/api/im/config"),
    ("POST", "/api/im/config"),
    ("POST", "/api/im/pair-code"),
    ("POST", "/api/im/verify"),
    ("POST", "/api/im/test"),
    ("POST", "/api/im/wechat/qr/start"),
    ("GET", "/api/im/wechat/qr/status?qr_id=x"),
    ("POST", "/api/im/wechat/logout"),
])
def test_rest_without_hub_returns_503(method, path):
    with TestClient(make_app(None)) as client:
        response = client.request(method, path, json={} if method == "POST" else None)
        assert response.status_code == 503
        assert response.json()["detail"] == "IM 通道服务尚未配置"


@pytest.mark.parametrize("path", [
    "/api/im/config",
    "/api/im/pair-code",
    "/api/im/verify",
    "/api/im/test",
    "/api/im/wechat/qr/start",
])
def test_rest_rejects_malformed_json_and_non_object_json(path):
    with TestClient(make_app(ErrorRouteHub())) as client:
        malformed = client.post(path, content="{", headers={"content-type": "application/json"})
        assert malformed.status_code == 400
        assert malformed.json()["detail"] == "请求体必须是有效 JSON"
        non_object = client.post(path, json=[])
        assert non_object.status_code == 400
        assert non_object.json()["detail"] == "请求体必须是 JSON 对象"
