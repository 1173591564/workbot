"""Workbot 记忆截断逃生插件 —— 为 Hermes 主模型提供无损分页读取能力。

设计分工：
  - 日常跨会话检索仍由 Workbot 流前脚手架（FTS5 + Int8 向量 + Cross-Encoder Reranker + 纯图书管理员）完成；
  - 仅当流前注入的【跨会话历史参考】/【跨会话深度检索证据】出现「截断提示 (blockId=...)」或
    「未展开外部细节 (detailId=...)」，且主模型需要完整 Q↔A 原文或原始工具输出做精细规划时，
    调用本插件提供的只读分页工具拉取剩余内容，绝不修改任何会话数据。

配置环境变量（放于 Hermes .env）：
  - WORKBOT_URL:   Workbot 内网地址，默认 http://chatbot:3000（同 Docker agentnet 网络直连）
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

_SAFE_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,128}$")
_REQUEST_TIMEOUT_S = 10.0


def _env(name: str, default: str = "") -> str:
    val: Optional[str] = None
    try:
        from agent.secret_scope import get_secret
        val = get_secret(name)
    except Exception:  # noqa: BLE001 — 脱离 Hermes 单测或未启 multiplex 时回退 os.getenv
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


def _json_dumps(obj: Dict[str, Any]) -> str:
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


MEMORY_READ_BLOCK_SCHEMA = _schema(
    "memory_read_block",
    "按 blockId 无损分页读取历史问答 Block（完整 Q↔A 原文）。"
    "仅当上下文的【跨会话历史参考】/【跨会话深度检索证据】出现「截断提示 (blockId=...)」"
    "且你需要查看被截断的完整原文来做精细规划时调用。"
    "若返回 hasMore=true，继续传 offset=nextOffset 翻页直到看全。",
    {
        "blockId": {
            "type": "string",
            "description": "截断提示或相邻指针给出的 blockId（必填）。",
        },
        "offset": {
            "type": "integer",
            "minimum": 0,
            "description": "起始字符偏移量（默认 0；续读下一页时传上次返回的 nextOffset）。",
        },
        "limit": {
            "type": "integer",
            "minimum": 500,
            "maximum": 16000,
            "description": "单页最多读取字符数（默认 8000，最大 16000）。",
        },
        "part": {
            "type": "string",
            "enum": ["all", "user", "assistant"],
            "description": "读取范围：all（完整 Q↔A，默认）、user（仅用户提问）、assistant（仅助手回复）。",
        },
        "match": {
            "type": "string",
            "description": "可选：对原件 100% 全文精确核验关键词（大小写不敏感，支持用 | 分隔多词）；命中返回行上下文，0 命中明确证明全文不存在。",
        },
        "includeNeighbors": {
            "type": "boolean",
            "description": "是否顺带返回同会话上一轮/下一轮 Block 的简短预览与 blockId（默认 false）。",
        },
    },
    required=["blockId"],
)

MEMORY_READ_DETAIL_SCHEMA = _schema(
    "memory_read_detail",
    "按 detailId 无损分页或全文核验读取某轮历史问答挂载的 Tier 3 外部细节冷快照"
    "（MCP/工具原始返回、历史长附件、联网搜索来源或工作台数据）。"
    "仅当上下文提示 detailId=... 且你需要核对原始外部数据时调用；"
    "传 match 可对 100% 原件全文一次性核验关键词是否存在；若分页返回 hasMore=true，继续传 offset=nextOffset 续读。",
    {
        "detailId": {
            "type": "string",
            "description": "上下文或 memory_read_block 返回的 detailId（形如 dt-...，必填）。",
        },
        "offset": {
            "type": "integer",
            "minimum": 0,
            "description": "精确分页起始偏移量（传 0 从头分页，或传上次返回的 nextOffset 续读；不传则按 focus 居中截取）。",
        },
        "limit": {
            "type": "integer",
            "minimum": 500,
            "maximum": 16000,
            "description": "单页最多读取字符数（默认 8000，最大 16000）。",
        },
        "focus": {
            "type": "string",
            "description": "可选关注关键词（仅在未传 offset/match 时用于居中定位关键片段）。",
        },
        "match": {
            "type": "string",
            "description": "可选：对冷快照 100% 原文按行精确核验关键词（支持 | 分隔多词）；返回全部命中数与上下文，0 命中即严格证明原件不存在。",
        },
    },
    required=["detailId"],
)

MEMORY_LIST_SESSION_BLOCKS_SCHEMA = _schema(
    "memory_list_session_blocks",
    "按 sessionId 列出该历史会话活跃路径上的全部问答 Block 轻量目录（含 blockId、简短预览及挂载的 detailId 列表）。"
    "当证据链接给出了 sessionId 且需要查看同会话其他轮次或冷细节指针时调用。",
    {
        "sessionId": {
            "type": "string",
            "description": "证据链接给出的 sessionId（必填）。",
        },
    },
    required=["sessionId"],
)

MEMORY_SEARCH_DETAILS_SCHEMA = _schema(
    "memory_search_details",
    "按关键词直接全库检索全部已归档的 Tier 3 外部细节冷快照（工具输出、网页快照状态变化、长附件、工作台数据）。"
    "状态变化（新展开菜单/弹窗/值翻转）权重最高；当流前召回遗漏目标页面/冷箱或需全库排查某控件/报错时调用，随后用 memory_read_detail 精读核验。",
    {
        "query": {
            "type": "string",
            "description": "聚焦实体的搜索关键词（如控件名、报错短语、附件词，必填）。",
        },
        "kind": {
            "type": "string",
            "enum": ["web_search", "tool_call", "mcp_tool", "attachment", "surface", "reasoning"],
            "description": "可选：限定细节类型过滤。",
        },
        "limit": {
            "type": "integer",
            "minimum": 1,
            "maximum": 15,
            "description": "最多返回命中条数（默认 8，上限 15）。",
        },
    },
    required=["query"],
)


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
    if part in ("all", "user", "assistant"):
        params["part"] = part
    match = str(args.get("match") or "").strip()
    if match:
        params["match"] = match[:160]
    if args.get("includeNeighbors") is True:
        params["neighbors"] = "1"

    data = _http_get_json(f"/api/memory/blocks/{block_id}", params)
    return _json_dumps(data)


def handle_read_detail(args: Dict[str, Any], **_kw: Any) -> str:
    detail_id = str(args.get("detailId") or "").strip()
    if not detail_id or not _SAFE_ID_RE.match(detail_id):
        return _err("无效的 detailId（仅允许字母、数字、下划线与连字符）")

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

    data = _http_get_json(f"/api/memory/details/{detail_id}", params)
    return _json_dumps(data)


def handle_list_session_blocks(args: Dict[str, Any], **_kw: Any) -> str:
    session_id = str(args.get("sessionId") or "").strip()
    if not session_id or not _SAFE_ID_RE.match(session_id):
        return _err("无效的 sessionId（仅允许字母、数字、下划线与连字符）")

    data = _http_get_json(f"/api/memory/sessions/{session_id}/blocks", {})
    return _json_dumps(data)


def handle_search_details(args: Dict[str, Any], **_kw: Any) -> str:
    query = str(args.get("query") or "").strip()
    if not query:
        return _err("无效的 query：请提供非空搜索关键词")

    params: Dict[str, Any] = {"q": query[:160]}
    kind = str(args.get("kind") or "").strip()
    if kind in ("web_search", "tool_call", "mcp_tool", "attachment", "surface", "reasoning"):
        params["kind"] = kind
    if args.get("limit") is not None:
        try:
            params["limit"] = max(1, min(15, int(args["limit"])))
        except (TypeError, ValueError):
            params["limit"] = 8

    data = _http_get_json("/api/memory/details/search", params)
    return _json_dumps(data)


def register(ctx: Any) -> None:
    """Register Workbot paginated memory escape-hatch tools with Hermes."""
    ctx.register_tool(
        name="memory_read_block",
        toolset="workbot_memory",
        schema=MEMORY_READ_BLOCK_SCHEMA,
        handler=handle_read_block,
        check_fn=_check_available,
        emoji="📖",
    )
    ctx.register_tool(
        name="memory_read_detail",
        toolset="workbot_memory",
        schema=MEMORY_READ_DETAIL_SCHEMA,
        handler=handle_read_detail,
        check_fn=_check_available,
        emoji="🔎",
    )
    ctx.register_tool(
        name="memory_list_session_blocks",
        toolset="workbot_memory",
        schema=MEMORY_LIST_SESSION_BLOCKS_SCHEMA,
        handler=handle_list_session_blocks,
        check_fn=_check_available,
        emoji="🗂️",
    )
    ctx.register_tool(
        name="memory_search_details",
        toolset="workbot_memory",
        schema=MEMORY_SEARCH_DETAILS_SCHEMA,
        handler=handle_search_details,
        check_fn=_check_available,
        emoji="🔦",
    )
