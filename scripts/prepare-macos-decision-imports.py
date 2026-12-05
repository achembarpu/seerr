"""Move Transformers' model import discovery into the macOS bundle build."""

import json
import sys
from pathlib import Path

from transformers.utils.import_utils import define_import_structure


package = Path(sys.argv[1]) / "transformers"
models = package / "models"


def replace_initializer(path, discovery, replacement):
    initializer = path / "__init__.py"
    source = initializer.read_text(encoding="utf-8")
    if source.count(discovery) != 1:
        raise SystemExit(f"The pinned Transformers import discovery changed in {path.name}")
    initializer.write_text(source.replace(discovery, replacement), encoding="utf-8")


structure = define_import_structure(models)
cache = [
    [sorted(backends), {module: sorted(names) for module, names in modules.items()}]
    for backends, modules in structure.items()
]
(package / "seerr-model-imports.json").write_text(
    json.dumps(cache, ensure_ascii=False, separators=(",", ":")),
    encoding="utf-8",
)
(package / "_seerr_model_imports.py").write_text(
    'from functools import lru_cache\n'
    'from json import loads\n'
    'from pathlib import Path\n\n'
    '@lru_cache(maxsize=1)\n'
    'def read_map():\n'
    '    return loads(Path(__file__).with_name("seerr-model-imports.json").read_bytes())\n\n'
    'def model_imports(prefix=""):\n'
    '    return {\n'
    '        frozenset(backends): {prefix + module: set(names) for module, names in modules.items()}\n'
    '        for backends, modules in read_map()\n'
    '    }\n',
    encoding="utf-8",
)
replace_initializer(
    package,
    '    import_structure = define_import_structure(Path(__file__).parent / "models", prefix="models")\n',
    '    from ._seerr_model_imports import model_imports\n'
    '    import_structure = model_imports("models.")\n',
)
# Loading AutoProcessor also initializes transformers.models. Use the same
# generated exports there, with module names relative to that package.
replace_initializer(
    models,
    '    sys.modules[__name__] = _LazyModule(__name__, _file, define_import_structure(_file), module_spec=__spec__)\n',
    '    from .._seerr_model_imports import model_imports\n'
    '    sys.modules[__name__] = _LazyModule(__name__, _file, model_imports(), module_spec=__spec__)\n',
)
