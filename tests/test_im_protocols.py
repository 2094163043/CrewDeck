"""modules.im_protocols 的离线契约测试。

适配器测试均使用 httpx.MockTransport，WebSocket 测试使用进程内替身，不访问网络。
"""
from __future__ import annotations

import asyncio
import base64
import json
import re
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
    format_markdown_for_im,
    make_qr_svg_data_uri,
    mask_secret,
    parse_im_command,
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
        # 故意忽略代理和超时参数：MockTransport 是唯一连接对象。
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


def test_inbound_message_new_fields_have_independent_defaults_and_keep_old_positionals():
    first = InboundIMMessage("wechat", "m", "u", "c", "t", "r", "ctx", "group", {"x": 1})
    second = InboundIMMessage("wechat", "m2", "u", "c", "t")
    assert first.reply_to_id == "r" and first.context_token == "ctx"
    assert first.raw == {"x": 1} and first.chat_type == "group"
    assert first.instance_id == "" and first.attachments == [] and first.quoted_text == ""
    first.attachments.append({"kind": "image"})
    assert second.attachments == []
    assert second.instance_id == "" and second.quoted_text == ""


@pytest.mark.parametrize("text,expected", [
    ("/new 名称", ("new", "名称")),
    ("/stopwatch", ("stopwatch", "")),
    ("/newbie@helper", ("newbie", "")),
    ("  /new@my_bot  项目名  ", ("new", "项目名")),
    ("/stop@bot now please", ("stop", "now please")),
    ("/new@", ("", "")),
    ("hello /new", ("", "")),
    ("/", ("", "")),
    ("/new\n第二行", ("new", "第二行")),
])
def test_parse_im_command_respects_boundaries_and_telegram_bot_suffix(text, expected):
    assert parse_im_command(text) == expected


def test_format_markdown_for_im_preserves_code_numbering_and_clickable_urls():
    source = (
        "### 选择模型\n1. **推荐模型**\n2. `fast` 与 [文档](https://example.invalid/doc)\n"
        "```python\n    print('**原样** [x](y)')\n```\n*说明* 和 __完成__"
    )
    formatted = format_markdown_for_im(source, channel="telegram")
    assert formatted.startswith("选择模型\n1. 推荐模型\n2. fast")
    assert "### 选择模型" not in formatted and "**推荐模型**" not in formatted
    assert "1. 推荐模型\n2. fast 与 文档 (https://example.invalid/doc)" in formatted
    assert "```python\n    print('**原样** [x](y)')\n```" in formatted
    assert formatted.endswith("说明 和 完成")


def test_chunk_text_preserves_paragraph_and_edge_newlines():
    text = "\n第一段\n\n\n第二段\n"
    chunks = chunk_text(text, limit=8)
    assert chunks == ["\n第一段", "\n第二段\n"]
    assert any(chunk.startswith("\n") for chunk in chunks)
    assert chunks[-1].endswith("\n")


def test_chunk_text_closes_and_reopens_fenced_code_with_language():
    text = "前言\n```python\n    print('一')\n    print('二')\n```\n结尾"
    chunks = chunk_text(text, limit=22)
    assert len(chunks) > 2
    assert all(len(chunk) <= 22 for chunk in chunks)
    assert chunks[0].startswith("前言\n```python")
    assert chunks[0].endswith("```")
    assert chunks[1].startswith("```python\n")
    assert chunks[1].endswith("```")
    assert chunks[-1] == "```python\n```\n结尾"
    assert "结尾```" not in chunks[-1]
    without_fences = re.sub(r"```(?:python)?\n?", "", "".join(chunks))
    original_without_fences = re.sub(r"```(?:python)?\n?", "", text)
    assert re.sub(r"\s+", "", without_fences) == re.sub(r"\s+", "", original_without_fences)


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


