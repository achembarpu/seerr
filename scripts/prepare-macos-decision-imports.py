"""Move Transformers' model import discovery into the macOS bundle build."""

import json
import sys
from pathlib import Path

from transformers.utils.import_utils import define_import_structure


package = Path(sys.argv[1]) / "transformers"
initializer = package / "__init__.py"
source = initializer.read_text(encoding="utf-8")
discovery = (
    "    import_structure = define_import_structure("
    'Path(__file__).parent / "models", prefix="models")\n'
)
if source.count(discovery) != 1:
    raise SystemExit("The pinned Transformers import discovery changed")

structure = define_import_structure(package / "models", prefix="models")
cache = [
    [sorted(backends), {module: sorted(names) for module, names in modules.items()}]
    for backends, modules in structure.items()
]
(package / "seerr-model-imports.json").write_text(
    json.dumps(cache, ensure_ascii=False, separators=(",", ":")),
    encoding="utf-8",
)
initializer.write_text(
    source.replace(
        discovery,
        '    from json import loads\n'
        '    # Seerr generates this map from the pinned wheel during bundling.\n'
        '    import_structure = {\n'
        '        frozenset(backends): {module: set(names) for module, names in modules.items()}\n'
        '        for backends, modules in loads(\n'
        '            Path(__file__).with_name("seerr-model-imports.json").read_bytes()\n'
        '        )\n'
        '    }\n',
    ),
    encoding="utf-8",
)
