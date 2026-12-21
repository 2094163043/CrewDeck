"""Hub 扩展路由注册模块：MCP / 技能 / 助手 / 协作开关 / 预览 / CLI 发现 / 定时任务。

所有路由统一将底层异常转换为清晰的中文 HTTPException，
且不向前端暴露任何明文密钥。
"""

from __future__ import annotations

import os
import re
from pathlib import Path
from typing import Any, Callable

from fastapi import Body, FastAPI, HTTPException, Query, Request
from fastapi.responses import FileResponse, Response
from starlette.concurrency import run_in_threadpool

from . import cli_discovery as cd
from . import config
from . import cron_board_ops as cbo
from . import local_media as lm
from . import marketplaces_hub as mh
from . import mcp_skills_hub as msh
from . import plugins_hub as ph
from . import slash_commands as sc
from . import workspace_preview as wp

# HTML 预览的强隔离响应头：沙箱 CSP + 禁止嗅探
_HTML_RAW_HEADERS = {
    "Content-Security-Policy": "sandbox allow-scripts",
    "X-Content-Type-Options": "nosniff",
}

# 原始 SVG 可能包含脚本或外部引用，必须使用禁止脚本和同源的严格沙箱。
_SVG_RAW_HEADERS = {
    "Content-Security-Policy": "sandbox; default-src 'none'",
    "X-Content-Type-Options": "nosniff",
}


def _wrap_errors(fn: Callable[..., Any], *args: Any, **kwargs: Any) -> Any:
    """执行底层调用并将常见异常转换为中文 HTTPException。"""
    try:
        return fn(*args, **kwargs)
    except HTTPException:
        raise
    except PermissionError as exc:
        raise HTTPException(status_code=403, detail=f"没有访问权限：{exc}") from exc
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=f"目标不存在：{exc}") from exc
    except FileExistsError as exc:
        raise HTTPException(status_code=409, detail=f"目标已存在：{exc}") from exc
    except mh.MarketplaceError as exc:
        # 上游或资源错误归为网关错误，客户端参数错误保留为 400。
        message = str(exc)
        if any(keyword in message for keyword in ("无效", "缺少", "非法", "不支持", "必须")):
            raise HTTPException(status_code=400, detail=f"市场请求参数无效：{message}") from exc
        raise HTTPException(status_code=502, detail=f"市场服务暂不可用：{message}") from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=f"请求参数无效：{exc}") from exc
    except TimeoutError as exc:
        raise HTTPException(status_code=504, detail="插件工具执行超时，请稍后重试") from exc
    except RuntimeError as exc:
        raise HTTPException(status_code=502, detail=f"插件工具执行失败：{exc}") from exc


def _json_body(payload: dict[str, Any] | None) -> dict[str, Any]:
    """兜底：请求体为空时按空字典处理。"""
    return payload if isinstance(payload, dict) else {}