def test_telegram_extracts_all_media_and_reply_summary_without_text():
    media = {
        "message_id": 60, "from": {"id": 7}, "chat": {"id": 700, "type": "group"},
        "caption": "   ",
        "reply_to_message": {"message_id": 59, "caption": "原问题"},
        "photo": [{"file_unique_id": "small", "width": 10, "height": 10, "file_size": 100},
                  {"file_unique_id": "large", "width": 100, "height": 100, "file_size": 1000}],
        "document": {"file_name": "报告.pdf", "mime_type": "application/pdf", "file_size": 2048},
        "voice": {"mime_type": "audio/ogg", "duration": 3, "file_size": 300},
        "audio": {"title": "歌曲", "mime_type": "audio/mpeg", "duration": 30},
        "video": {"mime_type": "video/mp4", "width": 640, "height": 480, "file_size": 5000},
        "sticker": {"emoji": "😀", "set_name": "常用表情", "file_size": 200},
    }
    blank = {"message_id": 61, "from": {"id": 7}, "chat": {"id": 700}, "text": " \n\t "}
    quote_only = {"message_id": 62, "from": {"id": 7}, "chat": {"id": 700},
                  "reply_to_message": {"message_id": 58, "text": "只引用"}}
    http = MockHTTP(response(ok([{"update_id": 70, "message": msg} for msg in (media, blank, quote_only)])))
    adapter = TelegramAdapter(http_client_factory=http.factory)

    async def scenario():
        try:
            return await adapter.get_updates("token")
        finally:
            await adapter.close()

    messages, offset = run(scenario())
    assert offset == 71 and len(messages) == 2
    assert messages[0].text == "" and messages[0].quoted_text == "原问题"
    assert messages[0].reply_to_id == "59"
    assert [item["kind"] for item in messages[0].attachments] == [
        "image", "file", "voice", "audio", "video", "sticker"]
    assert messages[0].attachments[0]["size"] == 1000
    assert messages[0].attachments[1]["name"] == "报告.pdf"
    assert messages[0].attachments[1]["mime"] == "application/pdf"
    assert all("file_unique_id" not in item for item in messages[0].attachments)
    assert messages[1].text == "" and messages[1].attachments == []
    assert messages[1].quoted_text == "只引用"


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
    assert result == {"message_id": 3, "sent_chunks": 3, "total_chunks": 3}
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


@pytest.mark.parametrize("channel", ["telegram", "wechat", "feishu"])
def test_send_message_reports_sent_chunk_count_when_later_chunk_fails(channel):
    if channel == "telegram":
        http = MockHTTP(response(ok({"message_id": 1})), response({"ok": False}, status=500))
        adapter = TelegramAdapter(http_client_factory=http.factory)
        args = ("token", "chat", "a" * 4000 + "b")
        kwargs = {}
        expected_code = "http_error"
    elif channel == "wechat":
        http = MockHTTP(response({"ret": 0}), response({"ret": -2}))
        adapter = WeChatILinkAdapter(http_client_factory=http.factory)
        args = ("token", "user", "a" * 1800 + "b")
        kwargs = {"context_token": "ctx"}
        expected_code = "context_token_expired"
    else:
        http = MockHTTP(
            response({"code": 0, "tenant_access_token": "tenant-token", "expire": 7200}),
            response({"code": 0, "data": {"message_id": "one"}}),
            response({"code": 1, "msg": "离线失败"}),
        )
        adapter = FeishuAdapter(http_client_factory=http.factory)
        args = ("app", "secret", "user", "a" * 3500 + "b")
        kwargs = {}
        expected_code = "api_error"

    async def scenario():
        try:
            with pytest.raises(IMProtocolError) as exc:
                await adapter.send_message(*args, **kwargs)
            assert exc.value.code == expected_code
            assert "已发送 1/2 片" in str(exc.value)
        finally:
            await adapter.close()

    run(scenario())


# ---------------------------------------------------------------------------
# 微信 iLink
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


