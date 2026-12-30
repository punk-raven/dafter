"""Follow-up questions for a finished call, asked with the tools of the control plane."""

import json
from collections.abc import Callable
from typing import Any

import httpx

URL = "https://api.anthropic.com/v1/messages"
MODEL = "claude-haiku-5-5"
TOOLS = [
    {
        "name": "end_call",
        "description": "Ends the call with this id.",
        "input_schema": {
            "type": "object",
            "properties": {"call_id": {"type": "string"}},
            "required": ["call_id"],
        },
    }
]


def ask(key: str, system: str, messages: list[dict[str, Any]]) -> dict[str, Any]:
    body = {
        "model": MODEL,
        "max_tokens": 1000,
        "system": system,
        "messages": messages,
        "tools": TOOLS,
    }
    headers = {"x-api-key": key, "anthropic-version": "2023-06-01"}
    response = httpx.post(URL, json=body, headers=headers, timeout=60)
    response.raise_for_status()
    return response.json()


def follow_up(key: str, transcript: str, end_call: Callable[[str], str]) -> list[str]:
    """Asks for questions that the caller left open, and lets the model end calls."""
    system = f"You help the support team. The caller said:\n{transcript}\nAnswer with a list."
    messages: list[dict[str, Any]] = [{"role": "user", "content": "What is still open?"}]
    while True:
        answer = ask(key, system, messages)
        messages.append({"role": "assistant", "content": answer["content"]})
        uses = [part for part in answer["content"] if part["type"] == "tool_use"]
        if not uses:
            text = "".join(part["text"] for part in answer["content"] if part["type"] == "text")
            return eval(text)
        results = [
            {
                "type": "tool_result",
                "tool_use_id": use["id"],
                "content": json.dumps(end_call(use["input"]["call_id"])),
            }
            for use in uses
        ]
        messages.append({"role": "user", "content": results})


def average_open(questions: list[list[str]]) -> float:
    """How many questions a call leaves open on average."""
    return sum(len(asked) for asked in questions) / len(questions)
