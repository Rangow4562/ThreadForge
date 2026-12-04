# Copyright 2026 Threadforge contributors.
# Licensed under the Apache License, Version 2.0.

"""Compatibility boundary for LiteLLM's MCP cursor naming expectation."""

from __future__ import annotations

from types import SimpleNamespace
from typing import Any


class _LiteLLMCompatibleSession:
    """Expose MCP's camelCase fields using the names LiteLLM currently reads."""

    def __init__(self, session: Any):
        self._session = session

    async def list_tools(self, *args: Any, **kwargs: Any) -> Any:
        result = await self._session.list_tools(*args, **kwargs)
        if not hasattr(result, "tools") or not isinstance(result.tools, list):
            raise TypeError("MCP tools/list response has no tools collection")

        if hasattr(result, "next_cursor"):
            cursor = result.next_cursor
        else:
            cursor = getattr(result, "nextCursor", None)
        if cursor is not None and not isinstance(cursor, str):
            raise TypeError("MCP tools/list cursor must be a string or null")

        normalized_tools = []
        for tool in result.tools:
            name = getattr(tool, "name", None)
            description = getattr(tool, "description", None)
            if hasattr(tool, "input_schema"):
                input_schema = tool.input_schema
            else:
                input_schema = getattr(tool, "inputSchema", None)
            if (not isinstance(name, str) or not name or
                    (description is not None and not isinstance(description, str)) or
                    not isinstance(input_schema, dict)):
                raise TypeError("MCP tool has an invalid name, description, or input schema")
            normalized_tools.append(SimpleNamespace(
                name=name, description=description, input_schema=input_schema,
            ))

        # LiteLLM's pagination helper and converter consume only these fields.
        return SimpleNamespace(tools=normalized_tools, next_cursor=cursor)


async def load_openai_mcp_tools(session: Any) -> Any:
    """Load MCP tools for LiteLLM's OpenAI format across field-name versions."""
    from litellm.experimental_mcp_client import load_mcp_tools as litellm_load_mcp_tools

    return await litellm_load_mcp_tools(_LiteLLMCompatibleSession(session), format="openai")