def test_wechat_start_qr_login_preserves_svg_image_without_second_encoding():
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
    expected_svg = "data:image/svg+xml;base64," + base64.b64encode(image.encode()).decode()
    assert result["qrcode_svg"] == expected_svg
    assert result["qrcode_svg"] != make_qr_svg_data_uri(image)
    assert result["qrcode_svg"] != make_qr_svg_data_uri(raw)
    assert http.requests[0].method == "GET"
    assert urlsplit(str(http.requests[0].url)).path == "/ilink/bot/get_bot_qrcode"


@pytest.mark.parametrize("image,expected_prefix", [
    ("data:image/png;base64,iVBORw0KGgo=", "data:image/png;base64,iVBORw0KGgo="),
    ("https://example.invalid/qr.png", "https://example.invalid/qr.png"),
    (base64.b64encode(b"\x89PNG\r\n\x1a\nrest").decode(), "data:image/png;base64,"),
    (base64.b64encode(b"\xff\xd8\xffrest").decode(), "data:image/jpeg;base64,"),
    (base64.b64encode(b"<svg><rect/></svg>").decode(), "data:image/svg+xml;base64,"),
])
def test_wechat_qr_login_accepts_existing_image_sources(image, expected_prefix):
    http = MockHTTP(response({"ret": 0, "data": {
        "qrcode": "https://example.invalid/login", "qrcode_img_content": image}}))
    adapter = WeChatILinkAdapter(http_client_factory=http.factory)

    async def scenario():
        try:
            return await adapter.start_qr_login()
        finally:
            await adapter.close()

    assert run(scenario())["qrcode_svg"].startswith(expected_prefix)


def test_wechat_qr_login_still_encodes_plain_login_payload():
    http = MockHTTP(response({"ret": 0, "data": {"qrcode": "https://example.invalid/login"}}))
    adapter = WeChatILinkAdapter(http_client_factory=http.factory)

    async def scenario():
        try:
            return await adapter.start_qr_login()
        finally:
            await adapter.close()

    result = run(scenario())
    assert result["qrcode_svg"] == make_qr_svg_data_uri(result["qrcode"])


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


def test_wechat_extracts_nontext_items_quotes_and_real_group_chat_id():
    group = {
        "from_user_id": "user-1", "message_id": "group-msg", "message_type": 1,
        "group_id": "room-9", "chat_type": "private", "context_token": "ctx-group",
        "item_list": [
            {"type": 2, "image_item": {"file_name": "照片.jpg", "mime_type": "image/jpeg", "size": 123}},
            {"type": 3, "voice_item": {"duration": 5}},
            {"type": 4, "file_item": {"filename": "文档.pdf", "size": 456}},
            {"type": 5, "video_item": {"mime_type": "video/mp4"}},
            {"type": 6, "sticker_item": {"summary": "微笑"}},
            {"type": 99, "other_item": {"name": "位置", "summary": "位置附件"}},
            {"type": 100, "quote_item": {"text": "被引用的问题"}},
        ],
    }
    media_only = {"from_user_id": "user-2", "message_id": "media", "message_type": 1,
                  "item_list": [{"type": 2, "image_item": {"md5": "secret-hash"}}]}
    blank = {"from_user_id": "user-3", "message_id": "blank", "message_type": 1,
             "item_list": [{"type": 1, "text_item": {"text": " \n "}}]}
    private = {"from_user_id": "user-4", "message_id": "private", "message_type": 1,
               "chat_id": "user-4", "message_type_name": "group",
               "item_list": [{"type": 1, "text_item": {"text": "私聊"}}]}
    http = MockHTTP(response({"ret": 0, "data": {"msgs": [group, media_only, blank, private]}}))
    adapter = WeChatILinkAdapter(http_client_factory=http.factory)

    async def scenario():
        try:
            return await adapter.get_updates("token")
        finally:
            await adapter.close()

    messages, _ = run(scenario())
    assert len(messages) == 3
    assert messages[0].chat_id == "room-9" and messages[0].chat_type == "group"
    assert messages[0].text == "" and messages[0].quoted_text == "被引用的问题"
    assert [item["kind"] for item in messages[0].attachments] == [
        "image", "voice", "file", "video", "sticker", "other"]
    assert messages[0].attachments[0] == {
        "kind": "image", "name": "照片.jpg", "mime": "image/jpeg", "size": 123, "summary": "[图片]"}
    assert messages[1].text == "" and messages[1].attachments[0]["kind"] == "image"
    assert messages[1].attachments[0]["summary"] == "[图片]"
    assert messages[2].chat_id == "user-4" and messages[2].chat_type == "private"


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
    assert result == {"ret": 0, "data": {"last": True}, "sent_chunks": 2, "total_chunks": 2}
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

    assert run(scenario()) == {"message_id": "reply-2", "sent_chunks": 2, "total_chunks": 2}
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

    assert run(scenario()) == {"message_id": "active-2", "sent_chunks": 2, "total_chunks": 2}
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


