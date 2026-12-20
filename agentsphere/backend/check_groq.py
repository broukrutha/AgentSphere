"""Quick Groq connectivity check: `python check_groq.py`.

Verifies GROQ_API_KEY, lists the chat models your key can use, and sends a
tiny prompt to the fast and strong default models. Makes no database calls.
"""
from core.common import (
    DEFAULT_FAST_MODEL,
    DEFAULT_STRONG_MODEL,
    get_client,
    require_token,
    resolve_model,
    _get_groq_client,
)


def main() -> None:
    require_token()
    models = sorted(m.id for m in _get_groq_client().models.list().data)
    print(f"Key OK. {len(models)} models available, e.g.: {', '.join(models[:8])}")

    for label, model in (("fast", DEFAULT_FAST_MODEL), ("strong", DEFAULT_STRONG_MODEL)):
        _, model_id = resolve_model(model)
        try:
            reply = get_client().chat.completions.create(
                model=model,
                messages=[{"role": "user", "content": "Reply with the single word: ready"}],
                max_tokens=200,
            )
            text = (reply.choices[0].message.content or "").strip()
            print(f"OK   {label:<6} {model_id} -> {text[:60]!r}")
        except Exception as exc:  # report and keep going
            print(f"FAIL {label:<6} {model_id} -> {str(exc)[:200]}")


if __name__ == "__main__":
    main()
