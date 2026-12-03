# /// script
# requires-python = ">=3.12"
# dependencies = ["pydantic-ai-slim[mcp,openai,anthropic]==2.78.0"]
# ///
"""switchyard's Pydantic AI lead: leads one task with switchyard's lead tools, on a model Pydantic AI runs.

switchyard starts it (Start > Lead with Pydantic AI, see src/pydantic-lead.js) in the task's tmux window:

  uv run --script pydantic_lead.py --mcp-config LEAD.mcp.json --model PROVIDER:MODEL [--base-url URL] TASK

--base-url is the local model server's OpenAI-style API (Ollama, LM Studio, llama.cpp, vLLM, or another);
without it the model is a hosted one, its key read from the environment (OPENAI_API_KEY, say). After each
turn it waits for you to type; an empty line or Ctrl-D ends it.
"""
import argparse
import asyncio
import json
import os
import sys

# Pydantic AI's start-up banner (an offer to set up its observability) is noise in a lead's window.
os.environ.setdefault('PYDANTIC_AI_NO_BANNER', '1')

from pydantic_ai import Agent, UsageLimits
from pydantic_ai.mcp import load_mcp_toolsets
from pydantic_ai.messages import FunctionToolCallEvent, FunctionToolResultEvent

INSTRUCTIONS = (
    'You lead a coding task in switchyard from a terminal. switchyard\'s tools are named switchyard_<tool> here. '
    'Nothing reaches you from switchyard between turns, so after starting workers call switchyard_wait_for_workers '
    'to wait for them, again until each is done or needs the user. Call one tool at a time and read its result before '
    'the next. End each turn with a short summary of where each worker stands and what you did.'
)
# A turn's most model requests: enough to start, wait on and merge a handful of workers, not to loop for ever.
REQUESTS_PER_TURN = 100
# How much of a tool's result is shown in the window.
SHOWN_CHARS = 300
# What a local server is sent as its API key when none is set: most ignore it, but the OpenAI client needs one.
LOCAL_KEY_VAR = 'SWITCHYARD_LOCAL_API_KEY'


def model_for(model: str, base_url: str | None):
    """The model to run: on a local server when there's a base URL, else a hosted one Pydantic AI knows by name."""
    if not base_url:
        return model
    from pydantic_ai.models.openai import OpenAIChatModel

    provider_id, _, name = model.partition(':')
    if provider_id == 'ollama':
        from pydantic_ai.providers.ollama import OllamaProvider
        provider = OllamaProvider(base_url=base_url)
    elif provider_id == 'vllm':
        from pydantic_ai.providers.vllm import VLLMProvider
        provider = VLLMProvider(base_url=base_url, api_key=os.environ.get(LOCAL_KEY_VAR, 'local'))
    else:
        # LM Studio, llama.cpp's llama-server, and any other server with the OpenAI API.
        from pydantic_ai.providers.openai_compatible import OpenAICompatibleProvider
        provider = OpenAICompatibleProvider(provider_id, base_url=base_url, api_key=os.environ.get(LOCAL_KEY_VAR, 'local'))
    return OpenAIChatModel(name, provider=provider)


def shown(value) -> str:
    text = value if isinstance(value, str) else json.dumps(value, default=str)
    return text if len(text) <= SHOWN_CHARS else f'{text[:SHOWN_CHARS]}…'


async def show_tools(_ctx, events) -> None:
    """Each tool call and its result, as they happen, so you can follow the lead in its window."""
    async for event in events:
        if isinstance(event, FunctionToolCallEvent):
            print(f'→ {event.part.tool_name} {shown(event.part.args or {})}', flush=True)
        elif isinstance(event, FunctionToolResultEvent):
            print(f'← {event.part.tool_name} {shown(event.part.content)}', flush=True)


def next_message() -> str | None:
    """What you type next; None when you end it (an empty line, Ctrl-D or Ctrl-C)."""
    try:
        text = input('\nyou (empty line to end)> ').strip()
    except (EOFError, KeyboardInterrupt):
        return None
    return text or None


async def lead(args) -> None:
    agent = Agent(
        model_for(args.model, args.base_url),
        instructions=INSTRUCTIONS,
        toolsets=load_mcp_toolsets(args.mcp_config),
        retries=3,
        model_settings={'parallel_tool_calls': False},
    )
    print(f'Leading with {args.model}{f" at {args.base_url}" if args.base_url else ""}.', flush=True)
    history = []
    message = args.task
    async with agent:
        while message:
            try:
                result = await agent.run(message, message_history=history, event_stream_handler=show_tools,
                                         usage_limits=UsageLimits(request_limit=REQUESTS_PER_TURN))
                history = result.all_messages()
                print(f'\n{result.output}', flush=True)
            except Exception as error:  # A model or server failing ends the turn, not the lead: say what, and carry on.
                print(f'\nThat turn failed: {type(error).__name__}: {error}', file=sys.stderr, flush=True)
            message = next_message()


def main() -> None:
    parser = argparse.ArgumentParser(description='Lead a switchyard task with a Pydantic AI model.')
    parser.add_argument('--mcp-config', required=True, help="the lead's MCP config file, which switchyard writes")
    parser.add_argument('--model', required=True, help='provider:model, such as ollama:qwen3.5:9b')
    parser.add_argument('--base-url', help="a local model server's OpenAI-style API, such as http://localhost:1234/v1")
    parser.add_argument('task', help='the task, with what a lead is told')
    asyncio.run(lead(parser.parse_args()))


if __name__ == '__main__':
    main()