@pytest.mark.parametrize("message_type,content,kind", [
    ("image", {"image_key": "secret-key"}, "image"),
    ("file", {"file_name": "合同.pdf", "mime_type": "application/pdf", "size": 2048}, "file"),
    ("audio", {"file_key": "secret-key", "duration": 5}, "audio"),
    ("media", {"file_key": "secret-key", "image_key": "secret-key"}, "media"),
    ("sticker", {"file_key": "secret-key"}, "sticker"),
    ("unknown", {"custom": "secret-value"}, "other"),
])
def test_feishu_parse_event_message_extracts_nontext_attachments(message_type, content, kind):
    payload = {"event": {
        "sender": {"sender_type": "user", "sender_id": {"open_id": "ou_sender"}},
        "message": {"message_id": "om_media", "chat_id": "oc_chat",
                    "message_type": message_type, "content": json.dumps(content)},
    }}
    message = FeishuAdapter.parse_event_message(payload)
    assert message is not None and message.text == ""
    assert len(message.attachments) == 1 and message.attachments[0]["kind"] == kind
    assert "secret" not in json.dumps(message.attachments, ensure_ascii=False)
    if message_type == "file":
        assert message.attachments[0]["name"] == "合同.pdf"
        assert message.attachments[0]["mime"] == "application/pdf"
        assert message.attachments[0]["size"] == 2048


def test_feishu_parse_event_message_prefers_parent_and_falls_back_to_root():
    base = {"event": {
        "sender": {"sender_type": "user", "sender_id": {"open_id": "ou_sender"}},
        "message": {"message_id": "om_reply", "root_id": "om_root", "parent_id": "om_parent",
                    "content": json.dumps({"text": "回复"})},
    }}
    assert FeishuAdapter.parse_event_message(base).reply_to_id == "om_parent"
    base["event"]["message"].pop("parent_id")
    assert FeishuAdapter.parse_event_message(base).reply_to_id == "om_root"
    assert FeishuAdapter.parse_message_event(base).reply_to_id == "om_root"


def test_feishu_parse_event_message_flattens_post_rich_text_and_keeps_summary():
    content = {"title": "结构化提问", "content": [[
        {"tag": "text", "text": "请选择"},
        {"tag": "a", "text": "模型", "href": "https://example.invalid"},
        {"tag": "text", "text": "：\n1. 快速\n2. 高质量"},
    ]]}
    payload = {"event": {
        "sender": {"sender_type": "user", "sender_id": {"open_id": "ou_sender"}},
        "message": {"message_id": "om_post", "message_type": "post",
                    "content": json.dumps(content)},
    }}
    message = FeishuAdapter.parse_event_message(payload)
    assert message.text == "结构化提问\n请选择模型：\n1. 快速\n2. 高质量"
    assert message.attachments[0]["kind"] == "post"
    assert message.attachments[0]["summary"] == "结构化提问\n请选择模型：\n1. 快速\n2. 高质量"


