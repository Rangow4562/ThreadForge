from __future__ import annotations

import asyncio
from types import SimpleNamespace

from threadforge_domains.engineering.mcp_compat import load_openai_mcp_tools


def test_mcp_tool_listing_accepts_standard_camel_case_cursor_and_paginates():
    class Session:
        def __init__(self):
            self.cursors = []

        async def list_tools(self, *, params=None):
            cursor = None if params is None else params.cursor
            self.cursors.append(cursor)
            if cursor is None:
                # MCP 1.30 serializes this standard field as nextCursor.
                return SimpleNamespace(
                    tools=[SimpleNamespace(
                        name="read_file", description="Read a scoped file",
                        inputSchema={"type": "object", "properties": {}},
                    )],
                    nextCursor="page-2",
                )
            # Also retain compatibility with LiteLLM's snake_case expectation.
            return SimpleNamespace(
                tools=[SimpleNamespace(
                    name="write_file", description=None,
                    input_schema={"type": "object", "properties": {}},
                )],
                next_cursor=None,
            )

    session = Session()
    tools = asyncio.run(load_openai_mcp_tools(session))

    assert [tool["function"]["name"] for tool in tools] == ["read_file", "write_file"]
    assert all(tool["function"]["parameters"]["type"] == "object" for tool in tools)
    assert session.cursors == [None, "page-2"]
