"""One text-only d1 process. It communicates with Seerr over private pipes."""

import json
import os
import sys
from pathlib import Path
from types import SimpleNamespace


MAX_FRAME = 128 * 1024
MAX_TOKENS = 8192
CACHE_BYTES = 64 * 1024 * 1024


def write_message(message):
    print(json.dumps(message, ensure_ascii=False, allow_nan=False), flush=True)


def decision_runtime():
    # Both imports and decisions stay offline.
    os.environ["HF_HUB_OFFLINE"] = "1"
    os.environ["TRANSFORMERS_OFFLINE"] = "1"
    os.environ["HF_HUB_DISABLE_TELEMETRY"] = "1"
    os.environ["TOKENIZERS_PARALLELISM"] = "false"
    os.environ.pop("D1_VISION_MAX_PIXELS", None)

    import mlx.core as mx
    from mlx_vlm.utils import load_model
    from transformers import TokenizersBackend

    return mx, load_model, TokenizersBackend


def load_verified_model():
    mx, load_model, tokenizer_type = decision_runtime()
    # CPython and MLX can import while Seerr is checking the model hashes.
    request = sys.stdin.buffer.readline(MAX_FRAME + 1)
    if not request.endswith(b"\n") or len(request) > MAX_FRAME:
        raise ValueError("Missing verified model path")
    directory = Path(json.loads(request)["directory"]).resolve(strict=True)
    if not directory.is_dir():
        raise ValueError("The MLX model path must be a local directory")
    mx.set_default_device(mx.gpu)
    mx.set_cache_limit(CACHE_BYTES)
    model = load_model(directory, lazy=True, trust_remote_code=False)
    # The pinned d1 tokenizer already ships the complete tokenizers backend.
    # Use its local files directly, including the checkpoint's special tokens.
    config = json.loads((directory / "tokenizer_config.json").read_bytes())
    if config.pop("tokenizer_class") != "TokenizersBackend":
        raise ValueError("The d1 tokenizer backend has changed")
    tokenizer = tokenizer_type(
        tokenizer_file=str(directory / "tokenizer.json"),
        chat_template=(directory / "chat_template.jinja").read_text(encoding="utf-8"),
        **config,
    )
    model.attach_processor(SimpleNamespace(tokenizer=tokenizer))
    del model.vision_tower
    del model.multi_modal_projector
    mx.clear_cache()
    return model


def serve(model):
    # The pinned model sizes each forward pass to its actual packed tokens.
    # Limit the real padded shapes before MLX allocates its attention activations.
    hidden = model.d1_hidden_batch

    def bounded_hidden(rows):
        if any(len(row[0]) > MAX_TOKENS for row in rows):
            raise OverflowError
        return hidden(rows)

    model.engine.max_batch_size = 1
    model.d1_hidden_batch = bounded_hidden
    write_message({"ready": True})
    while line := sys.stdin.buffer.readline(MAX_FRAME + 1):
        if len(line) > MAX_FRAME or not line.endswith(b"\n"):
            return
        try:
            request = json.loads(line)
            result = model.system_one(request["state"], request["questions"])
            write_message({"answers": result["answers"]})
        except OverflowError:
            write_message({"error": "Decision context exceeds 8192 tokens"})
        except Exception as error:
            write_message({"error": f"MLX decision failed ({type(error).__name__})"})


def main():
    if sys.argv[1:] == ["--check"]:
        # Smoke-test the relocated bundle without downloading model weights.
        # torch and other optional backends are unnecessary for text decisions.
        mx, load_model, tokenizer = decision_runtime()
        from mlx_vlm.models.d1_lfm3_vl import Model

        assert callable(load_model) and callable(tokenizer)
        assert hasattr(Model, "system_one")
        available = mx.metal.is_available()
        if available:
            mx.set_default_device(mx.gpu)
            if int(mx.sum(mx.arange(8)).item()) != 28:
                raise RuntimeError("The MLX GPU smoke test failed")
        write_message({"gpu": available})
    elif len(sys.argv) == 1:
        serve(load_verified_model())
    else:
        raise SystemExit("usage: worker.py [--check]")


if __name__ == "__main__":
    main()
