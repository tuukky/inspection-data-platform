"""Generate Python gRPC bindings from contracts/analysis.proto."""
import os
from pathlib import Path

from grpc_tools import protoc

here = Path(__file__).resolve().parent
contracts = here / "contracts" if (here / "contracts").is_dir() else here.parent / "contracts"
source = Path(os.environ.get("CONTRACTS_DIR", contracts))
output = here / "generated"


if __name__ == "__main__":
    output.mkdir(exist_ok=True)
    raise SystemExit(protoc.main([
        "grpc_tools.protoc",
        f"-I{source}",
        f"--python_out={output}",
        f"--grpc_python_out={output}",
        str(source / "analysis.proto"),
    ]))
