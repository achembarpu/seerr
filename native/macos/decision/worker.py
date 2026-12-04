"""One text-only d1 process. It communicates with Seerr over private pipes."""

import json
import os
import sys
from pathlib import Path


MAX_FRAME = 128 * 1024
MAX_TOKENS = 8192
CACHE_BYTES = 64 * 1024 * 1024


def write_message(message):
    print(json.dumps(message, ensure_ascii=False, allow_nan=False), flush=True)


def load_model(directory):
    # All model files have been verified by Seerr. Imports and decisions stay offline.
    os.environ["HF_HUB_OFFLINE"] = "1"
    os.environ["TRANSFORMERS_OFFLINE"] = "1"
    os.environ["HF_HUB_DISABLE_TELEMETRY"] = "1"
    os.environ["TOKENIZERS_PARALLELISM"] = "false"
    os.environ.pop("D1_VISION_MAX_PIXELS", None)

    import mlx.core as mx
    from mlx_vlm import load

    mx.set_default_device(mx.gpu)
    mx.set_cache_limit(CACHE_BYTES)
    model, _ = load(directory, trust_remote_code=False)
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
    # Initialize the Metal kernels and both decision heads before advertising
    # readiness, so the first catalog query does not pay the compilation cost.
    model.system_one(
        "ready",
        {
            "choice": {
                "type": "choice",
                "instructions": "Check the decision head.",
                "criteria": {"ready": "Ready", "wait": "Wait"},
            },
            "text": {
                "type": "text",
                "instructions": "Read the readiness word.",
            },
        },
    )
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
        import mlx.core as mx
        from mlx_vlm import load
        from mlx_vlm.models.d1_lfm3_vl import Model

        assert callable(load) and hasattr(Model, "system_one")
        available = mx.metal.is_available()
        if available:
            mx.set_default_device(mx.gpu)
            if int(mx.sum(mx.arange(8)).item()) != 28:
                raise RuntimeError("The MLX GPU smoke test failed")
        write_message({"gpu": available})
    elif len(sys.argv) == 2:
        directory = Path(sys.argv[1]).resolve(strict=True)
        if not directory.is_dir():
            raise ValueError("The MLX model path must be a local directory")
        serve(load_model(directory))
    else:
        raise SystemExit("usage: worker.py MODEL_DIRECTORY")


if __name__ == "__main__":
    main()
