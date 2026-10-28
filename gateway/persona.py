"""默认渠道人设读取；查询失败时仅使用同源最后成功值。"""
import logging
from typing import Optional

from .db import safe_query
from .channel_persona import load_channel_persona

log = logging.getLogger("gateway.persona")

# 只在读取失败时使用最后一次成功读取的默认人设。
_cache: Optional[str] = None


@safe_query
def _fetch_persona() -> Optional[str]:
    """读取默认渠道的唯一启用项，不再叠加旧来源。"""
    return load_channel_persona("default")


def load_persona() -> str:
    """每轮读取默认人设，数据源失败时使用同一人设的最后成功值。

    Returns:
        人设文本；如果读取失败返回空字符串（不阻断流程）。
    """
    global _cache

    # Revalidate on every generation so an admin edit is visible immediately,
    # including when the next request is served by another worker. The cache
    # remains a same-persona fallback only when the source is unavailable.
    content = _fetch_persona()
    if content is not None:
        _cache = content
        log.debug("人设已加载（%d 字符）", len(content))
        return content

    # 读取失败时用缓存兜底（BUG-10：降级记录，主请求继续，不标 failed）
    if _cache is not None:
        log.warning(
            "人设读取失败，使用缓存",
            extra={"evt": {
                "module": "persona", "operation": "load_persona",
                "error_code": "context_source_failed",
                "message_zh": "人设数据源降级，使用缓存继续",
                "outcome": "degraded", "safe_context": {"data_source": "persona"},
            }},
        )
        return _cache

    log.warning(
        "人设读取失败且无缓存",
        extra={"evt": {
            "module": "persona", "operation": "load_persona",
            "error_code": "context_source_failed",
            "message_zh": "人设数据源降级，本次不注入人设",
            "outcome": "degraded", "safe_context": {"data_source": "persona"},
        }},
    )
    return ""
