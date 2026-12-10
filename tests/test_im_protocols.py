"""Offline contract tests for modules.im_protocols.

Every adapter test uses httpx.MockTransport; the WebSocket test replaces the
lark_oapi client with an in-process fake.  No test can make a network request.
"""
from __future__ import annotations

import asyncio
import base64
import json
import threading
import time
from urllib.parse import urlsplit

import httpx
import pytest

from modules import im_protocols
from modules.im_protocols import (
    FeishuAdapter,
    FeishuWSRunner,
    IMProtocolError,
    InboundIMMessage,
    TelegramAdapter,
    WeChatILinkAdapter,
    chunk_text,
    make_qr_svg_data_uri,
    mask_secret,
    validate_http_url,
)


class MockHTTP:
    """Record requests and return queued responses without touching the network."""

    def __init__(self, *responses):
        self.responses = list(responses)
        self.requests: list[httpx.Request] = []

    def handler(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        assert self.responses, f"Unexpected request: {request.method} {request.url}"
        response = self.responses.pop(0)
        if isinstance(response, httpx.Response):
            return response
        status, body = response
        return httpx.Response(status, json=body)

    def factory(self, **kwargs):
        # Deliberately ignore proxy/timeout options: MockTransport is the only peer.
        return httpx.AsyncClient(transport=httpx.MockTransport(self.handler), **kwargs)

    @property
    def sent(self):
        return len(self.requests)


def response(body: dict, status: int = 200) -> tuple[int, dict]:
    return status, body


def ok(result=None, **extra) -> dict:
    return {"ok": True, "result": {} if result is None else result, **extra}


def run(coro):
    return asyncio.run(coro)


# ---------------------------------------------------------------------------
# Utility functions
# ---------------------------------------------------------------------------

def test_chunk_text_prefers_paragraphs_and_newlines():
    assert chunk_text("第一段\n继续\n\n第二段", limit=20) == ["第一段\n继续", "第二段"]
    assert chunk_text("abc\ndefghij", limit=8) == ["abc", "defghij"]


def test_chunk_text_hard_splits_an_overlong_line():
    text = "x" * 25
    chunks = chunk_text(text, limit=10)
    assert chunks == ["x" * 10, "x" * 10, "x" * 5]
    assert "".join(chunks) == text


@pytest.mark.parametrize("text", ["", "   ", "\n\n\t"])
def test_chunk_text_empty_or_whitespace_returns_empty_list(text):
    assert chunk_text(text) == []


@pytest.mark.parametrize("limit", [0, -1, -3500])
def test_chunk_text_rejects_non_positive_limit(limit):
    with pytest.raises(ValueError, match="正整数"):
        chunk_text("hello", limit=limit)


def test_mask_secret_handles_empty_short_and_long_values():
    assert mask_secret("") == ""
    assert mask_secret("12345678") == "***"
    assert mask_secret("123456789") == "1234***6789"


def test_make_qr_svg_data_uri_is_base64_svg():
    uri = make_qr_svg_data_uri("https://example.invalid/login")
    assert uri.startswith("data:image/svg+xml;base64,")
    decoded = base64.b64decode(uri.split(",", 1)[1], validate=True)
    assert b"<svg" in decoded


@pytest.mark.parametrize(
    "url",
    [
        "https://example.invalid/\npath",
        "https://example.invalid/\tpath",
        "https://example.invalid/\x00path",
        "https://example.invalid/\x7fpath",
        " https://example.invalid/path",
        "https://user:password@example.invalid/path",
        "http://example.invalid/path",
        "ftp://example.invalid/path",
        "https:///missing-host",
    ],
)
def test_validate_http_url_rejects_unsafe_or_non_https_values(url):
    with pytest.raises(IMProtocolError) as exc:
        validate_http_url(url, https_only=True)
    assert exc.value.code == "invalid_url"


def test_validate_http_url_accepts_valid_values_and_http_by_default():
    assert validate_http_url("https://example.invalid/path?q=1", https_only=True) == (
        "https://example.invalid/path?q=1"
    )
    assert validate_http_url("http://example.invalid/path") == "http://example.invalid/path"


# ---------------------------------------------------------------------------
# Telegram
# ---------------------------------------------------------------------------

def test_telegram_get_me_uses_get_and_parses_username():
    http = MockHTTP(response(ok({"id": 42, "username": "offline_bot", "is_bot": True})))
    adapter = TelegramAdapter(http_client_factory=http.factory)

    async def scenario():
        try:
            return await adapter.get_me("123:token")
        finally:
            await adapter.close()

    result = run(scenario())
    assert result["username"] == "offline_bot"
    request = http.requests[0]
    assert request.method == "GET"
    assert str(request.url) == "https://api.telegram.org/bot123:token/getMe"


def test_telegram_get_updates_skips_bots_extracts_text_caption_and_advances_offset():
    bot_message = {
        "message_id": 10,
        "from": {"id": 1, "is_bot": True},
        "chat": {"id": 100, "type": "private"},
        "text": "bot echo",
    }
    text_message = {
        "message_id": 11,
        "from": {"id": 2, "is_bot": False},
        "chat": {"id": 101, "type": "private"},
        "text": "hello",
        "reply_to_message": {"message_id": 9},
    }
    caption_message = {
        "message_id": 12,
        "from": {"id": 3},
        "chat": {"id": 102, "type": "group"},
        "caption": "photo caption",
    }
    http = MockHTTP(response(ok([
        {"update_id": 50, "message": bot_message},
        {"update_id": 51, "edited_message": text_message},
        {"update_id": 52, "message": caption_message},
    ])))
    adapter = TelegramAdapter(http_client_factory=http.factory)

    async def scenario():
        try:
            return await adapter.get_updates("token", offset=40, timeout=7)
        finally:
            await adapter.close()

    messages, next_offset = run(scenario())
    assert [(m.channel, m.text) for m in messages] == [
        ("telegram", "hello"), ("telegram", "photo caption")
    ]
    assert messages[0].reply_to_id == "9"
    assert messages[0].message_id == "11"
    assert next_offset == 53
    request = http.requests[0]
    assert request.method == "GET"
    assert request.url.params["offset"] == "40"
    assert request.url.params["timeout"] == "7"
    assert json.loads(request.url.params["allowed_updates"]) == ["message", "edited_message"]


@pytest.mark.parametrize("status,code", [(401, "auth_error"), (409, "conflict")])
def test_telegram_get_updates_maps_auth_and_conflict(status, code):
    http = MockHTTP(response({"ok": False, "description": "offline"}, status=status))
    adapter = TelegramAdapter(http_client_factory=http.factory)

    async def scenario():
        try:
            with pytest.raises(IMProtocolError) as exc:
                await adapter.get_updates("token")
            assert exc.value.code == code
        finally:
            await adapter.close()

    run(scenario())


def test_telegram_send_message_posts_chunks_and_only_first_has_integer_reply():
    http = MockHTTP(response(ok({"message_id": 1})), response(ok({"message_id": 2})),
                    response(ok({"message_id": 3})))
    adapter = TelegramAdapter(http_client_factory=http.factory)

    async def scenario():
        try:
            return await adapter.send_message(
                "token", "chat", "a" * 4000 + "b" * 4000 + "c" * 5,
                reply_to_message_id="321",
            )
        finally:
            await adapter.close()

    result = run(scenario())
    assert result == {"message_id": 3}
    assert http.sent == 3
    payloads = [json.loads(request.content) for request in http.requests]
    assert all(request.method == "POST" for request in http.requests)
    assert [len(payload["text"]) for payload in payloads] == [4000, 4000, 5]
    assert payloads[0]["reply_to_message_id"] == 321
    assert isinstance(payloads[0]["reply_to_message_id"], int)
    assert all("reply_to_message_id" not in payload for payload in payloads[1:])


def test_telegram_send_message_ignores_non_numeric_reply_id():
    http = MockHTTP(response(ok({"message_id": 4})))
    adapter = TelegramAdapter(http_client_factory=http.factory)

    async def scenario():
        try:
            await adapter.send_message("token", "chat", "hello", reply_to_message_id="not-a-number")
        finally:
            await adapter.close()

    run(scenario())
    assert "reply_to_message_id" not in json.loads(http.requests[0].content)


def test_telegram_send_chat_action_failure_is_silent():
    http = MockHTTP(response({"ok": False, "description": "offline"}, status=500))
    adapter = TelegramAdapter(http_client_factory=http.factory)

    async def scenario():
        try:
            assert await adapter.send_chat_action("token", "chat") is None
        finally:
            await adapter.close()

    run(scenario())
    assert http.sent == 1


# ---------------------------------------------------------------------------
# WeChat iLink
# ---------------------------------------------------------------------------

def test_wechat_build_headers_encodes_uint_and_bearer_token():
    adapter = WeChatILinkAdapter(http_client_factory=MockHTTP().factory)
    headers = adapter.build_headers("secret-token")
    decoded = base64.b64decode(headers["X-WECHAT-UIN"], validate=True)
    assert decoded.isdigit()
    assert 0 <= int(decoded) < 2 ** 32
    assert headers["AuthorizationType"] == "ilink_bot_token"
    assert headers["Authorization"] == "Bearer secret-token"
    assert headers["Content-Type"] == "application/json"


def test_wechat_start_qr_login_encodes_image_content_not_raw_qrcode():
    raw = "https://example.invalid/raw-qrcode"
    image = "<svg>offline qr image content</svg>"
    http = MockHTTP(response({"ret": 0, "data": {"qrcode": raw, "qrcode_img_content": image}}))
    adapter = WeChatILinkAdapter(http_client_factory=http.factory)

    async def scenario():
        try:
            return await adapter.start_qr_login()
        finally:
            await adapter.close()

    result = run(scenario())
    assert result["qrcode"] == raw
    assert result["qrcode_svg"] == make_qr_svg_data_uri(image)
    assert result["qrcode_svg"] != make_qr_svg_data_uri(raw)
    assert http.requests[0].method == "GET"
    assert urlsplit(str(http.requests[0].url)).path == "/ilink/bot/get_bot_qrcode"


@pytest.mark.parametrize(
    "api_status,expected",
    [("0", "wait"), ("wait", "wait"), ("scanned", "scaned"),
     ("1", "scaned"), ("confirmed", "confirmed"), ("3", "expired")],
)
def test_wechat_poll_qr_status_normalizes_states(api_status, expected):
    data = {"status": api_status}
    if expected == "confirmed":
        data.update({
            "baseurl": "https://returned.example.invalid",
            "bot_token": "new-token",
            "ilink_bot_id": "bot-id",
            "ilink_user_id": "user-id",
        })
    http = MockHTTP(response({"ret": 0, "data": data}))
    adapter = WeChatILinkAdapter(http_client_factory=http.factory)

    async def scenario():
        try:
            return await adapter.poll_qr_status("qrcode-value")
        finally:
            await adapter.close()

    result = run(scenario())
    assert result["status"] == expected
    request = http.requests[0]
    assert request.method == "GET"
    assert request.url.params["qrcode"] == "qrcode-value"
    if expected == "confirmed":
        assert result["base_url"] == "https://returned.example.invalid"
        assert result["bot_token"] == "new-token"
        assert result["ilink_bot_id"] == "bot-id"
        assert result["ilink_user_id"] == "user-id"


def test_wechat_get_updates_parses_messages_skips_echo_and_keeps_context():
    normal = {
        "from_user_id": "user-1",
        "message_id": "msg-1",
        "message_type": 1,
        "context_token": "context-1",
        "item_list": [{"type": 1, "text_item": {"text": "hello "}},
                      {"type": 1, "text_item": {"text": "wechat"}}],
    }
    echo = {
        "from_user_id": "user-1", "message_id": "echo", "message_type": 2,
        "context_token": "echo-context",
        "item_list": [{"type": 1, "text_item": {"text": "must be skipped"}}],
    }
    http = MockHTTP(response({"ret": 0, "data": {
        "msgs": [{"msg": normal}, echo], "get_updates_buf": "next-buffer"
    }}))
    adapter = WeChatILinkAdapter(http_client_factory=http.factory)

    async def scenario():
        try:
            return await adapter.get_updates("token", get_updates_buf="old-buffer")
        finally:
            await adapter.close()

    messages, next_buf = run(scenario())
    assert len(messages) == 1
    message = messages[0]
    assert isinstance(message, InboundIMMessage)
    assert message.channel == "wechat"
    assert message.text == "hello wechat"
    assert message.context_token == "context-1"
    assert next_buf == "next-buffer"
    request = http.requests[0]
    assert request.method == "POST"
    assert json.loads(request.content)["get_updates_buf"] == "old-buffer"
    assert request.headers["Authorization"] == "Bearer token"


def test_wechat_get_updates_ret_minus_14_raises_session_expired():
    http = MockHTTP(response({"ret": -14, "errmsg": "expired"}))
    adapter = WeChatILinkAdapter(http_client_factory=http.factory)

    async def scenario():
        try:
            with pytest.raises(IMProtocolError) as exc:
                await adapter.get_updates("token")
            assert exc.value.code == "session_expired"
        finally:
            await adapter.close()

    run(scenario())


def test_wechat_send_message_requires_context_before_http():
    http = MockHTTP()
    adapter = WeChatILinkAdapter(http_client_factory=http.factory)

    async def scenario():
        try:
            with pytest.raises(IMProtocolError) as exc:
                await adapter.send_message("token", "user", "hello", context_token="")
            assert exc.value.code == "context_token_expired"
        finally:
            await adapter.close()

    run(scenario())
    assert http.sent == 0


@pytest.mark.parametrize("error_body", [{"ret": -2}, {"ret": 0, "errcode": -2}])
def test_wechat_send_message_http_200_context_errors(error_body):
    http = MockHTTP(response(error_body))
    adapter = WeChatILinkAdapter(http_client_factory=http.factory)

    async def scenario():
        try:
            with pytest.raises(IMProtocolError) as exc:
                await adapter.send_message("token", "user", "hello", context_token="ctx")
            assert exc.value.code == "context_token_expired"
        finally:
            await adapter.close()

    run(scenario())
    assert http.sent == 1


def test_wechat_send_message_splits_at_1800_and_preserves_context():
    http = MockHTTP(response({"ret": 0}), response({"ret": 0, "data": {"last": True}}))
    adapter = WeChatILinkAdapter(http_client_factory=http.factory)

    async def scenario():
        try:
            return await adapter.send_message(
                "token", "user", "a" * 1800 + "b", context_token="ctx"
            )
        finally:
            await adapter.close()

    result = run(scenario())
    assert result == {"ret": 0, "data": {"last": True}}
    assert http.sent == 2
    lengths = []
    for request in http.requests:
        body = json.loads(request.content)
        assert request.method == "POST"
        assert body["msg"]["context_token"] == "ctx"
        assert body["msg"]["to_user_id"] == "user"
        lengths.append(len(body["msg"]["item_list"][0]["text_item"]["text"]))
    assert lengths == [1800, 1]


# ---------------------------------------------------------------------------
# Feishu HTTP adapter
# ---------------------------------------------------------------------------

@pytest.mark.parametrize(
    "domain,host", [("feishu", "open.feishu.cn"), ("lark", "open.larksuite.com")]
)
def test_feishu_get_tenant_access_token_supports_domains_and_caches(domain, host):
    http = MockHTTP(response({"code": 0, "tenant_access_token": "tenant-token", "expire": 7200}))
    adapter = FeishuAdapter(http_client_factory=http.factory)

    async def scenario():
        try:
            first = await adapter.get_tenant_access_token("app", "secret", domain=domain)
            second = await adapter.get_tenant_access_token("app", "secret", domain=domain)
            return first, second
        finally:
            await adapter.close()

    assert run(scenario()) == ("tenant-token", "tenant-token")
    assert http.sent == 1
    request = http.requests[0]
    assert request.method == "POST"
    assert request.url.host == host
    assert urlsplit(str(request.url)).path == "/open-apis/auth/v3/tenant_access_token/internal"
    assert json.loads(request.content) == {"app_id": "app", "app_secret": "secret"}


def test_feishu_invalid_domain_raises_without_http():
    http = MockHTTP()
    adapter = FeishuAdapter(http_client_factory=http.factory)

    async def scenario():
        try:
            with pytest.raises(IMProtocolError) as exc:
                await adapter.get_tenant_access_token("app", "secret", domain="other")
            assert exc.value.code == "invalid_domain"
        finally:
            await adapter.close()

    run(scenario())
    assert http.sent == 0


def test_feishu_verify_app_calls_bot_info_with_bearer_token():
    http = MockHTTP(
        response({"code": 0, "tenant_access_token": "tenant-token", "expire": 7200}),
        response({"code": 0, "bot": {"bot_name": "offline-bot"}}),
    )
    adapter = FeishuAdapter(http_client_factory=http.factory)

    async def scenario():
        try:
            return await adapter.verify_app("app", "secret", domain="lark")
        finally:
            await adapter.close()

    assert run(scenario()) == {"bot_name": "offline-bot"}
    token_request, info_request = http.requests
    assert info_request.method == "GET"
    assert info_request.url.host == "open.larksuite.com"
    assert urlsplit(str(info_request.url)).path == "/open-apis/bot/v3/info"
    assert info_request.headers["Authorization"] == "Bearer tenant-token"
    assert json.loads(token_request.content)["app_id"] == "app"


def test_feishu_send_message_reply_mode_splits_at_3500():
    http = MockHTTP(
        response({"code": 0, "tenant_access_token": "tenant-token", "expire": 7200}),
        response({"code": 0, "data": {"message_id": "reply-1"}}),
        response({"code": 0, "data": {"message_id": "reply-2"}}),
    )
    adapter = FeishuAdapter(http_client_factory=http.factory)

    async def scenario():
        try:
            return await adapter.send_message(
                "app", "secret", "", "a" * 3500 + "b", reply_to_message_id="om_reply"
            )
        finally:
            await adapter.close()

    assert run(scenario()) == {"message_id": "reply-2"}
    message_requests = [request for request in http.requests if "/im/v1/messages" in str(request.url)]
    assert len(message_requests) == 2
    for request, expected_length in zip(message_requests, [3500, 1]):
        assert request.method == "POST"
        assert urlsplit(str(request.url)).path == "/open-apis/im/v1/messages/om_reply/reply"
        body = json.loads(request.content)
        assert body["msg_type"] == "text"
        assert len(json.loads(body["content"])["text"]) == expected_length
        assert "receive_id" not in body


def test_feishu_send_message_active_mode_splits_at_3500():
    http = MockHTTP(
        response({"code": 0, "tenant_access_token": "tenant-token", "expire": 7200}),
        response({"code": 0, "data": {"message_id": "active-1"}}),
        response({"code": 0, "data": {"message_id": "active-2"}}),
    )
    adapter = FeishuAdapter(http_client_factory=http.factory)

    async def scenario():
        try:
            return await adapter.send_message(
                "app", "secret", "ou_user", "a" * 3500 + "b", receive_id_type="open_id"
            )
        finally:
            await adapter.close()

    assert run(scenario()) == {"message_id": "active-2"}
    message_requests = [request for request in http.requests if "/im/v1/messages" in str(request.url)]
    assert len(message_requests) == 2
    for request, expected_length in zip(message_requests, [3500, 1]):
        assert request.method == "POST"
        assert urlsplit(str(request.url)).path == "/open-apis/im/v1/messages"
        assert request.url.params["receive_id_type"] == "open_id"
        body = json.loads(request.content)
        assert body["receive_id"] == "ou_user"
        assert len(json.loads(body["content"])["text"]) == expected_length


def test_feishu_parse_message_event_extracts_text_and_removes_mentions():
    payload = {"event": {
        "sender": {"sender_type": "user", "sender_id": {"open_id": "ou_sender"}},
        "message": {
            "message_id": "om_message", "chat_id": "oc_chat", "chat_type": "group",
            "root_id": "om_root", "content": json.dumps({"text": "@_user_1 hello @_user_22 world"}),
        },
    }}
    message = FeishuAdapter.parse_message_event(payload)
    assert message is not None
    assert message.channel == "feishu"
    assert message.text == "hello  world"
    assert message.sender_id == "ou_sender"
    assert message.chat_id == "oc_chat"
    assert message.message_id == "om_message"
    assert message.reply_to_id == "om_root"
    assert message.raw == payload


@pytest.mark.parametrize("sender_type,text", [("app", "app self message"), ("user", "@_user_1   ")])
def test_feishu_parse_message_event_ignores_app_or_empty_text(sender_type, text):
    payload = {"event": {
        "sender": {"sender_type": sender_type, "sender_id": {"open_id": "ou_sender"}},
        "message": {"message_id": "om_message", "content": json.dumps({"text": text})},
    }}
    assert FeishuAdapter.parse_message_event(payload) is None


# ---------------------------------------------------------------------------
# Feishu WebSocket runner
# ---------------------------------------------------------------------------

def test_feishu_ws_runner_isolates_thread_loop_delivers_event_and_stops(monkeypatch):
    ready = threading.Event()
    disconnected = threading.Event()
    observed = {}

    class FakeWSClient:
        def __init__(self, app_id, app_secret, *, event_handler, domain, auto_reconnect):
            observed["handler"] = event_handler
            observed["domain"] = domain
            observed["auto_reconnect"] = auto_reconnect
            self._conn = None
            self._ping_interval = 10
            self._auto_reconnect = auto_reconnect
            self._service_id = 1
            self.on_reconnecting = None
            self.on_reconnected = None

        async def _connect(self):
            observed["client_thread"] = threading.get_ident()
            observed["client_loop"] = asyncio.get_running_loop()
            ready.set()

        async def _disconnect(self):
            observed["disconnected"] = True
            disconnected.set()

    old_loop = im_protocols.lark_ws.loop
    monkeypatch.setattr(im_protocols.lark_ws, "Client", FakeWSClient)

    async def scenario():
        main_loop = asyncio.get_running_loop()
        main_thread = threading.get_ident()
        delivered = main_loop.create_future()

        async def on_message(message):
            assert threading.get_ident() == main_thread
            assert asyncio.get_running_loop() is main_loop
            if not delivered.done():
                delivered.set_result(message)

        runner = FeishuWSRunner("app", "secret", on_message, main_loop=main_loop)
        try:
            runner.start()
            assert await asyncio.to_thread(ready.wait, 2), "WS client did not start"
            worker_thread = runner._thread
            worker_loop = runner._loop
            assert worker_thread is not None and worker_thread.is_alive()
            assert worker_thread is not threading.current_thread()
            assert worker_thread.daemon is True
            assert worker_loop is not None and worker_loop is not main_loop
            assert worker_loop.is_running()
            assert observed["client_thread"] == worker_thread.ident
            assert observed["client_loop"] is worker_loop
            assert observed["domain"] == "https://open.feishu.cn"
            assert observed["auto_reconnect"] is True
            assert im_protocols.lark_ws.loop is worker_loop

            # Exercise the real event dispatcher registration, replacing only Client.
            event_payload = {
                "schema": "2.0",
                "header": {"event_type": "im.message.receive_v1", "token": ""},
                "event": {
                    "sender": {"sender_type": "user", "sender_id": {"open_id": "ou_sender"}},
                    "message": {
                        "message_id": "om_ws", "chat_id": "oc_ws", "chat_type": "p2p",
                        "content": json.dumps({"text": "@_user_1 websocket hello"}),
                    },
                },
            }
            observed["handler"]._do_without_validation(json.dumps(event_payload).encode())
            message = await asyncio.wait_for(delivered, timeout=2)
            assert message.text == "websocket hello"
            assert message.message_id == "om_ws"

            started = time.monotonic()
            await runner.stop()
            assert time.monotonic() - started < 2
            assert not worker_thread.is_alive()
            assert worker_loop.is_closed()
            assert observed["disconnected"] is True
            await runner.stop()  # Idempotent after a clean shutdown.
        finally:
            await runner.stop()

    try:
        run(scenario())
    finally:
        im_protocols.lark_ws.loop = old_loop
    assert disconnected.is_set()
