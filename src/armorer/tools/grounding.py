"""
Google Grounding Search tool for Armorer agents.

Uses the google-genai SDK's built-in Google Search grounding to provide
authoritative, cited answers about Docker errors, images, and setup guides.
"""

import os
from typing import Optional
from strands import tool

# ── Lazy-initialised client ──────────────────────────────────────────────────

_client = None


def _get_api_key() -> str | None:
    """Resolve the Gemini API key from env vars or Armorer config."""
    key = os.getenv("GEMINI_API_KEY") or os.getenv("GOOGLE_API_KEY")
    if not key:
        try:
            from armorer.config import ConfigManager
            key = ConfigManager().get_key("GEMINI_API_KEY")
        except Exception:
            pass
    return key or None


def is_available() -> bool:
    """Return True if a Gemini API key is configured."""
    return _get_api_key() is not None


def _get_client():
    """Create the genai client on first use."""
    global _client
    if _client is None:
        from google import genai
        api_key = _get_api_key()
        if not api_key:
            raise RuntimeError("No GEMINI_API_KEY or GOOGLE_API_KEY configured.")
        _client = genai.Client(api_key=api_key)
    return _client


@tool
def google_search(query: str) -> str:
    """
    Search the web using Google Grounding Search for authoritative answers.
    Returns a grounded answer with inline source citations.

    Use this to research unfamiliar Docker errors, unknown container images,
    app-specific setup guides, or any technical question you can't answer
    from the Knowledge Base alone.

    Args:
        query: The search query or question to research.
    """
    try:
        from google.genai import types  # <2>

        client = _get_client()
        grounding_tool = types.Tool(google_search=types.GoogleSearch())
        config = types.GenerateContentConfig(tools=[grounding_tool])

        response = client.models.generate_content(
            model="gemini-2.0-flash",
            contents=query,
            config=config,
        )

        text = response.text or ""

        # ── Build inline citations from grounding metadata ───────────
        try:
            metadata = response.candidates[0].grounding_metadata
            if metadata and metadata.grounding_supports and metadata.grounding_chunks:
                supports = sorted(
                    metadata.grounding_supports,
                    key=lambda s: s.segment.end_index,
                    reverse=True,
                )
                for support in supports:
                    end_idx = support.segment.end_index
                    if support.grounding_chunk_indices:
                        links = []
                        for i in support.grounding_chunk_indices:
                            if i < len(metadata.grounding_chunks):
                                chunk = metadata.grounding_chunks[i]
                                uri = chunk.web.uri
                                title = chunk.web.title or f"Source {i+1}"
                                links.append(f"[{title}]({uri})")
                        if links:
                            citation = " " + ", ".join(links)
                            text = text[:end_idx] + citation + text[end_idx:]
        except Exception:
            pass  # Citations are best-effort; the answer text is still useful

        return text or "No results found."

    except Exception as e:
        return f"Google Search failed: {e}"
