"""Workbot 记忆统一只读插件（v2 · 5 工具契约，CONTRACT-V2 §2.4）。

设计分工：
  - 日常跨会话增量召回由 Workbot 流前纯算法三路引擎（<200ms，0 LLM）完成，并以紧凑同构 JSON
    （`[MEMORY_CONTEXT]{"fetch":...,"blocks":[...]}[/MEMORY_CONTEXT]`）附着在当轮 user 消息前；
  - 当主模型需要主动检索更多历史、查看时间线演变、展开 `truncated != false` 的完整 Q↔A（含 reasoning），
    或查看 `block.attachments` 里的外部冷附件原文时，直接调用本插件提供的 5 个统一只读工具。

配置环境变量（放于 Hermes .env）：
  - WORKBOT_URL:   Workbot 内网地址，默认 http://chatbot:3000
  - WORKBOT_TOKEN: Workbot 访问令牌（对应 /opt/chatbot/data/auth-token）
"""
from __future__ import annotations

import json
import logging
import os
import re
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Dict, Optional

logger = logging.getLogger(__name__)

_SAFE_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,160}$")
_REQUEST_TIMEOUT_S = 10.0


def _env(name: str, default: str = "") -> str:
    val: Optional[str] = None
    try:
        from agent.secret_scope import get_secret
        val = get_secret(name)
    except Exception:  # noqa: BLE001
        val = None
    if not val:
        val = os.getenv(name, "")
    return str(val or "").strip() or default


def _base_url() -> str:
    return _env("WORKBOT_URL", "http://chatbot:3000").rstrip("/")


def _token() -> str:
    return _env("WORKBOT_TOKEN", "")


def _check_available() -> bool:
    return bool(_token())


def _json_dumps(obj: Any) -> str:
    return json.dumps(obj, ensure_ascii=False)


def _err(message: str, **extra: Any) -> str:
    return _json_dumps({"ok": False, "error": message, **extra})