def test_feishu_post_attachment_summary_is_truncated_to_200_characters():
    content = {"title": "标题", "content": [[{"tag": "text", "text": "长" * 300}]]}
    payload = {"event": {"sender": {"sender_id": {"open_id": "ou_sender"}},
                         "message": {"message_type": "post", "content": json.dumps(content)}}}
    message = FeishuAdapter.parse_event_message(payload)
    assert message.attachments[0]["summary"] == ("标题\n" + "长" * 300)[:200]


def test_feishu_text_event_can_decode_post_shaped_rich_text():
    content = {"content": [[{"tag": "text", "text": "你好"},
                            {"tag": "at", "user_id": "ou_other"},
                            {"tag": "text", "text": "，请选择"}]]}
    payload = {"event": {"sender": {"sender_id": {"open_id": "ou_sender"}},
                         "message": {"message_type": "text", "content": json.dumps(content)}}}
    message = FeishuAdapter.parse_event_message(payload)
    assert message.text == "你好，请选择" and message.attachments == []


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
            # 全局 loop 必须保持原样，真实 SDK 调度不依赖它。
            assert im_protocols.lark_ws.loop is old_loop

            # 走真实事件分发注册，仅替换客户端连接对象。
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


def test_feishu_ws_runner_multiple_instances_do_not_share_or_replace_global_loop(monkeypatch):
    ready = {name: threading.Event() for name in ("one", "two")}
    clients = {}
    old_loop = im_protocols.lark_ws.loop

    class FakeWSClient:
        def __init__(self, app_id, app_secret, *, event_handler, domain, auto_reconnect):
            self.app_id = app_id
            self._conn = None
            self._ping_interval = 10
            self._auto_reconnect = auto_reconnect
            self._service_id = 1

        async def _connect(self):
            clients[self.app_id]["loop"] = asyncio.get_running_loop()
            ready[self.app_id].set()

        async def _disconnect(self):
            clients[self.app_id]["disconnected"] = True

    monkeypatch.setattr(im_protocols.lark_ws, "Client", FakeWSClient)

    async def scenario():
        main_loop = asyncio.get_running_loop()
        runners = [FeishuWSRunner(name, "secret", lambda message: None, main_loop=main_loop)
                   for name in ready]
        clients.update({name: {} for name in ready})
        try:
            for runner in runners:
                runner.start()
            for name, event in ready.items():
                assert await asyncio.to_thread(event.wait, 2)
            assert clients["one"]["loop"] is not clients["two"]["loop"]
            assert all(clients[name]["loop"] is not main_loop for name in ready)
            assert im_protocols.lark_ws.loop is old_loop
            await asyncio.gather(*(runner.stop() for runner in runners))
            assert all(clients[name]["disconnected"] for name in ready)
            assert all(not runner._thread.is_alive() and runner._loop.is_closed() for runner in runners)
            assert im_protocols.lark_ws.loop is old_loop
        finally:
            await asyncio.gather(*(runner.stop() for runner in runners))

    try:
        run(scenario())
    finally:
        im_protocols.lark_ws.loop = old_loop


def test_real_feishu_client_connect_schedules_on_current_loop_not_global(monkeypatch):
    sentinel = object()
    monkeypatch.setattr(im_protocols.lark_ws, "loop", sentinel)
    received = asyncio.Event()

    class FakeConnection:
        async def close(self):
            pass

    async def fake_connect(*args, **kwargs):
        return FakeConnection()

    async def scenario():
        client = im_protocols._LoopIsolatedFeishuClient("app", "secret", auto_reconnect=False)
        client._connection_host = None
        client._connection_headers = {}
        client._get_conn_url = lambda: "wss://example.invalid/?device_id=dev&service_id=1"

        async def receive_loop():
            received.set()
            await asyncio.Event().wait()

        client._receive_message_loop = receive_loop
        monkeypatch.setattr(im_protocols.lark_ws.websockets, "connect", fake_connect)
        await client._connect()
        await asyncio.wait_for(received.wait(), 1)
        assert client._conn is not None and client._service_id == "1"
        assert im_protocols.lark_ws.loop is sentinel
        await client._disconnect()
        assert client._conn is None

    run(scenario())
