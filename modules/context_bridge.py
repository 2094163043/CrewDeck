from __future__ import annotations

from dataclasses import dataclass
from typing import Any

from .config import ENGINE_SPECS


@dataclass
class TurnContextPlan:
    resume_session_id: str | None
    final_prompt: str
    handoff_from: str
    synced_msg_count: int


def _engine_display_label(engine: str, model: str = "") -> str:
    spec = ENGINE_SPECS.get(engine)
    base = spec["name"] if spec else ("自定义渠道" if str(engine).startswith("custom_") else (engine or "AI"))
    if model:
        return f"{base} ({model})"
    return base


def _format_message_for_handoff(msg: dict[str, Any], max_msg_chars: int = 6000) -> str:
    role = msg.get("role", "user")
    content = (msg.get("content") or "").strip()
    if len(content) > max_msg_chars:
        content = content[: max_msg_chars // 2] + "\n...[中间长文本已省略]...\n" + content[-max_msg_chars // 2 :]

    if role == "user":
        # 入库正文不保存附件路径，交接历史时仅补齐模型仍需引用的相对路径。
        paths = [
            '.tailai_uploads/' + item['rel_path']
            for item in (msg.get("attachments") or [])
            if isinstance(item, dict) and item.get('rel_path')
        ]
        missing_paths = [path for path in paths if path not in content]
        if missing_paths:
            content += '\n\n本轮附件：\n' + '\n'.join(missing_paths)
        return f"【用户】：\n{content}"

    label = _engine_display_label(msg.get("engine", ""), msg.get("model", ""))
    tool_events = msg.get("tool_events") or []
    tool_summary = ""
    if tool_events:
        brief_tools = []
        for ev in tool_events[:8]:
            tname = (ev.get("title") or ev.get("name") or "tool").strip()
            brief_tools.append(tname)
        if brief_tools:
            tool_summary = f"\n（前序已执行操作：{', '.join(brief_tools)}）"

    if not content and msg.get("error_text"):
        content = f"[前序报错: {msg['error_text']}]"
    interrupted = "（本轮由用户停止）" if msg.get("status") == "cancelled" else ""
    accepted = [i['text'] for i in msg.get('instructions', []) if i['status'] == 'accepted']
    additions = ''.join(f'【用户同轮追加】：{text}\n' for text in accepted)
    return f"{additions}【助手 / {label}】：{interrupted}{tool_summary}\n{content}"


def compact_history(messages: list[dict]) -> dict:
    starts = [i for i, msg in enumerate(messages) if msg['role'] == 'user']
    if len(starts) <= 2:
        return {}
    older = messages[:starts[-2]]
    lines = []
    for msg in older:
        text = ' '.join((msg.get('content') or msg.get('error_text') or '').split())
        if len(text) > 220:
            text = text[:140] + ' … ' + text[-70:]
        tools = '、'.join(str(ev.get('title') or ev.get('name') or '工具')[:40] for ev in (msg.get('tool_events') or [])[:3])
        if text or tools:
            role = '用户' if msg['role'] == 'user' else '助手'
            lines.append(f'{role}：{text}' + (f'（操作：{tools}）' if tools else ''))
    summary = '\n'.join(lines)
    if len(summary) > 3600:
        summary = summary[:1000] + '\n…（部分摘录已省略）…\n' + summary[-2500:]
    return dict(cutoff=older[-1]['id'], summary=summary or '较早轮次无可摘录正文。', count=len(older))


def apply_checkpoint(messages: list[dict], checkpoint: dict) -> list[dict]:
    if not checkpoint:
        return messages
    cutoff = checkpoint['cutoff']
    return [dict(id=cutoff, role='assistant', compact=True, content=checkpoint['summary'])] + [m for m in messages if m['id'] > cutoff]


def build_handoff_block(
    messages_to_sync: list[dict[str, Any]],
    workspace_dir: str,
    is_incremental: bool,
    max_total_chars: int = 28000,
    *,
    switched_engine: bool,
) -> str:
    rendered_chunks: list[str] = []
    total_len = 0
    checkpoint = next((m for m in messages_to_sync if m.get('compact')), None)
    for msg in reversed(messages_to_sync):
        if msg.get('compact'):
            continue
        if msg.get("status") == "streaming":
            continue
        if msg.get("status") != "cancelled" and not (msg.get("content") or "").strip() and not msg.get("tool_events"):
            continue
        piece = _format_message_for_handoff(msg)
        if total_len + len(piece) > max_total_chars and rendered_chunks:
            rendered_chunks.append("...[更早的历史消息已折叠]...")
            break
        rendered_chunks.append(piece)
        total_len += len(piece)

    rendered_chunks.reverse()
    transcript_body = "\n\n".join(rendered_chunks)
    if checkpoint:
        transcript_body = '【较早对话 · 摘录摘要】\n' + checkpoint['content'] + '\n\n' + transcript_body
    if switched_engine:
        tag = "conversation_handoff"
        mode_tag = "跨模型增量上下文同步" if is_incremental else "跨模型完整会话接力"
        intro = "用户在同一个连续对话中切换到了你。"
    else:
        tag = "conversation_context"
        mode_tag = "增量历史上下文" if is_incremental else "完整历史上下文"
        intro = "这是同一对话的历史上下文。"
    return (
        f'<{tag} mode="{mode_tag}" workspace="{workspace_dir}">\n'
        f"说明：{intro}请结合以下记录直接回应最后一条【当前用户最新消息】，不要重复寒暄或复述上述标签。\n\n"
        f"{transcript_body}\n"
        f"</{tag}>\n\n"
        f"【当前用户最新消息】：\n"
    )


def prepare_turn_context(
    prior_messages: list[dict[str, Any]],
    engine_sessions: dict[str, Any],
    target_engine: str,
    user_prompt: str,
    workspace_dir: str,
    force_full_handoff: bool = False,
) -> TurnContextPlan:
    valid_prior = [
        m
        for m in prior_messages
        if m.get("status") != "streaming"
        and ((m.get("content") or "").strip() or m.get("tool_events") or m.get("status") == "cancelled")
    ]
    if not valid_prior:
        return TurnContextPlan(
            resume_session_id=None,
            final_prompt=user_prompt,
            handoff_from="",
            synced_msg_count=0,
        )

    last_msg = valid_prior[-1]
    last_msg_id = int(last_msg["id"])

    prev_assistants = [m for m in valid_prior if m.get("role") == "assistant" and m.get("engine")]
    last_prev_engine_label = ""
    if prev_assistants:
        pa = prev_assistants[-1]
        if pa.get("engine") != target_engine:
            last_prev_engine_label = _engine_display_label(pa.get("engine", ""), pa.get("model", ""))

    # Built-in stateless OpenAI chat runner uses full transcript handoff cleanly when session_id isn't persisted
    eng_state = (engine_sessions or {}).get(target_engine) or {}
    saved_session_id = (eng_state.get("session_id") or "").strip()
    synced_msg_id = int(eng_state.get("synced_msg_id") or 0)

    if not force_full_handoff and saved_session_id:
        if synced_msg_id >= last_msg_id:
            return TurnContextPlan(
                resume_session_id=saved_session_id,
                final_prompt=user_prompt,
                handoff_from=last_prev_engine_label,
                synced_msg_count=0,
            )
        delta_msgs = [m for m in valid_prior if int(m["id"]) > synced_msg_id]
        if delta_msgs:
            prefix = build_handoff_block(delta_msgs, workspace_dir=workspace_dir, is_incremental=True,
                                         switched_engine=bool(last_prev_engine_label))
            return TurnContextPlan(
                resume_session_id=saved_session_id,
                final_prompt=prefix + user_prompt,
                handoff_from=last_prev_engine_label,
                synced_msg_count=len(delta_msgs),
            )
        return TurnContextPlan(
            resume_session_id=saved_session_id,
            final_prompt=user_prompt,
            handoff_from=last_prev_engine_label,
            synced_msg_count=0,
        )

    prefix = build_handoff_block(valid_prior, workspace_dir=workspace_dir, is_incremental=False,
                                 switched_engine=bool(last_prev_engine_label))
    return TurnContextPlan(
        resume_session_id=None,
        final_prompt=prefix + user_prompt,
        handoff_from=last_prev_engine_label,
        synced_msg_count=len(valid_prior),
    )