def register_hub_extension_routes(
    app: FastAPI,
    *,
    db: Any,
    get_allowed_workspaces: Callable[[], list[dict[str, Any]]],
    dots: Any = None,
    home_dir: str | Path | None = None,
    app_root: str | Path | None = None,
    preview_cache_dir: str | Path | None = None,
    get_exit_router: Callable[[], Any] | None = None,
) -> None:
    """向 app 注册 MCP / 技能 / 助手 / 预览 / CLI 发现 / 定时任务等扩展路由。"""
    del dots  # 预留参数，当前未使用

    def _home_kwargs() -> dict[str, Any]:
        # 仅在显式传入时覆盖默认 home / app_root
        kw: dict[str, Any] = {}
        if home_dir is not None:
            kw["home_dir"] = home_dir
        if app_root is not None:
            kw["app_root"] = app_root
        return kw

    def _plugin_workspace(value: Any) -> str | None:
        """插件工作区只接受已登记 id 或允许列表中的真实路径。"""
        text = str(value or "").strip()
        if not text:
            return None
        if ".." in Path(text).parts or "\\" in text:
            raise HTTPException(status_code=400, detail="工作区路径禁止穿越")
        for item in _allowed():
            if not isinstance(item, dict):
                continue
            candidate = str(item.get("path") or "")
            identifiers = {str(item.get("id") or ""), str(item.get("name") or "")}
            if text in identifiers or text == candidate:
                try:
                    resolved = Path(candidate).expanduser().resolve()
                except (OSError, RuntimeError) as exc:
                    raise HTTPException(status_code=400, detail="工作区路径无效") from exc
                if not resolved.is_dir():
                    raise HTTPException(status_code=400, detail="工作区目录不存在")
                return str(resolved)
        raise HTTPException(status_code=400, detail="工作区不在允许列表中")

    def _plugin_home_kwargs() -> dict[str, Any]:
        # 插件模块不使用 Office 预览的 app_root 参数。
        return {"home_dir": home_dir} if home_dir is not None else {}

    def _clear_slash_cache() -> None:
        clear = getattr(sc, "clear_slash_cache", None)
        if callable(clear):
            clear()

    def _plugin_target(body: dict[str, Any], *keys: str) -> str:
        for key in keys:
            value = body.get(key)
            if isinstance(value, str) and value.strip():
                return value.strip()
        raise HTTPException(status_code=400, detail="缺少插件目标参数")

    # ---------- 原生插件中心 ----------
    @app.get("/api/plugins")
    async def list_plugins(
        engine: str = Query("all"), workspace: str = Query(""), refresh: bool = Query(False),
    ) -> dict[str, Any]:
        kwargs = _plugin_home_kwargs()
        return await run_in_threadpool(
            _wrap_errors, ph.list_all_plugins, engine=engine,
            workspace=_plugin_workspace(workspace), refresh=refresh, db=db, **kwargs,
        )

    @app.post("/api/plugins/toggle")
    async def toggle_plugin(payload: dict[str, Any] = Body(...)) -> dict[str, Any]:
        body = _json_body(payload)
        target = _plugin_target(body, "plugin_id", "target", "id", "path", "dir")
        kwargs = _plugin_home_kwargs()
        result = await run_in_threadpool(
            _wrap_errors, ph.toggle_plugin, target, bool(body.get("enabled", False)),
            workspace=_plugin_workspace(body.get("workspace")),
            sync_accounts=bool(body.get("sync_accounts", True)), db=db, **kwargs,
        )
        _clear_slash_cache()
        return result

    @app.post("/api/plugins/install")
    async def install_plugin(payload: dict[str, Any] = Body(...)) -> dict[str, Any]:
        body = _json_body(payload)
        target = _plugin_target(body, "target", "source")
        kwargs = _plugin_home_kwargs()
        if body.get("engine") == "codex":
            result = await run_in_threadpool(_wrap_errors, ph._codex_operation, "add", target, **kwargs)
        elif body.get("engine") == "pi":
            result = await run_in_threadpool(_wrap_errors, ph._pi_operation, "install", target, **kwargs)
        else:
            result = await run_in_threadpool(
                _wrap_errors, ph.install_plugin, target,
                workspace=_plugin_workspace(body.get("workspace")),
                sync_accounts=bool(body.get("sync_accounts", False)), **kwargs,
            )
        _clear_slash_cache()
        return result

    @app.post("/api/plugins/import")
    async def import_plugin(payload: dict[str, Any] = Body(...)) -> dict[str, Any]:
        body = _json_body(payload)
        result = await run_in_threadpool(
            _wrap_errors, ph.import_plugin, _plugin_target(body, "source"),
            sync_accounts=bool(body.get("sync_accounts", False)), db=db, **_plugin_home_kwargs(),
        )
        _clear_slash_cache()
        return result

    @app.post("/api/plugins/uninstall")
    async def uninstall_plugin(payload: dict[str, Any] = Body(...)) -> dict[str, Any]:
        body = _json_body(payload)
        target = _plugin_target(body, "plugin_id", "target", "id", "path", "dir")
        kwargs = _plugin_home_kwargs()
        if body.get("engine") == "codex":
            result = await run_in_threadpool(_wrap_errors, ph._codex_operation, "remove", target, **kwargs)
        elif body.get("engine") == "pi":
            result = await run_in_threadpool(_wrap_errors, ph._pi_operation, "remove", target, **kwargs)
        else:
            result = await run_in_threadpool(
                _wrap_errors, ph.uninstall_plugin, target,
                workspace=_plugin_workspace(body.get("workspace")),
                sync_accounts=bool(body.get("sync_accounts", False)), **kwargs,
            )
        _clear_slash_cache()
        return result

    @app.post("/api/plugins/validate")
    async def validate_plugin(payload: dict[str, Any] = Body(...)) -> dict[str, Any]:
        body = _json_body(payload)
        return await run_in_threadpool(
            _wrap_errors, ph.validate_plugin, _plugin_target(body, "target"),
            bool(body.get("strict", False)), **_plugin_home_kwargs(),
        )

    @app.post("/api/plugins/sync-accounts")
    async def sync_plugin_accounts(payload: dict[str, Any] | None = Body(None)) -> dict[str, Any]:
        result = await run_in_threadpool(_wrap_errors, ph.sync_agy_accounts, **_plugin_home_kwargs(), db=db)
        _clear_slash_cache()
        return result

    # ---------- MCP 服务器 ----------
    @app.get("/api/mcp/servers")
    async def list_mcp_servers() -> dict[str, Any]:
        # 永不向前端暴露明文密钥
        servers = await run_in_threadpool(_wrap_errors, msh.list_mcp_servers, db)
        return {
            "targets": list(msh.MCP_TARGETS),
            "target_labels": dict(msh.MCP_TARGET_LABELS),
            "servers": servers,
        }

    @app.get("/api/mcp/targets")
    async def list_mcp_targets() -> dict[str, Any]:
        kwargs = {"home_dir": home_dir} if home_dir is not None else {}
        targets = await run_in_threadpool(_wrap_errors, msh.list_mcp_targets, **kwargs)
        return {"targets": targets}

    @app.post("/api/mcp/servers")
    async def upsert_mcp_server(payload: dict[str, Any] = Body(...)) -> dict[str, Any]:
        body = _json_body(payload)
        if body.get("dry_run"):
            # 网络探测可能耗时，必须在线程池中执行以避免阻塞事件循环。
            return await run_in_threadpool(
                _wrap_errors, msh.dry_run_mcp_server, body, probe=bool(body.get("probe", False)),
            )
        return await run_in_threadpool(_wrap_errors, msh.upsert_mcp_server, db, body)

    @app.put("/api/mcp/servers/{server_id}")
    def update_mcp_server(server_id: str, payload: dict[str, Any] = Body(...)) -> dict[str, Any]:
        return _wrap_errors(msh.upsert_mcp_server, db, {**_json_body(payload), "id": server_id})

    @app.post("/api/mcp/servers/{server_id}/toggle")
    def toggle_mcp_server(server_id: str) -> dict[str, Any]:
        server = _wrap_errors(msh.toggle_mcp_server, db, server_id)
        if server is None:
            raise HTTPException(status_code=404, detail=f"MCP 服务器不存在：{server_id}")
        return server

    @app.delete("/api/mcp/servers/{server_id}")
    def delete_mcp_server(server_id: str) -> dict[str, Any]:
        ok = _wrap_errors(msh.delete_mcp_server, db, server_id)
        if not ok:
            raise HTTPException(status_code=404, detail=f"MCP 服务器不存在：{server_id}")
        return {"ok": True}

    @app.get("/api/mcp/detect")
    def detect_mcp() -> dict[str, Any]:
        kwargs = {"home_dir": home_dir} if home_dir is not None else {}
        return _wrap_errors(msh.detect_local_mcp_servers, **kwargs)

    @app.post("/api/mcp/import-detected")
    def import_detected_mcp() -> dict[str, Any]:
        kwargs = {"home_dir": home_dir} if home_dir is not None else {}
        return _wrap_errors(msh.import_detected_mcp, db, **kwargs)

    @app.post("/api/mcp/sync")
    async def sync_mcp(payload: dict[str, Any] | None = Body(None)) -> dict[str, Any]:
        body = _json_body(payload)
        kwargs = _home_kwargs()
        return await run_in_threadpool(
            _wrap_errors,
            msh.sync_mcp_to_clis,
            db,
            targets=body.get("targets"),
            dry_run=bool(body.get("dry_run", False)),
            prune_disabled=bool(body.get("prune_disabled", False)),
            **kwargs,
        )

    # ---------- 技能 ----------
    @app.get("/api/skills")
    def list_skills(workspace_dir: str | None = Query(None)) -> dict[str, Any]:
        kwargs = _home_kwargs()
        # 显式工作区先按插件白名单校验，未授权值不得进入技能扫描函数。
        authorized_workspace = _plugin_workspace(workspace_dir)
        return {"skills": _wrap_errors(
            msh.list_skills, workspace_dir=authorized_workspace, **kwargs,
        )}

    @app.get("/api/skills/targets")
    async def list_skill_targets() -> dict[str, Any]:
        kwargs = {"home_dir": home_dir} if home_dir is not None else {}
        targets = await run_in_threadpool(_wrap_errors, msh.list_skill_targets, **kwargs)
        return {"targets": targets}

    @app.get("/api/skills/{slug}")
    def get_skill_detail(
        slug: str,
        layer: str = Query(""),
        workspace_dir: str | None = Query(None),
    ) -> dict[str, Any]:
        kwargs = _home_kwargs()
        # 列表与详情复用同一工作区授权，空值仍保持原有默认扫描行为。
        authorized_workspace = _plugin_workspace(workspace_dir)
        detail = _wrap_errors(
            msh.get_skill_detail, slug, layer=layer,
            workspace_dir=authorized_workspace, **kwargs,
        )
        if not detail:
            raise HTTPException(status_code=404, detail=f"技能不存在：{slug}")
        return detail

    @app.post("/api/skills/custom")
    async def save_custom_skill(payload: dict[str, Any] = Body(...)) -> dict[str, Any]:
        body = _json_body(payload)
        kwargs = {"home_dir": home_dir} if home_dir is not None else {}
        # 正文优先使用 body，旧客户端仅提供 content 时仍然兼容。
        content = str(body.get("body") or body.get("content") or "")
        result = await run_in_threadpool(
            _wrap_errors,
            msh.save_custom_skill,
            str(body.get("slug", "")),
            str(body.get("name", "")),
            str(body.get("description", "")),
            content,
            sync_cli_links=bool(body.get("sync_cli_links", True)),
            tags=body.get("tags"),
            sync_targets=body.get("sync_targets"),
            meta=body.get("meta"),
            **kwargs,
        )
        _clear_slash_cache()
        return result

    @app.post("/api/skills/custom/{slug}/sync")
    async def sync_custom_skill(slug: str, payload: dict[str, Any] | None = Body(None)) -> dict[str, Any]:
        body = _json_body(payload)
        kwargs = _home_kwargs()
        result = await run_in_threadpool(
            _wrap_errors, msh.sync_skill_links, slug, targets=body.get("targets"), **kwargs,
        )
        _clear_slash_cache()
        return result

    @app.delete("/api/skills/custom/{slug}")
    async def delete_custom_skill(slug: str) -> dict[str, Any]:
        kwargs = _home_kwargs()
        ok = await run_in_threadpool(_wrap_errors, msh.delete_custom_skill, slug, **kwargs)
        if not ok:
            raise HTTPException(status_code=404, detail=f"自定义技能不存在：{slug}")
        _clear_slash_cache()
        return {"ok": True}

    # ---------- Skill 与 MCP 市场 ----------
    @app.get("/api/market/skills")
    async def search_skill_market(
        q: str = Query(""),
        source: str = Query("all"),
        limit: int = Query(24, ge=1, le=60),
        refresh: bool = Query(False),
    ) -> dict[str, Any]:
        return await run_in_threadpool(
            _wrap_errors, mh.search_skill_market,
            query=q, source=source, limit=limit, refresh=refresh, **_home_kwargs(),
        )

    @app.post("/api/market/skills/inspect-repo")
    async def inspect_skill_repo(payload: dict[str, Any] = Body(...)) -> dict[str, Any]:
        body = _json_body(payload)
        target = body.get("repo") or body.get("url")
        if not isinstance(target, str) or not target.strip():
            raise HTTPException(status_code=400, detail="缺少 Skill 仓库地址")
        return await run_in_threadpool(
            _wrap_errors, mh.inspect_github_skill_repo, target.strip(),
            refresh=bool(body.get("refresh", False)), **_home_kwargs(),
        )

    @app.post("/api/market/skills/preview")
    async def preview_skill(payload: dict[str, Any] = Body(...)) -> dict[str, Any]:
        return await run_in_threadpool(_wrap_errors, mh.preview_market_skill, _json_body(payload))

    @app.post("/api/market/skills/install")
    async def install_skill(payload: dict[str, Any] = Body(...)) -> dict[str, Any]:
        result = await run_in_threadpool(
            _wrap_errors, mh.install_market_skill, _json_body(payload), **_home_kwargs(),
        )
        _clear_slash_cache()
        return result

    @app.get("/api/market/mcp")
    async def search_mcp_market(
        q: str = Query(""),
        source: str = Query("all"),
        limit: int = Query(24, ge=1, le=60),
        refresh: bool = Query(False),
    ) -> dict[str, Any]:
        return await run_in_threadpool(
            _wrap_errors, mh.search_mcp_market, db,
            query=q, source=source, limit=limit, refresh=refresh,
        )

    @app.post("/api/market/mcp/install")
    async def install_mcp(payload: dict[str, Any] = Body(...)) -> dict[str, Any]:
        return await run_in_threadpool(
            _wrap_errors, mh.install_market_mcp, db, _json_body(payload), **_home_kwargs(),
        )
    # ---------- 助手 ----------
    @app.get("/api/assistants")
    def list_assistants() -> dict[str, Any]:
        return {"assistants": msh.list_assistants(db)}

    @app.post("/api/assistants")
    def upsert_assistant(payload: dict[str, Any] = Body(...)) -> dict[str, Any]:
        return _wrap_errors(msh.upsert_custom_assistant, db, _json_body(payload))

    @app.delete("/api/assistants/{assistant_id}")
    def delete_assistant(assistant_id: str) -> dict[str, Any]:
        ok = _wrap_errors(msh.delete_custom_assistant, db, assistant_id)
        if not ok:
            raise HTTPException(status_code=404, detail=f"助手不存在：{assistant_id}")
        return {"ok": True}

    # ---------- 会话协作开关 ----------
    @app.get("/api/threads/{thread_id}/cowork")
    def get_cowork(thread_id: str) -> dict[str, Any]:
        return msh.get_thread_cowork_state(db, thread_id)

    @app.put("/api/threads/{thread_id}/cowork")
    def set_cowork(thread_id: str, payload: dict[str, Any] = Body(...)) -> dict[str, Any]:
        body = _json_body(payload)
        return _wrap_errors(
            msh.set_thread_cowork_state,
            db,
            thread_id,
            enabled_skills=body.get("enabled_skills"),
            disabled_skills=body.get("disabled_skills"),
            assistant_id=body.get("assistant_id"),
        )

    # ---------- 工作区预览 ----------
    def _allowed() -> list[dict[str, Any]]:
        return get_allowed_workspaces()

    def _ws_arg(workspace: str | None) -> str | None:
        # 产物与全局只读作用域哨兵值必须原样透传，交由 workspace_preview 做严格白名单校验。
        if workspace in (wp.ARTIFACT_WORKSPACE_TOKEN, wp.GLOBAL_READONLY_WORKSPACE_TOKEN):
            return workspace
        # 兼容按工作区 id 传参：命中允许列表的 id 时替换为对应路径
        if workspace:
            for item in _allowed():
                if isinstance(item, dict) and item.get("id") == workspace:
                    return str(item.get("path") or workspace)
        return workspace

    @app.get("/file-preview")
    def file_preview_page() -> Response:
        """返回轻量独立的浏览器新标签页文件预览页（不缓存 HTML 便于更新）。"""
        candidates: list[Path] = []
        if app_root is not None:
            candidates.append(Path(app_root) / "static" / "file_preview.html")
        candidates.extend([
            Path(config.STATIC_DIR) / "file_preview.html",
            Path(config.APP_ROOT) / "static" / "file_preview.html",
            Path(__file__).resolve().parents[1] / "static" / "file_preview.html",
        ])
        for page in candidates:
            if page.is_file():
                return FileResponse(
                    page, media_type="text/html", headers={"Cache-Control": "no-cache"},
                )
        raise HTTPException(status_code=404, detail="文件预览页不存在")

    @app.get("/api/preview/tools")
    def preview_tools() -> dict[str, Any]:
        return wp.get_office_tools_status()

    @app.get("/api/preview/tree")
    def preview_tree(
        workspace: str | None = Query(None),
        rel_dir: str = Query(""),
        max_depth: int = Query(2),
        limit: int = Query(250),
    ) -> dict[str, Any]:
        return _wrap_errors(
            wp.list_workspace_tree, _ws_arg(workspace), _allowed(), rel_dir=rel_dir,
            max_depth=max_depth, limit=limit,
        )

    @app.get("/api/preview/stat")
    def preview_stat(workspace: str | None = Query(None), path: str = Query("")) -> dict[str, Any]:
        return _wrap_errors(wp.stat_preview_file, _ws_arg(workspace), path, _allowed())

    @app.get("/api/preview/file")
    def preview_read(workspace: str | None = Query(None), path: str = Query("")) -> dict[str, Any]:
        try:
            return wp.read_preview_file(_ws_arg(workspace), path, _allowed())
        except PermissionError as exc:
            raise HTTPException(status_code=403, detail=f"没有访问权限：{exc}") from exc
        except FileNotFoundError as exc:
            raise HTTPException(status_code=404, detail=f"目标不存在：{exc}") from exc
        except ValueError as exc:
            # 文件缺失属于客户端可预期的 404，其余参数错误仍为 400
            status = 404 if "不存在" in str(exc) else 400
            raise HTTPException(status_code=status, detail=str(exc)) from exc

    @app.put("/api/preview/file")
    def preview_save(payload: dict[str, Any] = Body(...)) -> dict[str, Any]:
        body = _json_body(payload)
        return _wrap_errors(
            wp.save_preview_file,
            _ws_arg(body.get("workspace") if isinstance(body.get("workspace"), str) else None),
            str(body.get("path", "")),
            str(body.get("content", "")),
            _allowed(),
            expected_mtime_ns=body.get("expected_mtime_ns"),
        )

    @app.get("/api/preview/raw")
    async def preview_raw(
        workspace: str | None = Query(None),
        path: str = Query(""),
        w: int | None = Query(None),
        download: bool = Query(False),
    ) -> Response:
        # 解析目标并按类型返回原始内容；HTML 与 SVG 分别使用对应沙箱 CSP 头
        info = _wrap_errors(
            wp.resolve_authorized_readonly_file,
            path, _ws_arg(workspace), _allowed(),
            require_exists=True, strict=False,
        )
        target = info["target"]
        kind, _lang = wp.classify_preview_kind(target)
        # download=True 时附加 RFC 5987 附件下载头（attachment），原 inline 行为保持不变
        download_headers = wp.build_download_headers(target) if download else {}
        if kind == "html" or target.suffix.lower() in (".html", ".htm"):
            return FileResponse(target, media_type="text/html",
                                headers={**_HTML_RAW_HEADERS, **download_headers})
        # SVG 原图（含压缩变体）不走 HTML 的 allow-scripts，也不进入位图缩略图分支。
        if target.suffix.lower() in (".svg", ".svgz"):
            return FileResponse(target, headers={**_SVG_RAW_HEADERS, **download_headers})
        # 图片携带 w 时按需转码为 WebP，其余分支保持原有响应
        if kind == "image" and w is not None:
            serve_path, serve_mime, extra_headers = await run_in_threadpool(
                lm.maybe_make_thumbnail, target, None, w,
            )
            return FileResponse(
                serve_path,
                media_type=serve_mime,
                headers={
                    "X-Content-Type-Options": "nosniff",
                    "Content-Security-Policy": "sandbox; default-src 'none'",
                    "Cache-Control": "private, max-age=86400",
                    **download_headers,
                    **extra_headers,
                },
            )
        return FileResponse(target, headers={"X-Content-Type-Options": "nosniff", **download_headers})

    @app.get("/api/preview/resolve")
    def preview_resolve(
        workspace_dir: str | None = Query(None),
        path: str = Query(""),
    ) -> dict[str, Any]:
        """把本地文件路径解析为预览定位信息。

        解析顺序：当前工作区 -> 跨已授权工作区兜底 -> HOME_DIR 只读产物白名单；
        同时剥离 :line / #Lstart-Lend 行号锚点并返回 line_start/line_end。
        """
        raw_ws = _ws_arg(workspace_dir)
        info = _wrap_errors(wp.resolve_preview_location, raw_ws, path, _allowed())
        return {
            'ok': True,
            'scope': info['scope'],
            'readonly': info['readonly'],
            'workspace_dir': info['workspace_dir'],
            'rel_path': info['rel_path'],
            'full_path': info['full_path'],
            'name': info['name'],
            'is_dir': info['is_dir'],
            'line_start': info['line_start'],
            'line_end': info['line_end'],
        }

    def _allow_legacy_local_image_fallback(
        raw_path: str, ws: str | None, allowed: list[dict[str, Any]],
    ) -> bool:
        """统一解析拒绝后，仅允许旧 local_media 白名单根（/tmp 等）继续走兼容校验。

        位于 HOME_DIR、系统目录、任一已授权工作区（含软链逃逸前的词法路径）或
        含 .. / 敏感路径片段的请求一律不回落，确保产物隐藏路径与越权软链仍被拒绝。
        """
        text = (raw_path or "").strip()
        if not text or "\x00" in text or ".." in Path(text).parts:
            return False
        if (re.match(r"^(?:/[A-Za-z]:[\\/]|[A-Za-z]:[\\/])", text)
                or text.startswith("\\\\")):
            return True  # 交由 local_media 返回明确的 Windows 路径参数错误
        candidate = Path(text)
        if not candidate.is_absolute():
            return False
        lexical = Path(os.path.normpath(text))
        try:
            real = candidate.resolve()
        except (OSError, RuntimeError):
            return False
        try:
            home = Path(wp.HOME_DIR).resolve()
        except (OSError, RuntimeError):
            return False
        system_roots = tuple(
            Path(item) for item in ("/etc", "/proc", "/sys", "/dev", "/boot", "/root")
        )
        workspace_roots: list[Path] = []
        for item in allowed or ():
            raw = item.get("path") if isinstance(item, dict) else item
            if not raw:
                continue
            try:
                workspace_roots.append(Path(str(raw)).expanduser().resolve())
            except (OSError, RuntimeError):
                continue
        for probe in (lexical, real):
            if probe == Path("/") or probe == home or probe.is_relative_to(home):
                return False
            if any(probe == root or probe.is_relative_to(root) for root in system_roots):
                return False
            if any(probe == root or probe.is_relative_to(root) for root in workspace_roots):
                return False
        try:
            app_root = Path(config.APP_ROOT).resolve()
        except (OSError, RuntimeError):
            app_root = None
        legacy_roots = [Path("/tmp"), Path("/var/tmp"), Path("/opt"), Path("/data/apps")]
        if app_root is not None:
            legacy_roots.append(app_root)
        return any(real == root or real.is_relative_to(root) for root in legacy_roots)

    @app.get("/api/local-image")
    async def local_image(
        path: str = Query(""),
        thread_id: str | None = Query(None),
        workspace: str | None = Query(None),
        w: int | None = Query(None),
    ) -> FileResponse:
        # 云端对话中的本机图片只读代理：统一走只读授权解析（工作区/跨工作区/产物白名单）
        thread_workspace = None
        if thread_id:
            thread = db.get_thread(thread_id)
            if isinstance(thread, dict):
                thread_workspace = thread.get("workspace_dir")
        ws = thread_workspace or _ws_arg(workspace)
        allowed = _allowed()
        effective_ws = ws
        if not effective_ws:
            for item in allowed:
                raw_ws = item.get("path") if isinstance(item, dict) else item
                if raw_ws:
                    effective_ws = str(raw_ws)
                    break
        normalized = wp.normalize_local_file_input(path)
        target: Path | None = None
        media_type = ""
        unified_error: Exception | None = None
        try:
            info = wp.resolve_authorized_readonly_file(
                normalized, effective_ws, allowed, require_exists=True,
            )
            target = info["target"]
        except (PermissionError, FileNotFoundError, ValueError) as exc:
            unified_error = exc
        try:
            if target is not None:
                suffix = target.suffix.lower()
                if suffix not in lm.IMAGE_EXT_MIME:
                    raise HTTPException(status_code=403, detail="没有访问权限：仅允许读取图片文件")
                media_type = lm.IMAGE_EXT_MIME[suffix]
                lm._check_name_safety(str(target))
                lm._validate_file(target, max_bytes=lm.MAX_LOCAL_IMAGE_BYTES)
            else:
                if not _allow_legacy_local_image_fallback(normalized, effective_ws, allowed):
                    if isinstance(unified_error, PermissionError):
                        raise unified_error
                    if isinstance(unified_error, FileNotFoundError):
                        raise unified_error
                    if isinstance(unified_error, ValueError):
                        raise unified_error
                    raise PermissionError("不允许访问该路径")
                target, media_type = lm.resolve_local_image(
                    path, allowed, thread_workspace=ws,
                )
        except lm.LocalImageUnsupportedError as exc:
            raise HTTPException(status_code=415, detail=f"不支持的图片格式：{exc}") from exc
        except lm.LocalImageTooLargeError as exc:
            raise HTTPException(status_code=413, detail=f"图片过大：{exc}") from exc
        except PermissionError as exc:
            raise HTTPException(status_code=403, detail=f"没有访问权限：{exc}") from exc
        except FileNotFoundError as exc:
            raise HTTPException(status_code=404, detail=f"目标不存在：{exc}") from exc
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=f"请求参数无效：{exc}") from exc
        # 转码在事件循环外执行；未命中时生成并落盘 WebP 缓存
        serve_path, serve_mime, extra_headers = await run_in_threadpool(
            lm.maybe_make_thumbnail, target, media_type, w,
        )
        return FileResponse(
            serve_path,
            media_type=serve_mime,
            headers={
                "Content-Security-Policy": "sandbox; default-src 'none'",
                "X-Content-Type-Options": "nosniff",
                "Cache-Control": "private, max-age=86400",
                **extra_headers,
            },
        )

    @app.get("/api/preview/office-pdf")
    async def preview_office_pdf(
        workspace: str | None = Query(None), path: str = Query(""),
    ) -> FileResponse:
        # Office 渲染耗时较长，放入线程池执行
        cache = Path(preview_cache_dir) if preview_cache_dir is not None else None
        try:
            pdf_path = await run_in_threadpool(
                wp.render_office_to_pdf, _ws_arg(workspace), path, _allowed(),
                cache_dir=cache, timeout=35,
            )
        except PermissionError as exc:
            raise HTTPException(status_code=403, detail=f"没有访问权限：{exc}") from exc
        except FileNotFoundError as exc:
            raise HTTPException(status_code=404, detail=f"目标不存在：{exc}") from exc
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=f"请求参数无效：{exc}") from exc
        return FileResponse(pdf_path, media_type="application/pdf")

    @app.get("/api/preview/git-history")
    def preview_git_history(
        workspace: str | None = Query(None), path: str = Query(""), limit: int = Query(20),
    ) -> dict[str, Any]:
        return _wrap_errors(wp.list_file_git_history, _ws_arg(workspace), path, _allowed(), limit=limit)

    @app.get("/api/preview/git-revision")
    def preview_git_revision(
        workspace: str | None = Query(None), path: str = Query(""), rev: str = Query(""),
    ) -> dict[str, Any]:
        return _wrap_errors(wp.read_file_git_revision, _ws_arg(workspace), path, rev, _allowed())

    # ---------- CLI 发现 ----------
    def _registry_proxy_url(request: Request | None, exit_id: str) -> str | None:
        """优先使用已装配出口路由；独立测试/未装配应用安全回退默认连接。"""
        # getattr 兼容未挂载 exit_router 的独立 FastAPI 应用，避免空 Body 前 500。
        router = getattr(app.state, "exit_router", None) if request is not None else None
        if router is None and get_exit_router is not None:
            try:
                router = get_exit_router()
            except Exception:
                router = None
        resolver = getattr(router, "proxy_url_for", None)
        if not callable(resolver):
            return None
        chosen = cd._pick_exit(exit_id, cd._exits())
        if chosen == config.get_default_direct_exit_id(cd._exits()):
            return None
        try:
            return str(resolver(chosen) or "") or None
        except Exception:
            # 出口未就绪不阻断同步，urllib 使用自身安全默认配置。
            return None

    @app.post("/api/cli-discovery/sync-registry")
    async def cli_discovery_sync_registry(payload: dict[str, Any] | None = Body(None),
                                          request: Request = None) -> dict[str, Any]:
        body = _json_body(payload)
        proxy_url = _registry_proxy_url(request, str(body.get("exit_id") or "auto"))
        synced = await run_in_threadpool(
            _wrap_errors, cd.sync_acp_registry, db, proxy_url=proxy_url)
        scan = await run_in_threadpool(_wrap_errors, cd.scan_discovered_clis, db=db, force=True)
        return {**synced, "scan": scan}

    @app.get("/api/cli-discovery")
    def cli_discovery_scan(
        force: bool = Query(False), request: Request = None,
    ) -> dict[str, Any]:
        return _wrap_errors(cd.scan_discovered_clis, db=db, force=force)

    @app.post("/api/cli-discovery/toggle")
    def cli_discovery_toggle(payload: dict[str, Any] = Body(...)) -> dict[str, Any]:
        body = _json_body(payload)
        return _wrap_errors(
            cd.toggle_discovered_cli,
            db,
            str(body.get("cli_id", "")),
            bool(body.get("enabled", False)),
            default_exit=str(body.get("default_exit", "auto")),
        )

    @app.post("/api/cli-discovery/custom")
    def cli_discovery_register(payload: dict[str, Any] = Body(...)) -> dict[str, Any]:
        return _wrap_errors(cd.register_custom_cli, db, _json_body(payload))

    @app.delete("/api/cli-discovery/custom/{cli_id}")
    def cli_discovery_delete(cli_id: str) -> dict[str, Any]:
        ok = _wrap_errors(cd.delete_custom_cli, db, cli_id)
        if not ok:
            raise HTTPException(status_code=404, detail=f"自定义 CLI 不存在：{cli_id}")
        return {"ok": True}

    @app.get("/api/builtin-agent")
    def builtin_agent_status() -> dict[str, Any]:
        status = cd.get_builtin_agent_status(db)
        # 永不在响应中回显明文 API Key
        if isinstance(status, dict):
            status.pop("api_key", None)
        return status

    @app.post("/api/builtin-agent")
    def builtin_agent_configure(payload: dict[str, Any] = Body(...)) -> dict[str, Any]:
        body = _json_body(payload)
        result = _wrap_errors(
            cd.configure_builtin_agent,
            db,
            preset_id=str(body.get("preset_id", "openai")),
            api_key=str(body.get("api_key", "")),
            base_url=str(body.get("base_url", "")),
            model=str(body.get("model", "")),
            default_exit=str(body.get("default_exit", "oracle_sg")),
            name=str(body.get("name", "")),
        )
        if isinstance(result, dict):
            result.pop("api_key", None)
        return result

    # ---------- 定时任务与子代理面板 ----------
    @app.get("/api/cron/presets")
    def cron_presets() -> dict[str, Any]:
        return {"presets": cbo.CRON_PRESETS}

    @app.post("/api/cron/preview")
    def cron_preview(payload: dict[str, Any] = Body(...)) -> dict[str, Any]:
        body = _json_body(payload)
        result = _wrap_errors(
            cbo.preview_schedule_runs,
            str(body.get("schedule_kind", "")),
            cron_expr=str(body.get("cron_expr", "")),
            interval_minutes=body.get("interval_minutes"),
            daily_time=str(body.get("daily_time", "")),
            run_at=body.get("run_at"),
            tz_name=str(body.get("tz_name") or "") or config.get_timezone_name(),
            count=int(body.get("count", 5)),
        )
        # 底层对非法参数收敛为 ok=False，路由层转换为 400
        if isinstance(result, dict) and result.get("ok") is False:
            raise HTTPException(status_code=400, detail=str(result.get("error") or "调度参数无效"))
        return result

    @app.post("/api/cron/parse-natural")
    def cron_parse_natural(payload: dict[str, Any] = Body(...)) -> dict[str, Any]:
        body = _json_body(payload)
        return _wrap_errors(
            cbo.parse_natural_schedule_zh,
            str(body.get("text", "")),
            tz_name=str(body.get("tz_name") or "") or config.get_timezone_name(),
        )

    @app.get("/api/threads/{thread_id}/subagent-board")
    def subagent_board(thread_id: str, limit: int = Query(80)) -> dict[str, Any]:
        return _wrap_errors(cbo.build_subagent_board, db, thread_id, limit=limit)