def _http_get_json(path: str, params: Dict[str, Any]) -> Dict[str, Any]:
    tok = _token()
    if not tok:
        return {"ok": False, "error": "WORKBOT_TOKEN 未配置，无法连接 Workbot 记忆服务"}
    clean_params = {k: str(v) for k, v in params.items() if v is not None and str(v) != ""}
    qs = urllib.parse.urlencode(clean_params)
    url = f"{_base_url()}{path}" + (f"?{qs}" if qs else "")
    req = urllib.request.Request(
        url,
        method="GET",
        headers={
            "Authorization": f"Bearer {tok}",
            "Accept": "application/json",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=_REQUEST_TIMEOUT_S) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
            data = json.loads(raw)
            if isinstance(data, dict):
                return data
            return {"ok": True, "data": data}
    except urllib.error.HTTPError as exc:
        body = ""
        try:
            body = exc.read().decode("utf-8", errors="replace")[:300]
        except Exception:  # noqa: BLE001
            pass
        msg = f"Workbot API HTTP {exc.code}"
        if body:
            try:
                parsed = json.loads(body)
                if isinstance(parsed, dict) and parsed.get("error"):
                    msg = f"{msg}: {parsed['error']}"
                else:
                    msg = f"{msg}: {body}"
            except Exception:  # noqa: BLE001
                msg = f"{msg}: {body}"
        return {"ok": False, "status": exc.code, "error": msg}
    except Exception as exc:  # noqa: BLE001
        logger.warning("workbot-memory GET %s failed: %s", path, exc)
        return {"ok": False, "error": f"连接 Workbot 记忆服务失败: {exc}"}


def _schema(name: str, description: str, properties: Dict[str, Any], required=None) -> Dict[str, Any]:
    params: Dict[str, Any] = {"type": "object", "properties": properties, "additionalProperties": False}
    if required:
        params["required"] = required
    return {"name": name, "description": description, "parameters": params}


MEMORY_SEARCH_SCHEMA = _schema(
    "memory_search",
    "跨会话检索历史问答 Block（统一合并触发场景、原文混合检索与实体索引，返回紧凑结构化 JSON 块列表）。"
    "当当前上下文未包含所需历史事实时调用；若返回块标注 truncated!=false 可再用 memory_read_block 读完整原文。",
    {
        "query": {"type": "string", "description": "聚焦核心实体或问题意图的搜索词（必填）。"},
        "entity": {"type": "string", "description": "可选：按具体专名实体精确拉齐跨会话历史块。"},
        "dateFrom": {"type": "string", "description": "可选：起始日期 YYYY-MM-DD。"},
        "dateTo": {"type": "string", "description": "可选：结束日期 YYYY-MM-DD。"},
        "includeSuperseded": {"type": "boolean", "description": "可选：默认 false；排查旧版或演变过程时传 true。"},
        "limit": {"type": "integer", "minimum": 1, "maximum": 15, "description": "最多返回条数（默认 8，上限 15）。"},
    },
    required=["query"],
)

MEMORY_TIMELINE_SCHEMA = _schema(
    "memory_timeline",
    "按时间顺序浏览历史对话 Block 目录（支持按日期窗口、会话或具体实体过滤，包含版本覆盖标记与挂载附件指针）。",
    {
        "dateFrom": {"type": "string", "description": "可选：起始日期 YYYY-MM-DD。"},
        "dateTo": {"type": "string", "description": "可选：结束日期 YYYY-MM-DD。"},
        "sessionId": {"type": "string", "description": "可选：限定单条会话 sessionId。"},
        "entity": {"type": "string", "description": "可选：限定具体实体名。"},
        "includeSuperseded": {"type": "boolean", "description": "可选：默认 true（展示完整演进脉络）。"},
        "order": {"type": "string", "enum": ["asc", "desc"], "description": "默认 asc（从旧到新）；查最近动态传 desc。"},
        "limit": {"type": "integer", "minimum": 1, "maximum": 50, "description": "返回条数（默认 20，上限 50）。"},
    },
)

MEMORY_READ_BLOCK_SCHEMA = _schema(
    "memory_read_block",
    "按 blockId 无损读取历史问答 Block 的完整原文（支持 offset/limit 精确翻页、part=all|user|assistant|reasoning，"
    "或传 match 对原件 100% 全文核验关键词）。当注入块标注 truncated!=false 时调用。",
    {
        "blockId": {"type": "string", "description": "记忆块给出的 blockId（必填）。"},
        "part": {
            "type": "string",
            "enum": ["all", "user", "assistant", "reasoning"],
            "description": "读取范围：all（完整 Q↔A，默认）、user、assistant 或 reasoning。",
        },
        "offset": {"type": "integer", "minimum": 0, "description": "起始字符偏移量（默认 0；续读传 nextOffset）。"},
        "limit": {"type": "integer", "minimum": 500, "maximum": 16000, "description": "单页最大字符数（默认 8000，上限 16000）。"},
        "match": {"type": "string", "description": "可选：对原件 100% 全文扫描核验关键词（支持 | 分隔多词）。"},
        "includeNeighbors": {"type": "boolean", "description": "是否顺带返回同会话上一轮/下一轮 blockId 与预览（默认 false）。"},
    },
    required=["blockId"],
)

MEMORY_SEARCH_ATTACHMENTS_SCHEMA = _schema(
    "memory_search_attachments",
    "按关键词全库反查外部附件冷文件（工具输出、MCP 返回、联网搜索来源、上传文件或工作台快照），"
    "定位到 attachmentId 后再调用 memory_read_attachment 精读核验。",
    {
        "query": {"type": "string", "description": "聚焦实体的搜索关键词（报错文字、字段名、文件名等，必填）。"},
        "kind": {
            "type": "string",
            "enum": ["tool_output", "mcp_output", "web_search", "file", "surface"],
            "description": "可选：限定附件类型。",
        },
        "limit": {"type": "integer", "minimum": 1, "maximum": 15, "description": "最多返回条数（默认 8，上限 15）。"},
    },
    required=["query"],
)

MEMORY_READ_ATTACHMENT_SCHEMA = _schema(
    "memory_read_attachment",
    "按 attachmentId 无损分页或全文核验读取历史 Block 挂载的外部附件冷文件（工具输出、文件原文、搜索来源等）。",
    {
        "attachmentId": {"type": "string", "description": "block.attachments 给出的 attachmentId（必填）。"},
        "offset": {"type": "integer", "minimum": 0, "description": "精确分页起始偏移量（传 0 从头翻页，或传 nextOffset 续读）。"},
        "limit": {"type": "integer", "minimum": 500, "maximum": 16000, "description": "单页最大字符数（默认 8000，上限 16000）。"},
        "focus": {"type": "string", "description": "可选：未传 offset/match 时围绕关键词居中截取。"},
        "match": {"type": "string", "description": "可选：对附件 100% 原文按行精确核验关键词（支持 | 分隔多词）。"},
    },
    required=["attachmentId"],
)


def handle_search(args: Dict[str, Any], **_kw: Any) -> str:
    query = str(args.get("query") or "").strip()
    if not query:
        return _err("无效的 query：请提供非空搜索关键词")
    params: Dict[str, Any] = {"q": query[:200]}
    if args.get("entity"):
        params["entity"] = str(args["entity"]).strip()[:80]
    if args.get("dateFrom"):
        params["dateFrom"] = str(args["dateFrom"]).strip()[:16]
    if args.get("dateTo"):
        params["dateTo"] = str(args["dateTo"]).strip()[:16]
    if args.get("includeSuperseded") is True:
        params["includeSuperseded"] = "1"
    if args.get("limit") is not None:
        try:
            params["limit"] = max(1, min(15, int(args["limit"])))
        except (TypeError, ValueError):
            params["limit"] = 8
    data = _http_get_json("/api/memory/search", params)
    if data.get("ok") and isinstance(data.get("payload"), dict):
        return _json_dumps(data["payload"])
    return _json_dumps(data)


def handle_timeline(args: Dict[str, Any], **_kw: Any) -> str:
    params: Dict[str, Any] = {}
    if args.get("dateFrom"):
        params["dateFrom"] = str(args["dateFrom"]).strip()[:16]
    if args.get("dateTo"):
        params["dateTo"] = str(args["dateTo"]).strip()[:16]
    if args.get("sessionId"):
        sid = str(args["sessionId"]).strip()
        if not _SAFE_ID_RE.match(sid):
            return _err("无效的 sessionId")
        params["sessionId"] = sid
    if args.get("entity"):
        params["entity"] = str(args["entity"]).strip()[:80]
    if args.get("includeSuperseded") is False:
        params["includeSuperseded"] = "0"
    if args.get("order") in ("asc", "desc"):
        params["order"] = args["order"]
    if args.get("limit") is not None:
        try:
            params["limit"] = max(1, min(50, int(args["limit"])))
        except (TypeError, ValueError):
            params["limit"] = 20
    data = _http_get_json("/api/memory/timeline", params)
    return _json_dumps(data)


def handle_read_block(args: Dict[str, Any], **_kw: Any) -> str:
    block_id = str(args.get("blockId") or "").strip()
    if not block_id or not _SAFE_ID_RE.match(block_id):
        return _err("无效的 blockId（仅允许字母、数字、下划线与连字符）")
    params: Dict[str, Any] = {}
    if args.get("offset") is not None:
        try:
            params["offset"] = max(0, int(args["offset"]))
        except (TypeError, ValueError):
            params["offset"] = 0
    if args.get("limit") is not None:
        try:
            params["limit"] = max(500, min(16000, int(args["limit"])))
        except (TypeError, ValueError):
            params["limit"] = 8000
    part = str(args.get("part") or "all").strip().lower()
    if part in ("all", "user", "assistant", "reasoning"):
        params["part"] = part
    match = str(args.get("match") or "").strip()
    if match:
        params["match"] = match[:160]
    if args.get("includeNeighbors") is True:
        params["neighbors"] = "1"
    data = _http_get_json(f"/api/memory/blocks/{block_id}", params)
    return _json_dumps(data)


def handle_search_attachments(args: Dict[str, Any], **_kw: Any) -> str:
    query = str(args.get("query") or "").strip()
    if not query:
        return _err("无效的 query：请提供非空搜索关键词")
    params: Dict[str, Any] = {"q": query[:160]}
    kind = str(args.get("kind") or "").strip()
    if kind in ("tool_output", "mcp_output", "web_search", "file", "surface"):
        params["kind"] = kind
    if args.get("limit") is not None:
        try:
            params["limit"] = max(1, min(15, int(args["limit"])))
        except (TypeError, ValueError):
            params["limit"] = 8
    data = _http_get_json("/api/memory/attachments/search", params)
    return _json_dumps(data)


def handle_read_attachment(args: Dict[str, Any], **_kw: Any) -> str:
    att_id = str(args.get("attachmentId") or "").strip()
    if not att_id or not _SAFE_ID_RE.match(att_id):
        return _err("无效的 attachmentId（仅允许字母、数字、下划线与连字符）")
    params: Dict[str, Any] = {}
    if args.get("offset") is not None:
        try:
            params["offset"] = max(0, int(args["offset"]))
        except (TypeError, ValueError):
            params["offset"] = 0
    if args.get("limit") is not None:
        try:
            params["limit"] = max(500, min(16000, int(args["limit"])))
        except (TypeError, ValueError):
            params["limit"] = 8000
    focus = str(args.get("focus") or "").strip()
    if focus:
        params["focus"] = focus[:160]
    match = str(args.get("match") or "").strip()
    if match:
        params["match"] = match[:160]
    data = _http_get_json(f"/api/memory/attachments/{att_id}", params)
    return _json_dumps(data)


def register(ctx: Any) -> None:
    """Register the 5 unified Workbot read-only memory tools with Hermes."""
    ctx.register_tool(
        name="memory_search",
        toolset="workbot_memory",
        schema=MEMORY_SEARCH_SCHEMA,
        handler=handle_search,
        check_fn=_check_available,
        emoji="🔍",
    )
    ctx.register_tool(
        name="memory_timeline",
        toolset="workbot_memory",
        schema=MEMORY_TIMELINE_SCHEMA,
        handler=handle_timeline,
        check_fn=_check_available,
        emoji="🗓️",
    )
    ctx.register_tool(
        name="memory_read_block",
        toolset="workbot_memory",
        schema=MEMORY_READ_BLOCK_SCHEMA,
        handler=handle_read_block,
        check_fn=_check_available,
        emoji="📖",
    )
    ctx.register_tool(
        name="memory_search_attachments",
        toolset="workbot_memory",
        schema=MEMORY_SEARCH_ATTACHMENTS_SCHEMA,
        handler=handle_search_attachments,
        check_fn=_check_available,
        emoji="🔦",
    )
    ctx.register_tool(
        name="memory_read_attachment",
        toolset="workbot_memory",
        schema=MEMORY_READ_ATTACHMENT_SCHEMA,
        handler=handle_read_attachment,
        check_fn=_check_available,
        emoji="📎",
    )
