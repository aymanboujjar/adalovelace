# graph.py — LLM behind langchain.LLMAdapter in agent.py.
# Switch with LLM_PROVIDER=openai|gemini|groq in .env.local (restart agent after change).
from dotenv import load_dotenv
from persona import ADA_INSTRUCTIONS
import os
from typing import TypedDict, Annotated, Sequence
from operator import add as add_messages

from langgraph.graph import StateGraph, END
from langgraph.config import get_stream_writer
from langchain_core.messages import BaseMessage, SystemMessage, AIMessage

load_dotenv(".env.local")


def _env_flag(name: str) -> bool:
    return os.getenv(name, "").strip().lower() in ("1", "true", "yes", "on")


def _normalize_content(message):
    """Gemini may return structured parts; downstream expects plain text."""
    if isinstance(getattr(message, "content", None), list):
        parts = []
        for p in message.content:
            if isinstance(p, dict):
                t = p.get("text")
                if isinstance(t, str) and t.strip():
                    parts.append(t)
            elif isinstance(p, str) and p.strip():
                parts.append(p)
        if parts:
            message.content = "\n".join(parts)
    return message


def _make_gemini():
    from langchain_google_genai import ChatGoogleGenerativeAI

    return ChatGoogleGenerativeAI(
        model=os.getenv("GEMINI_MODEL", "gemini-flash-latest"),
        temperature=float(os.getenv("GEMINI_TEMPERATURE", "0.4")),
        timeout=15, max_retries=0,
    )


def _make_groq():
    from langchain_groq import ChatGroq

    return ChatGroq(
        model=os.getenv("GROQ_MODEL", "openai/gpt-oss-120b"),
        temperature=float(os.getenv("GROQ_TEMPERATURE", "0.75")),
        timeout=15, max_retries=0,
    )


def _make_openai():
    from langchain_openai import ChatOpenAI

    api_key = os.getenv("OPENAI_API_KEY", "").strip()
    if not api_key:
        raise ValueError("OPENAI_API_KEY is required when LLM_PROVIDER=openai")
    return ChatOpenAI(
        api_key=api_key,
        model=os.getenv("OPENAI_MODEL", "gpt-4.1-mini"),
        temperature=float(os.getenv("OPENAI_TEMPERATURE", "0.3")),
        max_tokens=350,
        timeout=15,
        max_retries=0,
    )


def create_workflow():
    provider = (os.getenv("LLM_PROVIDER") or "openai").strip().lower()
    factories = {"openai": _make_openai, "gemini": _make_gemini, "groq": _make_groq}
    if provider not in factories:
        raise ValueError(f"Unsupported LLM_PROVIDER: {provider}")

    primary = factories[provider]()
    # Cross-fallback keeps the kiosk usable when the primary provider fails.
    use_fallback = _env_flag("LLM_FALLBACK") or (
        _env_flag("LLM_FALLBACK_TO_GROQ") if provider == "gemini" else
        _env_flag("LLM_FALLBACK_TO_GEMINI") if provider == "groq" else False
    )
    # Default: always allow the other provider as fallback when its key exists.
    if not use_fallback and os.getenv("LLM_FALLBACK", "").strip().lower() not in ("0", "false", "no", "off"):
        if provider == "gemini" and os.getenv("GROQ_API_KEY"):
            use_fallback = True
        elif provider == "groq" and os.getenv("GOOGLE_API_KEY"):
            use_fallback = True

    class AdaState(TypedDict):
        messages: Annotated[Sequence[BaseMessage], add_messages]

    async def call_llm(state: AdaState) -> AdaState:
        msgs = list(state["messages"])
        # The canonical persona is always present, including standalone calls.
        # Preserve additional session instructions such as the opening greeting.
        if not any(isinstance(message, SystemMessage) and message.content == ADA_INSTRUCTIONS for message in msgs):
            msgs.insert(0, SystemMessage(content=ADA_INSTRUCTIONS))
        writer = get_stream_writer()
        emitted = False

        async def stream_response(model):
            nonlocal emitted
            response = None
            async for chunk in model.astream(msgs):
                response = chunk if response is None else response + chunk
                normalized = _normalize_content(chunk)
                if isinstance(normalized.content, str) and normalized.content:
                    emitted = True
                    writer(normalized.content)
            if response is None or not emitted:
                raise RuntimeError("The language model returned no response")
            return _normalize_content(response)

        try:
            message = await stream_response(primary)
            return {"messages": [message]}
        except Exception as e:
            err = str(e)

            if use_fallback and not emitted:
                try:
                    fallback = _make_gemini() if provider == "groq" else _make_groq()
                    message = await stream_response(fallback)
                    return {"messages": [message]}
                except Exception:
                    pass

            if "insufficient_quota" in err or "quota" in err or "429" in err or "RESOURCE_EXHAUSTED" in err:
                content = "سمح ليا، كاين مشكل فالرصيد ديال الخدمة دابا. زيد جرب من بعد شوية."
            else:
                content = "سمح ليا، كاين مشكل تقني دابا. زيد جرب من بعد شوية."

            writer(content)
            return {"messages": [AIMessage(content=content)]}

    graph = StateGraph(AdaState)
    graph.add_node("llm", call_llm)
    graph.set_entry_point("llm")
    graph.add_edge("llm", END)

    return graph.compile()
